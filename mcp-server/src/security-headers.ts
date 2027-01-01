/**
 * Security response headers for the MCP Worker (OPE-2037). Kept free of
 * Workers-only imports so it can be unit-tested under the node pool.
 *
 * This Worker serves JSON, SSE streams and OAuth redirects. A response that
 * already carries its own Content-Security-Policy (e.g. an HTML page a handler
 * renders) keeps it; otherwise:
 *  - non-HTML responses get `default-src 'none'; frame-ancestors 'none'`
 *    (nothing in a JSON/SSE body should ever load or run anything);
 *  - HTML responses get only the directives that can't break a page:
 *    frame-ancestors 'none', base-uri 'none', object-src 'none'.
 * Existing headers are never overwritten.
 */
export const API_CSP = "default-src 'none'; frame-ancestors 'none'";
export const HTML_CSP = "frame-ancestors 'none'; base-uri 'none'; object-src 'none'";

const BASE_HEADERS: Record<string, string> = {
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY",
};

export function withSecurityHeaders(res: Response): Response {
  // WebSocket upgrades (101) can't be re-wrapped.
  if (res.status === 101 || (res as Response & { webSocket?: unknown }).webSocket) return res;

  const out = new Response(res.body, res);
  const h = out.headers;
  for (const [name, value] of Object.entries(BASE_HEADERS)) {
    if (!h.has(name)) h.set(name, value);
  }
  if (!h.has("Content-Security-Policy")) {
    const isHtml = (h.get("Content-Type") || "").toLowerCase().includes("text/html");
    h.set("Content-Security-Policy", isHtml ? HTML_CSP : API_CSP);
  }
  return out;
}
