/**
 * Constant-time string comparison for the static MCP write token (OPE-2037).
 * `===` returns at the first differing character, so response timing can leak
 * how much of a guessed token is right. This always walks the longer input.
 * Pure JS so it runs under both workerd and the node test pool.
 */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  const len = Math.max(x.length, y.length);
  let diff = x.length ^ y.length;
  for (let i = 0; i < len; i++) {
    diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  }
  return diff === 0;
}
