import type {
  OpenClawPluginApi,
  OpenClawMessage,
  PluginHookEvent,
  PluginHookAgentContext,
  PluginHookSessionContext,
} from "./types.js";
import type { ClientLifecycle } from "./client.js";
import type { RetainOutbox } from "./outbox.js";
import type { ResolvedConfig } from "./config.js";
import {
  compileSessionPatterns,
  shouldSkipSession,
} from "./session-patterns.js";
import { resolveMemoryBank } from "./bank-routing.js";
import { buildRetainRequest, prepareRetentionTranscript } from "./retain.js";
import { setCappedMapValue } from "./cache.js";
import {
  isInterSessionInternalEvent,
  isEphemeralOperationalText,
  isInternalOrOperationalTurnMessage,
  isUserTurnInitiator,
  isOpenClawTurnContextMessage,
  sliceLastTurnsByUserBoundary,
  withoutPluginSteering,
} from "./sanitize.js";
import { randomUUID } from "node:crypto";
import * as log from "./logger.js";
import { verbose as debug } from "./logger.js";
export function registerRetainHooks(
  api: OpenClawPluginApi,
  pluginConfig: ResolvedConfig,
  lifecycle: ClientLifecycle,
  outbox: RetainOutbox,
) {
  const turnCountBySession = new Map<string, number>();
  const skipRetainPatterns = compileSessionPatterns(
    pluginConfig.retain.skipSessions,
  );
  const runRetain = async (
    event: PluginHookEvent<"agent_end"> | PluginHookEvent<"session_end">,
    ctx: PluginHookAgentContext | undefined,
    retainOptions: {
      force?: boolean;
      endedTranscript?: PluginHookSessionContext["endedTranscript"];
    } = {},
  ): Promise<void> => {
    const force = retainOptions.force === true;
    const signal = lifecycle.signal;
    const retainLifecycleIsCurrent = () => !signal.aborted;
    if (!retainLifecycleIsCurrent()) return;
    try {
      // Avoid cross-session contamination: only use context carried by this event.
      const effectiveCtx = {
        ...ctx,
        sessionKey:
          ctx?.sessionKey ??
          ("sessionKey" in event ? event.sessionKey : undefined),
        sessionId:
          ctx?.sessionId ??
          ("sessionId" in event ? event.sessionId : undefined),
      };

      // Check if this is an inter-session / subagent completion internal event
      if (isInterSessionInternalEvent(effectiveCtx)) {
        debug(
          `[Hindsight Hook] Skipping retain: inter-session / internal subagent event (${effectiveCtx?.inputProvenance?.sourceTool ?? effectiveCtx?.inputProvenance?.kind ?? effectiveCtx?.trigger})`,
        );
        return;
      }

      if (
        effectiveCtx?.sessionKey?.startsWith("temp:") ||
        shouldSkipSession(effectiveCtx?.sessionKey, skipRetainPatterns)
      )
        return;
      const { bankId, identityError } = resolveMemoryBank(
        effectiveCtx,
        pluginConfig,
      );
      if (identityError !== undefined) {
        debug(`Skipping retain: ${identityError}`);
        return;
      }
      ctx?.assertMemoryAudienceCurrent?.();
      // `event.success === false` is a per-agent-end signal; session_end
      // doesn't carry it and a failed last turn shouldn't block the final
      // flush of preceding successful turns. (#1726)
      if (!force && "success" in event && event.success === false) {
        debug("[Hindsight Hook] Agent run failed, skipping retention");
        return;
      }

      const retainEveryN = pluginConfig.retain.everyNTurns;
      const sessionKey = effectiveCtx?.sessionKey ?? "session";
      const sessionId = effectiveCtx.sessionId;
      const fallbackTrackingKey = JSON.stringify([bankId, sessionKey]);
      const incarnationTrackingKey = sessionId
        ? JSON.stringify([bankId, sessionKey, sessionId])
        : fallbackTrackingKey;
      // Some emitters omit sessionId on agent_end. Capture that fallback at
      // the end boundary, before a successor reuses the same session key.
      const sessionTrackingKey =
        force && !turnCountBySession.has(incarnationTrackingKey)
          ? fallbackTrackingKey
          : incarnationTrackingKey;
      const endedTurnCount = force
        ? (turnCountBySession.get(sessionTrackingKey) ?? 0)
        : 0;
      let eventMessages = "messages" in event ? event.messages : undefined;
      if (force) {
        // Finalize the boundary even with no pending tail or reader. Otherwise
        // a duplicate old end could claim a successor's no-sessionId counter.
        turnCountBySession.delete(sessionTrackingKey);
        setCappedMapValue(turnCountBySession, incarnationTrackingKey, 0);
        const pendingTurns = endedTurnCount;
        if (retainEveryN <= 1 || pendingTurns % retainEveryN === 0) return;

        // Only the host can provide a stable ended-session boundary. Missing or
        // unavailable readers are explicit non-results; do not scan sessionFile
        // or use an ad-hoc messages payload to bypass the host's decision.
        const reader = retainOptions.endedTranscript;
        if (!reader?.available) {
          debug(
            `[Hindsight] session_end transcript unavailable: ${reader?.reason ?? "unsupported-host"}`,
          );
          return;
        }
        const tail = await reader.readTail({
          maxMessages: 1000,
          maxBytes: 2 * 1024 * 1024,
        });
        if (!retainLifecycleIsCurrent()) return;
        eventMessages = [...tail.messages];
        if (tail.truncated)
          log.warn("session_end transcript tail truncated by host limits");
      }

      const messages = Array.isArray(eventMessages)
        ? withoutPluginSteering(eventMessages as OpenClawMessage[])
        : [];
      if (messages.length === 0) {
        debug("[Hindsight Hook] No messages in event, skipping retention");
        return;
      }

      if (!force) {
        const lastUserMsg = [...messages].reverse().find(isUserTurnInitiator);
        if (!lastUserMsg && messages.some(isOpenClawTurnContextMessage)) return;
        if (lastUserMsg && isInternalOrOperationalTurnMessage(lastUserMsg)) {
          debug(
            "[Hindsight Hook] Skipping retain: current turn is an internal / operational message",
          );
          return;
        }
      }

      // Chunked retention: skip non-Nth turns and use a sliding window when firing
      let messagesToRetain = messages;
      let retainFullWindow = false;

      // session_end uses its captured count; successors own separate cadence.
      const turnCount = force
        ? endedTurnCount
        : (turnCountBySession.get(sessionTrackingKey) || 0) + 1;
      if (!force) {
        setCappedMapValue(turnCountBySession, sessionTrackingKey, turnCount);
      }

      if (retainEveryN > 1) {
        const cadenceBoundary = turnCount > 0 && turnCount % retainEveryN === 0;
        const unretainedTurns = turnCount % retainEveryN;

        if (force) {
          // session_end: only flush if there are un-retained turns since the
          // last cadence boundary. The most recent agent_end either already
          // retained (cadenceBoundary) or accumulated `unretainedTurns` turns
          // that would otherwise be lost when the session closes. (#1726)
          if (turnCount === 0 || cadenceBoundary) {
            debug(
              `[Hindsight Hook] session_end: nothing un-retained (turnCount=${turnCount}, retainEveryN=${retainEveryN}), skipping flush`,
            );
            return;
          }
          const overlapTurns = pluginConfig.retain.overlapTurns;
          const windowTurns = unretainedTurns + overlapTurns;
          messagesToRetain = sliceLastTurnsByUserBoundary(
            messages,
            windowTurns,
          );
          retainFullWindow = true;
          debug(
            `[Hindsight Hook] session_end: forced flush of ${unretainedTurns} un-retained turns (window: ${windowTurns} turns, ${messagesToRetain.length} messages)`,
          );
        } else {
          if (!cadenceBoundary) {
            const nextRetainAt =
              Math.ceil(turnCount / retainEveryN) * retainEveryN;
            debug(
              `[Hindsight Hook] Turn ${turnCount}/${retainEveryN}, skipping retain (next at turn ${nextRetainAt})`,
            );
            return;
          }

          // Sliding window in turns: N turns + configured overlap turns.
          // We slice by actual turn boundaries (user-role messages), so this
          // remains stable even when system/tool messages are present.
          const overlapTurns = pluginConfig.retain.overlapTurns;
          const windowTurns = retainEveryN + overlapTurns;
          messagesToRetain = sliceLastTurnsByUserBoundary(
            messages,
            windowTurns,
          );
          retainFullWindow = true;
          debug(
            `[Hindsight Hook] Turn ${turnCount}: chunked retain firing (window: ${windowTurns} turns, ${messagesToRetain.length} messages)`,
          );
        }
      }

      const retention = prepareRetentionTranscript(
        messagesToRetain,
        retainFullWindow,
      );
      if (!retention) {
        debug(
          "[Hindsight Hook] No messages to retain (filtered/short/no-user)",
        );
        return;
      }
      const { transcript, messageCount } = retention;

      if (isEphemeralOperationalText(transcript)) {
        debug(
          "[Hindsight Hook] Transcript is operational/ephemeral noise, skipping retention",
        );
        return;
      }

      // Persist before any client initialization or network await. Agent-scoped
      // registries never start services; they are producers, not retry workers.
      const retainRequest = buildRetainRequest(
        transcript,
        messageCount,
        effectiveCtx,
        pluginConfig,
        Date.now(),
        {
          turnIndex: turnCount,
          retentionScope: retainFullWindow ? "window" : "turn",
          windowTurns: retainFullWindow
            ? pluginConfig.retain.everyNTurns + pluginConfig.retain.overlapTurns
            : undefined,
          timeZone: api.config?.agents?.defaults?.userTimezone,
          operationId: randomUUID(),
        },
      );
      ctx?.hookInvocation?.assertActive();
      ctx?.assertMemoryAudienceCurrent?.();
      await outbox.enqueue(bankId, retainRequest, !force);
    } catch (error) {
      log.error("error retaining messages", error);
    }
  };

  // Hook signature: (event, ctx) where event has {messages, success, error?, durationMs?}
  api.on("agent_end", async (event, ctx) => {
    await runRetain(event, ctx);
  });

  // session_end fires once per OpenClaw session close. We force-flush so
  // short conversations (fewer turns than `retainEveryNTurns`) and the
  // un-retained tail of long conversations are not silently dropped. (#1726)
  api.on("session_end", async (event, ctx) => {
    await runRetain(event, ctx, {
      force: true,
      endedTranscript: ctx.endedTranscript,
    });
  });
  return () => turnCountBySession.clear();
}
