import type {
  DecisionBatch,
  DecisionRuntimeV1,
  UnavailableReason,
} from "openclaw/plugin-sdk/decisions";
import { verbose as debug } from "./logger.js";
import type { DecisionConfig } from "./types.js";

export const DECISION_CONTEXT_MAX_CHARS = 1000;
export const DECISION_CONTEXT_MAX_TOTAL_CHARS = 6000;
const LATEST_MESSAGE_MAX_CHARS = 4000;
const QUESTION_KEY = "needs_memory_recall";
// Only host reason codes are safe to log if a runtime returns a malformed outcome.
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
const QUESTIONS = {
  [QUESTION_KEY]: {
    type: "boolean",
    instructions:
      "Should the assistant search long-term memory for information missing from recentTurns before answering the latest user message?",
    criteria: {
      true: "Answering requires user-specific facts, personal preferences, people, routines, private setup/hosts/accounts, or prior history/decisions that are NOT already stated in recentTurns.",
      false:
        "Pure casual chitchat, greetings, emotional small talk, generic self-contained tasks, or short confirmations/approvals/continuations of an immediate action whose details are already present in recentTurns.",
    },
  },
} satisfies DecisionBatch["questions"];

export type DecisionContextTurn = { role: "user" | "assistant"; text: string };

export type RecallDecisionResult =
  | { status: "ok"; probability: number }
  | {
      status: "fallback";
      reason: "timeout" | "unavailable" | "error" | "invalid";
    };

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

export function resolveDecisionConfig(
  config: DecisionConfig | undefined,
): Required<DecisionConfig> {
  return {
    enabled: config?.enabled === true,
    threshold: inRange(config?.threshold, 0, 1) ? config.threshold : 0.5,
    timeoutMs: integerOrDefault(config?.timeoutMs, 100, 30_000, 1500),
    minChars: integerOrDefault(config?.minChars, 1, Infinity, 2),
  };
}

// Release the hook immediately on cancellation even if the provider is unwinding.
export async function waitForAbortableWork<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  let onAbort: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work, cancelled]);
  } finally {
    signal.removeEventListener("abort", onAbort!);
  }
}

export async function evaluateRecallDecision(
  decisions: DecisionRuntimeV1,
  latestUserMessage: string,
  recentTurns: DecisionContextTurn[],
  options: Pick<
    Parameters<DecisionRuntimeV1["evaluate"]>[1],
    "agentId" | "signal" | "timeoutMs" | "assertCurrent"
  >,
): Promise<RecallDecisionResult> {
  const assertCurrent = options.assertCurrent;
  options.signal.throwIfAborted();
  assertCurrent?.();
  const deadline = new AbortController();
  const authority = new AbortController();
  const timer = setTimeout(
    () =>
      deadline.abort(
        new DOMException("Decision gate timed out", "TimeoutError"),
      ),
    options.timeoutMs,
  );
  const signal = AbortSignal.any([
    options.signal,
    deadline.signal,
    authority.signal,
  ]);
  let outcome: Awaited<ReturnType<DecisionRuntimeV1["evaluate"]>>;
  try {
    signal.throwIfAborted();
    outcome = await waitForAbortableWork(
      decisions.evaluate(
        {
          state: {
            latestUserMessage: latestUserMessage.slice(
              0,
              LATEST_MESSAGE_MAX_CHARS,
            ),
            ...(recentTurns.length > 0 ? { recentTurns } : {}),
          },
          questions: QUESTIONS,
        },
        {
          ...options,
          purpose: "hindsight.auto_recall_gate",
          rubricVersion: "3",
          signal,
          assertCurrent:
            assertCurrent &&
            (() => {
              try {
                assertCurrent();
              } catch (error) {
                // Keep authority failures distinct even if the provider handles the exception.
                authority.abort({ error });
                throw error;
              }
            }),
        },
      ),
      signal,
    );
    signal.throwIfAborted();
  } catch (error) {
    options.signal.throwIfAborted();
    if (authority.signal.aborted) throw authority.signal.reason.error;
    assertCurrent?.();
    if (deadline.signal.aborted)
      return { status: "fallback", reason: "timeout" };
    if (error instanceof Error && error.name === "AbortError") throw error;
    return { status: "fallback", reason: "error" };
  } finally {
    clearTimeout(timer);
  }
  assertCurrent?.();
  if (outcome?.status === "unavailable" && typeof outcome.reason === "string") {
    debug(
      `decision unavailable: ${unavailableReasons.has(outcome.reason) ? outcome.reason : "unknown"}`,
    );
    return {
      status: "fallback",
      reason: outcome.reason === "deadline" ? "timeout" : "unavailable",
    };
  }
  const answer =
    outcome?.status === "ok"
      ? outcome.result?.answers?.[QUESTION_KEY]
      : undefined;
  if (answer?.type === "boolean" && inRange(answer.probabilityTrue, 0, 1)) {
    return { status: "ok", probability: answer.probabilityTrue };
  }
  return { status: "fallback", reason: "invalid" };
}
