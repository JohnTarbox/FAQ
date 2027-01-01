import { describe, it, expect, vi } from "vitest";
import { withSecurityHeaders, API_CSP, HTML_CSP } from "../src/security-headers";
import { timingSafeEqualStr } from "../src/timing-safe";
import * as timingSafe from "../src/timing-safe";
import { classifyRequest } from "../src/auth";

describe("withSecurityHeaders (OPE-2037)", () => {
  it("adds HSTS, nosniff, Referrer-Policy, X-Frame-Options and a locked-down CSP to JSON", async () => {
    const res = withSecurityHeaders(
      new Response('{"ok":true}', { headers: { "Content-Type": "application/json" } })
    );
    expect(res.headers.get("Strict-Transport-Security")).toBe("max-age=31536000; includeSubDomains");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(res.headers.get("Content-Security-Policy")).toBe(API_CSP);
    expect(await res.text()).toBe('{"ok":true}');
  });

  it("gives HTML only the non-breaking CSP directives", () => {
    const res = withSecurityHeaders(
      new Response("<p>hi</p>", { headers: { "Content-Type": "text/html; charset=utf-8" } })
    );
    expect(res.headers.get("Content-Security-Policy")).toBe(HTML_CSP);
  });

  it("keeps a CSP a handler already set", () => {
    const res = withSecurityHeaders(
      new Response("<p>hi</p>", {
        headers: { "Content-Type": "text/html", "Content-Security-Policy": "default-src 'self'" },
      })
    );
    expect(res.headers.get("Content-Security-Policy")).toBe("default-src 'self'");
  });

  it("works on immutable redirect responses and keeps status/Location", () => {
    const res = withSecurityHeaders(Response.redirect("https://example.okta.com/authorize", 302));
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("https://example.okta.com/authorize");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
  });

  it("keeps the OAuth provider's CORS headers", () => {
    const res = withSecurityHeaders(
      new Response("{}", { headers: { "Access-Control-Allow-Origin": "*" } })
    );
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });
});

describe("timingSafeEqualStr (OPE-2037)", () => {
  it("is true only for identical strings", () => {
    expect(timingSafeEqualStr("Bearer abc", "Bearer abc")).toBe(true);
    expect(timingSafeEqualStr("Bearer abc", "Bearer abd")).toBe(false);
    expect(timingSafeEqualStr("Bearer abc", "Bearer ab")).toBe(false);
    expect(timingSafeEqualStr("Bearer ab", "Bearer abc")).toBe(false);
    expect(timingSafeEqualStr("", "")).toBe(true);
    expect(timingSafeEqualStr("", "x")).toBe(false);
    expect(timingSafeEqualStr("é", "é")).toBe(false);
  });

  it("classifyRequest checks the static token with the constant-time compare", () => {
    const spy = vi.spyOn(timingSafe, "timingSafeEqualStr");
    try {
      expect(classifyRequest("POST", "/mcp", "Bearer tok", "tok", false)).toBe("static-write");
      expect(classifyRequest("POST", "/mcp", "Bearer nope", "tok", false)).toBe("oauth");
      expect(spy).toHaveBeenCalledWith("Bearer tok", "Bearer tok");
      expect(spy).toHaveBeenCalledWith("Bearer nope", "Bearer tok");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("wrangler.toml (OPE-2037)", () => {
  it("turns off the *.workers.dev address", async () => {
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const toml = readFileSync(fileURLToPath(new URL("../wrangler.toml", import.meta.url).href), "utf8");
    expect(toml).toMatch(/^workers_dev\s*=\s*false\s*$/m);
    expect(toml).not.toMatch(/^workers_dev\s*=\s*true/m);
  });
});
