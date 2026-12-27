// Sign-in: consent page, then GitHub, then a check that it is the one allowed account.
import { AuthorizationError, CimdFetchError, authorizationErrorRedirect } from "@cloudflare/workers-oauth-provider";
import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";

export interface Props extends Record<string, unknown> { githubId: string }

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function consentPage(d: ConsentDescription, handle: string): string {
  const origin = d.clientDomain
    ? `Published by <strong>${esc(d.clientDomain)}</strong>.`
    : "This app registered itself, so its name is not verified.";
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Allow access to Garmin health data</title>
<style>body{font:17px/1.5 system-ui;max-width:32rem;margin:3rem auto;padding:0 1.25rem;color-scheme:light dark}
button{font:inherit;padding:.6rem 1.2rem;margin-right:.5rem}</style>
<h1>Allow ${esc(d.clientName)} to read your Garmin health data?</h1>
<p>${origin} Access will be sent to <strong>${esc(d.redirectHost)}</strong>.</p>
${d.redirectIsLoopback ? "<p><strong>This sends access to an app on your computer.</strong> Continue only if you just started signing in from it.</p>" : ""}
<p>It can read daily metrics, sleep, runs and bike rides. It cannot change anything. You'll confirm with GitHub next.</p>
<form method="post"><input type="hidden" name="handle" value="${esc(handle)}">
<button name="decision" value="approve">Allow</button><button name="decision" value="deny">Deny</button></form></html>`;
}

const plain = (status: number, text: string, headers = new Headers()) => {
  headers.set("Content-Type", "text/plain; charset=utf-8");
  return new Response(text, { status, headers });
};
const redirect = (to: string, headers: Headers) => {
  headers.set("Location", to);
  return new Response(null, { status: 302, headers });
};

async function s256(v: string): Promise<string> {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v));
  return btoa(String.fromCharCode(...new Uint8Array(h))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Returns the numeric GitHub id. The GitHub token is used once and not kept. */
async function githubId(env: Env, code: string, verifier: string): Promise<string | null> {
  const r = await fetch(`${env.GITHUB_URL}/login/oauth/access_token`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET,
      code, code_verifier: verifier, redirect_uri: `${env.PUBLIC_URL}/callback`,
    }),
  });
  const token = r.ok ? ((await r.json()) as { access_token?: string }).access_token : undefined;
  if (!token) return null;
  const u = await fetch(`${env.GITHUB_API_URL}/user`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "garmin-health-connector" },
  });
  if (!u.ok) return null;
  const id = ((await u.json()) as { id?: number }).id;
  return id ? String(id) : null;
}

async function route(req: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const url = new URL(req.url);

  if (url.pathname === "/authorize" && req.method === "GET") {
    const request = await oauth.parseAuthRequest(req);
    const details = await oauth.describeConsent(request);
    const consent = await oauth.beginConsent(request);
    consent.headers.set("Content-Type", "text/html; charset=utf-8");
    return new Response(consentPage(details, consent.handle), { headers: consent.headers });
  }

  if (url.pathname === "/authorize" && req.method === "POST") {
    const form = await req.formData();
    const handle = String(form.get("handle"));
    if (form.get("decision") !== "approve") {
      return new Response(null, { status: 302, headers: (await oauth.denyConsent(req, handle)).headers });
    }
    const approved = await oauth.approveConsent(req, handle);
    const verifier = crypto.randomUUID() + crypto.randomUUID();
    const { state, headers } = await oauth.beginUpstream(approved.request, { data: { verifier }, headers: approved.headers });
    const to = new URL(`${env.GITHUB_URL}/login/oauth/authorize`);
    to.search = new URLSearchParams({
      client_id: env.GITHUB_CLIENT_ID, redirect_uri: `${env.PUBLIC_URL}/callback`, state,
      code_challenge: await s256(verifier), code_challenge_method: "S256", allow_signup: "false",
    }).toString();
    return redirect(to.toString(), headers);
  }

  if (url.pathname === "/callback" && req.method === "GET") {
    const { request, data, headers } = await oauth.finishUpstream<{ verifier: string }>(req);
    const code = url.searchParams.get("code");
    if (url.searchParams.get("error") || !code) return redirect(authorizationErrorRedirect(request, "access_denied"), headers);
    const id = await githubId(env, code, data.verifier);
    if (!id) return plain(502, "GitHub sign-in failed. Please try connecting again.", headers);
    if (!env.ALLOWED_GITHUB_ID || id !== env.ALLOWED_GITHUB_ID) {
      return plain(403, "This GitHub account is not allowed to use this connector.", headers);
    }
    const { redirectTo } = await oauth.completeAuthorization({
      request, userId: id, metadata: {}, scope: request.scope, props: { githubId: id } satisfies Props,
    });
    return redirect(redirectTo, headers);
  }
  return plain(404, "Not found");
}

export async function handleAuth(req: Request, env: Env): Promise<Response> {
  try {
    return await route(req, env);
  } catch (e) {
    if (e instanceof AuthorizationError) {
      return e.redirectTo ? Response.redirect(e.redirectTo, 302) : plain(400, e.description);
    }
    if (e instanceof CimdFetchError) return plain(400, "This app could not be verified.");
    throw e;
  }
}
