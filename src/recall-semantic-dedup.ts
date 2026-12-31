import type {
  DecisionBatch,
  DecisionRuntimeV1,
  UnavailableReason,
} from "openclaw/plugin-sdk/decisions";
import { verbose as debug } from "./logger.js";
import { waitForAbortableWork } from "./recall-decision-gate.js";
import {
  RECALL_DEDUP_SCAN_LIMIT,
  RECALL_DEDUP_TEXT_CHARS,
  deduplicateRecallResultsWithStats,
  evaluateHardGuard,
  isSemanticNearDuplicateCandidate,
  type DeduplicateRecallResult,
  type HardGuardBlockReason,
  type HardGuardReason,
  type RecallDedupStats,
} from "./recall-dedup.js";
import type { SemanticDedupConfig, SemanticDedupMode } from "./types.js";

const QUESTION_KEY = "semantic_near_duplicate";

const unavailableReasons = new Set<UnavailableReason>([
  "credentials-unavailable",
  "authentication",
  "rate-limited",
  "transport",
  "unsupported-input",
  "invalid-response",
  "disabled",
  "not-configured",
  "retiring",
  "overloaded",
  "circuit-open",
  "deadline",
]);

const SEMANTIC_DEDUP_QUESTIONS = {
  [QUESTION_KEY]: {
    type: "choice",
    instructions:
      "Compare two recalled memory entries (higherRank and lowerRank) from the same memory bank. Determine whether lowerRank can be safely folded into higherRank without losing information or hiding contradictions.",
    criteria: {
      equivalent:
        "Both memories state the same underlying fact or preference (paraphrase or translation) with NO contradiction and NO new substantive detail in lowerRank.",
      supersedes:
        "higherRank explicitly supersedes lowerRank on the exact same topic with no remaining distinct facts worth keeping from lowerRank.",
      keep_both:
        "Any contradiction, ambiguity, different entity/scope/condition, new or additive information in either entry, or any uncertainty. When in doubt, choose keep_both.",
    },
  },
} satisfies DecisionBatch["questions"];

export const DEFAULT_SEMANTIC_DEDUP_CONFIG: Required<SemanticDedupConfig> = {
  enabled: false,
  mode: "shadow",
  threshold: 0.85,
  maxPairs: 4,
  timeoutMs: 800,
  totalBudgetMs: 1500,
};

export type SemanticDedupFailureReason =
  | "timeout"
  | "unavailable"
  | "low_confidence"
  | "budget_exceeded"
  | "aborted"
  | "error";

export type SemanticDedupVerdict = "equivalent" | "supersedes" | "keep_both";

export interface SemanticDedupTokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface SemanticDedupSamplingDenominator {
  rawCount: number;
  eligiblePairs: number;
  evaluatedPairs: number;
  skippedByBudget: number;
}

/**
 * Low-cardinality, de-identified P2 telemetry for bounded semantic dedup.
 * Never includes raw memory text, queries, bank IDs, or raw error strings.
 * Un-annotated runtime metrics are never labeled as precision/recall/false-merge rates.
 */
export interface SemanticDedupTelemetry {
  mode: SemanticDedupMode;
  candidates: number;
  hardGuardProtected: number;
  protectedByReason: Partial<Record<HardGuardBlockReason, number>>;
  semanticEvaluated: number;
  semanticFolded: number;
  shadowWouldFold: number;
  divergenceVsBaseline: number;
  failuresOrTimeouts: Record<SemanticDedupFailureReason, number>;
  latencyMs: number;
  latencyMsP50: number | null;
  latencyMsP95: number | null;
  tokenUsage: SemanticDedupTokenUsage | null;
  samplingDenominator: SemanticDedupSamplingDenominator;
}

export type SemanticDedupPairOutcome =
  | {
      status: "p0_allow";
      allowFold: true;
      hardBlocked: false;
      reason: Extract<
        HardGuardReason,
        "exact_duplicate" | "safe_near_duplicate"
      >;
      latencyMs: number;
    }
  | {
      status: "p0_hard_blocked";
      allowFold: false;
      hardBlocked: true;
      reason: HardGuardBlockReason;
      latencyMs: number;
    }
  | {
      status: "fold";
      allowFold: true;
      hardBlocked: false;
      verdict: Exclude<SemanticDedupVerdict, "keep_both">;
      confidence: number;
      latencyMs: number;
      tokenUsage: SemanticDedupTokenUsage | null;
    }
  | {
      status: "keep_both";
      allowFold: false;
      hardBlocked: false;
      verdict: "keep_both";
      confidence: number;
      latencyMs: number;
      tokenUsage: SemanticDedupTokenUsage | null;
    }
  | {
      status: "fail_closed";
      allowFold: false;
      hardBlocked: false;
      failureReason: SemanticDedupFailureReason;
      latencyMs: number;
      tokenUsage: SemanticDedupTokenUsage | null;
    };

export interface SemanticDedupOptions<T> {
  config: Required<SemanticDedupConfig>;
  decisions?: DecisionRuntimeV1;
  agentId?: string;
  signal?: AbortSignal;
  /** Optional tighter total budget (e.g. capped by remaining hook budget). */
  totalBudgetMs?: number;
  assertCurrent?: () => void;
  /** Optional pre-computed P0 baseline to avoid running P0 twice. */
  p0Baseline?: DeduplicateRecallResult<T>;
}

export interface SemanticDedupResult<T> {
  results: T[];
  p0Stats: RecallDedupStats;
  telemetry: SemanticDedupTelemetry;
}

function inRange(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= min &&
    value <= max
  );
}

function integerOrDefault(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  return inRange(value, min, max) && Number.isInteger(value) ? value : fallback;
}

export function resolveSemanticDedupConfig(
  config: SemanticDedupConfig | undefined,
): Required<SemanticDedupConfig> {
  const mode: SemanticDedupMode =
    config?.mode === "active" || config?.mode === "shadow"
      ? config.mode
      : DEFAULT_SEMANTIC_DEDUP_CONFIG.mode;
  return {
    enabled: config?.enabled === true,
    mode,
    threshold: inRange(config?.threshold, 0, 1)
      ? config.threshold
      : DEFAULT_SEMANTIC_DEDUP_CONFIG.threshold,
    maxPairs: integerOrDefault(
      config?.maxPairs,
      1,
      16,
      DEFAULT_SEMANTIC_DEDUP_CONFIG.maxPairs,
    ),
    timeoutMs: integerOrDefault(
      config?.timeoutMs,
      100,
      10_000,
      DEFAULT_SEMANTIC_DEDUP_CONFIG.timeoutMs,
    ),
    totalBudgetMs: integerOrDefault(
      config?.totalBudgetMs,
      100,
      15_000,
      DEFAULT_SEMANTIC_DEDUP_CONFIG.totalBudgetMs,
    ),
  };
}

export function computePercentile(
  values: readonly number[],
  percentile: number,
): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((percentile / 100) * sorted.length) - 1;
  const index = Math.min(sorted.length - 1, Math.max(0, rank));
  return Math.round(sorted[index] ?? 0);
}

function emptyFailureCounts(): Record<SemanticDedupFailureReason, number> {
  return {
    timeout: 0,
    unavailable: 0,
    low_confidence: 0,
    budget_exceeded: 0,
    aborted: 0,
    error: 0,
  };
}

function readText(item: unknown): string | undefined {
  if (item === null || typeof item !== "object" || !("text" in item)) return;
  const text = (item as { text?: unknown }).text;
  return typeof text === "string" ? text : undefined;
}

function extractTokenUsage(
  usage:
    | {
        readonly inputTokens?: number;
        readonly outputTokens?: number;
      }
    | undefined,
): SemanticDedupTokenUsage | null {
  if (!usage) return null;
  const input = usage.inputTokens;
  const output = usage.outputTokens;
  const hasInput =
    typeof input === "number" && Number.isFinite(input) && input >= 0;
  const hasOutput =
    typeof output === "number" && Number.isFinite(output) && output >= 0;
  if (!hasInput && !hasOutput) return null;
  return {
    inputTokens: hasInput ? input : 0,
    outputTokens: hasOutput ? output : 0,
  };
}

/**
 * Evaluate a single candidate pair through the P0 -> P1a hierarchy.
 *
 * P0 deterministic hard-guard ALWAYS runs first on the raw texts and CANNOT be
 * overridden by the semantic Decision Runtime under any circumstances.
 * Every runtime error, timeout, abort, low confidence, or invalid output fails
 * closed and keeps both items.
 */
export async function evaluateSemanticNearDuplicatePair(
  higherRankText: string,
  lowerRankText: string,
  options: {
    decisions?: DecisionRuntimeV1;
    agentId?: string;
    threshold: number;
    timeoutMs: number;
    signal?: AbortSignal;
    assertCurrent?: () => void;
  },
): Promise<SemanticDedupPairOutcome> {
  // P0 hard-guard is supreme and non-overridable.
  const guard = evaluateHardGuard(higherRankText, lowerRankText);
  if (guard.allowFold) {
    return {
      status: "p0_allow",
      allowFold: true,
      hardBlocked: false,
      reason: guard.reason as "exact_duplicate" | "safe_near_duplicate",
      latencyMs: 0,
    };
  }
  if (guard.hardBlocked) {
    return {
      status: "p0_hard_blocked",
      allowFold: false,
      hardBlocked: true,
      reason: guard.reason as HardGuardBlockReason,
      latencyMs: 0,
    };
  }

  if (options.signal?.aborted) {
    return {
      status: "fail_closed",
      allowFold: false,
      hardBlocked: false,
      failureReason: "aborted",
      latencyMs: 0,
      tokenUsage: null,
    };
  }

  try {
    options.assertCurrent?.();
  } catch {
    return {
      status: "fail_closed",
      allowFold: false,
      hardBlocked: false,
      failureReason: "aborted",
      latencyMs: 0,
      tokenUsage: null,
    };
  }

  if (options.timeoutMs <= 0) {
    return {
      status: "fail_closed",
      allowFold: false,
      hardBlocked: false,
      failureReason: "budget_exceeded",
      latencyMs: 0,
      tokenUsage: null,
    };
  }

  if (typeof options.decisions?.evaluate !== "function" || !options.agentId) {
    return {
      status: "fail_closed",
      allowFold: false,
      hardBlocked: false,
      failureReason: "unavailable",
      latencyMs: 0,
      tokenUsage: null,
    };
  }

  const startedAt = performance.now();
  const elapsedMs = () =>
    Math.max(0, Math.round(performance.now() - startedAt));
  const deadline = new AbortController();
  const authority = new AbortController();
  const timer = setTimeout(
    () =>
      deadline.abort(
        new DOMException("Semantic dedup pair timed out", "TimeoutError"),
      ),
    options.timeoutMs,
  );
  const signals: AbortSignal[] = [deadline.signal, authority.signal];
  if (options.signal) signals.push(options.signal);
  const combinedSignal = AbortSignal.any(signals);
  const assertCurrent = options.assertCurrent;

  let outcome: Awaited<ReturnType<DecisionRuntimeV1["evaluate"]>>;
  try {
    combinedSignal.throwIfAborted();
    outcome = await waitForAbortableWork(
      options.decisions.evaluate(
        {
          state: {
            higherRank: higherRankText.slice(0, RECALL_DEDUP_TEXT_CHARS),
            lowerRank: lowerRankText.slice(0, RECALL_DEDUP_TEXT_CHARS),
          },
          questions: SEMANTIC_DEDUP_QUESTIONS,
        },
        {
          agentId: options.agentId,
          purpose: "hindsight.recall_semantic_dedup",
          priority: "optional",
          rubricVersion: "1",
          timeoutMs: options.timeoutMs,
          signal: combinedSignal,
          assertCurrent:
            assertCurrent &&
            (() => {
              try {
                assertCurrent();
              } catch (error) {
                authority.abort({ error });
                throw error;
              }
            }),
        },
      ),
      combinedSignal,
    );
    combinedSignal.throwIfAborted();
  } catch (error) {
    const latencyMs = elapsedMs();
    if (options.signal?.aborted || authority.signal.aborted) {
      return {
        status: "fail_closed",
        allowFold: false,
        hardBlocked: false,
        failureReason: "aborted",
        latencyMs,
        tokenUsage: null,
      };
    }
    if (
      deadline.signal.aborted ||
      (error instanceof Error && error.name === "TimeoutError")
    ) {
      return {
        status: "fail_closed",
        allowFold: false,
        hardBlocked: false,
        failureReason: "timeout",
        latencyMs,
        tokenUsage: null,
      };
    }
    if (error instanceof Error && error.name === "AbortError") {
      return {
        status: "fail_closed",
        allowFold: false,
        hardBlocked: false,
        failureReason: "aborted",
        latencyMs,
        tokenUsage: null,
      };
    }
    return {
      status: "fail_closed",
      allowFold: false,
      hardBlocked: false,
      failureReason: "error",
      latencyMs,
      tokenUsage: null,
    };
  } finally {
    clearTimeout(timer);
  }

  const latencyMs = elapsedMs();
  try {
    assertCurrent?.();
  } catch {
    return {
      status: "fail_closed",
      allowFold: false,
      hardBlocked: false,
      failureReason: "aborted",
      latencyMs,
      tokenUsage: null,
    };
  }

  if (outcome?.status === "unavailable" && typeof outcome.reason === "string") {
    debug(
      `semantic dedup decision unavailable: ${unavailableReasons.has(outcome.reason) ? outcome.reason : "unknown"}`,
    );
    return {
      status: "fail_closed",
      allowFold: false,
      hardBlocked: false,
      failureReason: outcome.reason === "deadline" ? "timeout" : "unavailable",
      latencyMs,
      tokenUsage: null,
    };
  }

  const tokenUsage =
    outcome?.status === "ok" ? extractTokenUsage(outcome.result?.usage) : null;
  const answer =
    outcome?.status === "ok"
      ? outcome.result?.answers?.[QUESTION_KEY]
      : undefined;

  if (answer?.type !== "choice" || typeof answer.choice !== "string") {
    return {
      status: "fail_closed",
      allowFold: false,
      hardBlocked: false,
      failureReason: "error",
      latencyMs,
      tokenUsage,
    };
  }

  const rawConfidence = inRange(answer.confidence, 0, 1)
    ? answer.confidence
    : inRange(answer.probabilities?.[answer.choice], 0, 1)
      ? answer.probabilities[answer.choice]
      : undefined;

  if (rawConfidence === undefined) {
    return {
      status: "fail_closed",
      allowFold: false,
      hardBlocked: false,
      failureReason: "error",
      latencyMs,
      tokenUsage,
    };
  }

  if (answer.choice === "keep_both") {
    return {
      status: "keep_both",
      allowFold: false,
      hardBlocked: false,
      verdict: "keep_both",
      confidence: rawConfidence,
      latencyMs,
      tokenUsage,
    };
  }

  if (answer.choice !== "equivalent" && answer.choice !== "supersedes") {
    return {
      status: "fail_closed",
      allowFold: false,
      hardBlocked: false,
      failureReason: "error",
      latencyMs,
      tokenUsage,
    };
  }

  if (rawConfidence < options.threshold) {
    return {
      status: "fail_closed",
      allowFold: false,
      hardBlocked: false,
      failureReason: "low_confidence",
      latencyMs,
      tokenUsage,
    };
  }

  return {
    status: "fold",
    allowFold: true,
    hardBlocked: false,
    verdict: answer.choice,
    confidence: rawConfidence,
    latencyMs,
    tokenUsage,
  };
}

/**
 * Run P0 deterministic hard-guard dedup followed by bounded P1a semantic
 * near-duplicate judgment via OpenClaw Decision Runtime.
 *
 * - In `shadow` mode: never alters the P0 baseline result list while emitting
 *   complete de-identified P2 telemetry and shadow divergence counts.
 * - In `active` mode: folds only pairs that pass BOTH P0 hard-guard AND P1a
 *   semantic judgment (confidence >= threshold), preserving rank order and
 *   allowing downstream `topK` backfill.
 * - Never mutates the input array or the memory bank.
 */
export async function deduplicateRecallResultsSemantic<T>(
  results: readonly T[] | null | undefined,
  options: SemanticDedupOptions<T>,
): Promise<SemanticDedupResult<T>> {
  const startedAt = performance.now();
  const p0 = options.p0Baseline ?? deduplicateRecallResultsWithStats(results);
  const mode = options.config.mode;
  const failuresOrTimeouts = emptyFailureCounts();
  const effectiveTotalBudgetMs = Math.min(
    options.config.totalBudgetMs,
    options.totalBudgetMs ?? options.config.totalBudgetMs,
  );

  const p0Items = p0.results;
  const scanLimit = Math.min(p0Items.length, RECALL_DEDUP_SCAN_LIMIT);
  const foldedIndices = new Set<number>();
  const pairLatenciesMs: number[] = [];

  let eligiblePairs = 0;
  let evaluatedPairs = 0;
  let skippedByBudget = 0;
  let semanticFolded = 0;
  let shadowWouldFold = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let hasTokenUsage = false;
  let aborted = options.signal?.aborted === true;
  const runtimeAvailable =
    typeof options.decisions?.evaluate === "function" &&
    Boolean(options.agentId);

  for (let candidateIdx = 1; candidateIdx < scanLimit; candidateIdx += 1) {
    const candidateText = readText(p0Items[candidateIdx]);
    if (
      candidateText === undefined ||
      candidateText.length > RECALL_DEDUP_TEXT_CHARS
    ) {
      continue;
    }

    for (let keptIdx = 0; keptIdx < candidateIdx; keptIdx += 1) {
      if (mode === "active" && foldedIndices.has(keptIdx)) continue;
      const keptText = readText(p0Items[keptIdx]);
      if (keptText === undefined || keptText.length > RECALL_DEDUP_TEXT_CHARS) {
        continue;
      }

      // P0 hard-guard runs FIRST on raw text and CANNOT be overridden.
      const guard = evaluateHardGuard(keptText, candidateText);
      if (guard.allowFold || guard.hardBlocked) continue;

      // Jaccard / substring containment is used ONLY to pick candidates.
      if (!isSemanticNearDuplicateCandidate(keptText, candidateText)) continue;

      eligiblePairs += 1;

      if (aborted || options.signal?.aborted) {
        aborted = true;
        failuresOrTimeouts.aborted += 1;
        skippedByBudget += 1;
        continue;
      }

      if (!runtimeAvailable) {
        failuresOrTimeouts.unavailable += 1;
        skippedByBudget += 1;
        continue;
      }

      if (evaluatedPairs >= options.config.maxPairs) {
        failuresOrTimeouts.budget_exceeded += 1;
        skippedByBudget += 1;
        continue;
      }

      const remainingTotalMs = Math.floor(
        effectiveTotalBudgetMs - (performance.now() - startedAt),
      );
      if (remainingTotalMs <= 0) {
        failuresOrTimeouts.budget_exceeded += 1;
        skippedByBudget += 1;
        continue;
      }

      const pairTimeoutMs = Math.min(
        options.config.timeoutMs,
        remainingTotalMs,
      );
      const outcome = await evaluateSemanticNearDuplicatePair(
        keptText,
        candidateText,
        {
          decisions: options.decisions,
          agentId: options.agentId,
          threshold: options.config.threshold,
          timeoutMs: pairTimeoutMs,
          signal: options.signal,
          assertCurrent: options.assertCurrent,
        },
      );

      evaluatedPairs += 1;
      pairLatenciesMs.push(outcome.latencyMs);

      if (
        (outcome.status === "fold" ||
          outcome.status === "keep_both" ||
          outcome.status === "fail_closed") &&
        outcome.tokenUsage
      ) {
        hasTokenUsage = true;
        totalInputTokens += outcome.tokenUsage.inputTokens;
        totalOutputTokens += outcome.tokenUsage.outputTokens;
      }

      if (outcome.status === "fold") {
        if (mode === "shadow") {
          shadowWouldFold += 1;
        } else {
          semanticFolded += 1;
          foldedIndices.add(candidateIdx);
        }
        break;
      }

      if (outcome.status === "fail_closed") {
        failuresOrTimeouts[outcome.failureReason] += 1;
        if (outcome.failureReason === "aborted") {
          aborted = true;
        }
      }
    }
  }

  const finalResults =
    mode === "active" && foldedIndices.size > 0
      ? p0Items.filter((_, index) => !foldedIndices.has(index))
      : [...p0Items];

  const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
  const divergenceVsBaseline =
    mode === "shadow" ? shadowWouldFold : semanticFolded;

  const telemetry: SemanticDedupTelemetry = {
    mode,
    candidates: p0.stats.candidates + eligiblePairs,
    hardGuardProtected: p0.stats.protected,
    protectedByReason: { ...p0.stats.protectedByReason },
    semanticEvaluated: evaluatedPairs,
    semanticFolded,
    shadowWouldFold,
    divergenceVsBaseline,
    failuresOrTimeouts,
    latencyMs,
    latencyMsP50: computePercentile(pairLatenciesMs, 50),
    latencyMsP95: computePercentile(pairLatenciesMs, 95),
    tokenUsage: hasTokenUsage
      ? { inputTokens: totalInputTokens, outputTokens: totalOutputTokens }
      : null,
    samplingDenominator: {
      rawCount: p0.stats.totalInput,
      eligiblePairs,
      evaluatedPairs,
      skippedByBudget,
    },
  };

  return {
    results: finalResults,
    p0Stats: p0.stats,
    telemetry,
  };
}
