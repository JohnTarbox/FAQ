/**
 * Per-IP rate limiting using Cloudflare's Workers Rate Limiting binding. Two
 * surfaces are limited: the anonymous public-read MCP path (READ_RATE_LIMITER)
 * and the open OAuth entry points /register and /authorize
 * (OAUTH_RATE_LIMITER, OPE-2036). Authenticated MCP traffic passes through.
 * Kept free of Workers-only imports so it can be unit-tested under node.
 */

/** Minimal shape of the Cloudflare rate-limit binding (env.READ_RATE_LIMITER). */
export interface RateLimiter {
  limit(opts: { key: string }): Promise<{ success: boolean }>;
}

/** Rate-limit key: the originating client IP (falls back when absent). */
export function clientKey(request: Request): string {
  return request.headers.get("CF-Connecting-IP") || "unknown";
}

/** OAuth paths that anyone can call without a credential (OPE-2036). */
export function isRateLimitedOAuthPath(pathname: string): boolean {
  return pathname === "/register" || pathname === "/authorize";
}

/** 429 in OAuth error shape, for /register and /authorize. */
export function oauthRateLimitResponse(): Response {
  return new Response(
    JSON.stringify({ error: "slow_down", error_description: "Too many requests — retry shortly." }),
    { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "60" } }
  );
}

/** 429 in JSON-RPC shape, for the MCP read path. */
export function mcpRateLimitResponse(): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32029, message: "Rate limit exceeded — slow down and retry shortly." },
    }),
    { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "60" } }
  );
}

/**
 * Returns a 429 Response if the caller is over the limit, otherwise null (let
 * the request proceed). A missing binding (e.g. local dev) disables limiting.
 */
export async function enforceRateLimit(
  limiter: RateLimiter | undefined,
  request: Request,
  tooMany: () => Response = mcpRateLimitResponse
): Promise<Response | null> {
  if (!limiter) return null;
  const { success } = await limiter.limit({ key: clientKey(request) });
  if (success) return null;
  return tooMany();
}
