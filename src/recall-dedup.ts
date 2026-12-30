// Deterministic near-duplicate folding for recall results. Rank order is
// preserved. Only the first scan window is compared; anything past it is
// appended unchanged so a later topK slice can still fill from the tail.
export const RECALL_DEDUP_SCAN_LIMIT = 64;
const TEXT_CHARS = 1_500;
const MIN_SUBSTRING_CHARS = 24;
const MIN_WORD_CHARS = 2;

const LEADING_TIMESTAMP =
  /^(?:[[(]\s*)?(?:\d{4}-\d{2}-\d{2}(?:[t ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:z|[+-]\d{2}:?\d{2})?)?|\d{4}年\d{1,2}月\d{1,2}日(?:\s*\d{1,2}:\d{2}(?::\d{2})?)?)(?:\s*[\])])?\s*/i;
const URL_PATTERN = /https?:\/\/[^\s<>"'`]+/gi;

interface TextProfile {
  norm: string;
  features: Set<string>;
  urls: Set<string>;
}

function isCjk(code: number): boolean {
  return (
    (code >= 0x3400 && code <= 0x4dbf) || (code >= 0x4e00 && code <= 0x9fff)
  );
}

function stripLeadingTimestamp(value: string): string {
  const stripped = value.replace(LEADING_TIMESTAMP, "");
  return stripped.length > 0 ? stripped : value;
}

function canonicalUrl(raw: string): string {
  const trimmed = raw.replace(/[.,;:!?)]}>'"]+$/g, "");
  try {
    const url = new URL(trimmed);
    return `${url.protocol}//${url.host.toLowerCase()}${url.pathname}${url.search}${url.hash}`;
  } catch {
    return trimmed.toLowerCase();
  }
}

function extractUrls(text: string): Set<string> {
  const urls = new Set<string>();
  for (const match of text.matchAll(URL_PATTERN))
    urls.add(canonicalUrl(match[0]));
  return urls;
}

function profileText(text: string): TextProfile {
  const sliced = text.slice(0, TEXT_CHARS);
  const source = stripLeadingTimestamp(sliced).toLowerCase();
  let norm = "";
  const features = new Set<string>();
  let word = "";
  let previousCjk = "";
  const flushWord = () => {
    if (word.length >= MIN_WORD_CHARS) features.add(`w:${word}`);
    word = "";
  };
  for (const char of source) {
    const code = char.codePointAt(0) ?? 0;
    if (isCjk(code)) {
      flushWord();
      norm += char;
      if (previousCjk) features.add(`c:${previousCjk}${char}`);
      previousCjk = char;
      continue;
    }
    previousCjk = "";
    if ((code >= 48 && code <= 57) || (code >= 97 && code <= 122)) {
      word += char;
      norm += char;
      continue;
    }
    flushWord();
  }
  flushWord();
  return { norm, features, urls: extractUrls(sliced) };
}

function jaccardAtLeast(left: Set<string>, right: Set<string>): boolean {
  if (left.size === 0 || right.size === 0) return false;
  const [small, large] =
    left.size <= right.size ? [left, right] : [right, left];
  let intersection = 0;
  for (const feature of small) if (large.has(feature)) intersection += 1;
  const union = left.size + right.size - intersection;
  // inter / union >= 0.60, compared in integers.
  return union > 0 && intersection * 5 >= union * 3;
}

function introducesUrl(candidate: Set<string>, kept: Set<string>): boolean {
  for (const url of candidate) if (!kept.has(url)) return true;
  return false;
}

function isNearDuplicate(candidate: TextProfile, kept: TextProfile): boolean {
  if (candidate.norm === kept.norm) return true;
  // A new http(s) URL must survive both the substring and Jaccard rules.
  if (introducesUrl(candidate.urls, kept.urls)) return false;
  const minLength = Math.min(candidate.norm.length, kept.norm.length);
  if (
    minLength >= MIN_SUBSTRING_CHARS &&
    (candidate.norm.includes(kept.norm) || kept.norm.includes(candidate.norm))
  ) {
    return true;
  }
  return jaccardAtLeast(candidate.features, kept.features);
}

function readText(item: unknown): string | undefined {
  if (item === null || typeof item !== "object" || !("text" in item)) return;
  const text = (item as { text?: unknown }).text;
  return typeof text === "string" ? text : undefined;
}

export function deduplicateRecallResults<T>(
  results: readonly T[] | null | undefined,
): T[] {
  if (!results || results.length === 0) return [];
  const scan = Math.min(results.length, RECALL_DEDUP_SCAN_LIMIT);
  const kept: T[] = [];
  const profiles: TextProfile[] = [];
  for (let index = 0; index < scan; index += 1) {
    const item = results[index] as T;
    const text = readText(item);
    if (text === undefined) {
      kept.push(item);
      continue;
    }
    const profile = profileText(text);
    const duplicate = profiles.some((prior) => isNearDuplicate(profile, prior));
    if (duplicate) continue;
    kept.push(item);
    profiles.push(profile);
  }
  for (let index = scan; index < results.length; index += 1) {
    kept.push(results[index] as T);
  }
  return kept;
}
