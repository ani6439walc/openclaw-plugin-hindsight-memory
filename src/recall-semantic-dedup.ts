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
  type HardGuardDecision,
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
      "Compare two recalled memory entries (higherRank and lowerRank) from the same memory bank. Determine whether lowerRank is strictly equivalent to higherRank with NO contradiction, NO new substantive information, and NO superseding/replacement relationship, so lowerRank can be safely folded into higherRank. Superseding or updated memories are never foldable and must keep both entries.",
    criteria: {
      equivalent:
        "Both memories state the exact same underlying fact or preference (paraphrase or translation) with NO contradiction, NO new substantive detail in either entry, and NO superseding/update relationship.",
      supersedes:
        "One memory updates, replaces, or supersedes the other on the same topic (in either rank order). Non-foldable: both memories must be kept.",
      keep_both:
        "Any contradiction, superseding/update relationship, ambiguity, different entity/scope/condition, new or additive information in either entry, or any uncertainty. When in doubt, choose keep_both.",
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

export type TrueHardGuardBlockReason = Exclude<
  HardGuardBlockReason,
  "unverifiable_difference"
>;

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
 * Telemetry logs never include raw memory text, queries, bank IDs, or raw error
 * strings (note: the configured OpenClaw Decision Runtime receives candidate
 * pair text during evaluation, including in shadow mode).
 * Un-annotated runtime metrics are never labeled as precision/recall/false-merge rates.
 */
export interface SemanticDedupTelemetry {
  mode: SemanticDedupMode;
  candidates: number;
  /** Total items protected by P0 (includes both true hard-blocks and unverifiable_difference). */
  p0Protected: number;
  /** True non-overridable P0 hard-blocks only (excludes unverifiable_difference). */
  hardGuardBlocked: number;
  /** Full P0 protectedByReason breakdown (includes unverifiable_difference). */
  protectedByReason: Partial<Record<HardGuardBlockReason, number>>;
  /** Breakdown of true non-overridable P0 hard-blocks only. */
  hardGuardBlockedByReason: Partial<Record<TrueHardGuardBlockReason, number>>;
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
      verdict: "equivalent";
      confidence: number;
      latencyMs: number;
      tokenUsage: SemanticDedupTokenUsage | null;
    }
  | {
      status: "keep_both";
      allowFold: false;
      hardBlocked: false;
      verdict: "keep_both" | "supersedes";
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
  /** Optional monotonic clock injector for deterministic testing (defaults to performance.now). */
  now?: () => number;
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

function isTrueHardBlockReason(
  reason: HardGuardBlockReason,
): reason is TrueHardGuardBlockReason {
  return reason !== "unverifiable_difference";
}

function extractHardBlockBreakdown(
  protectedByReason: Partial<Record<HardGuardBlockReason, number>>,
): {
  hardGuardBlocked: number;
  hardGuardBlockedByReason: Partial<Record<TrueHardGuardBlockReason, number>>;
} {
  let hardGuardBlocked = 0;
  const hardGuardBlockedByReason: Partial<
    Record<TrueHardGuardBlockReason, number>
  > = {};
  for (const [key, value] of Object.entries(protectedByReason)) {
    const reason = key as HardGuardBlockReason;
    if (
      typeof value === "number" &&
      value > 0 &&
      isTrueHardBlockReason(reason)
    ) {
      hardGuardBlocked += value;
      hardGuardBlockedByReason[reason] = value;
    }
  }
  return { hardGuardBlocked, hardGuardBlockedByReason };
}

interface InternalPairEvalOptions {
  decisions?: DecisionRuntimeV1;
  agentId?: string;
  threshold: number;
  timeoutMs: number;
  signal?: AbortSignal;
  assertCurrent?: () => void;
  /** Optional pre-evaluated P0 guard to avoid repeating P0 profiling. */
  preEvaluatedGuard?: HardGuardDecision;
  /** Optional monotonic total pass deadline (now() ms). */
  passDeadlineMs?: number;
  /** Monotonic clock source (defaults to performance.now). */
  now?: () => number;
}

async function evaluateSemanticPairInternal(
  higherRankText: string,
  lowerRankText: string,
  options: InternalPairEvalOptions,
): Promise<SemanticDedupPairOutcome> {
  // P0 hard-guard is supreme and non-overridable.
  const guard =
    options.preEvaluatedGuard ??
    evaluateHardGuard(higherRankText, lowerRankText);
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

  const now = options.now ?? (() => performance.now());

  if (
    options.timeoutMs <= 0 ||
    (options.passDeadlineMs !== undefined && now() >= options.passDeadlineMs)
  ) {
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

  const startedAt = now();
  const elapsedMs = () => Math.max(0, Math.round(now() - startedAt));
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

  if (options.passDeadlineMs !== undefined && now() >= options.passDeadlineMs) {
    return {
      status: "fail_closed",
      allowFold: false,
      hardBlocked: false,
      failureReason: "budget_exceeded",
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

  // Only strictly equivalent pairs may be folded. Superseding/updated memories
  // must always retain both entries (never counted in shadowWouldFold or folded
  // in active mode).
  if (answer.choice === "keep_both" || answer.choice === "supersedes") {
    return {
      status: "keep_both",
      allowFold: false,
      hardBlocked: false,
      verdict: answer.choice,
      confidence: rawConfidence,
      latencyMs,
      tokenUsage,
    };
  }

  if (answer.choice !== "equivalent") {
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
    verdict: "equivalent",
    confidence: rawConfidence,
    latencyMs,
    tokenUsage,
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
  return evaluateSemanticPairInternal(higherRankText, lowerRankText, options);
}

/**
 * Run P0 deterministic hard-guard dedup followed by bounded P1a semantic
 * near-duplicate judgment via OpenClaw Decision Runtime.
 *
 * - Captures ONE monotonic deadline before profiling and stops scanning
 *   immediately upon budget expiry or cancellation, vetoing any late fold.
 * - Cross-checks candidate `C` against ALL currently-kept earlier items before
 *   allowing any semantic fold: if ANY kept earlier item is P0 hard-blocked
 *   with `C`, folding `C` is vetoed.
 * - Uses identical `foldedIndices` simulation in both `shadow` and `active`
 *   modes so both evaluate the exact same pairs and spend `maxPairs`
 *   identically; only `active` mode filters the returned result array.
 * - Never mutates the input array or the memory bank.
 */
export async function deduplicateRecallResultsSemantic<T>(
  results: readonly T[] | null | undefined,
  options: SemanticDedupOptions<T>,
): Promise<SemanticDedupResult<T>> {
  const now = options.now ?? (() => performance.now());
  const startedAt = now();
  const effectiveTotalBudgetMs = Math.min(
    options.config.totalBudgetMs,
    options.totalBudgetMs ?? options.config.totalBudgetMs,
  );
  const deadlineMs = startedAt + effectiveTotalBudgetMs;
  const isExpired = () => now() >= deadlineMs;

  const p0 = options.p0Baseline ?? deduplicateRecallResultsWithStats(results);
  const mode = options.config.mode;
  const failuresOrTimeouts = emptyFailureCounts();
  const protectedByReason: Partial<Record<HardGuardBlockReason, number>> = {
    ...p0.stats.protectedByReason,
  };
  const { hardGuardBlockedByReason: p0HardGuardBlockedByReason } =
    extractHardBlockBreakdown(protectedByReason);
  const sweepHardGuardBlockedByReason: Partial<
    Record<TrueHardGuardBlockReason, number>
  > = {};

  const p0Items = p0.results;
  const scanLimit = Math.min(p0Items.length, RECALL_DEDUP_SCAN_LIMIT);
  // Shared hypothetical fold set used identically in BOTH shadow and active modes.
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
  let stopped = false;

  const runtimeAvailable =
    typeof options.decisions?.evaluate === "function" &&
    Boolean(options.agentId);

  const checkAbortOrAuthority = (): boolean => {
    if (options.signal?.aborted) return true;
    try {
      options.assertCurrent?.();
      return false;
    } catch {
      return true;
    }
  };

  // Check abort / total deadline BEFORE scanning or profiling pairs.
  if (scanLimit > 1) {
    if (checkAbortOrAuthority()) {
      failuresOrTimeouts.aborted += 1;
      skippedByBudget += 1;
      stopped = true;
    } else if (isExpired()) {
      failuresOrTimeouts.budget_exceeded += 1;
      skippedByBudget += 1;
      stopped = true;
    }
  }

  outer: for (
    let candidateIdx = 1;
    !stopped && candidateIdx < scanLimit;
    candidateIdx += 1
  ) {
    if (checkAbortOrAuthority()) {
      failuresOrTimeouts.aborted += 1;
      skippedByBudget += 1;
      break outer;
    }
    if (isExpired()) {
      failuresOrTimeouts.budget_exceeded += 1;
      skippedByBudget += 1;
      break outer;
    }

    const candidateText = readText(p0Items[candidateIdx]);
    if (
      candidateText === undefined ||
      candidateText.length > RECALL_DEDUP_TEXT_CHARS
    ) {
      continue;
    }

    // Pre-evaluate P0 hard-guard against ALL currently-kept earlier items.
    // If ANY kept earlier item is P0 hard-blocked with candidate `C`, VETO
    // folding `C` entirely so an alternate match (e.g. `A/C`) cannot discard
    // evidence protected against `B`.
    let vetoedByHardGuardReason: TrueHardGuardBlockReason | undefined;
    const candidatePairs: Array<{
      keptIdx: number;
      keptText: string;
      guard: HardGuardDecision;
    }> = [];

    for (let keptIdx = 0; keptIdx < candidateIdx; keptIdx += 1) {
      if (foldedIndices.has(keptIdx)) continue;
      if (checkAbortOrAuthority()) {
        failuresOrTimeouts.aborted += 1;
        skippedByBudget += 1;
        stopped = true;
        break outer;
      }
      if (isExpired()) {
        failuresOrTimeouts.budget_exceeded += 1;
        skippedByBudget += 1;
        stopped = true;
        break outer;
      }

      const keptText = readText(p0Items[keptIdx]);
      if (keptText === undefined) {
        continue;
      }
      // Constant-time oversized check: an oversized earlier retained item is
      // P0 hard-blocked with any candidate (`oversized_text`) and must veto
      // folding `C` rather than being skipped.
      if (keptText.length > RECALL_DEDUP_TEXT_CHARS) {
        vetoedByHardGuardReason = "oversized_text";
        break;
      }

      const guard = evaluateHardGuard(keptText, candidateText);
      if (guard.hardBlocked) {
        if (
          vetoedByHardGuardReason === undefined &&
          isTrueHardBlockReason(guard.reason as HardGuardBlockReason)
        ) {
          vetoedByHardGuardReason = guard.reason as TrueHardGuardBlockReason;
        }
        break;
      }
      if (guard.allowFold) continue;

      if (isSemanticNearDuplicateCandidate(keptText, candidateText)) {
        candidatePairs.push({ keptIdx, keptText, guard });
      }
    }

    if (vetoedByHardGuardReason !== undefined) {
      // Count each vetoed candidate accurately per reason (merged with P0 counts
      // via per-reason max below so repeated reasons are counted without double-counting P0).
      sweepHardGuardBlockedByReason[vetoedByHardGuardReason] =
        (sweepHardGuardBlockedByReason[vetoedByHardGuardReason] ?? 0) + 1;
      continue;
    }

    for (const pair of candidatePairs) {
      if (checkAbortOrAuthority()) {
        failuresOrTimeouts.aborted += 1;
        skippedByBudget += 1;
        stopped = true;
        break outer;
      }
      if (isExpired()) {
        failuresOrTimeouts.budget_exceeded += 1;
        skippedByBudget += 1;
        stopped = true;
        break outer;
      }

      eligiblePairs += 1;

      if (!runtimeAvailable) {
        failuresOrTimeouts.unavailable += 1;
        skippedByBudget += 1;
        stopped = true;
        break outer;
      }

      if (evaluatedPairs >= options.config.maxPairs) {
        failuresOrTimeouts.budget_exceeded += 1;
        skippedByBudget += 1;
        stopped = true;
        break outer;
      }

      const remainingTotalMs = Math.floor(deadlineMs - now());
      if (remainingTotalMs <= 0) {
        failuresOrTimeouts.budget_exceeded += 1;
        skippedByBudget += 1;
        stopped = true;
        break outer;
      }

      const limitedByTotalBudget = remainingTotalMs <= options.config.timeoutMs;
      const pairTimeoutMs = Math.min(
        options.config.timeoutMs,
        remainingTotalMs,
      );
      const outcome = await evaluateSemanticPairInternal(
        pair.keptText,
        candidateText,
        {
          decisions: options.decisions,
          agentId: options.agentId,
          threshold: options.config.threshold,
          timeoutMs: pairTimeoutMs,
          signal: options.signal,
          assertCurrent: options.assertCurrent,
          preEvaluatedGuard: pair.guard,
          passDeadlineMs: deadlineMs,
          now,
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

      // Veto late approval if abort/authority or monotonic deadline elapsed.
      if (outcome.status === "fold") {
        if (checkAbortOrAuthority()) {
          failuresOrTimeouts.aborted += 1;
          stopped = true;
          break outer;
        }
        if (isExpired()) {
          failuresOrTimeouts.budget_exceeded += 1;
          stopped = true;
          break outer;
        }

        // Identical simulation state in BOTH shadow and active modes.
        foldedIndices.add(candidateIdx);
        if (mode === "shadow") {
          shadowWouldFold += 1;
        } else {
          semanticFolded += 1;
        }
        break;
      }

      if (outcome.status === "fail_closed") {
        // When a pair timer was limited by remaining total budget (or the
        // monotonic deadline has now elapsed), timeout is TERMINAL for the pass.
        if (
          outcome.failureReason === "timeout" &&
          (limitedByTotalBudget || isExpired())
        ) {
          failuresOrTimeouts.budget_exceeded += 1;
          stopped = true;
          break outer;
        }
        failuresOrTimeouts[outcome.failureReason] += 1;
        if (
          outcome.failureReason === "aborted" ||
          outcome.failureReason === "budget_exceeded"
        ) {
          stopped = true;
          break outer;
        }
      }
    }
  }

  const finalResults =
    mode === "active" && foldedIndices.size > 0
      ? p0Items.filter((_, index) => !foldedIndices.has(index))
      : [...p0Items];

  const hardGuardBlockedByReason: Partial<
    Record<TrueHardGuardBlockReason, number>
  > = { ...p0HardGuardBlockedByReason };
  for (const [key, count] of Object.entries(sweepHardGuardBlockedByReason)) {
    const reason = key as TrueHardGuardBlockReason;
    if (typeof count === "number" && count > 0) {
      hardGuardBlockedByReason[reason] = Math.max(
        hardGuardBlockedByReason[reason] ?? 0,
        count,
      );
    }
  }
  const hardGuardBlocked = Object.values(hardGuardBlockedByReason).reduce(
    (sum, count) => sum + (count ?? 0),
    0,
  );

  const latencyMs = Math.max(0, Math.round(now() - startedAt));
  const divergenceVsBaseline =
    mode === "shadow" ? shadowWouldFold : semanticFolded;

  const telemetry: SemanticDedupTelemetry = {
    mode,
    candidates: p0.stats.candidates + eligiblePairs,
    p0Protected: p0.stats.protected,
    hardGuardBlocked,
    protectedByReason,
    hardGuardBlockedByReason,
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
