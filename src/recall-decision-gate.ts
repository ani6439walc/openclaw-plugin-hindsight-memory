import type {
  DecisionBatch,
  DecisionRuntimeV1,
} from "openclaw/plugin-sdk/decisions";
import type { DecisionGateConfig } from "./types.js";

export const DECISION_CONTEXT_MAX_CHARS = 500;
const LATEST_MESSAGE_MAX_CHARS = 4000;
const QUESTION_KEY = "needs_memory_recall";
const QUESTIONS = {
  [QUESTION_KEY]: {
    type: "boolean",
    instructions:
      "Should the assistant search long-term memory before answering the latest user message?",
    criteria: {
      true: "The message references or depends on past conversations, user-specific facts, personal preferences, people, routines, private setup/hosts/accounts, or prior decisions and ongoing projects.",
      false:
        "Pure casual chitchat, greetings, acknowledgements, emotional small talk, or generic self-contained tasks that do not need user-specific history or private facts.",
    },
  },
} satisfies DecisionBatch["questions"];

export type DecisionContextTurn = { role: "user" | "assistant"; text: string };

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

export function resolveDecisionGate(
  config: DecisionGateConfig | undefined,
): Required<DecisionGateConfig> {
  return {
    enabled: config?.enabled === true,
    threshold: inRange(config?.threshold, 0, 1) ? config.threshold : 0.5,
    timeoutMs: integerOrDefault(config?.timeoutMs, 100, 30_000, 1500),
    minChars: integerOrDefault(config?.minChars, 1, Infinity, 2),
    contextTurns: integerOrDefault(config?.contextTurns, 0, 5, 2),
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
): Promise<number | undefined> {
  const deadline = new AbortController();
  const timer = setTimeout(
    () =>
      deadline.abort(
        new DOMException("Decision gate timed out", "TimeoutError"),
      ),
    options.timeoutMs,
  );
  const signal = AbortSignal.any([options.signal, deadline.signal]);
  try {
    signal.throwIfAborted();
    const outcome = await waitForAbortableWork(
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
          rubricVersion: "1",
          signal,
        },
      ),
      signal,
    );
    signal.throwIfAborted();
    const answer =
      outcome?.status === "ok"
        ? outcome.result?.answers?.[QUESTION_KEY]
        : undefined;
    if (answer?.type === "boolean" && inRange(answer.probabilityTrue, 0, 1)) {
      return answer.probabilityTrue;
    }
  } catch (error) {
    options.signal.throwIfAborted();
    if (
      !deadline.signal.aborted &&
      error instanceof Error &&
      error.name === "AbortError"
    )
      throw error;
    // The gate's own deadline and provider failures use the legacy length check.
  } finally {
    clearTimeout(timer);
  }
  return undefined;
}
