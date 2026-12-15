import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import type { OpenClawPluginApi, PluginHookHandler } from "./types.js";
import {
  getOrCreateTurnContextRegistry,
  hashTurnPrompt,
} from "./turn-context-registry.js";
import { resolveMemoryBank } from "./bank-routing.js";
import { getPluginConfig } from "./config.js";
import { registerKnowledgeTools } from "./knowledge-tools.js";
import { registerRetainHooks } from "./retain-hooks.js";
import { createRecall } from "./recall.js";
import { RetainOutbox } from "./outbox.js";
import { ClientLifecycle } from "./client.js";
import { configureLogger, setApiLogger } from "./logger.js";

const registered = new WeakSet<OpenClawPluginApi>();
function registerPlugin(api: OpenClawPluginApi) {
  if (registered.has(api)) return;
  const pluginConfig = getPluginConfig(api);
  const full =
    api.registrationMode === undefined || api.registrationMode === "full";
  if (full) {
    if (api.logger) setApiLogger(api.logger);
    configureLogger({ logLevel: pluginConfig.logging.level });
  }
  const lifecycle = new ClientLifecycle(pluginConfig);
  const outbox = new RetainOutbox(lifecycle);
  const { hookTimeoutMs, prepareHindsightTurnContext, clear } = createRecall(
    api,
    pluginConfig,
    lifecycle,
  );
  const clearRetain = registerRetainHooks(api, pluginConfig, lifecycle, outbox);
  const usesContextEngine =
    full && pluginConfig.recall.turnContextMode !== "hook";
  let unregisterContributor: (() => void) | undefined;
  // The v1 registry records every null contribution as skipped. Keep the
  // missing-audience exception local to this registration and assembly.
  const deferred: { assemblyId: string; sessionId: string; runId?: string }[] =
    [];
  function deferredIndex(
    assemblyId: string,
    sessionId?: string,
    runId?: string,
  ) {
    return deferred.findIndex(
      (entry) =>
        entry.assemblyId === assemblyId &&
        (sessionId
          ? entry.sessionId === sessionId
          : !!runId && entry.runId === runId),
    );
  }
  let disposed = false;
  function registerContributor() {
    if (!usesContextEngine || unregisterContributor || disposed) return;
    const lifetime = new AbortController();
    const unregister = getOrCreateTurnContextRegistry().register({
      id: "hindsight-memory",
      priority: 10,
      prepareTurnContext(request) {
        if (lifetime.signal.aborted) return Promise.resolve(null);
        const { run } = request;
        // A request may override captured run metadata. Only inherit authority
        // from the run when its supplied identity still agrees with this request.
        const sameRun =
          !!run?.sessionId?.trim() &&
          run.sessionId === request.sessionId &&
          !(
            request.sessionKey &&
            run?.sessionKey &&
            request.sessionKey !== run.sessionKey
          ) &&
          !(request.agentId && run?.agentId && request.agentId !== run.agentId);
        const audienceSource =
          request.memoryAudience !== undefined
            ? request
            : sameRun
              ? run
              : undefined;
        const previous = deferredIndex(request.assemblyId, request.sessionId);
        if (previous >= 0) deferred.splice(previous, 1);
        return prepareHindsightTurnContext(
          request,
          {
            sessionKey: request.sessionKey ?? run?.sessionKey,
            sessionId: request.sessionId,
            agentId: request.agentId ?? run?.agentId,
            memoryAudience: audienceSource?.memoryAudience,
            assertMemoryAudienceCurrent: () => {
              request.assertMemoryAudienceCurrent?.();
              if (
                sameRun &&
                run?.assertMemoryAudienceCurrent !==
                  request.assertMemoryAudienceCurrent
              )
                run?.assertMemoryAudienceCurrent?.();
            },
            runId: run?.runId,
            modelId: request.modelId,
            modelProviderId: request.modelProviderId,
            trigger: run?.trigger,
            channelId: run?.channelId ?? run?.chatId ?? run?.channel,
            messageProvider: run?.messageProvider ?? run?.channel,
            senderId: run?.senderId,
            accountId: run?.accountId,
            workspaceDir: request.workspaceDir ?? run?.workspaceDir,
          },
          {
            onMissingAudience() {
              if (pluginConfig.recall.turnContextMode !== "auto") return;
              deferred.push({
                assemblyId: request.assemblyId,
                sessionId: request.sessionId,
                runId: run?.runId,
              });
              if (deferred.length > 512) deferred.shift();
            },
            budgetMs: request.budgetMs,
            signal: AbortSignal.any([request.signal, lifetime.signal]),
          },
        );
      },
    });
    unregisterContributor = () => {
      unregister();
      lifetime.abort();
      unregisterContributor = undefined;
    };
  }

  function stop() {
    lifecycle.stop();
    outbox.stop();
    clear();
    clearRetain();
    deferred.length = 0;
    unregisterContributor?.();
  }
  api.lifecycle?.onDispose?.(() => {
    disposed = true;
    stop();
    registered.delete(api);
  });
  api.registerService({
    id: "hindsight-memory",
    async start() {
      if (disposed) return;
      lifecycle.reset();
      clear();
      clearRetain();
      deferred.length = 0;
      registerContributor();
      outbox.start();
      await lifecycle.ready();
    },
    async stop() {
      stop();
    },
  });
  const beforePromptBuild: PluginHookHandler<"before_prompt_build"> = async (
    event,
    ctx,
  ) => {
    if (usesContextEngine) {
      const attempted = getOrCreateTurnContextRegistry().wasAttempted({
        contributorId: "hindsight-memory",
        runId: ctx?.runId,
        sessionId: ctx?.sessionId,
        sessionKey: ctx?.sessionKey,
        promptHash: hashTurnPrompt(event.currentUserMessage ?? event.prompt),
      });
      if (attempted) {
        if (
          pluginConfig.recall.turnContextMode !== "auto" ||
          attempted.status !== "skipped"
        )
          return;
        const index = deferredIndex(
          attempted.assemblyId,
          ctx?.sessionId,
          ctx?.runId,
        );
        if (
          index < 0 ||
          !ctx?.memoryAudience ||
          resolveMemoryBank(ctx, pluginConfig).identityError !== undefined
        )
          return;
        // Claim synchronously so repeated or concurrent hooks cannot both recall.
        deferred.splice(index, 1);
      }
      if (pluginConfig.recall.turnContextMode === "context-engine") {
        api.logger?.debug?.(
          "Context Engine did not attempt recall; skipping before_prompt_build",
        );
        return;
      }
    }
    const prepared = await prepareHindsightTurnContext(event, ctx);
    const contextMessage = prepared?.ephemeralContext;
    if (!contextMessage) return;
    return { prependContext: contextMessage };
  };
  api.on("before_prompt_build", beforePromptBuild, {
    timeoutMs: hookTimeoutMs,
  });
  registerKnowledgeTools(api, pluginConfig);
  registerContributor();
  registered.add(api);
}
export default definePluginEntry({
  id: "hindsight-memory",
  name: "Hindsight Memory",
  description:
    "Biomimetic long-term memory with automatic recall and retention",
  register: registerPlugin,
});
