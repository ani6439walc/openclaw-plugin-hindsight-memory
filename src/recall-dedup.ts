// Deterministic fail-closed recall deduplication with P0 hard-guard protection.
// Rank order is preserved. Only the first scan window is compared; anything past
// it is appended unchanged so a later topK slice can still fill from the tail.
export const RECALL_DEDUP_SCAN_LIMIT = 64;
export const RECALL_DEDUP_TEXT_CHARS = 1_500;
const MIN_SUBSTRING_CHARS = 24;
const MIN_WORD_CHARS = 2;

export type HardGuardBlockReason =
  | "oversized_text"
  | "negation_or_auth_mismatch"
  | "url_or_path_mismatch"
  | "version_mismatch"
  | "date_or_time_mismatch"
  | "numeric_or_unit_mismatch"
  | "subject_or_entity_mismatch"
  | "additive_info"
  | "unverifiable_difference";

export type HardGuardReason =
  "exact_duplicate" | "safe_near_duplicate" | HardGuardBlockReason;

export interface HardGuardDecision {
  allowFold: boolean;
  /** True when a deterministic safety guard explicitly blocks folding (non-overridable by future semantic layers). */
  hardBlocked: boolean;
  reason: HardGuardReason;
  /** All blocking reasons detected, ordered by priority. Empty when allowFold is true. */
  reasons: readonly HardGuardBlockReason[];
}

export interface RecallDedupStats {
  totalInput: number;
  scanned: number;
  candidates: number;
  kept: number;
  folded: number;
  exactDuplicatesFolded: number;
  safeNearDuplicatesFolded: number;
  protected: number;
  protectedByReason: Partial<Record<HardGuardBlockReason, number>>;
}

export interface DeduplicateRecallResult<T> {
  results: T[];
  stats: RecallDedupStats;
}

interface GuardProfile {
  raw: string;
  coreNorm: string;
  looseNorm: string;
  features: Set<string>;
  polarity: string[];
  urls: Set<string>;
  linkTitles: string[];
  domains: Set<string>;
  paths: Set<string>;
  versions: string[];
  dateTimes: string[];
  numerics: string[];
  mentions: Set<string>;
  backticks: Set<string>;
  allWords: Set<string>;
  techIdents: Set<string>;
  capWords: Set<string>;
}

const FRAMING_PREFIXES =
  /^(?:(?:觀察到|經驗紀錄|經驗記錄|補充紀錄|補充記錄|補充說明|記憶紀錄|观察到|经验记录|补充记录|补充说明|记忆记录)(?:[ \t]*[:：][ \t]*|[ \t]*)|(?:noted that|observed that|recorded that|remembered that)(?:[ \t]*[:：][ \t]*|[ \t]+))+/i;

const EN_POLARITY_RE =
  /\b(?:not|no|never|none|nor|neither|nothing|nobody|nowhere|don't|doesn't|didn't|cannot|can't|won't|wouldn't|shouldn't|couldn't|mustn't|isn't|aren't|wasn't|weren't|haven't|hasn't|hadn't|needn't|shan't|mightn't|without|revokes?|revoked|revoking|revocation|forbids?|forbade|forbidden|forbidding|den(?:y|ies|ied|ying|ial)|disables?|disabled|disabling|disallows?|disallowed|disallowing|disapproves?|disapproved|disapproval|unlike|dislikes?|disliked|rejects?|rejected|rejecting|rejection|cancels?|canceled|cancelled|canceling|cancelling|cancellation|prohibits?|prohibited|prohibiting|prohibition|bans?|banned|banning|blocks?|blocked|blocking|refuses?|refused|refusing|refusal|opposes?|opposed|opposing|withdraws?|withdrew|withdrawn|withdrawing|rescinds?|rescinded|rescinding|unauthori[sz]ed?|unapproved|suspends?|suspended|terminates?|terminated|stops?|stopped|false|off|opt-out|optout|allows?|allowed|allowing|approves?|approved|approving|approval|authori[sz]es?|authori[sz]ed|authori[sz]ing|authori[sz]ation|grants?|granted|granting|enables?|enabled|enabling|permits?|permitted|permitting|permission|likes?|liked|loves?|loved|prefers?|preferred|accepts?|accepted|agrees?|agreed|yes|true|on|always|must|required|mandatory|opt-in|optin)\b/gi;

const ZH_POLARITY_MULTI_RE =
  /禁止|取消|撤銷|撤销|拒絕|拒绝|停用|關閉|关闭|封鎖|封锁|解除|收回|廢止|废止|作廢|作废|駁回|驳回|反對|反对|否決|否决|終止|终止|暫停|暂停|刪除|删除|移除|討厭|讨厌|排斥|嫌棄|嫌弃|同意|喜歡|喜欢|允許|允许|授權|授权|核准|批准|啟用|启用|開啟|开启|開放|开放|接受|支持|贊成|赞成|可以|應該|应该|必須|必须|偏好|愛用|爱用/g;

const ZH_NEGATION_CHAR_RE = /[不沒没無无非勿別别未否禁免]/g;

const VERSION_SEMVER_RE = /\bv?\d+(?:\.\d+){1,3}(?:-[0-9a-z.-]+)?\b|\bv\d+\b/gi;
const PR_ISSUE_RE = /(?:(?:pr|issue)\s*)?#\d+\b/gi;
const HEX_SHA_RE =
  /\b(?=[0-9a-f]{7,40}\b)(?=.*\d)(?=.*[a-f])[0-9a-f]{7,40}\b/gi;

const ISO_DATE_TIME_RE =
  /\b\d{4}-\d{1,2}-\d{1,2}(?:[t ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:z|[+-]\d{2}:?\d{2})?)?\b/gi;
const SLASH_DATE_RE = /\b(?:\d{4}\/\d{1,2}\/\d{1,2}|\d{1,2}\/\d{1,2})\b/g;
const CJK_DATE_RE =
  /(?:\d{4}年)?\d{1,2}月(?:\d{1,2}[日號号])?|[一二三四五六七八九十兩两]{1,3}月(?:[一二三四五六七八九十廿卅]{1,3}[日號号])?/g;
const CLOCK_TIME_RE =
  /\b\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:am|pm))?\b|\b\d{1,2}\s*(?:am|pm)\b|(?:上午|下午|早上|晚上|中午|凌晨|傍晚)?(?:[0-9]{1,2}|[零一二三四五六七八九十兩两]{1,3})[點点](?:半|[0-9]{1,2}分?|[零一二三四五六七八九十]{1,3}分?)?/gi;
const WEEKDAY_RE =
  /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)\b|(?:週|周|星期|禮拜|礼拜)[一二三四五六日天末]/gi;
const EN_MONTH_RE =
  /\b(?:january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\b/gi;
const DURATION_RE =
  /\b\d+(?:\.\d+)?\s*(?:ms|secs?|seconds?|mins?|minutes?|hrs?|hours?|days?|wks?|weeks?|mos?|months?|yrs?|years?|s|m|h|d)\b|(?:[0-9]+|[一二三四五六七八九十百千萬兩两]+)\s*(?:毫秒|秒鐘|秒钟|秒|分鐘|分钟|分|小時|小时|天|日|週|周|星期|個月|个月|年)/gi;
const RELATIVE_TIME_RE =
  /\b(?:yesterday|today|tomorrow|tonight|now|currently|previously|recently|last\s+(?:night|week|month|year)|next\s+(?:week|month|year)|this\s+(?:morning|afternoon|evening|week|month|year)|ago|later|earlier)\b|前天|昨天|昨日|今天|今日|明天|明日|後天|后天|今晚|昨晚|明晚|上週|上周|這週|这周|本週|本周|下週|下周|上個月|上个月|這個月|这个月|下個月|下个月|去年|今年|明年|剛才|刚才|剛剛|刚刚|稍後|稍后|之前|之後|之后|以前|以後|以后/gi;

const COMPARISON_OP_RE =
  />=|<=|!==|!=|===|==|>|<|≥|≤|≠|超過|超过|低於|低于|大於|大于|小於|小于|至少|最多|以上|以下|不超過|不超过|不少於|不少于|\b(?:at\s+least|at\s+most|more\s+than|less\s+than|greater\s+than|fewer\s+than|over|under|above|below)\b/gi;
// Includes ASCII and Unicode sign/minus variants: + - ± −(U+2212) –(U+2013) —(U+2014) ﹣(U+FE63) －(U+FF0D) ＋(U+FF0B)
const NUMBER_UNIT_RE =
  /(?:(?:NT|US)\$|\$|€|£|¥|\b(?:USD|TWD|EUR|GBP|JPY)\s*)?[+\-±\u2212\u2013\u2014\ufe63\uff0d\uff0b]?\d+(?:,\d{3})*(?:\.\d+)?(?:\s*(?:%|％|KiB|MiB|GiB|TiB|KB|MB|GB|TB|B|ms|s|m|h|d|px|em|rem|kg|g|km|cm|mm|°[CF]|元|塊|块|倍|次|個|个|人|台|筆|笔))?/gi;
const CJK_NUMBER_RE =
  /百分之[零一二三四五六七八九十百千點点]+|[正負负]?[零一二三四五六七八九十百千萬億兩两]+(?:[點点][零一二三四五六七八九]+)?(?:%|％|元|塊|块|倍|次|個|个|人|台|筆|笔)?/g;

const BARE_DOMAIN_RE =
  /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|org|net|io|dev|ai|app|cloud|edu|gov|co|tw|jp|uk|de|fr|test|local|internal)\b/gi;
const UNIX_PATH_RE = /(?:^|[\s([{"'`])((?:~|\.{1,2})?\/[A-Za-z0-9._\-/@~+]+)/g;
const RELATIVE_PATH_RE = /\b[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\b/g;
const WINDOWS_PATH_RE = /\b[A-Za-z]:\\[^\s<>"'`]+/g;

const MENTION_RE = /(?:^|[\s([{"'`])(@[A-Za-z0-9_.-]+)/g;
const BACKTICK_RE = /`([^`\n]+)`/g;
const TECH_IDENT_RE =
  /\b(?:[A-Za-z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)+|[a-z]+[A-Z][A-Za-z0-9]*|[A-Z]{2,}[A-Za-z0-9]*)\b/g;
const CAPITALIZED_WORD_RE = /\b[A-Z][a-z]{1,}\b/g;
const ASCII_WORD_RE = /\b[a-z0-9][a-z0-9_-]*\b/gi;

function isCjk(code: number): boolean {
  return (
    (code >= 0x3400 && code <= 0x4dbf) || (code >= 0x4e00 && code <= 0x9fff)
  );
}

// Only normalizes CRLF/CR line endings to LF. Neither outer nor interior
// whitespace (including Unicode whitespace such as NBSP U+00A0) is trimmed or
// collapsed, so paths, quotes, and code spans with significant spaces stay intact.
function normalizeLineEndings(value: string): string {
  return value.replace(/\r\n?/g, "\n");
}

function canonicalUrl(raw: string): string {
  try {
    const url = new URL(raw);
    let canonical = `${url.protocol}//${url.host.toLowerCase()}${url.pathname}${url.search}${url.hash}`;
    // WHATWG serialization drops a trailing empty "?". Keep it when the
    // caller already decided it belongs to the URL.
    if (raw.endsWith("?") && !canonical.endsWith("?")) canonical += "?";
    return canonical;
  } catch {
    return raw.toLowerCase();
  }
}

function isAsciiSpace(char: string): boolean {
  return char === " " || char === "\t" || char === "\n" || char === "\r";
}

// A quoted or parenthesized CommonMark title. Returns the index after it and
// the raw title text.
function readLinkTitle(
  text: string,
  start: number,
): { end: number; title: string } | undefined {
  const opener = text[start];
  if (opener !== '"' && opener !== "'" && opener !== "(") return;
  const closer = opener === "(" ? ")" : opener;
  for (let index = start + 1; index < text.length; index += 1) {
    const char = text[index];
    if (char === "\\") {
      index += 1;
      continue;
    }
    if (char === closer) {
      return { end: index + 1, title: text.slice(start + 1, index) };
    }
  }
  return;
}

// After a destination, optional whitespace + title + `)` closes the inline
// link. Undefined means the link does not close, so the caller must not skip
// past a later real URL.
function inlineLinkEnd(
  text: string,
  from: number,
): { end: number; title?: string } | undefined {
  let index = from;
  while (isAsciiSpace(text[index] ?? "")) index += 1;
  if (text[index] === ")") return { end: index + 1 };
  const parsedTitle = readLinkTitle(text, index);
  if (!parsedTitle) return;
  let cursor = parsedTitle.end;
  while (isAsciiSpace(text[cursor] ?? "")) cursor += 1;
  if (text[cursor] !== ")") return;
  return { end: cursor + 1, title: parsedTitle.title };
}

// A `](url)` destination ends at ASCII whitespace or the matching `)`.
// `](<url>)` and `<url>` end at `>`. Punctuation inside that span is kept.
// Bare prose URLs also preserve trailing punctuation (such as `.` or `?`) so
// ambiguous destination boundaries (e.g. `/snapshot` vs `/snapshot.`) are
// never silently folded.
function urlSpan(
  text: string,
  start: number,
): { raw: string; end: number; title?: string } {
  if (text[start - 1] === "<") {
    const close = text.indexOf(">", start);
    if (close > start) {
      const raw = text.slice(start, close);
      const inline = text.slice(Math.max(0, start - 3), start) === "](<";
      const closed = inline ? inlineLinkEnd(text, close + 1) : undefined;
      return {
        raw,
        end: closed ? closed.end : close + 1,
        title: closed?.title,
      };
    }
  }
  if (text.slice(Math.max(0, start - 2), start) === "](") {
    let balance = 1;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index] ?? "";
      if (isAsciiSpace(char)) {
        const closed = inlineLinkEnd(text, index);
        return {
          raw: text.slice(start, index),
          end: closed ? closed.end : index,
          title: closed?.title,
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
  return { raw: token, end: start + token.length };
}

function extractUrlSpans(text: string): {
  urls: Set<string>;
  linkTitles: string[];
  withoutUrls: string;
} {
  const urls = new Set<string>();
  const linkTitles: string[] = [];
  const parts: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const found = /https?:\/\//i.exec(text.slice(cursor));
    if (!found) {
      parts.push(text.slice(cursor));
      break;
    }
    const start = cursor + found.index;
    const span = urlSpan(text, start);
    const hasAngleOpener =
      start > cursor && text[start - 1] === "<" && span.end > start;
    parts.push(text.slice(cursor, hasAngleOpener ? start - 1 : start));
    parts.push(" ");
    if (span.raw) urls.add(canonicalUrl(span.raw));
    if (span.title !== undefined) linkTitles.push(span.title);
    cursor = span.end > start ? span.end : start + 1;
  }
  return { urls, linkTitles, withoutUrls: parts.join("") };
}

function matchAllNormalized(
  text: string,
  regex: RegExp,
  transform: (match: RegExpExecArray) => string = (m) =>
    m[0].toLowerCase().replace(/\s+/g, " ").trim(),
): string[] {
  const out: string[] = [];
  const cloned = new RegExp(regex.source, regex.flags);
  let match: RegExpExecArray | null;
  while ((match = cloned.exec(text)) !== null) {
    if (match[0].length === 0) {
      cloned.lastIndex += 1;
      continue;
    }
    const value = transform(match);
    if (value) out.push(value);
  }
  return out;
}

function multisetEquals(
  left: readonly string[],
  right: readonly string[],
): boolean {
  if (left.length !== right.length) return false;
  if (left.length === 0) return true;
  const counts = new Map<string, number>();
  for (const item of left) counts.set(item, (counts.get(item) ?? 0) + 1);
  for (const item of right) {
    const next = (counts.get(item) ?? 0) - 1;
    if (next < 0) return false;
    if (next === 0) counts.delete(item);
    else counts.set(item, next);
  }
  return counts.size === 0;
}

function setEquals(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): boolean {
  if (left.size !== right.size) return false;
  for (const value of left) if (!right.has(value)) return false;
  return true;
}

function extractPolarityTokens(text: string): string[] {
  const normalizedQuotes = text.replace(/[’‘]/g, "'");
  const en = matchAllNormalized(
    normalizedQuotes,
    EN_POLARITY_RE,
    (m) => `en:${m[0].toLowerCase()}`,
  );
  const zhMulti = matchAllNormalized(
    normalizedQuotes,
    ZH_POLARITY_MULTI_RE,
    (m) => `zhm:${m[0]}`,
  );
  const zhNeg = matchAllNormalized(
    normalizedQuotes,
    ZH_NEGATION_CHAR_RE,
    (m) => `zhn:${m[0]}`,
  );
  return [...en, ...zhMulti, ...zhNeg];
}

function extractUrlAndPathSignature(text: string): {
  urls: Set<string>;
  linkTitles: string[];
  domains: Set<string>;
  paths: Set<string>;
  withoutUrls: string;
} {
  const { urls, linkTitles, withoutUrls } = extractUrlSpans(text);
  const domains = new Set(matchAllNormalized(withoutUrls, BARE_DOMAIN_RE));
  const unixPaths = matchAllNormalized(withoutUrls, UNIX_PATH_RE, (m) =>
    (m[1] ?? "").replace(/[.,;:!?'"\]}>)]+$/, ""),
  ).filter((p) => p.length > 1 && !/^\d+\/\d+$/.test(p));
  const relativePaths = matchAllNormalized(withoutUrls, RELATIVE_PATH_RE, (m) =>
    m[0].replace(/[.,;:!?'"\]}>)]+$/, ""),
  ).filter(
    (p) =>
      !/^\d+(?:\/\d+)+$/.test(p) &&
      (/[._-]/.test(p) || p.split("/").length >= 3),
  );
  const winPaths = matchAllNormalized(withoutUrls, WINDOWS_PATH_RE, (m) =>
    m[0].replace(/[.,;:!?'"\]}>)]+$/, "").toLowerCase(),
  );
  return {
    urls,
    linkTitles,
    domains,
    paths: new Set([...unixPaths, ...relativePaths, ...winPaths]),
    withoutUrls,
  };
}

function extractVersionTokens(textWithoutUrls: string): string[] {
  const semver = matchAllNormalized(textWithoutUrls, VERSION_SEMVER_RE);
  const prIssue = matchAllNormalized(textWithoutUrls, PR_ISSUE_RE, (m) =>
    m[0].toLowerCase().replace(/\s+/g, ""),
  );
  const sha = matchAllNormalized(textWithoutUrls, HEX_SHA_RE);
  return [...semver, ...prIssue, ...sha];
}

function extractDateTimeTokens(textWithoutUrls: string): string[] {
  return [
    ...matchAllNormalized(textWithoutUrls, ISO_DATE_TIME_RE),
    ...matchAllNormalized(textWithoutUrls, SLASH_DATE_RE),
    ...matchAllNormalized(textWithoutUrls, CJK_DATE_RE),
    ...matchAllNormalized(textWithoutUrls, CLOCK_TIME_RE),
    ...matchAllNormalized(textWithoutUrls, WEEKDAY_RE),
    ...matchAllNormalized(textWithoutUrls, EN_MONTH_RE),
    ...matchAllNormalized(textWithoutUrls, DURATION_RE, (m) =>
      m[0].toLowerCase().replace(/\s+/g, ""),
    ),
    ...matchAllNormalized(textWithoutUrls, RELATIVE_TIME_RE),
  ];
}

function extractNumericTokens(textWithoutUrls: string): string[] {
  const ops = matchAllNormalized(
    textWithoutUrls,
    COMPARISON_OP_RE,
    (m) => `op:${m[0].toLowerCase().replace(/\s+/g, " ")}`,
  );
  const nums = matchAllNormalized(textWithoutUrls, NUMBER_UNIT_RE, (m) => {
    const normalized = m[0]
      .replace(/,/g, "")
      .replace(/\s+/g, "")
      .replace(/[\u2212\u2013\u2014\ufe63\uff0d]/g, "-")
      .replace(/\uff0b/g, "+")
      .toLowerCase();
    return `num:${normalized}`;
  });
  const cjkNums = matchAllNormalized(
    textWithoutUrls,
    CJK_NUMBER_RE,
    (m) => `cjknum:${m[0]}`,
  );
  return [...ops, ...nums, ...cjkNums];
}

function hasSubjectOrEntityMismatch(
  left: GuardProfile,
  right: GuardProfile,
): boolean {
  if (!setEquals(left.mentions, right.mentions)) return true;
  if (!setEquals(left.backticks, right.backticks)) return true;
  for (const token of left.techIdents) {
    if (!right.allWords.has(token)) return true;
  }
  for (const token of right.techIdents) {
    if (!left.allWords.has(token)) return true;
  }
  for (const token of left.capWords) {
    if (!right.allWords.has(token)) return true;
  }
  for (const token of right.capWords) {
    if (!left.allWords.has(token)) return true;
  }
  return false;
}

// Rewrites only lossless Markdown link wrappers (`<url>` or `[label](url)`
// without a title when the label is empty or already contained in the URL).
// Any link with a title preserves its title verbatim so differing titles never
// fold together.
function rewriteMarkdownLinksLosslessly(text: string): string {
  const out: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const found = /https?:\/\//i.exec(text.slice(cursor));
    if (!found) {
      out.push(text.slice(cursor));
      break;
    }
    const urlStart = cursor + found.index;
    const span = urlSpan(text, urlStart);
    const canonical = span.raw ? canonicalUrl(span.raw) : "";
    const isAngle = text[urlStart - 1] === "<";
    const isInlineAngle =
      isAngle && text.slice(Math.max(0, urlStart - 3), urlStart) === "](<";
    const isInline =
      isInlineAngle || text.slice(Math.max(0, urlStart - 2), urlStart) === "](";

    if (isInline) {
      const closeBracket = isInlineAngle ? urlStart - 3 : urlStart - 2;
      const openBracket = text.lastIndexOf("[", closeBracket);
      if (openBracket >= cursor) {
        const label = text.slice(openBracket + 1, closeBracket);
        const cleanLabel = label.trim().toLowerCase();
        out.push(text.slice(cursor, openBracket));
        if (
          span.title === undefined &&
          (!cleanLabel || canonical.toLowerCase().includes(cleanLabel))
        ) {
          out.push(canonical);
        } else if (span.title !== undefined) {
          out.push(`${label} ${canonical} "${span.title}"`);
        } else {
          out.push(`${label} ${canonical}`);
        }
        cursor = span.end > urlStart ? span.end : urlStart + 1;
        continue;
      }
    }

    if (isAngle && text[span.end - 1] === ">") {
      out.push(text.slice(cursor, urlStart - 1));
      out.push(canonical);
      cursor = span.end;
      continue;
    }

    out.push(text.slice(cursor, urlStart));
    out.push(canonical);
    cursor = span.end > urlStart ? span.end : urlStart + 1;
  }
  return out.join("");
}

// Strip a single trailing sentence-ending punctuation mark ONLY when it is
// demonstrably sentence prose punctuation and NOT adjacent to a URL, file path,
// number, or closing punctuation.
function stripSafeTrailingSentencePunctuation(value: string): string {
  if (value.length < 2) return value;
  const last = value[value.length - 1] ?? "";
  if (last !== "." && last !== "。" && last !== "!" && last !== "！") {
    return value;
  }
  const before = value.slice(0, -1);
  const lastToken = /\S+$/.exec(before)?.[0] ?? "";
  if (
    !lastToken ||
    /https?:\/\//i.test(lastToken) ||
    /[\/\\]/.test(lastToken) ||
    /\d$/.test(lastToken)
  ) {
    return value;
  }
  const prevChar = before[before.length - 1] ?? "";
  const prevCode = prevChar.codePointAt(0) ?? 0;
  const isWordChar =
    isCjk(prevCode) ||
    (prevCode >= 65 && prevCode <= 90) ||
    (prevCode >= 97 && prevCode <= 122);
  return isWordChar ? before : value;
}

// Narrow allowlist of demonstrably lossless transformations for safe
// near-duplicate comparison. Preserves ALL leading/trailing/interior whitespace
// (including Unicode NBSP U+00A0), internal punctuation (commas, colons,
// semicolons, quotes, signs, slashes), and Markdown link titles verbatim.
function normalizeCoreForSafeFold(text: string): string {
  const normalizedLines = normalizeLineEndings(text);
  const withoutLinkWrappers = rewriteMarkdownLinksLosslessly(normalizedLines);
  const unframed = withoutLinkWrappers
    .replace(/^(?:[-*•][ \t]+|>[ \t]+|#{1,6}[ \t]+)/, "")
    .replace(FRAMING_PREFIXES, "");
  const withoutTrailingPunct = stripSafeTrailingSentencePunctuation(unframed);
  return withoutTrailingPunct.toLowerCase();
}

function buildFeatures(text: string): {
  looseNorm: string;
  features: Set<string>;
} {
  const source = text.toLowerCase();
  let looseNorm = "";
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
      looseNorm += char;
      if (previousCjk) features.add(`c:${previousCjk}${char}`);
      previousCjk = char;
      continue;
    }
    previousCjk = "";
    if ((code >= 48 && code <= 57) || (code >= 97 && code <= 122)) {
      word += char;
      looseNorm += char;
      continue;
    }
    flushWord();
  }
  flushWord();
  return { looseNorm, features };
}

function buildGuardProfile(text: string): GuardProfile {
  const urlSig = extractUrlAndPathSignature(text);
  const { looseNorm, features } = buildFeatures(text);
  return {
    raw: text,
    coreNorm: normalizeCoreForSafeFold(text),
    looseNorm,
    features,
    polarity: extractPolarityTokens(text),
    urls: urlSig.urls,
    linkTitles: urlSig.linkTitles,
    domains: urlSig.domains,
    paths: urlSig.paths,
    versions: extractVersionTokens(urlSig.withoutUrls),
    dateTimes: extractDateTimeTokens(urlSig.withoutUrls),
    numerics: extractNumericTokens(urlSig.withoutUrls),
    mentions: new Set(
      matchAllNormalized(urlSig.withoutUrls, MENTION_RE, (m) =>
        (m[1] ?? "").toLowerCase(),
      ),
    ),
    backticks: new Set(
      matchAllNormalized(urlSig.withoutUrls, BACKTICK_RE, (m) =>
        (m[1] ?? "").trim(),
      ),
    ),
    allWords: new Set(matchAllNormalized(text, ASCII_WORD_RE)),
    techIdents: new Set(matchAllNormalized(urlSig.withoutUrls, TECH_IDENT_RE)),
    capWords: new Set(
      matchAllNormalized(urlSig.withoutUrls, CAPITALIZED_WORD_RE),
    ),
  };
}

function isStrictTokenSubset(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): boolean {
  if (left.size === 0 || right.size === 0 || left.size === right.size) {
    return false;
  }
  const [small, large] = left.size < right.size ? [left, right] : [right, left];
  for (const token of small) if (!large.has(token)) return false;
  return true;
}

function evaluateHardGuardProfiles(
  left: GuardProfile,
  right: GuardProfile,
): HardGuardDecision {
  if (left.raw === right.raw) {
    return {
      allowFold: true,
      hardBlocked: false,
      reason: "exact_duplicate",
      reasons: [],
    };
  }

  const reasons: HardGuardBlockReason[] = [];

  if (!multisetEquals(left.polarity, right.polarity)) {
    reasons.push("negation_or_auth_mismatch");
  }

  if (
    !setEquals(left.urls, right.urls) ||
    !multisetEquals(left.linkTitles, right.linkTitles) ||
    !setEquals(left.domains, right.domains) ||
    !setEquals(left.paths, right.paths)
  ) {
    reasons.push("url_or_path_mismatch");
  }

  if (!multisetEquals(left.versions, right.versions)) {
    reasons.push("version_mismatch");
  }

  if (!multisetEquals(left.dateTimes, right.dateTimes)) {
    reasons.push("date_or_time_mismatch");
  }

  if (!multisetEquals(left.numerics, right.numerics)) {
    reasons.push("numeric_or_unit_mismatch");
  }

  if (hasSubjectOrEntityMismatch(left, right)) {
    reasons.push("subject_or_entity_mismatch");
  }

  if (reasons.length > 0) {
    return {
      allowFold: false,
      hardBlocked: true,
      reason: reasons[0] as HardGuardBlockReason,
      reasons,
    };
  }

  if (left.coreNorm.length > 0 && left.coreNorm === right.coreNorm) {
    return {
      allowFold: true,
      hardBlocked: false,
      reason: "safe_near_duplicate",
      reasons: [],
    };
  }

  if (
    left.coreNorm.length > 0 &&
    right.coreNorm.length > 0 &&
    (left.coreNorm.includes(right.coreNorm) ||
      right.coreNorm.includes(left.coreNorm))
  ) {
    return {
      allowFold: false,
      hardBlocked: true,
      reason: "additive_info",
      reasons: ["additive_info"],
    };
  }

  if (isStrictTokenSubset(left.features, right.features)) {
    return {
      allowFold: false,
      hardBlocked: true,
      reason: "additive_info",
      reasons: ["additive_info"],
    };
  }

  return {
    allowFold: false,
    hardBlocked: false,
    reason: "unverifiable_difference",
    reasons: ["unverifiable_difference"],
  };
}

/**
 * Deterministic P0 hard-guard for near-duplicate recall folding.
 *
 * Enforces the size cap before profiling. Compares raw memory texts before
 * allowing any fold. When `hardBlocked` is true, a future semantic layer (P1a)
 * MUST NOT override the block. When two non-identical texts cannot be reliably
 * proven equivalent, this fails closed and keeps both.
 */
export function evaluateHardGuard(a: string, b: string): HardGuardDecision {
  if (
    a.length > RECALL_DEDUP_TEXT_CHARS ||
    b.length > RECALL_DEDUP_TEXT_CHARS
  ) {
    return {
      allowFold: false,
      hardBlocked: true,
      reason: "oversized_text",
      reasons: ["oversized_text"],
    };
  }

  if (a === b) {
    return {
      allowFold: true,
      hardBlocked: false,
      reason: "exact_duplicate",
      reasons: [],
    };
  }

  return evaluateHardGuardProfiles(buildGuardProfile(a), buildGuardProfile(b));
}

export function canSafelyFoldNearDuplicate(a: string, b: string): boolean {
  return evaluateHardGuard(a, b).allowFold;
}

const MIN_SEMANTIC_SUBSTRING_CHARS = 8;

/**
 * Lexical candidate selector for P1a semantic near-duplicate judgment.
 * Uses Jaccard similarity (>= 0.25 over ASCII words and CJK bigrams) or
 * normalized substring containment ONLY to pick candidate pairs.
 * Callers MUST still enforce `evaluateHardGuard` first (non-overridable P0).
 */
export function isSemanticNearDuplicateCandidate(
  a: string,
  b: string,
): boolean {
  if (
    a.length > RECALL_DEDUP_TEXT_CHARS ||
    b.length > RECALL_DEDUP_TEXT_CHARS
  ) {
    return false;
  }
  const left = buildFeatures(a);
  const right = buildFeatures(b);
  if (left.looseNorm.length === 0 || right.looseNorm.length === 0) {
    return false;
  }
  if (left.looseNorm === right.looseNorm) return true;
  const minLength = Math.min(left.looseNorm.length, right.looseNorm.length);
  if (
    minLength >= MIN_SEMANTIC_SUBSTRING_CHARS &&
    (left.looseNorm.includes(right.looseNorm) ||
      right.looseNorm.includes(left.looseNorm))
  ) {
    return true;
  }
  if (left.features.size === 0 || right.features.size === 0) return false;
  const [small, large] =
    left.features.size <= right.features.size
      ? [left.features, right.features]
      : [right.features, left.features];
  let intersection = 0;
  for (const feature of small) if (large.has(feature)) intersection += 1;
  const union = left.features.size + right.features.size - intersection;
  // inter / union >= 0.25, compared in integers.
  return union > 0 && intersection * 4 >= union;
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

function isNearDuplicateCandidate(
  candidate: GuardProfile,
  kept: GuardProfile,
): boolean {
  if (candidate.raw === kept.raw) {
    return true;
  }
  if (candidate.coreNorm.length > 0 && candidate.coreNorm === kept.coreNorm) {
    return true;
  }
  if (candidate.looseNorm === kept.looseNorm) return true;
  const minLength = Math.min(candidate.looseNorm.length, kept.looseNorm.length);
  if (
    minLength >= MIN_SUBSTRING_CHARS &&
    (candidate.looseNorm.includes(kept.looseNorm) ||
      kept.looseNorm.includes(candidate.looseNorm))
  ) {
    return true;
  }
  // Short-string substring candidates (e.g. "同意部署" vs "不同意部署").
  if (
    minLength >= 2 &&
    (candidate.looseNorm.includes(kept.looseNorm) ||
      kept.looseNorm.includes(candidate.looseNorm))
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

export function deduplicateRecallResultsWithStats<T>(
  results: readonly T[] | null | undefined,
): DeduplicateRecallResult<T> {
  if (!results || results.length === 0) {
    return {
      results: [],
      stats: {
        totalInput: 0,
        scanned: 0,
        candidates: 0,
        kept: 0,
        folded: 0,
        exactDuplicatesFolded: 0,
        safeNearDuplicatesFolded: 0,
        protected: 0,
        protectedByReason: {},
      },
    };
  }

  const scan = Math.min(results.length, RECALL_DEDUP_SCAN_LIMIT);
  const kept: T[] = [];
  const profiles: GuardProfile[] = [];
  const protectedByReason: Partial<Record<HardGuardBlockReason, number>> = {};
  let candidates = 0;
  let folded = 0;
  let exactDuplicatesFolded = 0;
  let safeNearDuplicatesFolded = 0;
  let protectedCount = 0;

  for (let index = 0; index < scan; index += 1) {
    const item = results[index] as T;
    const text = readText(item);
    if (text === undefined) {
      kept.push(item);
      continue;
    }

    // Check size cap BEFORE profiling so oversized texts are always kept
    // without spending work scanning unbounded strings.
    if (text.length > RECALL_DEDUP_TEXT_CHARS) {
      kept.push(item);
      continue;
    }

    const profile = buildGuardProfile(text);
    let foldDecision: HardGuardDecision | undefined;
    let firstBlockReason: HardGuardBlockReason | undefined;

    for (const prior of profiles) {
      if (!isNearDuplicateCandidate(profile, prior)) continue;
      const decision = evaluateHardGuardProfiles(profile, prior);
      if (decision.allowFold) {
        foldDecision = decision;
        break;
      }
      if (firstBlockReason === undefined) {
        firstBlockReason = decision.reason as HardGuardBlockReason;
      }
    }

    if (foldDecision) {
      candidates += 1;
      folded += 1;
      if (foldDecision.reason === "exact_duplicate") {
        exactDuplicatesFolded += 1;
      } else {
        safeNearDuplicatesFolded += 1;
      }
      continue;
    }

    if (firstBlockReason !== undefined) {
      candidates += 1;
      protectedCount += 1;
      protectedByReason[firstBlockReason] =
        (protectedByReason[firstBlockReason] ?? 0) + 1;
    }

    kept.push(item);
    profiles.push(profile);
  }

  for (let index = scan; index < results.length; index += 1) {
    kept.push(results[index] as T);
  }

  return {
    results: kept,
    stats: {
      totalInput: results.length,
      scanned: scan,
      candidates,
      kept: kept.length,
      folded,
      exactDuplicatesFolded,
      safeNearDuplicatesFolded,
      protected: protectedCount,
      protectedByReason,
    },
  };
}

export function deduplicateRecallResults<T>(
  results: readonly T[] | null | undefined,
): T[] {
  return deduplicateRecallResultsWithStats(results).results;
}
