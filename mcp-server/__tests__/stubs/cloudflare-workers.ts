// Minimal stand-in for the `cloudflare:workers` module so the real
// @cloudflare/workers-oauth-provider can be loaded under node in tests. The
// provider only uses WorkerEntrypoint for class-style handlers, which these
// tests do not use.
export class WorkerEntrypoint {
  constructor(
    public ctx?: unknown,
    public env?: unknown
  ) {}
}
