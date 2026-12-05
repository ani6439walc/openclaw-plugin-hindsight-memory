import { matchesSessionPattern } from "./session-patterns.js";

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
