import { describe, expect, it, vi } from "vitest";
import type {
  DecisionOutcome,
  DecisionRuntimeV1,
} from "openclaw/plugin-sdk/decisions";
import {
  RECALL_DEDUP_TEXT_CHARS,
  deduplicateRecallResultsWithStats,
} from "./recall-dedup.js";
import {
  DEFAULT_SEMANTIC_DEDUP_CONFIG,
  computePercentile,
  deduplicateRecallResultsSemantic,
  evaluateSemanticNearDuplicatePair,
  resolveSemanticDedupConfig,
} from "./recall-semantic-dedup.js";

function choiceOutcome(
  choice: string,
  confidence: number,
  usage?: { inputTokens?: number; outputTokens?: number },
): DecisionOutcome {
  return {
    status: "ok",
    result: {
      model: "mock-decision",
      answers: {
        semantic_near_duplicate: {
          type: "choice",
          choice,
          probabilities: { [choice]: confidence },
          confidence,
        },
      },
      ...(usage ? { usage } : {}),
    },
    provenance: {
      providerId: "mock",
      rubricVersion: "1",
      runtimeGeneration: "test",
    },
  };
}

function makeMockDecisions(
  impl: DecisionRuntimeV1["evaluate"],
): DecisionRuntimeV1 {
  return { evaluate: vi.fn(impl) };
}

const ZH_PARAPHRASE_A = "主人每天早晨都會喝手沖黑咖啡來提神醒腦";
const ZH_PARAPHRASE_B = "使用者每天早晨都會喝手沖黑咖啡幫助提神";
const EN_PARAPHRASE_A =
  "the owner brews pour-over black coffee every morning for focus";
const EN_PARAPHRASE_B =
  "the user drinks black pour-over coffee each morning for focus";
const DISTINCT_MEMORY =
  "proxmox pve cluster quorum depends on corosync ring0 and fences a lost node after the token timeout";

describe("resolveSemanticDedupConfig", () => {
  it("returns safe shadow defaults when omitted or invalid", () => {
    expect(resolveSemanticDedupConfig(undefined)).toEqual(
      DEFAULT_SEMANTIC_DEDUP_CONFIG,
    );
    expect(
      resolveSemanticDedupConfig({
        enabled: true,
        mode: "invalid" as never,
        threshold: 2,
        maxPairs: 0,
        timeoutMs: 10,
        totalBudgetMs: 999999,
      }),
    ).toEqual({
      ...DEFAULT_SEMANTIC_DEDUP_CONFIG,
      enabled: true,
    });
  });

  it("computes nearest-rank percentiles cleanly", () => {
    expect(computePercentile([], 50)).toBeNull();
    expect(computePercentile([12], 50)).toBe(12);
    expect(computePercentile([12], 95)).toBe(12);
    expect(computePercentile([10, 20, 30, 40, 50], 50)).toBe(30);
    expect(computePercentile([10, 20, 30, 40, 50], 95)).toBe(50);
  });
});

describe("P0 > P1a non-overridable hierarchy", () => {
  const hardBlockedPairs: Array<{ label: string; a: string; b: string }> = [
    {
      label: "negation / auth mismatch (zh-TW)",
      a: "主人同意部署正式環境服務到遠端節點",
      b: "主人不同意部署正式環境服務到遠端節點",
    },
    {
      label: "negation / auth mismatch (EN)",
      a: "the owner allowed automatic deployments to production",
      b: "the owner revoked automatic deployments to production",
    },
    {
      label: "numeric / unit / sign mismatch",
      a: "the temperature threshold is +5°C and retry limit is 3 times",
      b: "the temperature threshold is −5°C and retry limit is 5 times",
    },
    {
      label: "date / time mismatch",
      a: "scheduled maintenance window starts on 2026-12-30 at 09:00",
      b: "scheduled maintenance window starts on 2026-12-31 at 10:00",
    },
    {
      label: "version / PR / SHA mismatch",
      a: "upgraded openclaw plugin to v2.1.0 in PR #49 commit 56b45b4",
      b: "upgraded openclaw plugin to v2.2.0 in PR #50 commit 9a1b2c3",
    },
    {
      label: "URL / path mismatch",
      a: "configuration lives at /etc/openclaw/prod.json and https://a.example.com/v1",
      b: "configuration lives at /etc/openclaw/staging.json and https://b.example.com/v1",
    },
    {
      label: "subject / entity mismatch",
      a: "reviewer @ani owns the deployment checklist for `gateway-core`",
      b: "reviewer @wei owns the deployment checklist for `gateway-edge`",
    },
    {
      label: "additive information",
      a: "the owner likes pour-over coffee in the morning",
      b: "the owner likes pour-over coffee in the morning with oat milk",
    },
    {
      label: "oversized text (> 1500 chars)",
      a: "a".repeat(RECALL_DEDUP_TEXT_CHARS + 1),
      b: "a".repeat(RECALL_DEDUP_TEXT_CHARS + 1),
    },
  ];

  it.each(hardBlockedPairs)(
    "NEVER overrides P0 hard-guard for $label in BOTH orderings even when Decision Runtime returns equivalent@1.0",
    async ({ a, b }) => {
      const decisions = makeMockDecisions(async () =>
        choiceOutcome("equivalent", 1.0),
      );
      const activeConfig = {
        ...DEFAULT_SEMANTIC_DEDUP_CONFIG,
        enabled: true,
        mode: "active" as const,
      };

      for (const [first, second] of [
        [a, b],
        [b, a],
      ] as const) {
        const pair = await evaluateSemanticNearDuplicatePair(first, second, {
          decisions,
          agentId: "main",
          threshold: 0.85,
          timeoutMs: 800,
        });
        expect(pair.status).toBe("p0_hard_blocked");
        expect(pair.allowFold).toBe(false);
        expect(pair.hardBlocked).toBe(true);

        const bulk = await deduplicateRecallResultsSemantic(
          [
            { id: "first", text: first },
            { id: "second", text: second },
          ],
          {
            config: activeConfig,
            decisions,
            agentId: "main",
          },
        );
        expect(bulk.results.map((r) => r.id)).toEqual(["first", "second"]);
        expect(bulk.telemetry.semanticEvaluated).toBe(0);
        expect(bulk.telemetry.semanticFolded).toBe(0);
      }
      expect(decisions.evaluate).not.toHaveBeenCalled();
    },
  );
});

describe("fail-closed paths", () => {
  const activeConfig = {
    ...DEFAULT_SEMANTIC_DEDUP_CONFIG,
    enabled: true,
    mode: "active" as const,
    threshold: 0.85,
    maxPairs: 4,
    timeoutMs: 120,
    totalBudgetMs: 1500,
  };
  const pairItems = [
    { id: "a", text: EN_PARAPHRASE_A },
    { id: "b", text: EN_PARAPHRASE_B },
  ];

  it("fails closed on per-pair timeout and increments timeout counter", async () => {
    const decisions = makeMockDecisions(
      (_batch, opts) =>
        new Promise((_resolve, reject) => {
          opts.signal.addEventListener("abort", () =>
            reject(opts.signal.reason),
          );
        }),
    );
    const out = await deduplicateRecallResultsSemantic(pairItems, {
      config: { ...activeConfig, timeoutMs: 50 },
      decisions,
      agentId: "main",
    });
    expect(out.results.map((r) => r.id)).toEqual(["a", "b"]);
    expect(out.telemetry.semanticFolded).toBe(0);
    expect(out.telemetry.failuresOrTimeouts.timeout).toBe(1);
  });

  it("fails closed on runtime unavailable (missing runtime, missing agentId, or unavailable outcome)", async () => {
    const missingRuntime = await deduplicateRecallResultsSemantic(pairItems, {
      config: activeConfig,
      decisions: undefined,
      agentId: "main",
    });
    expect(missingRuntime.results.map((r) => r.id)).toEqual(["a", "b"]);
    expect(missingRuntime.telemetry.failuresOrTimeouts.unavailable).toBe(1);

    const missingAgent = await deduplicateRecallResultsSemantic(pairItems, {
      config: activeConfig,
      decisions: makeMockDecisions(async () =>
        choiceOutcome("equivalent", 0.99),
      ),
      agentId: undefined,
    });
    expect(missingAgent.results.map((r) => r.id)).toEqual(["a", "b"]);
    expect(missingAgent.telemetry.failuresOrTimeouts.unavailable).toBe(1);

    const overloaded = await deduplicateRecallResultsSemantic(pairItems, {
      config: activeConfig,
      decisions: makeMockDecisions(async () => ({
        status: "unavailable",
        reason: "overloaded",
      })),
      agentId: "main",
    });
    expect(overloaded.results.map((r) => r.id)).toEqual(["a", "b"]);
    expect(overloaded.telemetry.failuresOrTimeouts.unavailable).toBe(1);

    const deadlineUnavailable = await deduplicateRecallResultsSemantic(
      pairItems,
      {
        config: activeConfig,
        decisions: makeMockDecisions(async () => ({
          status: "unavailable",
          reason: "deadline",
        })),
        agentId: "main",
      },
    );
    expect(deadlineUnavailable.results.map((r) => r.id)).toEqual(["a", "b"]);
    expect(deadlineUnavailable.telemetry.failuresOrTimeouts.timeout).toBe(1);
  });

  it("fails closed on low confidence (< threshold)", async () => {
    const decisions = makeMockDecisions(async () =>
      choiceOutcome("equivalent", 0.84),
    );
    const out = await deduplicateRecallResultsSemantic(pairItems, {
      config: activeConfig,
      decisions,
      agentId: "main",
    });
    expect(out.results.map((r) => r.id)).toEqual(["a", "b"]);
    expect(out.telemetry.semanticFolded).toBe(0);
    expect(out.telemetry.failuresOrTimeouts.low_confidence).toBe(1);
  });

  it("fails closed when maxPairs cap is exceeded", async () => {
    const decisions = makeMockDecisions(async () =>
      choiceOutcome("keep_both", 0.95),
    );
    const items = [
      {
        id: "1",
        text: "the owner brews pour-over black coffee every morning",
      },
      {
        id: "2",
        text: "the user drinks black pour-over coffee each morning",
      },
      {
        id: "3",
        text: "the owner enjoys fresh black pour-over coffee in mornings",
      },
    ];
    const out = await deduplicateRecallResultsSemantic(items, {
      config: { ...activeConfig, maxPairs: 1 },
      decisions,
      agentId: "main",
    });
    expect(out.results.map((r) => r.id)).toEqual(["1", "2", "3"]);
    expect(out.telemetry.semanticEvaluated).toBe(1);
    expect(out.telemetry.samplingDenominator.skippedByBudget).toBe(1);
    expect(out.telemetry.failuresOrTimeouts.budget_exceeded).toBe(1);
    expect(decisions.evaluate).toHaveBeenCalledTimes(1);
  });

  it("stops scanning immediately when totalBudgetMs expires mid-pass, treats total-budget-limited pair timeout as terminal, and vetoes late approvals", async () => {
    const items = [
      {
        id: "1",
        text: "the owner brews pour-over black coffee every morning",
      },
      {
        id: "2",
        text: "the user drinks black pour-over coffee each morning",
      },
      {
        id: "3",
        text: "the owner enjoys fresh black pour-over coffee in mornings",
      },
    ];

    // (a) Deterministic mid-pass budget expiry via controlled monotonic clock:
    // pair 1 advances clock past totalBudgetMs -> pair 2 is never scanned/evaluated.
    let clockA = 1000;
    const midExpiryDecisions = makeMockDecisions(async () => {
      clockA += 30;
      return choiceOutcome("keep_both", 0.95);
    });
    const midExpiry = await deduplicateRecallResultsSemantic(items, {
      config: { ...activeConfig, maxPairs: 4, timeoutMs: 200 },
      decisions: midExpiryDecisions,
      agentId: "main",
      totalBudgetMs: 25,
      now: () => clockA,
    });
    expect(midExpiry.results.map((r) => r.id)).toEqual(["1", "2", "3"]);
    expect(midExpiryDecisions.evaluate).toHaveBeenCalledTimes(1);
    expect(midExpiry.telemetry.failuresOrTimeouts.budget_exceeded).toBe(1);

    // (b) Total-budget-limited pair timer firing 1ms before monotonic deadline
    // MUST be terminal (no second judge call).
    let clockB = 2000;
    const earlyTimerDecisions = makeMockDecisions(async () => {
      // Simulate timer firing 1ms before deadlineMs while limitedByTotalBudget === true.
      clockB += 24;
      return { status: "unavailable", reason: "deadline" } as DecisionOutcome;
    });
    const terminalTimeout = await deduplicateRecallResultsSemantic(items, {
      config: { ...activeConfig, maxPairs: 4, timeoutMs: 200 },
      decisions: earlyTimerDecisions,
      agentId: "main",
      totalBudgetMs: 25,
      now: () => clockB,
    });
    expect(terminalTimeout.results.map((r) => r.id)).toEqual(["1", "2", "3"]);
    expect(earlyTimerDecisions.evaluate).toHaveBeenCalledTimes(1);
    expect(terminalTimeout.telemetry.failuresOrTimeouts.budget_exceeded).toBe(
      1,
    );
    expect(terminalTimeout.telemetry.failuresOrTimeouts.timeout).toBe(0);

    // (c) A late approval resolving AFTER the monotonic total deadline is vetoed.
    let clockC = 3000;
    const lateApproveDecisions = makeMockDecisions(async () => {
      clockC += 50;
      return choiceOutcome("equivalent", 0.99);
    });
    const lateVeto = await deduplicateRecallResultsSemantic(pairItems, {
      config: { ...activeConfig, timeoutMs: 200 },
      decisions: lateApproveDecisions,
      agentId: "main",
      totalBudgetMs: 20,
      now: () => clockC,
    });
    expect(lateVeto.results.map((r) => r.id)).toEqual(["a", "b"]);
    expect(lateVeto.telemetry.semanticFolded).toBe(0);
    expect(lateVeto.telemetry.failuresOrTimeouts.budget_exceeded).toBe(1);
  });

  it("fails closed when totalBudgetMs is exhausted", async () => {
    const decisions = makeMockDecisions(async () =>
      choiceOutcome("equivalent", 0.99),
    );
    const out = await deduplicateRecallResultsSemantic(pairItems, {
      config: activeConfig,
      decisions,
      agentId: "main",
      totalBudgetMs: 0,
    });
    expect(out.results.map((r) => r.id)).toEqual(["a", "b"]);
    expect(out.telemetry.semanticEvaluated).toBe(0);
    expect(out.telemetry.failuresOrTimeouts.budget_exceeded).toBe(1);
    expect(decisions.evaluate).not.toHaveBeenCalled();
  });

  it("fails closed on AbortSignal cancellation and authority failure", async () => {
    const controller = new AbortController();
    controller.abort(new DOMException("Cancelled", "AbortError"));
    const decisions = makeMockDecisions(async () =>
      choiceOutcome("equivalent", 0.99),
    );
    const preAborted = await deduplicateRecallResultsSemantic(pairItems, {
      config: activeConfig,
      decisions,
      agentId: "main",
      signal: controller.signal,
    });
    expect(preAborted.results.map((r) => r.id)).toEqual(["a", "b"]);
    expect(preAborted.telemetry.failuresOrTimeouts.aborted).toBe(1);
    expect(decisions.evaluate).not.toHaveBeenCalled();

    const authorityFailed = await deduplicateRecallResultsSemantic(pairItems, {
      config: activeConfig,
      decisions,
      agentId: "main",
      assertCurrent: () => {
        throw new Error("stale audience");
      },
    });
    expect(authorityFailed.results.map((r) => r.id)).toEqual(["a", "b"]);
    expect(authorityFailed.telemetry.failuresOrTimeouts.aborted).toBe(1);
  });

  it("fails closed on thrown error or malformed Decision answer", async () => {
    const throwing = await deduplicateRecallResultsSemantic(pairItems, {
      config: activeConfig,
      decisions: makeMockDecisions(async () => {
        throw new Error("unexpected provider crash");
      }),
      agentId: "main",
    });
    expect(throwing.results.map((r) => r.id)).toEqual(["a", "b"]);
    expect(throwing.telemetry.failuresOrTimeouts.error).toBe(1);

    const malformed = await deduplicateRecallResultsSemantic(pairItems, {
      config: activeConfig,
      decisions: makeMockDecisions(
        async () =>
          ({
            status: "ok",
            result: {
              model: "mock",
              answers: {
                semantic_near_duplicate: {
                  type: "choice",
                  choice: "unknown_choice",
                  probabilities: {},
                },
              },
            },
            provenance: {
              providerId: "mock",
              rubricVersion: "1",
              runtimeGeneration: "test",
            },
          }) as DecisionOutcome,
      ),
      agentId: "main",
    });
    expect(malformed.results.map((r) => r.id)).toEqual(["a", "b"]);
    expect(malformed.telemetry.failuresOrTimeouts.error).toBe(1);
  });
});

describe("shadow mode vs active mode", () => {
  it("shadow mode NEVER mutates recall results while emitting de-identified P2 telemetry", async () => {
    const input = Object.freeze([
      { id: "m1", text: ZH_PARAPHRASE_A },
      { id: "m2", text: ZH_PARAPHRASE_B },
      { id: "m3", text: DISTINCT_MEMORY },
    ]);
    const p0Baseline = deduplicateRecallResultsWithStats(input);
    const decisions = makeMockDecisions(async () =>
      choiceOutcome("equivalent", 0.94, { inputTokens: 120, outputTokens: 18 }),
    );

    const shadow = await deduplicateRecallResultsSemantic(input, {
      config: {
        ...DEFAULT_SEMANTIC_DEDUP_CONFIG,
        enabled: true,
        mode: "shadow",
      },
      decisions,
      agentId: "main",
    });

    // Exact byte-for-byte same returned memories as P0 baseline
    expect(shadow.results).toEqual(p0Baseline.results);
    expect(shadow.telemetry.mode).toBe("shadow");
    expect(shadow.telemetry.semanticEvaluated).toBe(1);
    expect(shadow.telemetry.semanticFolded).toBe(0);
    expect(shadow.telemetry.shadowWouldFold).toBe(1);
    expect(shadow.telemetry.divergenceVsBaseline).toBe(1);
    expect(shadow.telemetry.tokenUsage).toEqual({
      inputTokens: 120,
      outputTokens: 18,
    });
    expect(shadow.telemetry.latencyMsP50).not.toBeNull();
    expect(shadow.telemetry.latencyMsP95).not.toBeNull();
    expect(shadow.telemetry.samplingDenominator).toEqual({
      rawCount: 3,
      eligiblePairs: 1,
      evaluatedPairs: 1,
      skippedByBudget: 0,
    });

    // De-identified: zero raw memory text and no un-annotated precision/recall/false-merge labels
    const serialized = JSON.stringify(shadow.telemetry);
    expect(serialized).not.toContain("手沖黑咖啡");
    expect(serialized).not.toContain("proxmox");
    expect(serialized).not.toMatch(/falseMerge|precision|recallRate/i);
  });

  it("active mode folds approved equivalent pairs, preserves rank order, and does not mutate input", async () => {
    const input = [
      { id: "m1", text: EN_PARAPHRASE_A },
      { id: "m2", text: EN_PARAPHRASE_B },
      { id: "m3", text: DISTINCT_MEMORY },
    ];
    const snapshot = structuredClone(input);
    const decisions = makeMockDecisions(async () =>
      choiceOutcome("equivalent", 0.91),
    );

    const active = await deduplicateRecallResultsSemantic(input, {
      config: {
        ...DEFAULT_SEMANTIC_DEDUP_CONFIG,
        enabled: true,
        mode: "active",
      },
      decisions,
      agentId: "main",
    });

    expect(input).toEqual(snapshot);
    expect(active.results.map((r) => r.id)).toEqual(["m1", "m3"]);
    expect(active.telemetry.mode).toBe("active");
    expect(active.telemetry.semanticFolded).toBe(1);
    expect(active.telemetry.shadowWouldFold).toBe(0);
    expect(active.telemetry.divergenceVsBaseline).toBe(1);
    expect(active.telemetry.tokenUsage).toBeNull();
  });

  it("NEVER folds supersedes verdicts in either rank ordering across both shadow and active modes", async () => {
    const supersedesPairs = [
      {
        label: "zh-TW newer vs older",
        newer: "主人日常早晨飲品改用深焙手沖咖啡",
        older: "主人日常早晨飲品原本喝淺焙手沖咖啡",
      },
      {
        label: "EN newer vs older",
        newer: "the owner daily morning coffee routine uses dark roast brew",
        older: "the owner daily morning coffee routine used light roast brew",
      },
    ];

    for (const pair of supersedesPairs) {
      for (const [first, second] of [
        [pair.newer, pair.older],
        [pair.older, pair.newer],
      ] as const) {
        const pairDecisions = makeMockDecisions(async () =>
          choiceOutcome("supersedes", 1.0, {
            inputTokens: 90,
            outputTokens: 12,
          }),
        );
        const pairOutcome = await evaluateSemanticNearDuplicatePair(
          first,
          second,
          {
            decisions: pairDecisions,
            agentId: "main",
            threshold: 0.85,
            timeoutMs: 800,
          },
        );
        expect(pairOutcome.status).toBe("keep_both");
        expect(pairOutcome.allowFold).toBe(false);
        expect(pairOutcome.hardBlocked).toBe(false);
        if (pairOutcome.status === "keep_both") {
          expect(pairOutcome.verdict).toBe("supersedes");
          expect(pairOutcome.confidence).toBe(1.0);
        }

        // Verify prompt criteria explicitly marks supersedes as non-foldable.
        const [batch] = (pairDecisions.evaluate as ReturnType<typeof vi.fn>)
          .mock.calls[0] as [
          {
            questions: {
              semantic_near_duplicate: {
                instructions: string;
                criteria: Record<string, string>;
              };
            };
          },
        ];
        expect(batch.questions.semantic_near_duplicate.instructions).toMatch(
          /never foldable|no superseding/i,
        );
        expect(
          batch.questions.semantic_near_duplicate.criteria.supersedes,
        ).toMatch(/non-foldable|must be kept/i);
        expect(
          batch.questions.semantic_near_duplicate.criteria.equivalent,
        ).toMatch(/no superseding/i);

        for (const mode of ["shadow", "active"] as const) {
          const decisions = makeMockDecisions(async () =>
            choiceOutcome("supersedes", 1.0),
          );
          const out = await deduplicateRecallResultsSemantic(
            [
              { id: "first", text: first },
              { id: "second", text: second },
            ],
            {
              config: {
                ...DEFAULT_SEMANTIC_DEDUP_CONFIG,
                enabled: true,
                mode,
              },
              decisions,
              agentId: "main",
            },
          );
          expect(out.results.map((r) => r.id)).toEqual(["first", "second"]);
          expect(out.telemetry.mode).toBe(mode);
          expect(out.telemetry.semanticEvaluated).toBe(1);
          expect(out.telemetry.semanticFolded).toBe(0);
          expect(out.telemetry.shadowWouldFold).toBe(0);
          expect(out.telemetry.divergenceVsBaseline).toBe(0);
          expect(out.telemetry.failuresOrTimeouts).toEqual({
            timeout: 0,
            unavailable: 0,
            low_confidence: 0,
            budget_exceeded: 0,
            aborted: 0,
            error: 0,
          });
        }
      }
    }
  });

  it("prevents an alternate Active fold (A/C) from discarding C when B/C is P0 hard-blocked", async () => {
    const a = "the owner brews pour-over black coffee every morning for focus";
    const b = "the user drinks black pour-over coffee each morning";
    const c =
      "the user drinks black pour-over coffee each morning with oat milk";
    // B/C is additive_info (P0 hardBlocked: true), while A/C is unverifiable_difference (hardBlocked: false).
    const decisions = makeMockDecisions(async (batch) => {
      const state = batch.state as { higherRank: string; lowerRank: string };
      if (state.higherRank === a && state.lowerRank === b) {
        return choiceOutcome("keep_both", 0.95);
      }
      // Even if the judge would approve A/C, C must be vetoed because B/C is P0 hard-blocked!
      return choiceOutcome("equivalent", 1.0);
    });

    const active = await deduplicateRecallResultsSemantic(
      [
        { id: "A", text: a },
        { id: "B", text: b },
        { id: "C", text: c },
      ],
      {
        config: {
          ...DEFAULT_SEMANTIC_DEDUP_CONFIG,
          enabled: true,
          mode: "active",
          maxPairs: 6,
        },
        decisions,
        agentId: "main",
      },
    );

    expect(active.results.map((r) => r.id)).toEqual(["A", "B", "C"]);
    expect(active.telemetry.semanticFolded).toBe(0);
    expect(active.telemetry.hardGuardBlocked).toBeGreaterThanOrEqual(1);
    // Only A/B should have been evaluated; A/C must be vetoed before calling Decision Runtime.
    expect(decisions.evaluate).toHaveBeenCalledTimes(1);
  });

  it("prevents an alternate Active fold (A/C) when an earlier retained B is oversized and counts repeated veto reasons per candidate", async () => {
    const a = "the owner brews pour-over black coffee every morning for focus";
    const oversizedB = "x".repeat(RECALL_DEDUP_TEXT_CHARS + 1);
    const c1 = "the user drinks black pour-over coffee each morning for focus";
    const c2 = "the owner enjoys fresh black pour-over coffee every morning";

    const decisions = makeMockDecisions(async () =>
      choiceOutcome("equivalent", 1.0),
    );

    const active = await deduplicateRecallResultsSemantic(
      [
        { id: "A", text: a },
        { id: "B", text: oversizedB },
        { id: "C1", text: c1 },
        { id: "C2", text: c2 },
      ],
      {
        config: {
          ...DEFAULT_SEMANTIC_DEDUP_CONFIG,
          enabled: true,
          mode: "active",
          maxPairs: 6,
        },
        decisions,
        agentId: "main",
      },
    );

    // Neither C1 nor C2 may be folded because earlier retained B is oversized_text.
    expect(active.results.map((r) => r.id)).toEqual(["A", "B", "C1", "C2"]);
    expect(active.telemetry.semanticFolded).toBe(0);
    expect(decisions.evaluate).not.toHaveBeenCalled();
    // Both distinct candidates C1 and C2 must be counted under oversized_text.
    expect(active.telemetry.hardGuardBlockedByReason.oversized_text).toBe(2);
    expect(active.telemetry.hardGuardBlocked).toBe(2);
  });

  it("keeps Shadow and Active simulation state aligned on [A, B, C] and separates p0Protected from hardGuardBlocked", async () => {
    const a = "the owner brews pour-over black coffee every morning";
    const b = "the user drinks black pour-over coffee each morning";
    const c = "the owner enjoys fresh black pour-over coffee in mornings";

    const makeJudge = () =>
      makeMockDecisions(async (batch) => {
        const state = batch.state as { higherRank: string; lowerRank: string };
        if (state.higherRank === a && state.lowerRank === b) {
          return choiceOutcome("equivalent", 0.95);
        }
        if (state.higherRank === a && state.lowerRank === c) {
          return choiceOutcome("keep_both", 0.95);
        }
        // B/C would approve — must NEVER be evaluated in either shadow or active because B folded into A!
        return choiceOutcome("equivalent", 0.99);
      });

    const shadowDecisions = makeJudge();
    const activeDecisions = makeJudge();
    const items = [
      { id: "A", text: a },
      { id: "B", text: b },
      { id: "C", text: c },
    ];

    const shadow = await deduplicateRecallResultsSemantic(items, {
      config: {
        ...DEFAULT_SEMANTIC_DEDUP_CONFIG,
        enabled: true,
        mode: "shadow",
        maxPairs: 6,
      },
      decisions: shadowDecisions,
      agentId: "main",
    });
    const active = await deduplicateRecallResultsSemantic(items, {
      config: {
        ...DEFAULT_SEMANTIC_DEDUP_CONFIG,
        enabled: true,
        mode: "active",
        maxPairs: 6,
      },
      decisions: activeDecisions,
      agentId: "main",
    });

    // Shadow keeps all 3; Active folds B -> [A, C].
    expect(shadow.results.map((r) => r.id)).toEqual(["A", "B", "C"]);
    expect(active.results.map((r) => r.id)).toEqual(["A", "C"]);

    // Both modes evaluate the EXACT SAME 2 pairs (A/B, A/C) and never B/C!
    expect(shadowDecisions.evaluate).toHaveBeenCalledTimes(2);
    expect(activeDecisions.evaluate).toHaveBeenCalledTimes(2);
    expect(shadow.telemetry.semanticEvaluated).toBe(2);
    expect(active.telemetry.semanticEvaluated).toBe(2);
    expect(shadow.telemetry.shadowWouldFold).toBe(
      active.telemetry.semanticFolded,
    );
    expect(shadow.telemetry.shadowWouldFold).toBe(1);

    // Separate generic P0 protection (unverifiable_difference) from true hard-blocks.
    expect(shadow.telemetry.p0Protected).toBeGreaterThanOrEqual(0);
    expect(shadow.telemetry.hardGuardBlocked).toBe(0);
    expect(shadow.telemetry.hardGuardBlockedByReason).toEqual({});
  });
});

describe("offline labeled positive/negative replay benchmark", () => {
  interface LabeledPair {
    id: string;
    label: "positive_equivalent" | "negative_supersedes" | "negative_keep_both";
    a: string;
    b: string;
    mockVerdict: "equivalent" | "supersedes" | "keep_both";
    mockConfidence: number;
    expectHardBlocked?: boolean;
  }

  const benchmarkPairs: LabeledPair[] = [
    {
      id: "zh-tw-equivalent",
      label: "positive_equivalent",
      a: ZH_PARAPHRASE_A,
      b: ZH_PARAPHRASE_B,
      mockVerdict: "equivalent",
      mockConfidence: 0.93,
    },
    {
      id: "en-equivalent",
      label: "positive_equivalent",
      a: EN_PARAPHRASE_A,
      b: EN_PARAPHRASE_B,
      mockVerdict: "equivalent",
      mockConfidence: 0.92,
    },
    {
      id: "zh-tw-supersedes",
      label: "negative_supersedes",
      a: "主人日常早晨飲品改用深焙手沖咖啡",
      b: "主人日常早晨飲品原本喝淺焙手沖咖啡",
      mockVerdict: "supersedes",
      mockConfidence: 0.9,
      expectHardBlocked: false,
    },
    {
      id: "en-supersedes",
      label: "negative_supersedes",
      a: "the owner daily morning coffee routine uses dark roast brew",
      b: "the owner daily morning coffee routine used light roast brew",
      mockVerdict: "supersedes",
      mockConfidence: 0.89,
      expectHardBlocked: false,
    },
    {
      id: "neg-zh-polarity",
      label: "negative_keep_both",
      a: "主人同意自動重啟遠端閘道器服務",
      b: "主人禁止自動重啟遠端閘道器服務",
      mockVerdict: "equivalent",
      mockConfidence: 1.0,
      expectHardBlocked: true,
    },
    {
      id: "neg-numeric",
      label: "negative_keep_both",
      a: "backup retention window is 14 days on local disk",
      b: "backup retention window is 30 days on local disk",
      mockVerdict: "equivalent",
      mockConfidence: 1.0,
      expectHardBlocked: true,
    },
    {
      id: "neg-additive",
      label: "negative_keep_both",
      a: "the owner drinks pour-over black coffee every morning",
      b: "the owner drinks pour-over black coffee every morning after jogging",
      mockVerdict: "equivalent",
      mockConfidence: 1.0,
      expectHardBlocked: true,
    },
    {
      id: "neg-semantic-contradiction",
      label: "negative_keep_both",
      a: "the owner prefers dark roast coffee in the morning",
      b: "the owner prefers light roast coffee in the morning",
      mockVerdict: "keep_both",
      mockConfidence: 0.95,
      expectHardBlocked: false,
    },
  ];

  it("achieves 100% deterministic policy compliance across both orderings and both shadow/active modes on the offline replay suite", async () => {
    for (const testCase of benchmarkPairs) {
      for (const [first, second] of [
        [testCase.a, testCase.b],
        [testCase.b, testCase.a],
      ] as const) {
        const shadowDecisions = makeMockDecisions(async () =>
          choiceOutcome(testCase.mockVerdict, testCase.mockConfidence),
        );
        const activeDecisions = makeMockDecisions(async () =>
          choiceOutcome(testCase.mockVerdict, testCase.mockConfidence),
        );
        const items = [
          { id: "first", text: first },
          { id: "second", text: second },
        ];

        const shadow = await deduplicateRecallResultsSemantic(items, {
          config: {
            ...DEFAULT_SEMANTIC_DEDUP_CONFIG,
            enabled: true,
            mode: "shadow",
          },
          decisions: shadowDecisions,
          agentId: "main",
        });

        const active = await deduplicateRecallResultsSemantic(items, {
          config: {
            ...DEFAULT_SEMANTIC_DEDUP_CONFIG,
            enabled: true,
            mode: "active",
          },
          decisions: activeDecisions,
          agentId: "main",
        });

        // Shadow mode never alters output.
        expect(shadow.results.map((r) => r.id)).toEqual(["first", "second"]);
        expect(shadow.telemetry.semanticFolded).toBe(0);

        if (
          testCase.label === "negative_keep_both" ||
          testCase.label === "negative_supersedes"
        ) {
          expect(active.results.map((r) => r.id)).toEqual(["first", "second"]);
          expect(active.telemetry.semanticFolded).toBe(0);
          expect(shadow.telemetry.shadowWouldFold).toBe(0);
          expect(shadow.telemetry.divergenceVsBaseline).toBe(0);
          expect(active.telemetry.divergenceVsBaseline).toBe(0);
          if (testCase.expectHardBlocked) {
            expect(active.telemetry.semanticEvaluated).toBe(0);
            expect(shadow.telemetry.semanticEvaluated).toBe(0);
            expect(active.telemetry.hardGuardBlocked).toBeGreaterThanOrEqual(1);
            expect(active.telemetry.p0Protected).toBeGreaterThanOrEqual(1);
          } else {
            expect(active.telemetry.semanticEvaluated).toBe(1);
            expect(shadow.telemetry.semanticEvaluated).toBe(1);
            expect(active.telemetry.hardGuardBlocked).toBe(0);
          }
        } else {
          expect(active.results.map((r) => r.id)).toEqual(["first"]);
          expect(active.telemetry.semanticFolded).toBe(1);
          expect(active.telemetry.semanticEvaluated).toBe(1);
          expect(shadow.telemetry.shadowWouldFold).toBe(1);
          expect(shadow.telemetry.semanticEvaluated).toBe(1);
        }
      }
    }
  });
});
