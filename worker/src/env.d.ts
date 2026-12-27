interface Env {
  DB: D1Database;
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: import("@cloudflare/workers-oauth-provider").OAuthHelpers;
  PUBLIC_URL: string;
  GITHUB_URL: string;
  GITHUB_API_URL: string;
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  ALLOWED_GITHUB_ID: string;
  ALLOW_CLIENT_REGISTRATION: string;
  INGEST_TOKEN: string;
  /** Optional. Without it the widget endpoint refuses everyone. */
  WIDGET_TOKEN?: string;
}
declare namespace Cloudflare {
  interface Env extends globalThis.Env {}
}
