import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { env as config } from "cloudflare:workers";
import { handleAuth, type Props } from "./auth";
import { ingest } from "./ingest";
import { buildServer } from "./server";
import { widget } from "./widget";

const DAY_S = 86_400;

const mcp = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // Checked again on every call, so changing the allowed account cuts off old tokens.
    if ((ctx.props as Props | undefined)?.githubId !== env.ALLOWED_GITHUB_ID) {
      return new Response("Forbidden", { status: 403 });
    }
    return createMcpHandler(() => buildServer(env))(request, env, ctx);
  },
};

const pages = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/ingest" && request.method === "POST") return ingest(request, env);
    if (pathname === "/widget" && request.method === "GET") return widget(request, env);
    return handleAuth(request, env);
  },
};

const provider = new OAuthProvider<Env>({
  apiRoute: "/mcp",
  apiHandler: mcp,
  defaultHandler: pages,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/oauth/token",
  ...(config.ALLOW_CLIENT_REGISTRATION === "true" ? { clientRegistrationEndpoint: "/oauth/register" } : {}),
  scopesSupported: ["health:read", "offline_access"],
  requiredScopes: ["health:read"],
  resourceMetadata: {
    resource: `${config.PUBLIC_URL}/mcp`,
    authorization_servers: [config.PUBLIC_URL],
    resource_name: "Garmin health data",
  },
  clientIdMetadataDocumentEnabled: true,
  refreshTokenIdleTTL: 90 * DAY_S,
});

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> | Response {
    // workers.dev also answers on plain HTTP; nothing here may travel unencrypted.
    if (new URL(request.url).protocol !== new URL(env.PUBLIC_URL).protocol) {
      return new Response("Use https", { status: 403 });
    }
    return provider.fetch(request, env, ctx);
  },
};
