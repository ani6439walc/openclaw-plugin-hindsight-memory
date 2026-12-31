import type {
  OpenClawPluginApi,
  PluginHookAgentContext,
  OpenClawMessage,
  MemoryResult,
  RecallResponse,
} from "./types.js";
import { createHash, randomUUID } from "node:crypto";
import { scopeClient, type ClientLifecycle } from "./client.js";
import { summarizeRecall } from "./recall-summary.js";
import {
  MISSING_SESSION_AUDIENCE,
  resolveMemoryBank,
  resolveSessionIdentity,
} from "./bank-routing.js";
import {
  compileSessionPatterns,
  shouldSkipSession,
} from "./session-patterns.js";
import type { ResolvedConfig } from "./config.js";
import { setCappedMapValue, readCached } from "./cache.js";
import {
  extractRecallQuery,
  extractMessageText,
  sliceLastTurnsByUserBoundary,
  isInterSessionInternalEvent,
  isEphemeralOperationalText,
  composeRecallQuery,
  truncateRecallQuery,
  filterInternalAndOperationalTurns,
} from "./sanitize.js";
import type {
  TurnContextContribution,
  TurnContextRequest,
} from "./turn-context-registry.js";
import { verbose as debug } from "./logger.js";
import * as log from "./logger.js";
import { emitAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";
import { recallDates } from "./recall-dates.js";
import { deduplicateRecallResultsWithStats } from "./recall-dedup.js";
import { deduplicateRecallResultsSemantic } from "./recall-semantic-dedup.js";
import {
  DECISION_CONTEXT_MAX_CHARS,
  DECISION_CONTEXT_MAX_TOTAL_CHARS,
  evaluateRecallDecision,
  waitForAbortableWork,
  type DecisionContextTurn,
  type RecallDecisionResult,
} from "./recall-decision-gate.js";
type PreparedRecall = { contextMessage: string; itemsCount: number };
const RECALL_HOOK_TIMEOUT_MARGIN_MS = 5_000;
const RAW_RECALL_PREAMBLE =
  "Retrieved memories from past conversations. Use only the entries that help answer the current request.";
const SUMMARY_RECALL_PREAMBLE = "Selected memories from past conversations.";
const CORRECTION_GUIDANCE =
  "The user's latest explicit instructions and corrections take precedence over older memories.";
const SUMMARY_LOOKUP_GUIDANCE =
  'This summary is lossy. Do not guess or invent missing details such as file paths, flags, commands, or exact configuration values. If you need an exact detail from a recalled memory, call memory_recall({"memory_id":"ID"}) using the UUID after memory: in its citation. Verify current state against live evidence when needed.';

export function formatCurrentTimeForRecall(
  date = new Date(),
  timeZone?: string,
): string {
  const options: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "longOffset",
  };
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", { ...options, timeZone });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    formatter = new Intl.DateTimeFormat("en-US", options);
  }
  const parts = Object.fromEntries(
    formatter.formatToParts(date).map(({ type, value }) => [type, value]),
  );
  const offset = parts.timeZoneName.replace(/^GMT(?:\+00:00)?/, "UTC");
  return `Current time (${offset}): ${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}
function formatOccurredWindow(
  start: string | null | undefined,
  end: string | null | undefined,
): string {
  if (start && end) {
    return start === end
      ? ` [occurred: ${start}]`
      : ` [occurred: ${start} → ${end}]`;
  }
  if (start) return ` [occurred from: ${start}]`;
  if (end) return ` [occurred until: ${end}]`;
  return "";
}

export function formatMemories(results: MemoryResult[]): string {
  if (!results || results.length === 0) return "";
  return results
    .map((r) => {
      const type = r.type ? ` [${r.type}]` : "";
      const dates = recallDates(r);
      const date = dates.mentioned ? ` (${dates.mentioned})` : "";
      const occurred = formatOccurredWindow(dates.start, dates.end);
      const doc = r.document_id ? ` [doc:${r.document_id}]` : "";
      return [`- ${r.text}${type}${date}${occurred}${doc}`, dates.anchor]
        .filter(Boolean)
        .join(" ");
    })
    .join("\n\n");
}

function collectDecisionContext(
  conversation: OpenClawMessage[],
  latestUserMessage: string,
  recallContextTurns: number,
): DecisionContextTurn[] {
  const cleanText = (message: OpenClawMessage) =>
    extractRecallQuery(extractMessageText(message.content), undefined, 1);

  let priorMessages = conversation;
  // Remove the current request before counting preceding user turns.
  for (let index = conversation.length - 1; index >= 0; index--) {
    const message = conversation[index];
    if (message?.role !== "user" && message?.role !== "assistant") continue;
    const text = cleanText(message);
    if (!text) continue;
    if (message.role === "user" && text === latestUserMessage) {
      priorMessages = [
        ...conversation.slice(0, index),
        ...conversation.slice(index + 1),
      ];
    }
    break;
  }

  const contextualMessages: OpenClawMessage[] = sliceLastTurnsByUserBoundary(
    priorMessages,
    recallContextTurns,
    true,
  );
  const recent: DecisionContextTurn[] = [];
  let remainingChars = DECISION_CONTEXT_MAX_TOTAL_CHARS;
  for (
    let index = contextualMessages.length - 1;
    index >= 0 && remainingChars > 0;
    index--
  ) {
    const message = contextualMessages[index];
    const role = message?.role;
    if (role !== "user" && role !== "assistant") continue;
    const text = cleanText(message)?.slice(
      0,
      Math.min(DECISION_CONTEXT_MAX_CHARS, remainingChars),
    );
    if (!text) continue;
    recent.push({ role, text });
    remainingChars -= text.length;
  }
  return recent.reverse();
}

export function createRecall(
  api: OpenClawPluginApi,
  pluginConfig: ResolvedConfig,
  lifecycle: ClientLifecycle,
) {
  const skipRecallPatterns = compileSessionPatterns(
    pluginConfig.recall.skipSessions,
  );
  const hookTimeoutMs =
    pluginConfig.recall.timeoutMs + RECALL_HOOK_TIMEOUT_MARGIN_MS;
  const inflightRecalls = new Map<string, Promise<RecallResponse>>();
  const recallResultByRunId = new Map<string, PreparedRecall | null>();
  let shadowAbort = new AbortController();
  const pendingShadowDedup = new Set<Promise<void>>();
  async function prepareHindsightTurnContext(
    event: {
      prompt: string;
      currentUserMessage?: string;
      messages: readonly unknown[];
    },
    ctx: PluginHookAgentContext,
    request?: Pick<TurnContextRequest, "budgetMs" | "signal"> & {
      onMissingAudience?: () => void;
    },
  ): Promise<TurnContextContribution | null> {
    const hookStarted = performance.now();
    const settings = api.config.plugins?.entries?.["hindsight-memory"]?.hooks;
    const configuredBudgetMs =
      settings?.timeouts?.before_prompt_build ??
      settings?.timeoutMs ??
      hookTimeoutMs;
    const budgetMs = Math.min(
      request?.budgetMs ?? configuredBudgetMs,
      configuredBudgetMs,
    );
    const remainingBudgetMs = () =>
      Math.floor(budgetMs - (performance.now() - hookStarted));
    const contribution = (
      result?: PreparedRecall | null,
    ): TurnContextContribution | null =>
      result
        ? {
            ephemeralContext: result.contextMessage,
            telemetry: {
              status: "injected",
              durationMs: Math.round(performance.now() - hookStarted),
              chars: result.contextMessage.length,
              itemsCount: result.itemsCount,
            },
          }
        : null;
    const signal = request
      ? AbortSignal.any([lifecycle.signal, request.signal])
      : lifecycle.signal;
    const isCurrentRecall = () => !signal.aborted;
    if (!isCurrentRecall()) return null;
    const assertCurrent = () => {
      signal.throwIfAborted();
      ctx.hookInvocation?.assertActive();
      ctx.assertMemoryAudienceCurrent?.();
    };
    let finishStage: (terminal: {
      state: "completed" | "failed" | "cancelled" | "skipped";
      resultCount?: number;
      reason?: "timeout" | "error" | "service_stopped" | "client_unavailable";
    }) => void = () => {};
    const cancellationReason = () =>
      signal.reason?.name === "TimeoutError" ? "timeout" : "service_stopped";
    const cancelStage = () =>
      finishStage({
        state: "cancelled",
        reason: cancellationReason(),
      });
    try {
      // Check if this is an inter-session / subagent completion internal event
      if (isInterSessionInternalEvent(ctx)) {
        debug(
          `[Hindsight] Skipping recall: inter-session / internal subagent event (${ctx?.inputProvenance?.sourceTool ?? ctx?.inputProvenance?.kind ?? ctx?.trigger})`,
        );
        return null;
      }

      assertCurrent();
      const sessionKey = ctx?.sessionKey;
      if (
        sessionKey?.startsWith("temp:") ||
        shouldSkipSession(sessionKey, skipRecallPatterns)
      )
        return null;
      const sessionKeyForCache = sessionKey;
      const { bankId, identityError } = resolveMemoryBank(ctx, pluginConfig);
      if (identityError !== undefined) {
        if (identityError === MISSING_SESSION_AUDIENCE)
          request?.onMissingAudience?.();
        debug(`Skipping recall: ${identityError}`);
        return null;
      }
      const resolvedCtxForRecall = resolveSessionIdentity(ctx);
      debug(
        `[Hindsight] before_prompt_build - bank: ${bankId}, channel: ${resolvedCtxForRecall?.messageProvider}/${resolvedCtxForRecall?.channelId}`,
      );
      debug(`[Hindsight] event keys: ${Object.keys(event).join(", ")}`);
      // A present empty request means image-only input or continuation. Never
      // reconstruct it from history or runtime context in the prepared prompt.
      const currentRequest = event.currentUserMessage;
      const extracted = extractRecallQuery(
        currentRequest,
        currentRequest === undefined ? event.prompt : undefined,
        1,
      );
      if (!extracted || isEphemeralOperationalText(extracted)) return null;

      // Progress is best-effort telemetry and shares one ID across stages.
      const hindsightMemoryRecallId = randomUUID();
      const emitHindsightMemoryEvent = (
        stage: "decision" | "recall" | "summary",
        details: Record<string, unknown>,
      ) => {
        try {
          if (!ctx?.runId) return;
          ctx.hookInvocation?.assertActive();
          if (stage === "decision") ctx.assertMemoryAudienceCurrent?.();
          const emitted = emitAgentEvent({
            runId: ctx.runId,
            stream: "plugin:hindsight-memory",
            sessionKey: sessionKeyForCache,
            data: {
              kind: `hindsight-memory.${stage}`,
              pluginId: "hindsight-memory",
              recallId: hindsightMemoryRecallId,
              ...(sessionKeyForCache === undefined
                ? {}
                : { sessionKey: sessionKeyForCache }),
              ...details,
            },
          });
          void Promise.resolve(emitted).catch(() => {});
        } catch {
          // Failed subscribers must not interrupt recall.
        }
      };
      const decision = pluginConfig.recall.decision;
      const effectiveMinChars = decision.enabled
        ? decision.minChars
        : pluginConfig.recall.minTriggerChars;
      if (extracted.length < effectiveMinChars) {
        emitHindsightMemoryEvent("recall", {
          state: "skipped",
          reason: decision.enabled
            ? "below_min_chars"
            : "below_min_trigger_chars",
          durationMs: 0,
        });
        return null;
      }

      // Hook summaries retain their existing model-specific cache. CE reuses
      // the prepared evidence for the same request across failover models.
      const runRecallCacheKey = ctx?.runId?.trim()
        ? JSON.stringify([
            ctx.runId.trim(),
            bankId,
            ...(pluginConfig.recall.summary.enabled
              ? [
                  createHash("sha256").update(extracted).digest("hex"),
                  ...(request ? [] : [ctx.modelProviderId, ctx.modelId]),
                ]
              : []),
          ])
        : undefined;
      if (runRecallCacheKey && recallResultByRunId.has(runRecallCacheKey)) {
        const cachedRunResult = readCached(
          recallResultByRunId,
          runRecallCacheKey,
        );
        debug(
          `[Hindsight] Reusing cached recall result for runId ${ctx?.runId} (bank: ${bankId})`,
        );
        return contribution(cachedRunResult);
      }
      const recallContextTurns = pluginConfig.recall.contextTurns;
      let conversation: OpenClawMessage[] | undefined;
      if (decision.enabled) {
        const decisions = api.runtime?.decisions;
        const agentId = resolvedCtxForRecall?.agentId;
        let result:
          | RecallDecisionResult
          | { status: "fallback"; reason: "missing_runtime" } = {
          status: "fallback",
          reason: "missing_runtime",
        };
        let durationMs = 0;
        if (typeof decisions?.evaluate === "function" && agentId) {
          let recentTurns: DecisionContextTurn[] = [];
          if (recallContextTurns > 1) {
            conversation = filterInternalAndOperationalTurns(
              event.messages as OpenClawMessage[],
            );
            recentTurns = collectDecisionContext(
              conversation,
              extracted,
              recallContextTurns,
            );
          }
          const remainingMs = remainingBudgetMs();
          if (remainingMs <= 0) return null;
          const decisionStarted = Date.now();
          const decisionDurationMs = () =>
            Math.max(0, Date.now() - decisionStarted);
          const cancelDecision = () =>
            emitHindsightMemoryEvent("decision", {
              state: "cancelled",
              reason: cancellationReason(),
              durationMs: decisionDurationMs(),
            });
          try {
            assertCurrent();
            signal.addEventListener("abort", cancelDecision, { once: true });
            emitHindsightMemoryEvent("decision", { state: "started" });
            assertCurrent();
            result = await evaluateRecallDecision(
              decisions,
              extracted,
              recentTurns,
              {
                agentId,
                timeoutMs: Math.min(decision.timeoutMs, remainingMs),
                signal,
                assertCurrent,
              },
            );
            assertCurrent();
          } catch {
            return null;
          } finally {
            signal.removeEventListener("abort", cancelDecision);
          }
          durationMs = decisionDurationMs();
          if (remainingBudgetMs() <= 0) {
            emitHindsightMemoryEvent("decision", {
              state: "cancelled",
              reason: "timeout",
              durationMs,
            });
            return null;
          }
        }
        if (result.status === "ok") {
          const belowThreshold = result.probability < decision.threshold;
          emitHindsightMemoryEvent("decision", {
            state: "completed",
            outcome: belowThreshold ? "skip" : "allow",
            ...(belowThreshold && { reason: "below_threshold" }),
            probability: result.probability,
            threshold: decision.threshold,
            durationMs,
          });
          if (belowThreshold) return null;
        } else {
          const fallbackAction =
            extracted.length < pluginConfig.recall.minTriggerChars
              ? "skip"
              : "recall";
          emitHindsightMemoryEvent("decision", {
            state: "completed",
            outcome: "fallback",
            reason: result.reason,
            fallbackAction,
            durationMs,
          });
          if (fallbackAction === "skip") return null;
        }
        assertCurrent();
        // Another hook invocation for this run may have finished during Decision.
        if (runRecallCacheKey && recallResultByRunId.has(runRecallCacheKey)) {
          return contribution(
            readCached(recallResultByRunId, runRecallCacheKey),
          );
        }
      }
      debug(
        `[Hindsight] extractRecallQuery result length: ${extracted.length}`,
      );
      const recallMaxQueryChars = pluginConfig.recall.maxQueryChars;
      const sessionMessages = event.messages;
      const messageCount = sessionMessages.length;
      if (recallContextTurns > 1 && messageCount === 0) {
        debug(
          "[Hindsight] recallContextTurns > 1 but event.messages is empty — prior context unavailable at before_agent_start for this provider",
        );
      }
      const composedPrompt = composeRecallQuery(
        extracted,
        conversation ??
          (recallContextTurns > 1
            ? filterInternalAndOperationalTurns(
                sessionMessages as OpenClawMessage[],
              )
            : undefined),
        recallContextTurns,
        true,
      );
      let prompt = truncateRecallQuery(
        composedPrompt,
        extracted,
        recallMaxQueryChars,
      );

      // Final defensive cap
      if (prompt.length > recallMaxQueryChars) {
        prompt = prompt.substring(0, recallMaxQueryChars);
      }

      let stage: "recall" | "summary" = "recall";
      const recallStartedAt = Date.now();
      let stageStarted = recallStartedAt;
      let stageFinished = false;
      finishStage = (terminal) => {
        if (stageFinished) return;
        stageFinished = true;
        const finishedAt = Date.now();
        emitHindsightMemoryEvent(stage, {
          ...terminal,
          durationMs: Math.max(0, finishedAt - stageStarted),
          ...(stage === "summary" && {
            totalDurationMs: Math.max(0, finishedAt - recallStartedAt),
          }),
        });
      };
      emitHindsightMemoryEvent(stage, { state: "started" });
      signal.addEventListener("abort", cancelStage, {
        once: true,
      });
      if (!isCurrentRecall()) {
        cancelStage();
        return null;
      }

      let rawClient;
      try {
        rawClient = await waitForAbortableWork(lifecycle.ready(), signal);
      } catch (error) {
        if (signal.aborted) throw error;
        log.warn("recall initialization failed: " + String(error));
        finishStage({ state: "skipped", reason: "client_unavailable" });
        return null;
      }
      assertCurrent();
      const client = scopeClient(rawClient, bankId);

      if (!decision.enabled) {
        debug(
          `[Hindsight] Auto-recall for bank ${bankId}, full query:\n---\n${prompt}\n---`,
        );
      }

      // Hook calls share a service lifetime. CE requests have independent cancellation.
      const normalizedPrompt = prompt.trim().toLowerCase().replace(/\s+/g, " ");
      const queryHash = createHash("sha256")
        .update(normalizedPrompt)
        .digest("hex")
        .slice(0, 16);
      const recallKey = `${bankId}::${queryHash}`;
      const existing = request ? undefined : inflightRecalls.get(recallKey);
      let recallPromise: Promise<RecallResponse>;
      if (existing) {
        debug(`[Hindsight] Reusing in-flight recall for bank ${bankId}`);
        recallPromise = existing;
      } else {
        const recallTimeoutMs = pluginConfig.recall.timeoutMs;
        recallPromise = client.recall(
          {
            query: prompt,
            maxTokens: pluginConfig.recall.maxTokens || 1024,
            budget: pluginConfig.recall.budget,
            types: pluginConfig.recall.types,
            minScores: pluginConfig.recall.minScores,
          },
          recallTimeoutMs,
          signal,
        );
        if (!request) {
          inflightRecalls.set(recallKey, recallPromise);
          void recallPromise
            .catch(() => {})
            .finally(() => {
              // An old generation can settle after start() installed a successor.
              if (inflightRecalls.get(recallKey) === recallPromise)
                inflightRecalls.delete(recallKey);
            });
        }
      }

      const response = await recallPromise;
      if (!isCurrentRecall()) {
        cancelStage();
        return null;
      }
      assertCurrent();
      if (!response.results || response.results.length === 0) {
        if (runRecallCacheKey) {
          setCappedMapValue(recallResultByRunId, runRecallCacheKey, null);
        }
        finishStage({ state: "completed", resultCount: 0 });
        debug("[Hindsight] No memories found for auto-recall");
        return null;
      }

      // Fold exact and hard-guard-verified near-duplicates before the topK cap
      // so repeated copies cannot crowd out later distinct results.
      const p0Dedup = deduplicateRecallResultsWithStats(response.results);
      let folded = p0Dedup.results;
      const dedupStats = p0Dedup.stats;
      if (dedupStats.folded > 0 || dedupStats.protected > 0) {
        debug(`[Hindsight] Recall dedup: ${JSON.stringify(dedupStats)}`);
      }
      if (
        pluginConfig.recall.semanticDedup.enabled &&
        pluginConfig.recall.semanticDedup.mode === "active"
      ) {
        const semanticBudgetMs = Math.min(
          pluginConfig.recall.semanticDedup.totalBudgetMs,
          Math.max(0, remainingBudgetMs() - 250),
        );
        const semanticDedup = await deduplicateRecallResultsSemantic(
          response.results,
          {
            p0Baseline: p0Dedup,
            config: pluginConfig.recall.semanticDedup,
            decisions: api.runtime?.decisions,
            agentId: resolvedCtxForRecall?.agentId,
            signal,
            totalBudgetMs: semanticBudgetMs,
            assertCurrent,
          },
        );
        if (!isCurrentRecall()) {
          cancelStage();
          return null;
        }
        assertCurrent();
        folded = semanticDedup.results;
        log.info(
          `[Hindsight] Recall semantic dedup: ${JSON.stringify(semanticDedup.telemetry)}`,
        );
      }
      const launchShadowSemanticDedup = () => {
        if (
          !pluginConfig.recall.semanticDedup.enabled ||
          pluginConfig.recall.semanticDedup.mode !== "shadow"
        ) {
          return;
        }
        const shadowSignal = AbortSignal.any([
          lifecycle.signal,
          shadowAbort.signal,
        ]);
        if (shadowSignal.aborted) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let settled = false;
        let resolveTask!: () => void;
        const shadowTask = new Promise<void>((resolve) => {
          resolveTask = () => {
            if (settled) return;
            settled = true;
            resolve();
          };
        });
        const cleanup = () => {
          if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
          shadowSignal.removeEventListener("abort", onAbort);
          pendingShadowDedup.delete(shadowTask);
          resolveTask();
        };
        const onAbort = () => {
          cleanup();
        };
        shadowSignal.addEventListener("abort", onAbort, { once: true });
        // Defer the ENTIRE shadow pass (guard/lexical scan + Decision Runtime)
        // to a later event-loop turn so recall returns strictly before shadow starts.
        timer = setTimeout(() => {
          timer = undefined;
          if (shadowSignal.aborted) {
            cleanup();
            return;
          }
          void deduplicateRecallResultsSemantic(response.results, {
            p0Baseline: p0Dedup,
            config: pluginConfig.recall.semanticDedup,
            decisions: api.runtime?.decisions,
            agentId: resolvedCtxForRecall?.agentId,
            signal: shadowSignal,
            totalBudgetMs: pluginConfig.recall.semanticDedup.totalBudgetMs,
            assertCurrent: ctx.assertMemoryAudienceCurrent,
          })
            .then((semanticDedup) => {
              if (shadowSignal.aborted) return;
              log.info(
                `[Hindsight] Recall semantic dedup: ${JSON.stringify(semanticDedup.telemetry)}`,
              );
            })
            .catch(() => {
              // Shadow mode runs off the critical path; never leak unhandled rejections.
            })
            .finally(cleanup);
        }, 0);
        timer.unref?.();
        pendingShadowDedup.add(shadowTask);
      };
      const results = pluginConfig.recall.topK
        ? folded.slice(0, pluginConfig.recall.topK)
        : folded;

      finishStage({
        state: "completed",
        resultCount: results.length,
      });
      let memoriesFormatted: string | null;
      let hasSummary = false;
      if (pluginConfig.recall.summary.enabled) {
        stage = "summary";
        stageStarted = Date.now();
        stageFinished = false;
        emitHindsightMemoryEvent(stage, { state: "started" });
        // The host expires the whole hook, including client setup and recall.
        // Reserve time to return raw evidence if the summary is late.
        const remainingMs = Math.max(0, remainingBudgetMs() - 250);
        const deadline = AbortSignal.timeout(remainingMs);
        const summarySignal = AbortSignal.any([signal, deadline]);
        try {
          if (remainingMs <= 0)
            throw new DOMException("Hook budget exhausted", "TimeoutError");
          const agentId = resolvedCtxForRecall?.agentId;
          if (!agentId) throw new Error("Missing summary agent identity");
          assertCurrent();
          summarySignal.throwIfAborted();
          memoriesFormatted = await waitForAbortableWork(
            summarizeRecall({
              api,
              agentId,
              model: pluginConfig.recall.summary.model,
              currentRun: ctx,
              latestUserMessage: extracted,
              results,
              signal: summarySignal,
            }),
            summarySignal,
          );
          assertCurrent();
          summarySignal.throwIfAborted();
          hasSummary = memoriesFormatted !== null;
          finishStage({
            state: "completed",
            resultCount: memoriesFormatted === null ? 0 : 1,
          });
        } catch (error) {
          assertCurrent();
          const timedOut =
            deadline.aborted ||
            (error instanceof Error && error.name === "TimeoutError");
          finishStage({
            state: "failed",
            reason: timedOut ? "timeout" : "error",
          });
          log.warn(
            `Auto-recall summary ${timedOut ? "timed out" : "failed"}; using recalled memories`,
          );
          memoriesFormatted = formatMemories(results);
        }
        if (memoriesFormatted === null) {
          if (runRecallCacheKey)
            setCappedMapValue(recallResultByRunId, runRecallCacheKey, null);
          launchShadowSemanticDedup();
          return null;
        }
      } else {
        memoriesFormatted = formatMemories(results);
      }

      const preamble = hasSummary
        ? SUMMARY_RECALL_PREAMBLE
        : RAW_RECALL_PREAMBLE;
      const contextMessage = `<hindsight_memory_plugin>
${preamble} ${CORRECTION_GUIDANCE}${hasSummary ? " " + SUMMARY_LOOKUP_GUIDANCE : ""}
${formatCurrentTimeForRecall(new Date(), api.config?.agents?.defaults?.userTimezone)}

${memoriesFormatted}
</hindsight_memory_plugin>`;

      debug(
        `[Hindsight] Auto-recall: Injecting ${results.length} memories from bank ${bankId}`,
      );
      log.info(
        `injecting memory context from ${results.length} recalled results (bank: ${bankId})`,
      );

      const prepared = { contextMessage, itemsCount: results.length };
      if (runRecallCacheKey)
        setCappedMapValue(recallResultByRunId, runRecallCacheKey, prepared);
      launchShadowSemanticDedup();
      return contribution(prepared);
    } catch (error) {
      if (!isCurrentRecall()) {
        cancelStage();
      } else {
        finishStage({
          state: "failed",
          reason:
            error instanceof DOMException && error.name === "TimeoutError"
              ? "timeout"
              : "error",
        });
      }
      if (error instanceof DOMException && error.name === "TimeoutError") {
        log.warn(
          `[Hindsight] Auto-recall timed out after ${pluginConfig.recall.timeoutMs}ms, skipping memory injection`,
        );
      } else if (error instanceof Error && error.name === "AbortError") {
        // An AbortError now has two sources. The deadline is handled above as a
        // TimeoutError; this branch is reached when the service was stopped or
        // restarted mid-recall, which is not a timeout — quoting recallTimeoutMs
        // there reports a deadline that never elapsed, with a number unrelated
        // to the time actually spent. (#4450)
        if (lifecycle.signal.aborted || signal.aborted) {
          debug(
            "[Hindsight] Auto-recall cancelled: service stopped, skipping memory injection",
          );
        } else {
          log.warn(
            `[Hindsight] Auto-recall aborted after ${pluginConfig.recall.timeoutMs}ms, skipping memory injection`,
          );
        }
      } else {
        log.error("auto-recall error", error);
      }
      return null;
    } finally {
      signal.removeEventListener("abort", cancelStage);
    }
  }
  return {
    hookTimeoutMs,
    prepareHindsightTurnContext,
    clear() {
      inflightRecalls.clear();
      recallResultByRunId.clear();
      shadowAbort.abort(new DOMException("Recall cleared", "AbortError"));
      shadowAbort = new AbortController();
      pendingShadowDedup.clear();
    },
  };
}
