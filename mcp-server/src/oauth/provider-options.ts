/**
 * Static options for workers-oauth-provider, kept apart from index.ts (which
 * pulls in the agents SDK) so tests can build a real provider from them.
 */
export const OAUTH_PROVIDER_OPTIONS = {
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  // Open dynamic client registration stays on: claude.ai's connector registers
  // itself here. The consent page in okta-handler.ts is what protects users
  // from clients that someone else registered (OPE-2036).
  clientRegistrationEndpoint: "/register",
  // S256 only. With this false the library rejects code_challenge_method=plain
  // (and a missing method, which it treats as plain) in parseAuthRequest, and
  // advertises only "S256" in code_challenge_methods_supported (OPE-2036).
  allowPlainPKCE: false,
} as const;
