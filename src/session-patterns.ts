/**
 * Compile a session glob into a regex.
 *
 * `*` matches any non-colon characters, while `**` can span colons.
 */
export function compileSessionPattern(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^:]*")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${escaped}$`);
}

/** Compile all configured ignore patterns once at startup. */
export function compileSessionPatterns(patterns: string[]): RegExp[] {
  return patterns.map((pattern) => compileSessionPattern(pattern));
}

/** Check whether a session key matches any compiled ignore pattern. */
export function matchesSessionPattern(
  sessionKey: string,
  patterns: RegExp[],
): boolean {
  return patterns.some((pattern) => pattern.test(sessionKey));
}

/** Configured exclusions cannot be bypassed by an event without a session key. */
export function shouldSkipSession(
  sessionKey: string | undefined,
  patterns: RegExp[],
): boolean {
  return (
    patterns.length > 0 &&
    (!sessionKey || matchesSessionPattern(sessionKey, patterns))
  );
}
