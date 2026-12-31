import { describe, expect, it } from "vitest";
import {
  RECALL_DEDUP_SCAN_LIMIT,
  RECALL_DEDUP_TEXT_CHARS,
  canSafelyFoldNearDuplicate,
  deduplicateRecallResults,
  deduplicateRecallResultsWithStats,
  evaluateHardGuard,
  type HardGuardBlockReason,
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

function expectProtectedInBothOrders(
  a: string,
  b: string,
  expectedReason: HardGuardBlockReason,
  options: { expectHardBlocked?: boolean } = {},
) {
  const expectHardBlocked = options.expectHardBlocked ?? true;

  const guardAB = evaluateHardGuard(a, b);
  const guardBA = evaluateHardGuard(b, a);
  expect(guardAB.allowFold).toBe(false);
  expect(guardBA.allowFold).toBe(false);
  expect(guardAB.hardBlocked).toBe(expectHardBlocked);
  expect(guardBA.hardBlocked).toBe(expectHardBlocked);
  expect(guardAB.reason).toBe(expectedReason);
  expect(guardBA.reason).toBe(expectedReason);
  expect(guardAB.reasons).toContain(expectedReason);
  expect(guardBA.reasons).toContain(expectedReason);
  expect(canSafelyFoldNearDuplicate(a, b)).toBe(false);
  expect(canSafelyFoldNearDuplicate(b, a)).toBe(false);

  const forward = deduplicateRecallResultsWithStats([
    { id: "A", text: a },
    { id: "B", text: b },
  ]);
  expect(forward.results.map((item) => item.id)).toEqual(["A", "B"]);
  expect(forward.stats.folded).toBe(0);

  const reverse = deduplicateRecallResultsWithStats([
    { id: "B", text: b },
    { id: "A", text: a },
  ]);
  expect(reverse.results.map((item) => item.id)).toEqual(["B", "A"]);
  expect(reverse.stats.folded).toBe(0);
}

describe("evaluateHardGuard", () => {
  it("allows exact duplicates only on strict raw equality (a === b)", () => {
    const exact = evaluateHardGuard("same memory", "same memory");
    expect(exact).toEqual({
      allowFold: true,
      hardBlocked: false,
      reason: "exact_duplicate",
      reasons: [],
    });

    const crlf = evaluateHardGuard(
      "line one\r\nline two",
      "line one\nline two",
    );
    expect(crlf).toEqual({
      allowFold: true,
      hardBlocked: false,
      reason: "safe_near_duplicate",
      reasons: [],
    });
  });

  it("allows safe near-duplicates with trivial case, trailing sentence punctuation, or framing prefix differences", () => {
    const punct = evaluateHardGuard("Hello world", "hello world.");
    expect(punct).toEqual({
      allowFold: true,
      hardBlocked: false,
      reason: "safe_near_duplicate",
      reasons: [],
    });

    const framedZh = evaluateHardGuard(TRADITIONAL, `觀察到${TRADITIONAL}`);
    expect(framedZh).toEqual({
      allowFold: true,
      hardBlocked: false,
      reason: "safe_near_duplicate",
      reasons: [],
    });

    const framedEn = evaluateHardGuard(ENGLISH, `noted that ${ENGLISH}`);
    expect(framedEn).toEqual({
      allowFold: true,
      hardBlocked: false,
      reason: "safe_near_duplicate",
      reasons: [],
    });
  });

  it("fails closed with unverifiable_difference when non-identical texts cannot be proven safe", () => {
    expectProtectedInBothOrders(
      "小明負責部署正式環境的閘道器服務",
      "小華負責部署正式環境的閘道器服務",
      "unverifiable_difference",
      { expectHardBlocked: false },
    );
    expectProtectedInBothOrders(
      "the owner prefers dark roast coffee in the morning",
      "the owner prefers light roast coffee in the morning",
      "unverifiable_difference",
      { expectHardBlocked: false },
    );
  });

  it("blocks oversized text past the scan cap as hardBlocked before profiling (including identical oversized strings)", () => {
    const prefix = "m".repeat(RECALL_DEDUP_TEXT_CHARS);
    expectProtectedInBothOrders(
      `${prefix} tail-a`,
      `${prefix} tail-b`,
      "oversized_text",
    );
    expectProtectedInBothOrders(
      `${prefix} same-tail`,
      `${prefix} same-tail`,
      "oversized_text",
    );
  });
});

describe("Round 1 Gate regression tests (both orders)", () => {
  it("keeps interior whitespace differences in paths", () => {
    expectProtectedInBothOrders(
      "/data/team files/report",
      "/data/team  files/report",
      "unverifiable_difference",
      { expectHardBlocked: false },
    );
  });

  it("keeps Unicode minus (U+2212) sign differences", () => {
    expectProtectedInBothOrders(
      "Sensor offset is 5 degrees",
      "Sensor offset is −5 degrees",
      "numeric_or_unit_mismatch",
    );
  });

  it("keeps internal Chinese comma differences that alter negation scope", () => {
    expectProtectedInBothOrders(
      "不是所有節點都停用",
      "不是，所有節點都停用",
      "additive_info",
    );
  });

  it("keeps bare URLs whose trailing punctuation boundary is ambiguous", () => {
    expectProtectedInBothOrders(
      "https://example.test/snapshot",
      "https://example.test/snapshot.",
      "url_or_path_mismatch",
    );
  });

  it("keeps Markdown links with the same label and URL but different titles", () => {
    expectProtectedInBothOrders(
      '[label](https://example.test/guide "staging walkthrough with disposable fixtures only")',
      '[label](https://example.test/guide "production handbook for live customer records")',
      "url_or_path_mismatch",
    );
  });

  it("keeps trailing NBSP (U+00A0) and trailing ASCII space on paths in both orders", () => {
    expectProtectedInBothOrders(
      "/data/report",
      "/data/report\u00A0",
      "additive_info",
    );
    expectProtectedInBothOrders(
      "/data/report",
      "/data/report ",
      "additive_info",
    );
  });
});

describe("P0 hard-guard conflict protection (both orders)", () => {
  it("protects Chinese approval/negation flips including 同意部署 vs 不同意部署", () => {
    expectProtectedInBothOrders(
      "同意部署",
      "不同意部署",
      "negation_or_auth_mismatch",
    );
    expectProtectedInBothOrders(
      "主人同意部署 OpenClaw 新版本到正式環境 wei-framework 節點",
      "主人不同意部署 OpenClaw 新版本到正式環境 wei-framework 節點",
      "negation_or_auth_mismatch",
    );
    expectProtectedInBothOrders(
      "允许自动重启核心网关服务",
      "禁止自动重启核心网关服务",
      "negation_or_auth_mismatch",
    );
  });

  it("protects Chinese preference flips including 喜歡 vs 不喜歡", () => {
    expectProtectedInBothOrders("喜歡", "不喜歡", "negation_or_auth_mismatch");
    expectProtectedInBothOrders(
      "主人喜歡在週末早上喝手沖淺焙衣索比亞耶加雪菲黑咖啡",
      "主人不喜歡在週末早上喝手沖淺焙衣索比亞耶加雪菲黑咖啡",
      "negation_or_auth_mismatch",
    );
    expectProtectedInBothOrders(
      "用户喜欢深色主题界面",
      "用户不喜欢深色主题界面",
      "negation_or_auth_mismatch",
    );
  });

  it("protects authorization revocation in Chinese and English", () => {
    expectProtectedInBothOrders(
      "授權自動合併 PR",
      "撤銷授權自動合併 PR",
      "negation_or_auth_mismatch",
    );
    expectProtectedInBothOrders(
      "主人授權 Ani 代理可以自動合併 openclaw-plugin-hindsight-memory 的 PR",
      "主人撤銷授權 Ani 代理可以自動合併 openclaw-plugin-hindsight-memory 的 PR",
      "negation_or_auth_mismatch",
    );
    expectProtectedInBothOrders(
      "grant authorization for automatic deployment to wei-framework",
      "revoke authorization for automatic deployment to wei-framework",
      "negation_or_auth_mismatch",
    );
    expectProtectedInBothOrders(
      "The owner approved deploying OpenClaw gateway update to production",
      "The owner did not approve deploying OpenClaw gateway update to production",
      "negation_or_auth_mismatch",
    );
    expectProtectedInBothOrders(
      "Allow subagents to push directly to main branch",
      "Forbid subagents to push directly to main branch",
      "negation_or_auth_mismatch",
    );
  });

  it("protects numbers, percentages, signs, units, currency, and comparison operators", () => {
    expectProtectedInBothOrders("30%", "10%", "numeric_or_unit_mismatch");
    expectProtectedInBothOrders(
      "PVE cluster alert threshold is set to 30% disk usage warning on wei-framework",
      "PVE cluster alert threshold is set to 10% disk usage warning on wei-framework",
      "numeric_or_unit_mismatch",
    );
    expectProtectedInBothOrders(
      "系統磁碟告警門檻設定為 30% 使用率",
      "系統磁碟告警門檻設定為 10% 使用率",
      "numeric_or_unit_mismatch",
    );
    expectProtectedInBothOrders(
      "Temperature offset calibration for sensor room-a is +5 degrees",
      "Temperature offset calibration for sensor room-a is -5 degrees",
      "numeric_or_unit_mismatch",
    );
    expectProtectedInBothOrders(
      "Upload payload limit is 10MB per request on gateway",
      "Upload payload limit is 10GB per request on gateway",
      "numeric_or_unit_mismatch",
    );
    expectProtectedInBothOrders(
      "Retry threshold must be >= 3 attempts before alerting",
      "Retry threshold must be <= 3 attempts before alerting",
      "numeric_or_unit_mismatch",
    );
    expectProtectedInBothOrders(
      "Recall topK is configured to 3 items",
      "Recall topK is configured to 6 items",
      "numeric_or_unit_mismatch",
    );
    expectProtectedInBothOrders(
      "Monthly budget cap is $50 for API usage",
      "Monthly budget cap is €50 for API usage",
      "numeric_or_unit_mismatch",
    );
  });

  it("protects dates, timestamps, clock times, weekdays, durations, and relative time markers", () => {
    expectProtectedInBothOrders(
      "2026-12-30 主人安排進行 OpenClaw Gateway 升級維護作業",
      "2026-12-31 主人安排進行 OpenClaw Gateway 升級維護作業",
      "date_or_time_mismatch",
    );
    expectProtectedInBothOrders(
      `2026-12-30T10:00:00Z ${TRADITIONAL}`,
      TRADITIONAL,
      "date_or_time_mismatch",
    );
    expectProtectedInBothOrders(
      "Maintenance window starts at 15:00 on Wednesday",
      "Maintenance window starts at 16:00 on Wednesday",
      "date_or_time_mismatch",
    );
    expectProtectedInBothOrders(
      "週三下午三點執行資料庫備份作業",
      "週四下午三點執行資料庫備份作業",
      "date_or_time_mismatch",
    );
    expectProtectedInBothOrders(
      "昨天已經完成系統備份驗證",
      "今天已經完成系統備份驗證",
      "date_or_time_mismatch",
    );
    expectProtectedInBothOrders(
      "The release is scheduled for yesterday morning",
      "The release is scheduled for tomorrow morning",
      "date_or_time_mismatch",
    );
    expectProtectedInBothOrders(
      "Cache TTL is set to 15m in production",
      "Cache TTL is set to 30m in production",
      "date_or_time_mismatch",
    );
  });

  it("protects versions, semver, PR/issue numbers, and commit SHAs", () => {
    expectProtectedInBothOrders(
      "openclaw-plugin-hindsight-memory is pinned to v1.2.3 on wei-framework",
      "openclaw-plugin-hindsight-memory is pinned to v1.2.4 on wei-framework",
      "version_mismatch",
    );
    expectProtectedInBothOrders(
      "Recall dedup fix landed in PR #48 on main",
      "Recall dedup fix landed in PR #49 on main",
      "version_mismatch",
    );
    expectProtectedInBothOrders(
      "Production gateway runs commit 50c0dfc1 on wei-framework",
      "Production gateway runs commit 334d92d0 on wei-framework",
      "version_mismatch",
    );
  });

  it("protects URLs, domains, and file paths", () => {
    expectProtectedInBothOrders(
      `${ENGLISH} https://example.com/runbook-v2`,
      `${ENGLISH} https://example.com/runbookv2`,
      "url_or_path_mismatch",
    );
    expectProtectedInBothOrders(
      `${ENGLISH} https://example.com/docs#section-a`,
      `${ENGLISH} https://example.com/docs#section-b`,
      "url_or_path_mismatch",
    );
    expectProtectedInBothOrders(
      "Control UI is hosted on openclaw.home-infra.weii.cloud",
      "Control UI is hosted on staging.home-infra.weii.cloud",
      "url_or_path_mismatch",
    );
    expectProtectedInBothOrders(
      "Gateway config lives at /home/wei/.openclaw/openclaw.json",
      "Gateway config lives at /home/wei/.openclaw/staging.json",
      "url_or_path_mismatch",
    );
    expectProtectedInBothOrders(
      "Hard guard logic lives in src/recall-dedup.ts",
      "Hard guard logic lives in src/recall.ts",
      "url_or_path_mismatch",
    );
  });

  it("protects subjects, entities, @mentions, backtick identifiers, and technical names", () => {
    expectProtectedInBothOrders(
      "Alice owns the production deployment pipeline for the gateway service",
      "Bob owns the production deployment pipeline for the gateway service",
      "subject_or_entity_mismatch",
    );
    expectProtectedInBothOrders(
      "Assign PR review to @alice before merging",
      "Assign PR review to @bob before merging",
      "subject_or_entity_mismatch",
    );
    expectProtectedInBothOrders(
      "Run `pnpm test` before opening a PR",
      "Run `pnpm build` before opening a PR",
      "subject_or_entity_mismatch",
    );
    expectProtectedInBothOrders(
      "OpenClaw gateway runs on wei-framework host",
      "OpenClaw gateway runs on wei-nas host",
      "subject_or_entity_mismatch",
    );
  });

  it("protects additive information in both A->B and B->A orderings", () => {
    expectProtectedInBothOrders(
      "主人同意部署 OpenClaw 新版本到正式環境 wei-framework 節點",
      "主人同意部署 OpenClaw 新版本到正式環境 wei-framework 節點，附帶完整備份腳本與回滾步驟",
      "additive_info",
    );
    expectProtectedInBothOrders(
      ENGLISH,
      `${ENGLISH} during scheduled maintenance windows`,
      "additive_info",
    );
  });
});

describe("deduplicateRecallResults", () => {
  it("collapses exact duplicates and safe near-duplicates while keeping earliest rank", () => {
    const results = deduplicateRecallResults([
      { id: "first", text: "Hello world!" },
      { id: "second", text: "hello world" },
      { id: "third", text: "HELLO world." },
    ]);
    expect(results.map((item) => item.id)).toEqual(["first"]);
  });

  it("folds safe Chinese and English framing copies so a later distinct rule backfills topK", () => {
    const traditional = deduplicateRecallResults([
      { id: "world", text: TRADITIONAL, type: "world" },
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
        text: `observed that ${ENGLISH}.`,
        type: "experience",
      },
      { id: "rule", text: PVE, type: "observation" },
    ]);
    expect(english.map((item) => item.id)).toEqual(["world", "rule"]);
    expect(english.slice(0, 2).map((item) => item.id)).toEqual([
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
    const withUrl = {
      id: "with-url",
      text: `${ENGLISH} https://example.com/runbooks/stale-metrics-v2`,
    };
    const sameUrl = {
      id: "same-url",
      text: `noted that ${ENGLISH} https://example.com/runbooks/stale-metrics-v2`,
    };
    const otherUrl = {
      id: "other-url",
      text: `${ENGLISH} https://example.com/runbooks/other-procedure`,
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

  it("keeps oversized text when a distinct URL sits past the scan cap", () => {
    const prefix = "m".repeat(RECALL_DEDUP_TEXT_CHARS);
    const results = deduplicateRecallResults([
      { id: "one", text: `${prefix} https://example.com/one` },
      { id: "two", text: `${prefix} https://example.com/two` },
    ]);
    expect(results.map((item) => item.id)).toEqual(["one", "two"]);
    expect(results[0]?.text.length).toBeGreaterThan(RECALL_DEDUP_TEXT_CHARS);
  });

  it("folds lossless markdown URL wrappers and keeps distinct punctuation or balanced parentheses", () => {
    const angleWrapped = deduplicateRecallResults([
      { id: "bare", text: `${ENGLISH} https://example.com/a` },
      { id: "angle", text: `${ENGLISH} <https://example.com/a>` },
    ]);
    expect(angleWrapped.map((item) => item.id)).toEqual(["bare"]);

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

  it("preserves markdown link titles and keeps each adjacent link distinct", () => {
    for (const title of ['"Operations"', "'Operations'", "(Operations)"]) {
      const bare = `${ENGLISH} https://example.test/runbook`;
      const titled = `${ENGLISH} [Runbook](https://example.test/runbook ${title})`;
      expectProtectedInBothOrders(bare, titled, "url_or_path_mismatch");
    }

    const angledSameTitle = deduplicateRecallResults([
      {
        id: "plain",
        text: `${ENGLISH} [Runbook](https://example.test/runbook?q=1? "Ops")`,
      },
      {
        id: "angle",
        text: `${ENGLISH} [Runbook](<https://example.test/runbook?q=1?> "Ops")`,
      },
    ]);
    expect(angledSameTitle.map((item) => item.id)).toEqual(["plain"]);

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

  it("keeps a markdown link with a title distinct from a bare URL and still reads the next link", () => {
    expectProtectedInBothOrders(
      `${ENGLISH} https://example.test/runbook`,
      `${ENGLISH} [Runbook](https://example.test/runbook "See https://example.test/ops")`,
      "url_or_path_mismatch",
    );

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
    const blankAgain = { id: "blank-again", text: "" };
    const results = deduplicateRecallResults([
      missing,
      numeric,
      blank,
      blankAgain,
      null,
    ]);
    expect(results).toEqual([missing, numeric, blank, null]);
  });

  it("compares at most the first 64 results, appends the remainder unchanged, and never mutates input", () => {
    const scanned = Array.from(
      { length: RECALL_DEDUP_SCAN_LIMIT },
      (_, index) => ({
        id: `copy-${index}`,
        text: ENGLISH,
      }),
    );
    const tail = { id: "tail", text: ENGLISH };
    const rawInput = [...scanned, tail];
    const snapshot = rawInput.map((item) => ({ ...item }));
    const folded = deduplicateRecallResults(rawInput);
    expect(folded.map((item) => item.id)).toEqual(["copy-0", "tail"]);
    expect(folded.at(-1)).toBe(tail);
    expect(rawInput).toEqual(snapshot);

    const distinct = Array.from(
      { length: RECALL_DEDUP_SCAN_LIMIT + 1 },
      (_, index) => ({
        id: `item-${index}`,
        text: `zz${String(index).padStart(3, "0")}qq`,
      }),
    );
    const distinctSnapshot = distinct.map((item) => ({ ...item }));
    expect(deduplicateRecallResults(distinct)).toHaveLength(distinct.length);
    expect(distinct).toEqual(distinctSnapshot);
  });

  it("emits low-cardinality de-identified telemetry stats without raw memory text", () => {
    const { results, stats } = deduplicateRecallResultsWithStats([
      {
        id: "1",
        text: "主人同意部署 OpenClaw 新版本到正式環境 wei-framework 節點",
      },
      {
        id: "2",
        text: "主人同意部署 OpenClaw 新版本到正式環境 wei-framework 節點",
      },
      {
        id: "3",
        text: "觀察到主人同意部署 OpenClaw 新版本到正式環境 wei-framework 節點",
      },
      {
        id: "4",
        text: "主人不同意部署 OpenClaw 新版本到正式環境 wei-framework 節點",
      },
      { id: "5", text: "PVE cluster alert threshold is 30% disk usage" },
      { id: "6", text: "PVE cluster alert threshold is 10% disk usage" },
    ]);

    expect(results.map((item) => item.id)).toEqual(["1", "4", "5", "6"]);
    expect(stats).toEqual({
      totalInput: 6,
      scanned: 6,
      candidates: 4,
      kept: 4,
      folded: 2,
      exactDuplicatesFolded: 1,
      safeNearDuplicatesFolded: 1,
      protected: 2,
      protectedByReason: {
        negation_or_auth_mismatch: 1,
        numeric_or_unit_mismatch: 1,
      },
    });

    const serialized = JSON.stringify(stats);
    expect(serialized).not.toContain("OpenClaw");
    expect(serialized).not.toContain("wei-framework");
    expect(serialized).not.toContain("PVE");
  });
});
