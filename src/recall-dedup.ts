// Deterministic near-duplicate folding for recall results. Rank order is
// preserved. Only the first scan window is compared; anything past it is
// appended unchanged so a later topK slice can still fill from the tail.
export const RECALL_DEDUP_SCAN_LIMIT = 64;
export const RECALL_DEDUP_TEXT_CHARS = 1_500;
const MIN_SUBSTRING_CHARS = 24;
const MIN_WORD_CHARS = 2;

const LEADING_TIMESTAMP =
  /^(?:[[(]\s*)?(?:\d{4}-\d{2}-\d{2}(?:[t ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:z|[+-]\d{2}:?\d{2})?)?|\d{4}年\d{1,2}月\d{1,2}日(?:\s*\d{1,2}:\d{2}(?::\d{2})?)?)(?:\s*[\])])?\s*/i;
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

function trimUrlCandidate(raw: string): string {
  let end = raw.length;
  while (end > 0) {
    const last = raw[end - 1] ?? "";
    if (/[.,;:!?'"\]}>]/.test(last)) {
      end -= 1;
      continue;
    }
    if (last !== ")") break;
    let balance = 0;
    for (let index = 0; index < end; index += 1) {
      const char = raw[index];
      if (char === "(") balance += 1;
      else if (char === ")") balance -= 1;
    }
    if (balance >= 0) break;
    end -= 1;
  }
  return raw.slice(0, end);
}

function canonicalUrl(raw: string): string {
  try {
    const url = new URL(raw);
    let canonical = `${url.protocol}//${url.host.toLowerCase()}${url.pathname}${url.search}${url.hash}`;
    // WHATWG serialization drops a trailing empty "?". Keep it when the
    // caller already decided it belongs to the URL, as in a Markdown destination.
    if (raw.endsWith("?") && !canonical.endsWith("?")) canonical += "?";
    return canonical;
  } catch {
    return raw.toLowerCase();
  }
}

function isAsciiSpace(char: string): boolean {
  return char === " " || char === "\t" || char === "\n" || char === "\r";
}

// A quoted or parenthesized CommonMark title. Returns the index after it.
function readLinkTitle(text: string, start: number): number {
  const opener = text[start];
  if (opener !== '"' && opener !== "'" && opener !== "(") return -1;
  const closer = opener === "(" ? ")" : opener;
  for (let index = start + 1; index < text.length; index += 1) {
    const char = text[index];
    if (char === "\\") {
      index += 1;
      continue;
    }
    if (char === closer) return index + 1;
  }
  return -1;
}

// After a destination, optional whitespace + title + `)` closes the inline
// link. Undefined means the link does not close, so the caller must not skip
// past a later real URL.
function inlineLinkEnd(text: string, from: number): number | undefined {
  let index = from;
  while (isAsciiSpace(text[index] ?? "")) index += 1;
  if (text[index] === ")") return index + 1;
  const afterTitle = readLinkTitle(text, index);
  if (afterTitle < 0) return;
  let cursor = afterTitle;
  while (isAsciiSpace(text[cursor] ?? "")) cursor += 1;
  if (text[cursor] !== ")") return;
  return cursor + 1;
}

// A `](url)` destination ends at ASCII whitespace or the matching `)`.
// `](<url>)` and `<url>` end at `>`. Punctuation inside that span is kept.
// A closed inline link resumes after its final `)`, so a URL inside the title
// is skipped and `[a](url1 "title")/[b](url2)` still yields url2.
function urlSpan(text: string, start: number): { raw: string; end: number } {
  if (text[start - 1] === "<") {
    const close = text.indexOf(">", start);
    if (close > start) {
      const raw = text.slice(start, close);
      const inline = text.slice(Math.max(0, start - 3), start) === "](<";
      const end = inline
        ? (inlineLinkEnd(text, close + 1) ?? close + 1)
        : close + 1;
      return { raw, end };
    }
  }
  if (text.slice(Math.max(0, start - 2), start) === "](") {
    let balance = 1;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index] ?? "";
      if (isAsciiSpace(char)) {
        return {
          raw: text.slice(start, index),
          end: inlineLinkEnd(text, index) ?? index,
        };
      }
      if (char === "(") balance += 1;
      else if (char === ")") {
        balance -= 1;
        if (balance === 0) {
          return { raw: text.slice(start, index), end: index + 1 };
        }
      }
    }
    return { raw: text.slice(start), end: text.length };
  }
  const token = /^[^\s<>"'`]*/.exec(text.slice(start))?.[0] ?? "";
  return { raw: trimUrlCandidate(token), end: start + token.length };
}

function extractUrls(text: string): Set<string> {
  const urls = new Set<string>();
  let cursor = 0;
  while (cursor < text.length) {
    const found = /https?:\/\//i.exec(text.slice(cursor));
    if (!found) break;
    const start = cursor + found.index;
    const span = urlSpan(text, start);
    if (span.raw) urls.add(canonicalUrl(span.raw));
    cursor = span.end > start ? span.end : start + 1;
  }
  return urls;
}

function profileText(text: string): TextProfile {
  const sliced = text.slice(0, RECALL_DEDUP_TEXT_CHARS);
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

function hasUrlAbsentFromKept(
  urls: Set<string>,
  kept: readonly TextProfile[],
): boolean {
  if (urls.size === 0) return false;
  const seen = new Set<string>();
  for (const profile of kept) {
    for (const url of profile.urls) seen.add(url);
  }
  for (const url of urls) if (!seen.has(url)) return true;
  return false;
}

function isNearDuplicate(candidate: TextProfile, kept: TextProfile): boolean {
  if (candidate.norm === kept.norm) return true;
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
    // A URL past the scanned prefix, or any canonical URL not already kept,
    // must win before equality, substring, and Jaccard.
    if (
      text.length > RECALL_DEDUP_TEXT_CHARS ||
      hasUrlAbsentFromKept(profile.urls, profiles)
    ) {
      kept.push(item);
      profiles.push(profile);
      continue;
    }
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
