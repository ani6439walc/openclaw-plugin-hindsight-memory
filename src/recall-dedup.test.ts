import { describe, expect, it } from "vitest";
import {
  RECALL_DEDUP_SCAN_LIMIT,
  RECALL_DEDUP_TEXT_CHARS,
  deduplicateRecallResults,
} from "./recall-dedup.js";

const TRADITIONAL =
  "主人核准 OpenClaw 監控腳本在指標過期超過十五分鐘時必須明確回報警告不可以靜默顯示綠色這是同一事件的長期規則需要保留在記憶裡供後續召回使用";
const SIMPLIFIED =
  "主人批准监控脚本在指标过期超过十五分钟时必须明确回报警告不可以静默显示绿色这是同一事件的长期规则需要保留在记忆里供后续召回使用";
const ENGLISH =
  "the owner approved that openclaw monitoring scripts must report stale metrics explicitly whenever indicators are older than fifteen minutes and must never show a silent green status for this same event";
const PVE =
  "proxmox pve cluster quorum depends on corosync ring0 and fences a lost node after the token timeout on the dedicated cluster network";
const GATEWAY =
  "openclaw gateway on wei-framework binds localhost port 18789 for the control ui and the resident agent session";

describe("deduplicateRecallResults", () => {
  it("collapses exact duplicates and keeps the earliest rank", () => {
    const results = deduplicateRecallResults([
      { id: "first", text: "Hello, World!" },
      { id: "second", text: "hello world" },
      { id: "third", text: "  HELLO   world. " },
    ]);
    expect(results.map((item) => item.id)).toEqual(["first"]);
  });

  it("folds Chinese and English copies of one event so a later rule remains", () => {
    const traditional = deduplicateRecallResults([
      {
        id: "world",
        text: `2026-12-30T10:00:00Z ${TRADITIONAL}`,
        type: "world",
      },
      { id: "observation", text: `觀察到${TRADITIONAL}`, type: "observation" },
      { id: "experience", text: `經驗紀錄${TRADITIONAL}`, type: "experience" },
      { id: "rule", text: PVE, type: "observation" },
    ]);
    expect(traditional.map((item) => item.id)).toEqual(["world", "rule"]);

    const simplified = deduplicateRecallResults([
      { id: "world", text: SIMPLIFIED, type: "world" },
      { id: "observation", text: `补充记录${SIMPLIFIED}`, type: "observation" },
      { id: "experience", text: `经验记录${SIMPLIFIED}`, type: "experience" },
      { id: "rule", text: GATEWAY, type: "observation" },
    ]);
    expect(simplified.map((item) => item.id)).toEqual(["world", "rule"]);

    const english = deduplicateRecallResults([
      { id: "world", text: ENGLISH, type: "world" },
      { id: "observation", text: `noted that ${ENGLISH}`, type: "observation" },
      {
        id: "experience",
        text: `${ENGLISH} during operations`,
        type: "experience",
      },
      { id: "rule", text: PVE, type: "observation" },
    ]);
    expect(english.map((item) => item.id)).toEqual(["world", "rule"]);
    expect(english.slice(0, 3).map((item) => item.id)).toEqual([
      "world",
      "rule",
    ]);
  });

  it("keeps distinct memories, including separate PVE and OpenClaw topics", () => {
    const mixed =
      "OpenClaw 外掛在 wei-framework 上記得 topK 之前要折疊近重複的 world observation experience 記憶避免擠掉規則";
    const results = deduplicateRecallResults([
      { id: "pve", text: PVE },
      { id: "gateway", text: GATEWAY },
      { id: "mixed", text: mixed },
      { id: "mixed-copy", text: `補充說明 ${mixed}` },
    ]);
    expect(results.map((item) => item.id)).toEqual(["pve", "gateway", "mixed"]);
  });

  it("preserves a near-duplicate that adds a concrete URL missing from earlier items", () => {
    const summary = { id: "summary", text: ENGLISH };
    const sameUrl = {
      id: "same-url",
      text: `noted that ${ENGLISH} https://example.com/runbooks/stale-metrics-v2`,
    };
    const withUrl = {
      id: "with-url",
      text: `${ENGLISH} see https://example.com/runbooks/stale-metrics-v2`,
    };
    const otherUrl = {
      id: "other-url",
      text: `${ENGLISH} see https://example.com/runbooks/other-procedure`,
    };
    expect(
      deduplicateRecallResults([summary, withUrl]).map((item) => item.id),
    ).toEqual(["summary", "with-url"]);
    expect(
      deduplicateRecallResults([withUrl, sameUrl, otherUrl]).map(
        (item) => item.id,
      ),
    ).toEqual(["with-url", "other-url"]);
  });

  it("keeps a URL whose hyphen is erased by text normalization", () => {
    const results = deduplicateRecallResults([
      { id: "hyphen", text: `${ENGLISH} https://example.com/runbook-v2` },
      { id: "plain", text: `${ENGLISH} https://example.com/runbookv2` },
    ]);
    expect(results.map((item) => item.id)).toEqual(["hyphen", "plain"]);
  });

  it("keeps oversized text when a distinct URL sits past the scan cap", () => {
    const prefix = "m".repeat(RECALL_DEDUP_TEXT_CHARS);
    const results = deduplicateRecallResults([
      { id: "one", text: `${prefix} https://example.com/one` },
      { id: "two", text: `${prefix} https://example.com/two` },
    ]);
    expect(results.map((item) => item.id)).toEqual(["one", "two"]);
    expect(results[0]?.text.length).toBeGreaterThan(RECALL_DEDUP_TEXT_CHARS);
  });

  it("treats a markdown-wrapped URL as the bare URL and keeps balanced parentheses", () => {
    const wrapped = deduplicateRecallResults([
      { id: "bare", text: `${ENGLISH} https://example.com/a` },
      { id: "markdown", text: `${ENGLISH} [doc](https://example.com/a).` },
    ]);
    expect(wrapped.map((item) => item.id)).toEqual(["bare"]);

    const balanced = deduplicateRecallResults([
      {
        id: "open",
        text: `${ENGLISH} https://en.wikipedia.org/wiki/Foo_(bar`,
      },
      {
        id: "balanced",
        text: `${ENGLISH} https://en.wikipedia.org/wiki/Foo_(bar)`,
      },
    ]);
    expect(balanced.map((item) => item.id)).toEqual(["open", "balanced"]);
  });

  it("keeps punctuation inside a markdown destination and still folds a bare twin", () => {
    const query = deduplicateRecallResults([
      {
        id: "ready",
        text: `${ENGLISH} [a](https://example.com/search?q=ready)`,
      },
      {
        id: "ready-q",
        text: `${ENGLISH} [a](https://example.com/search?q=ready?)`,
      },
    ]);
    expect(query.map((item) => item.id)).toEqual(["ready", "ready-q"]);

    const folded = deduplicateRecallResults([
      { id: "bare", text: `${ENGLISH} https://example.com/runbook` },
      {
        id: "markdown",
        text: `${ENGLISH} [runbook](https://example.com/runbook)`,
      },
    ]);
    expect(folded.map((item) => item.id)).toEqual(["bare"]);

    const destination = deduplicateRecallResults([
      {
        id: "plain",
        text: `${ENGLISH} [wiki](https://en.wikipedia.org/wiki/Foo_(bar))`,
      },
      {
        id: "query",
        text: `${ENGLISH} [wiki](https://en.wikipedia.org/wiki/Foo_(bar)?)`,
      },
      {
        id: "dot",
        text: `${ENGLISH} [wiki](https://en.wikipedia.org/wiki/Foo_(bar).)`,
      },
    ]);
    expect(destination.map((item) => item.id)).toEqual([
      "plain",
      "query",
      "dot",
    ]);
  });

  it("drops an optional markdown title and keeps each adjacent link", () => {
    for (const title of ['"Operations"', "'Operations'", "(Operations)"]) {
      const titled = deduplicateRecallResults([
        { id: "bare", text: `${ENGLISH} https://example.test/runbook` },
        {
          id: "titled",
          text: `${ENGLISH} [Runbook](https://example.test/runbook ${title})`,
        },
      ]);
      expect(titled.map((item) => item.id)).toEqual(["bare"]);
    }

    const angled = deduplicateRecallResults([
      {
        id: "plain",
        text: `${ENGLISH} [Runbook](https://example.test/runbook?q=1?)`,
      },
      {
        id: "angle",
        text: `${ENGLISH} [Runbook](<https://example.test/runbook?q=1?> "Ops")`,
      },
    ]);
    expect(angled.map((item) => item.id)).toEqual(["plain"]);

    const adjacent = deduplicateRecallResults([
      {
        id: "hyphen",
        text: `${ENGLISH} [a](https://example.test/a)/[b](https://example.test/runbook-v2)`,
      },
      {
        id: "plain",
        text: `${ENGLISH} [a](https://example.test/a)/[b](https://example.test/runbookv2)`,
      },
    ]);
    expect(adjacent.map((item) => item.id)).toEqual(["hyphen", "plain"]);
  });

  it("ignores a URL inside a markdown title and still reads the next link", () => {
    const titled = deduplicateRecallResults([
      { id: "bare", text: `${ENGLISH} https://example.test/runbook` },
      {
        id: "title-url",
        text: `${ENGLISH} [Runbook](https://example.test/runbook "See https://example.test/ops")`,
      },
    ]);
    expect(titled.map((item) => item.id)).toEqual(["bare"]);

    const adjacent = deduplicateRecallResults([
      {
        id: "hyphen",
        text: `${ENGLISH} [a](https://example.test/a "See https://example.test/ops")/[b](https://example.test/runbook-v2)`,
      },
      {
        id: "plain",
        text: `${ENGLISH} [a](https://example.test/a "See https://example.test/ops")/[b](https://example.test/runbookv2)`,
      },
    ]);
    expect(adjacent.map((item) => item.id)).toEqual(["hyphen", "plain"]);
  });

  it("keeps an empty list, a single item, and items with missing or empty text", () => {
    expect(deduplicateRecallResults([])).toEqual([]);
    expect(deduplicateRecallResults(undefined)).toEqual([]);
    const only = { id: "only", text: "one memory" };
    expect(deduplicateRecallResults([only])).toEqual([only]);
    const missing = { id: "missing" };
    const numeric = { id: "numeric", text: 3 };
    const blank = { id: "blank", text: "" };
    const blankAgain = { id: "blank-again", text: "   " };
    const results = deduplicateRecallResults([
      missing,
      numeric,
      blank,
      blankAgain,
      null,
    ]);
    expect(results).toEqual([missing, numeric, blank, null]);
  });

  it("compares at most the first 64 results and appends the remainder unchanged", () => {
    const scanned = Array.from(
      { length: RECALL_DEDUP_SCAN_LIMIT },
      (_, index) => ({
        id: `copy-${index}`,
        text: ENGLISH,
      }),
    );
    const tail = { id: "tail", text: ENGLISH };
    const folded = deduplicateRecallResults([...scanned, tail]);
    expect(folded.map((item) => item.id)).toEqual(["copy-0", "tail"]);
    expect(folded.at(-1)).toBe(tail);

    const distinct = Array.from(
      { length: RECALL_DEDUP_SCAN_LIMIT + 1 },
      (_, index) => ({
        id: `item-${index}`,
        text: `zz${String(index).padStart(3, "0")}qq`,
      }),
    );
    const input = distinct.slice();
    expect(deduplicateRecallResults(distinct)).toHaveLength(distinct.length);
    expect(distinct).toEqual(input);
  });
});
