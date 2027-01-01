import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Pure-function unit tests only (auth-route classification, tool-registration
// surface, drafts-only schema shape). These never touch D1, so a plain node
// environment is enough — the D1-backed behaviour (faq_create → draft row) is
// verified end-to-end against `wrangler dev` (see README). Keeping tests
// dependency-light avoids duplicating the main app's migration harness here.
//
// The OAuth consent tests (OPE-2036) run the real workers-oauth-provider with
// an in-memory KV. It imports `cloudflare:workers`, so that is aliased to a
// stub and the provider is inlined (processed by vite, not loaded by node).
export default defineConfig({
  resolve: {
    alias: {
      "cloudflare:workers": fileURLToPath(new URL("./__tests__/stubs/cloudflare-workers.ts", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["__tests__/**/*.test.ts"],
    server: { deps: { inline: ["@cloudflare/workers-oauth-provider"] } },
  },
});
