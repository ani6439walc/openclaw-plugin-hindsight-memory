import type { MemoryResult } from "./types.js";

function validTimestamp(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return;
  const match =
    /^(\d{4}-\d{2}-\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i.exec(
      value,
    );
  if (!match || !Number.isFinite(Date.parse(value))) return;
  // Date.parse normalizes some impossible dates, including February 30.
  if (new Date(match[1]).toJSON()?.slice(0, 10) !== match[1]) return;
  return value;
}

export function recallDates(result: MemoryResult) {
  const start = validTimestamp(result.occurred_start);
  const mentioned = validTimestamp(result.mentioned_at);
  // Keep the source's calendar day, even when its offset crosses UTC midnight.
  const day = (start ?? mentioned)?.slice(0, 10);
  return {
    start,
    end: validTimestamp(result.occurred_end),
    mentioned,
    anchor: day ? `[at:${day}]` : "",
  };
}
