import { formatMemories } from "./recall.js";
import { ClientLifecycle } from "./client.js";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { HindsightClient } from "@vectorize-io/hindsight-client";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  DecisionOutcome,
  DecisionRuntimeV1,
} from "openclaw/plugin-sdk/decisions";
import plugin from "./index.js";

import {
  getOrCreateTurnContextRegistry,
  hashTurnPrompt,
  type TurnContextRequest,
} from "./turn-context-registry.js";
import type {
  OpenClawPluginApi,
  PluginConfig,
  PluginHookAgentContext,
  PluginHookHandler,
  OpenClawPluginService,
} from "./types.js";

const emit = vi.hoisted(() => vi.fn());
const summarize = vi.hoisted(() => vi.fn());
vi.mock("./recall-summary.js", () => ({ summarizeRecall: summarize }));
vi.mock("openclaw/plugin-sdk/agent-harness-runtime", () => ({
  emitAgentEvent: emit,
}));

let sdk: typeof import("openclaw/plugin-sdk/agent-harness-runtime");
beforeAll(async () => {
  sdk = await vi.importActual<
    typeof import("openclaw/plugin-sdk/agent-harness-runtime")
  >("openclaw/plugin-sdk/agent-harness-runtime");
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const memory = {
  results: [
    {
      id: "fixture",
      text: "A fixture observation",
      type: "observation" as const,
    },
  ],
};

function decisionAnswer(answer: unknown): DecisionOutcome {
  return {
    status: "ok",
    result: { model: "fixture", answers: { needs_memory_recall: answer } },
    provenance: {
      providerId: "fixture",
      rubricVersion: "3",
      runtimeGeneration: "fixture",
    },
  } as DecisionOutcome;
}

describe("automatic recall service lifecycle", () => {
  let service: OpenClawPluginService;
  let hooks: Map<string, PluginHookHandler<"before_prompt_build">>;
  let directory: string;
  type FixtureApi = OpenClawPluginApi & { pluginConfig?: PluginConfig };
  let api: FixtureApi;
  const ctx: PluginHookAgentContext = {
    runId: "test-run",
    agentId: "main",
    sessionKey: "agent:main:telegram:direct:test-user",
    messageProvider: "telegram",
    channelId: "test-user",
    senderId: "test-user",
  };
  const event = {
    prompt: "What was the project decision?",
    currentUserMessage: "What was the project decision?",
    messages: [],
  };
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "hindsight-recall-cancellation-"));
    vi.stubEnv("OPENCLAW_STATE_DIR", directory);
    hooks = new Map();
    emit.mockReset();
    summarize.mockReset();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              api_version: "1.3.1",
              features: { store_document_text: true },
            }),
            { headers: { "Content-Type": "application/json" } },
          ),
      ),
    );
    api = {
      agent: { events: { emitAgentEvent: emit } },
      config: {},
      pluginConfig: {
        baseUrl: "http://localhost:8888",
        bank: { agentMap: { main: "test-bank" } },
        retain: {
          skipSessions: ["**"],
        },
        recall: { timeoutMs: 1000 },
        logging: { level: "error" },
      },
      registerService: (registered) => {
        service = registered;
      },
      on: (name, handler) => {
        hooks.set(name, handler);
      },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    };
    plugin.register!(api);
    await service.start();
  });
  afterEach(async () => {
    await service.stop();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(directory, { recursive: true, force: true });
  });
  function run() {
    return hooks.get("before_prompt_build")!(event, ctx);
  }
  async function enableSummary() {
    await service.stop();
    api = {
      ...api,
      pluginConfig: {
        ...api.pluginConfig,
        recall: {
          ...api.pluginConfig?.recall,
          summary: { enabled: true, model: "p/s" },
        },
      },
    };
    plugin.register!(api);
    await service.start();
    vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(
      memory as never,
    );
  }

  async function configureDecision(
    decision: NonNullable<PluginConfig["recall"]>["decision"],
    evaluate?: DecisionRuntimeV1["evaluate"],
    options: Pick<
      NonNullable<PluginConfig["recall"]>,
      "contextTurns" | "timeoutMs"
    > & {
      hookTimeoutMs?: number;
      defaultHookTimeoutMs?: number;
    } = {},
  ) {
    const { hookTimeoutMs, defaultHookTimeoutMs, ...recallContext } = options;
    await service.stop();
    api = {
      ...api,
      config:
        hookTimeoutMs === undefined && defaultHookTimeoutMs === undefined
          ? {}
          : {
              plugins: {
                entries: {
                  "hindsight-memory": {
                    hooks: {
                      timeoutMs: defaultHookTimeoutMs,
                      timeouts: { before_prompt_build: hookTimeoutMs },
                    },
                  },
                },
              },
            },
      pluginConfig: {
        ...api.pluginConfig,
        recall: { ...api.pluginConfig?.recall, ...recallContext, decision },
      },
      runtime: evaluate ? { decisions: { evaluate } } : undefined,
    } as FixtureApi;
    plugin.register!(api);
    await service.start();
    return vi
      .spyOn(HindsightClient.prototype, "recall")
      .mockResolvedValue(memory as never);
  }

  describe("Context Engine contributor", () => {
    const sessionId = "context-session";
    const registry = getOrCreateTurnContextRegistry();
    const makeRequest = (
      overrides: Partial<TurnContextRequest> = {},
    ): TurnContextRequest => ({
      assemblyId: "assembly",
      sessionId,
      prompt: event.currentUserMessage,
      messages: [],
      run: { ...ctx, capturedAtMs: Date.now() },
      signal: new AbortController().signal,
      budgetMs: 1000,
      ...overrides,
    });
    async function configure(
      turnContextMode: NonNullable<PluginConfig["recall"]>["turnContextMode"],
      config: PluginConfig = {},
    ) {
      await service.stop();
      registry.clearAttempts({ sessionId });
      let dispose!: () => void;
      const evaluate = vi
        .fn()
        .mockResolvedValue(
          decisionAnswer({ type: "boolean", probabilityTrue: 1 }),
        );
      const info = vi.fn();
      const debug = vi.fn();
      api = {
        ...api,
        runtime: { decisions: { evaluate } },
        lifecycle: {
          onDispose: (callback: () => void) => {
            dispose = callback;
          },
        },
        logger: { ...api.logger, info, debug },
        pluginConfig: {
          ...api.pluginConfig,
          ...config,
          logging: { level: "debug" },
          recall: {
            ...api.pluginConfig?.recall,
            decision: { enabled: true },
            turnContextMode,
            ...config.recall,
          },
        },
      } as FixtureApi;
      plugin.register!(api);
      await service.start();
      const recall = vi
        .spyOn(HindsightClient.prototype, "recall")
        .mockResolvedValue(memory as never);
      return { evaluate, recall, info, debug, dispose };
    }
    it("leaves the registry empty in hook mode", async () => {
      await configure("hook");
      expect(registry.list()).toEqual([]);
      expect((await run())?.prependContext).toContain("A fixture observation");
    });
    function registerScoped(
      registrationMode: OpenClawPluginApi["registrationMode"] | undefined,
      entry = plugin,
    ) {
      const disposals: Array<() => void> = [];
      const registerTool = vi.fn();
      entry.register!({
        ...api,
        registrationMode,
        pluginConfig: {
          ...api.pluginConfig,
          bank: {
            ...api.pluginConfig?.bank,
            ...(registrationMode ? { defaultId: registrationMode } : {}),
          },
          recall: { ...api.pluginConfig?.recall, turnContextMode: "auto" },
        },
        lifecycle: { onDispose: (callback) => disposals.push(callback) },
        registerService: vi.fn(),
        on: vi.fn(),
        registerTool,
      } as OpenClawPluginApi);
      return {
        dispose: () => disposals.forEach((dispose) => dispose()),
        registerTool,
      };
    }
    it.each(["full", undefined] as const)(
      "registers the contributor before service start with registrationMode %s",
      async (mode) => {
        await service.stop();
        const owner = registerScoped(mode);
        expect(registry.list()).toMatchObject([{ id: "hindsight-memory" }]);
        owner.dispose();
        expect(registry.list()).toEqual([]);
      },
    );
    it.each([
      "tool-discovery",
      "discovery",
      "cli-metadata",
      "setup-only",
      "setup-runtime",
      "memory-backend",
    ] as const)(
      "preserves the full registration across %s registration and disposal",
      (mode) => {
        const owner = registerScoped("full");
        const [active] = registry.list();
        expect(active?.id).toBe("hindsight-memory");
        try {
          const scoped = registerScoped(mode);
          if (mode === "tool-discovery")
            expect(scoped.registerTool).toHaveBeenCalled();
          expect(registry.list()[0]).toBe(active);
          scoped.dispose();
          expect(registry.list()[0]).toBe(active);
        } finally {
          owner.dispose();
        }
      },
    );
    it("preserves the service client when tool discovery loads a separate module instance", async () => {
      vi.resetModules();
      const scoped = registerScoped(
        "tool-discovery",
        (await import("./index.js")).default,
      );
      scoped.dispose();
      vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(
        memory as never,
      );
      expect((await run())?.prependContext).toContain("A fixture observation");
    });
    it.each(["auto", "context-engine"] as const)(
      "registers and cleans up on stop, restart and disposal in %s",
      async (mode) => {
        const { dispose } = await configure(mode);
        expect(registry.list()).toMatchObject([
          { id: "hindsight-memory", priority: 10 },
        ]);
        await service.stop();
        expect(registry.list()).toEqual([]);
        await service.start();
        expect(registry.list()).toHaveLength(1);
        dispose();
        expect(registry.list()).toEqual([]);
      },
    );
    it("keeps the new instance usable when a previous generation is disposed and stopped", async () => {
      const old = await configure("auto");
      const previousService = service;
      plugin.register!({ ...api });
      await service.start();
      const [current] = registry.list();
      old.dispose();
      await previousService.stop();
      expect(registry.list()).toEqual([current]);
      expect(
        (await current.prepareTurnContext(makeRequest()))?.ephemeralContext,
      ).toContain("A fixture observation");
    });

    it.each(["auto", "context-engine"] as const)(
      "suppresses all hook work for every CE attempt outcome in %s",
      async (mode) => {
        const { evaluate, recall, debug } = await configure(mode);
        for (const status of [
          "injected",
          "skipped",
          "timeout",
          "error",
        ] as const) {
          registry.clearAttempts({ sessionId });
          registry.markAttempted({
            contributorId: "hindsight-memory",
            sessionId,
            record: {
              assemblyId: "assembly",
              attemptedAtMs: Date.now(),
              promptHash: hashTurnPrompt(event.currentUserMessage),
              status,
            },
          });
          expect(
            await hooks.get("before_prompt_build")!(
              { ...event, prompt: "different projected prompt" },
              { ...ctx, sessionId },
            ),
          ).toBeUndefined();
        }
        expect(evaluate).not.toHaveBeenCalled();
        expect(recall).not.toHaveBeenCalled();
        expect(emit).not.toHaveBeenCalled();
        registry.clearAttempts({ sessionId });
        const result = await run();
        if (mode === "auto") {
          expect(result?.prependContext).toContain("A fixture observation");
          expect(evaluate).toHaveBeenCalledTimes(1);
          expect(recall).toHaveBeenCalledTimes(1);
        } else {
          expect(result).toBeUndefined();
          expect(evaluate).not.toHaveBeenCalled();
          expect(recall).not.toHaveBeenCalled();
          expect(emit).not.toHaveBeenCalled();
          expect(debug).toHaveBeenCalledWith(
            expect.stringContaining("Context Engine did not attempt recall"),
          );
        }
      },
    );
    it.each(["injected", "empty", "timeout", "decision skip"] as const)(
      "keeps an authorized %s contributor attempt from repeating in the hook",
      async (outcome) => {
        const { evaluate, recall } = await configure("auto", {
          bank: { agentMap: {} },
        });
        if (outcome === "empty") recall.mockResolvedValue({ results: [] });
        if (outcome === "timeout")
          recall.mockRejectedValue(
            new DOMException("deadline", "TimeoutError"),
          );
        if (outcome === "decision skip")
          evaluate.mockResolvedValue(
            decisionAnswer({ type: "boolean", probabilityTrue: 0 }),
          );
        const request = makeRequest({
          memoryAudience: { kind: "owner-private", agentId: "main" },
        });
        const prepared = await registry.list()[0].prepareTurnContext(request);
        if (outcome === "injected")
          expect(prepared?.ephemeralContext).toContain("A fixture observation");
        else expect(prepared).toBeNull();
        registry.markAttempted({
          contributorId: "hindsight-memory",
          sessionId,
          runId: ctx.runId,
          record: {
            assemblyId: request.assemblyId,
            promptHash: hashTurnPrompt(request.prompt),
            attemptedAtMs: Date.now(),
            status:
              outcome === "injected" || outcome === "timeout"
                ? outcome
                : "skipped",
          },
        });
        expect(
          await hooks.get("before_prompt_build")!(event, {
            ...ctx,
            sessionId,
            memoryAudience: request.memoryAudience,
          }),
        ).toBeUndefined();
        expect(recall).toHaveBeenCalledTimes(
          outcome === "decision skip" ? 0 : 1,
        );
        expect(evaluate).toHaveBeenCalledOnce();
      },
    );
    it("prepares the same block and correlated stages as the hook and reuses it across failover", async () => {
      const { evaluate, recall } = await configure("auto", {
        recall: { summary: { enabled: true } },
      });
      summarize.mockResolvedValue("Documented answer [memory:fixture]");
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const [contributor] = registry.list();
        const request = makeRequest({
          modelProviderId: "p",
          modelId: "candidate1",
        });
        const result = await contributor.prepareTurnContext(request);
        const block = result?.ephemeralContext;
        expect(block).toMatch(
          /^<hindsight_memory_plugin>[\s\S]*Documented answer \[memory:fixture\][\s\S]*<\/hindsight_memory_plugin>$/,
        );
        expect(result?.telemetry).toEqual({
          status: "injected",
          durationMs: expect.any(Number),
          chars: block!.length,
          itemsCount: 1,
        });
        const stages = emit.mock.calls.map(([e]) => [
          e.data.kind,
          e.data.state,
        ]);
        expect(stages).toEqual(
          ["decision", "recall", "summary"].flatMap((stage) =>
            ["started", "completed"].map((state) => [
              "hindsight-memory." + stage,
              state,
            ]),
          ),
        );
        expect(
          emit.mock.calls.every(
            ([e]) =>
              e.runId === ctx.runId && e.stream === "plugin:hindsight-memory",
          ),
        ).toBe(true);
        expect(
          new Set(emit.mock.calls.map(([e]) => e.data.recallId)).size,
        ).toBe(1);
        expect(
          (
            await contributor.prepareTurnContext({
              ...request,
              modelId: "candidate2",
            })
          )?.ephemeralContext,
        ).toBe(block);
        expect(evaluate).toHaveBeenCalledTimes(1);
        expect(recall).toHaveBeenCalledTimes(1);
        expect(summarize).toHaveBeenCalledTimes(1);
        expect(emit).toHaveBeenCalledTimes(6);
        expect(
          (
            await hooks.get("before_prompt_build")!(event, {
              ...ctx,
              runId: "standalone-hook",
            })
          )?.prependContext,
        ).toBe(block);
      } finally {
        vi.useRealTimers();
      }
    });
    it("maps the run metadata and request overrides, and works without run metadata", async () => {
      await configure("auto", { recall: { summary: { enabled: true } } });
      summarize.mockResolvedValue("Evidence");
      const [contributor] = registry.list();
      const request = makeRequest({
        agentId: "main",
        workspaceDir: "/chosen",
        modelId: "model",
        modelProviderId: "provider",
        run: {
          capturedAtMs: 1,
          runId: "r",
          sessionKey: ctx.sessionKey,
          agentId: "fallback",
          workspaceDir: "/fallback",
          channel: "telegram",
          chatId: ctx.channelId,
          senderId: ctx.senderId,
          trigger: "user",
          accountId: "account",
        },
      });
      expect(
        (await contributor.prepareTurnContext(request))?.ephemeralContext,
      ).toContain("Evidence");
      expect(summarize.mock.calls[0][0].currentRun).toMatchObject({
        agentId: "main",
        sessionId,
        sessionKey: ctx.sessionKey,
        runId: "r",
        workspaceDir: "/chosen",
        modelId: "model",
        modelProviderId: "provider",
        trigger: "user",
        channelId: ctx.channelId,
        messageProvider: "telegram",
        senderId: ctx.senderId,
        accountId: "account",
      });
      emit.mockClear();
      expect(
        (
          await contributor.prepareTurnContext(
            makeRequest({
              agentId: "main",
              sessionKey: "agent:main:main",
              run: undefined,
            }),
          )
        )?.ephemeralContext,
      ).toContain("Evidence");
      expect(emit).not.toHaveBeenCalled();
    });
    it("returns raw evidence at the inner deadline while the 400ms CE signal is still live", async () => {
      await configure("auto", { recall: { summary: { enabled: true } } });
      summarize.mockImplementation(() => new Promise(() => {}));
      const signal = AbortSignal.timeout(400);
      const result = await registry
        .list()[0]
        .prepareTurnContext(makeRequest({ signal, budgetMs: 400 }));
      expect(signal.aborted).toBe(false);
      expect(summarize.mock.calls[0][0].signal.aborted).toBe(true);
      expect(result?.ephemeralContext).toContain(
        formatMemories(memory.results),
      );
      expect(emit.mock.calls.at(-1)?.[0].data).toMatchObject({
        state: "failed",
        reason: "timeout",
      });
    });
    it("suppresses raw fallback when the outer request is cancelled during summary", async () => {
      await configure("auto", { recall: { summary: { enabled: true } } });
      const outer = new AbortController();
      const started = deferred<void>();
      summarize.mockImplementation(() => {
        started.resolve();
        return new Promise(() => {});
      });
      const pending = registry
        .list()[0]
        .prepareTurnContext(makeRequest({ signal: outer.signal }));
      await started.promise;
      outer.abort();
      expect(await pending).toBeNull();
      expect(summarize.mock.calls[0][0].signal.aborted).toBe(true);
      expect(emit.mock.calls.at(-1)?.[0].data.state).toBe("cancelled");
    });
  });
  function runDecisionTurn(
    text: string,
    messages: unknown[] = [],
    context: Partial<PluginHookAgentContext> = {},
  ) {
    return hooks.get("before_prompt_build")!(
      { ...event, currentUserMessage: text, messages },
      { ...ctx, runId: `test-run-${text.length}`, ...context },
    );
  }

  it.each([undefined, { enabled: false }])(
    "uses the legacy length threshold with Decision config %j",
    async (decision) => {
      const evaluate = vi.fn<DecisionRuntimeV1["evaluate"]>();
      const recall = await configureDecision(decision, evaluate);
      expect(await runDecisionTurn("abcd")).toBeUndefined();
      expect(emit.mock.calls.map(([e]) => e.data)).toEqual([
        {
          kind: "hindsight-memory.recall",
          pluginId: "hindsight-memory",
          recallId: expect.any(String),
          sessionKey: ctx.sessionKey,
          state: "skipped",
          reason: "below_min_trigger_chars",
          durationMs: 0,
        },
      ]);
      expect(await runDecisionTurn("abcde")).toBeDefined();
      expect(recall).toHaveBeenCalledTimes(1);
      expect(evaluate).not.toHaveBeenCalled();
    },
  );

  it("emits one skip for a cleaned request below decision.minChars", async () => {
    const evaluate = vi.fn<DecisionRuntimeV1["evaluate"]>();
    const recall = await configureDecision(
      { enabled: true, minChars: 3 },
      evaluate,
    );
    expect(await runDecisionTurn("  京都  ")).toBeUndefined();
    expect(evaluate).not.toHaveBeenCalled();
    expect(recall).not.toHaveBeenCalled();
    expect(emit.mock.calls.map(([e]) => e.data)).toEqual([
      {
        kind: "hindsight-memory.recall",
        pluginId: "hindsight-memory",
        recallId: expect.any(String),
        sessionKey: ctx.sessionKey,
        state: "skipped",
        reason: "below_min_chars",
        durationMs: 0,
      },
    ]);
  });

  it("silently skips blank, metadata-only, operational and excluded requests", async () => {
    const evaluate = vi.fn<DecisionRuntimeV1["evaluate"]>();
    api.pluginConfig = {
      ...api.pluginConfig,
      recall: {
        ...api.pluginConfig?.recall,
        skipSessions: ["agent:main:excluded"],
      },
    };
    const recall = await configureDecision(
      { enabled: true, minChars: 100 },
      evaluate,
    );
    for (const input of [
      "",
      "  ",
      "Conversation info (untrusted metadata):",
      "Child completion results:",
      "[Subagent Context] Internal status",
    ]) {
      expect(
        await runDecisionTurn(input, [
          { role: "user", content: "Earlier question" },
        ]),
      ).toBeUndefined();
    }
    expect(
      await runDecisionTurn("京都", [], {
        sessionKey: "agent:main:excluded",
      }),
    ).toBeUndefined();
    expect(evaluate).not.toHaveBeenCalled();
    expect(recall).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it("allows a short request at the threshold and reuses the run's recall result", async () => {
    const evaluate = vi
      .fn<DecisionRuntimeV1["evaluate"]>()
      .mockResolvedValue(
        decisionAnswer({ type: "boolean", probabilityTrue: 0.7 }),
      );
    const recall = await configureDecision(
      { enabled: true, threshold: 0.7 },
      evaluate,
    );
    const first = await runDecisionTurn("京都");
    expect(first?.prependContext).toContain("A fixture observation");
    expect(await runDecisionTurn("京都")).toEqual(first);
    expect(recall).toHaveBeenCalledTimes(1);
    expect(evaluate).toHaveBeenCalledExactlyOnceWith(
      {
        state: { latestUserMessage: "京都" },
        questions: {
          needs_memory_recall: {
            type: "boolean",
            instructions:
              "Should the assistant search long-term memory for information missing from recentTurns before answering the latest user message?",
            criteria: {
              true: "Answering requires user-specific facts, personal preferences, people, routines, private setup/hosts/accounts, or prior history/decisions that are NOT already stated in recentTurns.",
              false:
                "Pure casual chitchat, greetings, emotional small talk, generic self-contained tasks, or short confirmations/approvals/continuations of an immediate action whose details are already present in recentTurns.",
            },
          },
        },
      },
      expect.objectContaining({
        agentId: "main",
        purpose: "hindsight.auto_recall_gate",
        rubricVersion: "3",
        timeoutMs: 1500,
        signal: expect.any(AbortSignal),
      }),
    );
    const events = emit.mock.calls.map(([event]) => event);
    expect(events.map(({ data }) => [data.kind, data.state])).toEqual([
      ["hindsight-memory.decision", "started"],
      ["hindsight-memory.decision", "completed"],
      ["hindsight-memory.recall", "started"],
      ["hindsight-memory.recall", "completed"],
    ]);
    const recallId = events[0].data.recallId;
    expect(recallId).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    expect(new Set(events.map(({ data }) => data.recallId))).toEqual(
      new Set([recallId]),
    );
    expect(events[1]).toEqual({
      runId: "test-run-2",
      sessionKey: ctx.sessionKey,
      stream: "plugin:hindsight-memory",
      data: {
        kind: "hindsight-memory.decision",
        pluginId: "hindsight-memory",
        recallId,
        sessionKey: ctx.sessionKey,
        state: "completed",
        outcome: "allow",
        probability: 0.7,
        threshold: 0.7,
        durationMs: expect.any(Number),
      },
    });
    for (const privateValue of ["京都", "test-bank", "A fixture observation"]) {
      expect(JSON.stringify(events)).not.toContain(privateValue);
    }
  });

  it.each([1, 0])(
    "handles a concurrent decision with probability %s after the same run cached recall",
    async (probabilityTrue) => {
      const secondDecision = deferred<DecisionOutcome>();
      const evaluate = vi
        .fn<DecisionRuntimeV1["evaluate"]>()
        .mockResolvedValueOnce(
          decisionAnswer({ type: "boolean", probabilityTrue: 1 }),
        )
        .mockReturnValueOnce(secondDecision.promise);
      const recall = await configureDecision({ enabled: true }, evaluate);
      const first = runDecisionTurn("京都");
      const second = runDecisionTurn("京都");
      const injection = await first;
      secondDecision.resolve(
        decisionAnswer({ type: "boolean", probabilityTrue }),
      );
      expect(await second).toEqual(probabilityTrue ? injection : undefined);
      expect(recall).toHaveBeenCalledTimes(1);
    },
  );

  it("skips long chitchat below the threshold without recall events", async () => {
    const evaluate = vi
      .fn<DecisionRuntimeV1["evaluate"]>()
      .mockResolvedValue(
        decisionAnswer({ type: "boolean", probabilityTrue: 0.49 }),
      );
    const recall = await configureDecision({ enabled: true }, evaluate);
    expect(await runDecisionTurn("Good morning! How are you?")).toBeUndefined();
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(recall).not.toHaveBeenCalled();
    const [started, completed] = emit.mock.calls.map(([e]) => e.data);
    expect(emit).toHaveBeenCalledTimes(2);
    expect(started).toMatchObject({
      kind: "hindsight-memory.decision",
      state: "started",
    });
    expect(completed).toStrictEqual({
      ...started,
      state: "completed",
      outcome: "skip",
      reason: "below_threshold",
      probability: 0.49,
      threshold: 0.5,
      durationMs: expect.any(Number),
    });
  });

  it("sends three preceding user turns with sanitized evidence in chronological order", async () => {
    const evaluate = vi
      .fn<DecisionRuntimeV1["evaluate"]>()
      .mockResolvedValue(
        decisionAnswer({ type: "boolean", probabilityTrue: 0 }),
      );
    await configureDecision({ enabled: true }, evaluate, {
      contextTurns: 3,
    });
    await runDecisionTurn("還有呢", [
      { role: "user", content: "Too old" },
      { role: "assistant", content: "Too old reply" },
      { role: "user", content: "還有呢" },
      { role: "assistant", content: "Earlier reply to the same question" },
      {
        role: "user",
        content:
          "<hindsight_memory_plugin>Injected memory</hindsight_memory_plugin>Previous question",
      },
      {
        role: "assistant",
        content: [
          { type: "thinking", text: "Hidden reasoning" },
          { type: "text", text: "界".repeat(1001) },
        ],
      },
      { role: "user", content: "[Inter-session message] Internal request" },
      { role: "assistant", content: "Internal reply" },
      { role: "user", content: "A new session was started via /new." },
      { role: "assistant", content: "Operational reply" },
      {
        role: "user",
        content: "Most recent prior question",
        display: false,
        provenance: { kind: "internal_system", sourceTool: "cron" },
      },
      {
        role: "user",
        content: "Exclude this steer from Decision evidence",
        __openclaw: { pluginSteering: {} },
      },
      { role: "assistant", content: "Most recent prior reply" },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "<hindsight_memory_plugin>Old memory</hindsight_memory_plugin>還有呢",
          },
        ],
      },
      { role: "system", content: "Hidden instructions" },
      { role: "tool", content: "Hidden tool output" },
    ]);
    expect(evaluate.mock.calls[0]?.[0].state).toEqual({
      latestUserMessage: "還有呢",
      recentTurns: [
        { role: "user", text: "還有呢" },
        { role: "assistant", text: "Earlier reply to the same question" },
        { role: "user", text: "Previous question" },
        { role: "assistant", text: "界".repeat(1000) },
        { role: "user", text: "Most recent prior question" },
        { role: "assistant", text: "Most recent prior reply" },
      ],
    });
  });

  it.each([undefined, 1])(
    "omits recent turns with recallContextTurns=%s",
    async (recallContextTurns) => {
      const evaluate = vi
        .fn<DecisionRuntimeV1["evaluate"]>()
        .mockResolvedValue(
          decisionAnswer({ type: "boolean", probabilityTrue: 0 }),
        );
      await configureDecision({ enabled: true }, evaluate, {
        contextTurns: recallContextTurns,
      });
      await runDecisionTurn("京都", [
        { role: "user", content: "Earlier question" },
      ]);
      expect(evaluate.mock.calls[0]?.[0].state).toEqual({
        latestUserMessage: "京都",
      });
    },
  );

  it("keeps the newest evidence within a 6000-code-unit budget", async () => {
    const evaluate = vi
      .fn<DecisionRuntimeV1["evaluate"]>()
      .mockResolvedValue(
        decisionAnswer({ type: "boolean", probabilityTrue: 0 }),
      );
    await configureDecision({ enabled: true }, evaluate, {
      contextTurns: 100,
    });
    const priorQuestions = ["a", "b", "c", "d", "e", "f", "g"];
    await runDecisionTurn("🧠".repeat(2001), [
      ...priorQuestions.map((letter) => ({
        role: "user",
        content: letter.repeat(1100),
      })),
      { role: "assistant", content: "🌸".repeat(251) },
    ]);
    expect(evaluate.mock.lastCall?.[0].state).toEqual({
      latestUserMessage: "🧠".repeat(2000),
      recentTurns: [
        { role: "user", text: "b".repeat(498) },
        ...["c", "d", "e", "f", "g"].map((letter) => ({
          role: "user",
          text: letter.repeat(1000),
        })),
        { role: "assistant", text: "🌸".repeat(251) },
      ],
    });
  });

  it.each([
    ["missing runtime", "missing_runtime", undefined],
    [
      "unavailable provider",
      "unavailable",
      () =>
        Promise.resolve({
          status: "unavailable",
          reason: "not-configured",
        } as const),
    ],
    [
      "provider deadline",
      "timeout",
      () =>
        Promise.resolve({ status: "unavailable", reason: "deadline" } as const),
    ],
    [
      "provider error",
      "error",
      () => Promise.reject(new Error("sensitive provider error")),
    ],
    [
      "provider TimeoutError",
      "error",
      () =>
        Promise.reject(
          new DOMException("sensitive provider error", "TimeoutError"),
        ),
    ],
    [
      "unexpected response",
      "invalid",
      () => Promise.resolve(undefined as never),
    ],
    [
      "missing answer",
      "invalid",
      () => Promise.resolve(decisionAnswer(undefined)),
    ],
    [
      "wrong answer type",
      "invalid",
      () => Promise.resolve(decisionAnswer({ type: "score", score: 0 })),
    ],
    [
      "non-numeric probability",
      "invalid",
      () =>
        Promise.resolve(
          decisionAnswer({ type: "boolean", probabilityTrue: "0.9" }),
        ),
    ],
    [
      "out-of-range probability",
      "invalid",
      () =>
        Promise.resolve(
          decisionAnswer({ type: "boolean", probabilityTrue: 1.1 }),
        ),
    ],
    [
      "NaN probability",
      "invalid",
      () =>
        Promise.resolve(
          decisionAnswer({ type: "boolean", probabilityTrue: NaN }),
        ),
    ],
  ] as const)(
    "reports the fallback to minTriggerChars for %s",
    async (_label, reason, evaluate) => {
      const recall = await configureDecision({ enabled: true }, evaluate);
      for (const [text, fallbackAction] of [
        ["京都", "skip"],
        ["What did we decide?", "recall"],
      ] as const) {
        emit.mockClear();
        expect(Boolean(await runDecisionTurn(text))).toBe(
          fallbackAction === "recall",
        );
        const events = emit.mock.calls.map(([e]) => e.data);
        const kindsAndStates = events.map((data) => [data.kind, data.state]);
        expect(kindsAndStates).toEqual([
          ...(evaluate ? [["hindsight-memory.decision", "started"]] : []),
          ["hindsight-memory.decision", "completed"],
          ...(fallbackAction === "recall"
            ? [
                ["hindsight-memory.recall", "started"],
                ["hindsight-memory.recall", "completed"],
              ]
            : []),
        ]);
        expect(events[evaluate ? 1 : 0]).toStrictEqual({
          kind: "hindsight-memory.decision",
          pluginId: "hindsight-memory",
          recallId: events[0].recallId,
          sessionKey: ctx.sessionKey,
          state: "completed",
          outcome: "fallback",
          reason,
          fallbackAction,
          durationMs: evaluate ? expect.any(Number) : 0,
        });
      }
      expect(recall).toHaveBeenCalledTimes(1);
    },
  );

  it("falls back at its own timeout and aborts a provider that never settles", async () => {
    const evaluate = vi
      .fn<DecisionRuntimeV1["evaluate"]>()
      .mockImplementation(() => new Promise<never>(() => {}));
    const recall = await configureDecision(
      { enabled: true, timeoutMs: 100 },
      evaluate,
    );
    vi.useFakeTimers();
    try {
      for (const [text, allowed] of [
        ["京都", false],
        ["What did we decide?", true],
      ] as const) {
        emit.mockClear();
        const pending = runDecisionTurn(text);
        await vi.advanceTimersByTimeAsync(100);
        expect(Boolean(await pending)).toBe(allowed);
        expect(evaluate.mock.lastCall?.[1].signal.reason).toMatchObject({
          name: "TimeoutError",
        });
        expect(emit.mock.calls[1]?.[0].data).toMatchObject({
          kind: "hindsight-memory.decision",
          state: "completed",
          outcome: "fallback",
          reason: "timeout",
          fallbackAction: allowed ? "recall" : "skip",
          durationMs: 100,
        });
      }
      expect(recall).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])(
    "cancels Decision on service stop with audience current=%s",
    async (audienceCurrentAtStop) => {
      const result = deferred<DecisionOutcome>();
      const evaluate = vi
        .fn<DecisionRuntimeV1["evaluate"]>()
        .mockReturnValue(result.promise);
      const recall = await configureDecision({ enabled: true }, evaluate);
      let audienceCurrent = true;
      const pending = runDecisionTurn("What did we decide?", [], {
        assertMemoryAudienceCurrent() {
          if (!audienceCurrent) throw new Error("Audience expired");
        },
      });
      const signal = evaluate.mock.calls[0]?.[1].signal;
      expect(signal?.aborted).toBe(false);
      audienceCurrent = audienceCurrentAtStop;
      await service.stop();
      expect(await pending).toBeUndefined();
      expect(signal?.aborted).toBe(true);
      result.resolve(decisionAnswer({ type: "boolean", probabilityTrue: 1 }));
      await result.promise;
      expect(recall).not.toHaveBeenCalled();
      const events = emit.mock.calls.map(([e]) => e.data);
      expect(events[0]).toMatchObject({
        kind: "hindsight-memory.decision",
        state: "started",
      });
      expect(events.slice(1)).toEqual(
        audienceCurrentAtStop
          ? [
              {
                ...events[0],
                state: "cancelled",
                reason: "service_stopped",
                durationMs: expect.any(Number),
              },
            ]
          : [],
      );
    },
  );

  it("treats an AbortError from the runtime as cancellation", async () => {
    const evaluate = vi
      .fn<DecisionRuntimeV1["evaluate"]>()
      .mockRejectedValue(
        new DOMException("Invocation cancelled", "AbortError"),
      );
    const recall = await configureDecision({ enabled: true }, evaluate);
    expect(await runDecisionTurn("What did we decide?")).toBeUndefined();
    expect(recall).not.toHaveBeenCalled();
    expect(emit.mock.calls.map(([e]) => e.data)).toEqual([
      expect.objectContaining({
        kind: "hindsight-memory.decision",
        state: "started",
      }),
    ]);
  });

  it("propagates an assertion failure reported by the Decision runtime", async () => {
    let rejectNextAssertion = false;
    const evaluate = vi.fn<DecisionRuntimeV1["evaluate"]>(
      async (_batch, options) => {
        rejectNextAssertion = true;
        options.assertCurrent?.();
        return decisionAnswer({ type: "boolean", probabilityTrue: 1 });
      },
    );
    const recall = await configureDecision({ enabled: true }, evaluate);
    expect(
      await runDecisionTurn("What did we decide?", [], {
        assertMemoryAudienceCurrent() {
          if (!rejectNextAssertion) return;
          rejectNextAssertion = false;
          throw new Error("Audience expired during Decision");
        },
      }),
    ).toBeUndefined();
    expect(recall).not.toHaveBeenCalled();
    expect(emit.mock.calls.map(([e]) => e.data)).toEqual([
      expect.objectContaining({
        kind: "hindsight-memory.decision",
        state: "started",
      }),
    ]);
  });

  it.each([
    { expectedMs: 14_000 },
    { defaultHookTimeoutMs: 18_000, expectedMs: 2_000 },
    { defaultHookTimeoutMs: 18_000, hookTimeoutMs: 20_000, expectedMs: 4_000 },
  ])(
    "uses a hook budget with $expectedMs ms left after 16 seconds",
    async ({ expectedMs, ...hostTimeouts }) => {
      const evaluate = vi
        .fn<DecisionRuntimeV1["evaluate"]>()
        .mockResolvedValue(
          decisionAnswer({ type: "boolean", probabilityTrue: 1 }),
        );
      const recall = await configureDecision(
        { enabled: true, timeoutMs: 30_000 },
        evaluate,
        {
          ...hostTimeouts,
          timeoutMs: 25_000,
        },
      );
      vi.spyOn(performance, "now")
        .mockReturnValue(16_000)
        .mockReturnValueOnce(0);
      await runDecisionTurn("What did we decide?");
      expect(evaluate.mock.lastCall?.[1].timeoutMs).toBe(expectedMs);
      expect(recall).toHaveBeenCalledOnce();
    },
  );

  it("does not start Decision when the hook budget is already exhausted", async () => {
    const evaluate = vi.fn<DecisionRuntimeV1["evaluate"]>();
    const recall = await configureDecision({ enabled: true }, evaluate, {
      hookTimeoutMs: 550,
    });
    vi.spyOn(performance, "now").mockReturnValue(550).mockReturnValueOnce(0);
    expect(await runDecisionTurn("What did we decide?")).toBeUndefined();
    expect(evaluate).not.toHaveBeenCalled();
    expect(recall).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it("caps the Decision deadline at the remaining hook budget and skips recall when it expires", async () => {
    const evaluate = vi
      .fn<DecisionRuntimeV1["evaluate"]>()
      .mockImplementation(() => new Promise<never>(() => {}));
    const recall = await configureDecision({ enabled: true }, evaluate, {
      hookTimeoutMs: 550,
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const clock = vi
      .spyOn(performance, "now")
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(200);
    try {
      const pending = runDecisionTurn("What did we decide?");
      expect(evaluate.mock.lastCall?.[1].timeoutMs).toBe(350);
      clock.mockReturnValue(550);
      await vi.advanceTimersByTimeAsync(350);
      expect(await pending).toBeUndefined();
      expect(evaluate.mock.lastCall?.[1].signal.aborted).toBe(true);
      expect(recall).not.toHaveBeenCalled();
      expect(emit.mock.calls.map(([e]) => e.data)).toEqual([
        expect.objectContaining({
          kind: "hindsight-memory.decision",
          state: "started",
        }),
        expect.objectContaining({
          kind: "hindsight-memory.decision",
          state: "cancelled",
          reason: "timeout",
          durationMs: expect.any(Number),
        }),
      ]);
    } finally {
      clock.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(["hook", "audience"])(
    "skips recall when the %s loses authority during Decision",
    async (authority) => {
      const decision = deferred<DecisionOutcome>();
      const evaluate = vi
        .fn<DecisionRuntimeV1["evaluate"]>()
        .mockReturnValue(decision.promise);
      const recall = await configureDecision({ enabled: true }, evaluate);
      let active = true;
      const assertCurrent = () => {
        if (!active) throw new Error("Authority expired");
      };
      const pending = runDecisionTurn(
        "What did we decide?",
        [],
        authority === "hook"
          ? { hookInvocation: { assertActive: assertCurrent } }
          : { assertMemoryAudienceCurrent: assertCurrent },
      );
      active = false;
      expect(() => evaluate.mock.lastCall?.[1].assertCurrent?.()).toThrow(
        "Authority expired",
      );
      decision.resolve({ status: "unavailable", reason: "disabled" });
      expect(await pending).toBeUndefined();
      expect(recall).not.toHaveBeenCalled();
      expect(emit.mock.calls.map(([e]) => e.data)).toEqual([
        expect.objectContaining({
          kind: "hindsight-memory.decision",
          state: "started",
        }),
      ]);
    },
  );

  it("correlates Decision, recall, and summary with one recallId", async () => {
    await enableSummary();
    const evaluate = vi
      .fn<DecisionRuntimeV1["evaluate"]>()
      .mockResolvedValue(
        decisionAnswer({ type: "boolean", probabilityTrue: 1 }),
      );
    await configureDecision({ enabled: true }, evaluate);
    summarize.mockResolvedValue("Evidence [memory:fixture]");
    expect(await runDecisionTurn("What did we decide?")).toBeDefined();
    const events = emit.mock.calls.map(([e]) => e.data);
    expect(events.map(({ kind, state }) => [kind, state])).toEqual([
      ["hindsight-memory.decision", "started"],
      ["hindsight-memory.decision", "completed"],
      ["hindsight-memory.recall", "started"],
      ["hindsight-memory.recall", "completed"],
      ["hindsight-memory.summary", "started"],
      ["hindsight-memory.summary", "completed"],
    ]);
    expect(new Set(events.map(({ recallId }) => recallId)).size).toBe(1);
  });

  it("keeps raw recall by default, without running a summary stage", async () => {
    vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(
      memory as never,
    );
    const block = (await run())?.prependContext;
    expect(block).toContain("Retrieved memories from past conversations.");
    expect(block).toContain("A fixture observation");
    expect(block).not.toContain("memory_recall");
    expect(summarize).not.toHaveBeenCalled();
    expect(
      emit.mock.calls.every(
        ([event]) => event.data.kind === "hindsight-memory.recall",
      ),
    ).toBe(true);
  });

  it.each(["Evidence [memory:fixture]", null])(
    "caches the selected summary or an empty selection",
    async (note) => {
      await enableSummary();
      const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
      vi.mocked(HindsightClient.prototype.recall).mockImplementation(
        async () => {
          clock.mockReturnValue(2700);
          return memory as never;
        },
      );
      summarize.mockImplementation(async () => {
        clock.mockReturnValue(3211);
        return note;
      });
      const first = await run();
      expect(first).toEqual(
        note === null
          ? undefined
          : { prependContext: expect.stringContaining(note) },
      );
      if (note) {
        expect(first?.prependContext).toContain(
          'If you need an exact detail from a recalled memory, call memory_recall({"memory_id":"ID"}) using the UUID after memory: in its citation.',
        );
        expect(first?.prependContext).toContain(
          "This summary is lossy. Do not guess or invent missing details such as file paths, flags, commands, or exact configuration values.",
        );
        expect(first?.prependContext?.match(/\[memory:/g)).toHaveLength(1);
        expect(first?.prependContext).toContain(
          "The user's latest explicit instructions and corrections take precedence over older memories.",
        );
        expect(first?.prependContext).not.toContain("A fixture observation");
      }
      expect(await run()).toEqual(first);
      expect(summarize).toHaveBeenCalledTimes(1);
      expect(summarize.mock.calls[0][0]).toMatchObject({
        agentId: "main",
        model: "p/s",
        latestUserMessage: event.currentUserMessage,
        results: memory.results,
      });
      const stages = emit.mock.calls.map(([e]) => e.data);
      expect(stages.map((d) => [d.kind, d.state])).toEqual([
        ["hindsight-memory.recall", "started"],
        ["hindsight-memory.recall", "completed"],
        ["hindsight-memory.summary", "started"],
        ["hindsight-memory.summary", "completed"],
      ]);
      expect(new Set(stages.map((d) => d.recallId)).size).toBe(1);
      expect(stages[1].durationMs).toBe(1700);
      expect(stages.at(-1)).toMatchObject({
        resultCount: note ? 1 : 0,
        durationMs: 511,
        totalDurationMs: 2211,
      });
      expect(JSON.stringify(stages)).not.toContain("fixture");
    },
  );

  it("reselects evidence when a retry changes the current message in the same run", async () => {
    await enableSummary();
    summarize
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("Different evidence");
    expect(await run()).toBeUndefined();
    expect(
      await hooks.get("before_prompt_build")!(
        { ...event, currentUserMessage: "Which ticket was closed?" },
        ctx,
      ),
    ).toEqual({
      prependContext: expect.stringContaining("Different evidence"),
    });
    expect(summarize).toHaveBeenCalledTimes(2);
  });
  it("falls back to raw results on model failure", async () => {
    await enableSummary();
    vi.mocked(HindsightClient.prototype.recall).mockResolvedValue({
      results: [{ ...memory.results[0], mentioned_at: "2026-12-06T12:00:00Z" }],
    } as never);
    summarize.mockRejectedValue(new Error("sensitive provider error"));
    const block = (await run())?.prependContext;
    expect(block).toContain("Retrieved memories from past conversations.");
    expect(block).toContain(
      "A fixture observation [observation] (2026-12-06T12:00:00Z) [at:2026-12-06]",
    );
    expect(block).not.toContain("lossy");
    expect(block).not.toContain("memory_recall");
    expect(emit.mock.calls.at(-1)?.[0].data).toMatchObject({
      kind: "hindsight-memory.summary",
      state: "failed",
      reason: "error",
    });
    expect(JSON.stringify(emit.mock.calls)).not.toContain("sensitive");
  });

  it("returns raw memories within the hook budget when the provider ignores abort", async () => {
    await enableSummary();
    api.config.plugins = {
      entries: {
        "hindsight-memory": {
          hooks: { timeouts: { before_prompt_build: 350 } },
        },
      },
    };
    summarize.mockImplementation(() => new Promise(() => {}));
    expect(await run()).toEqual({
      prependContext: expect.stringContaining("A fixture observation"),
    });
    expect(summarize.mock.calls[0][0].signal.aborted).toBe(true);
    expect(emit.mock.calls.at(-1)?.[0].data).toMatchObject({
      state: "failed",
      reason: "timeout",
    });
  });

  it("stops pending summary work and suppresses fallback after shutdown", async () => {
    await enableSummary();
    const started = deferred<void>();
    summarize.mockImplementation(() => {
      started.resolve();
      return new Promise(() => {});
    });
    const pending = run();
    await started.promise;
    await service.stop();
    expect(await pending).toBeUndefined();
    expect(summarize.mock.calls[0][0].signal.aborted).toBe(true);
    expect(emit.mock.calls.at(-1)?.[0].data).toMatchObject({
      kind: "hindsight-memory.summary",
      state: "cancelled",
    });
  });

  it("does not cache or deliver a summary if the memory audience changed during inference", async () => {
    await enableSummary();
    let revoked = false;
    summarize
      .mockImplementationOnce(async () => {
        revoked = true;
        return "stale";
      })
      .mockResolvedValue("fresh");
    const result = await hooks.get("before_prompt_build")!(event, {
      ...ctx,
      assertMemoryAudienceCurrent() {
        if (revoked) throw Error("revoked");
      },
    });
    expect(result).toBeUndefined();
    expect(await run()).toEqual({
      prependContext: expect.stringContaining("fresh"),
    });
    expect(summarize).toHaveBeenCalledTimes(2);
  });

  it("shares a recall within the running service", async () => {
    const response = deferred<typeof memory>();
    const started = deferred<void>();
    const recall = vi
      .spyOn(HindsightClient.prototype, "recall")
      .mockImplementation(() => {
        started.resolve();
        return response.promise as ReturnType<HindsightClient["recall"]>;
      });
    const first = run();
    await started.promise;
    const second = run();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(recall).toHaveBeenCalledTimes(1);
    response.resolve(memory);
    expect(await first).toEqual(
      expect.objectContaining({
        prependContext: expect.stringContaining("A fixture observation"),
      }),
    );
    expect(await second).toEqual(await first);
    const progress = emit.mock.calls.map(([event]) => event);
    for (const emitted of progress) {
      expect(JSON.parse(JSON.stringify(emitted.data))).toStrictEqual(
        emitted.data,
      );
    }
    expect(progress.map((event) => event.data.state)).toEqual([
      "started",
      "started",
      "completed",
      "completed",
    ]);
    expect(new Set(progress.map((event) => event.data.recallId)).size).toBe(2);
    for (const started of progress.slice(0, 2)) {
      expect(
        progress.filter(
          (event) => event.data.recallId === started.data.recallId,
        ),
      ).toHaveLength(2);
    }
    expect(progress[2]).toEqual({
      runId: ctx.runId,
      sessionKey: ctx.sessionKey,
      stream: "plugin:hindsight-memory",
      data: {
        kind: "hindsight-memory.recall",
        pluginId: "hindsight-memory",
        recallId: expect.any(String),
        sessionKey: ctx.sessionKey,
        state: "completed",
        resultCount: 1,
        durationMs: expect.any(Number),
      },
    });
  });
  it("suppresses a late transport success after stop", async () => {
    const response = deferred<typeof memory>();
    const started = deferred<void>();
    let signal: AbortSignal | undefined;
    vi.spyOn(HindsightClient.prototype, "recall").mockImplementation(
      (_bank, _query, options) => {
        signal = options?.signal;
        started.resolve();
        return response.promise as ReturnType<HindsightClient["recall"]>;
      },
    );
    const pending = run();
    await started.promise;
    await service.stop();
    response.resolve(memory);
    expect(await pending).toBeUndefined();
    expect(signal?.aborted).toBe(true);
    expect(emit.mock.calls.map(([event]) => event.data.state)).toEqual([
      "started",
      "cancelled",
    ]);
    expect(emit.mock.calls[1][0].data.reason).toBe("service_stopped");
  });
  it.each([false, true])(
    "does not reuse or evict a successor recall (stop first: %s)",
    async (stopFirst) => {
      const old = deferred<typeof memory>();
      const fresh = deferred<typeof memory>();
      const started = deferred<void>();
      const recall = vi
        .spyOn(HindsightClient.prototype, "recall")
        .mockImplementationOnce(() => {
          started.resolve();
          return old.promise as ReturnType<HindsightClient["recall"]>;
        })
        .mockImplementation(
          () => fresh.promise as ReturnType<HindsightClient["recall"]>,
        );
      const previous = run();
      await started.promise;
      if (stopFirst) await service.stop();
      await service.start();
      const successor = run();
      await new Promise<void>((resolve) => setImmediate(resolve));
      old.resolve(memory);
      expect(await previous).toBeUndefined();
      const duplicate = run();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(recall).toHaveBeenCalledTimes(2);
      fresh.resolve(memory);
      expect(await successor).toEqual(
        expect.objectContaining({ prependContext: expect.any(String) }),
      );
      expect(await duplicate).toEqual(await successor);
    },
  );
  it("does not send if stopped while waiting for initialization", async () => {
    const ready = deferred<never>();
    vi.spyOn(ClientLifecycle.prototype, "ready").mockReturnValue(ready.promise);
    const recall = vi
      .spyOn(HindsightClient.prototype, "recall")
      .mockResolvedValue(memory as never);
    const pending = run();
    await service.stop();
    expect(emit.mock.calls.map(([event]) => event.data.state)).toEqual([
      "started",
      "cancelled",
    ]);
    ready.resolve(undefined as never);
    expect(await pending).toBeUndefined();
    expect(recall).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledTimes(2);
  });
  it("reports zero results as successful completion", async () => {
    vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue({
      results: [],
    } as never);
    expect(await run()).toBeUndefined();
    expect(emit.mock.calls.map(([event]) => event.data.state)).toEqual([
      "started",
      "completed",
    ]);
    expect(emit.mock.calls[1][0].data.resultCount).toBe(0);
  });
  it("does not start progress for an empty query", async () => {
    expect(
      await hooks.get("before_prompt_build")!(
        { currentUserMessage: "", messages: [] },
        ctx,
      ),
    ).toBeUndefined();
    expect(emit).not.toHaveBeenCalled();
  });
  it.each([
    [new DOMException("private query", "TimeoutError"), "timeout"],
    [new Error("private query"), "error"],
  ])("reports safe failure codes (%s)", async (error, reason) => {
    vi.spyOn(HindsightClient.prototype, "recall").mockRejectedValue(error);
    expect(await run()).toBeUndefined();
    expect(emit.mock.calls.map(([event]) => event.data.state)).toEqual([
      "started",
      "failed",
    ]);
    expect(emit.mock.calls[1][0].data.reason).toBe(reason);
    expect(JSON.stringify(emit.mock.calls)).not.toContain("private query");
  });
  it("reports an unavailable client without pretending recall succeeded", async () => {
    vi.spyOn(ClientLifecycle.prototype, "ready").mockRejectedValue(
      new Error("unavailable"),
    );
    expect(await run()).toBeUndefined();
    expect(emit.mock.calls.map(([event]) => event.data.state)).toEqual([
      "started",
      "skipped",
    ]);
    expect(emit.mock.calls[1][0].data.reason).toBe("client_unavailable");
  });
  it("emits JSON-compatible data without a session key", async () => {
    vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(
      memory as never,
    );
    expect(
      await hooks.get("before_prompt_build")!(event, {
        ...ctx,
        sessionKey: undefined,
      }),
    ).toEqual(expect.objectContaining({ prependContext: expect.any(String) }));
    expect(emit).toHaveBeenCalledTimes(2);
    for (const [emitted] of emit.mock.calls) {
      expect(emitted.data).not.toHaveProperty("sessionKey");
      expect(JSON.parse(JSON.stringify(emitted.data))).toStrictEqual(
        emitted.data,
      );
    }
  });
  it("clamps duration when the system clock moves backwards", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(2000);
    vi.spyOn(HindsightClient.prototype, "recall").mockImplementation(
      async () => {
        clock.mockReturnValue(1000);
        return memory as never;
      },
    );
    await run();
    expect(emit.mock.calls[1][0].data.durationMs).toBe(0);
  });
  it("uses the host SDK when the scoped API disables global side effects", async () => {
    const received: string[] = [];
    const unsubscribe = sdk.onAgentEvent((event) => {
      if (
        event.runId === ctx.runId &&
        event.stream === "plugin:hindsight-memory"
      )
        received.push(String(event.data.state));
    });
    emit.mockImplementation(sdk.emitAgentEvent);
    const scopedEmit = vi.fn(() => ({
      emitted: false,
      reason: "global side effects disabled",
    }));
    api.agent = { events: { emitAgentEvent: scopedEmit } };
    vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(
      memory as never,
    );
    try {
      await run();
    } finally {
      unsubscribe();
    }
    expect(scopedEmit).not.toHaveBeenCalled();
    expect(received).toEqual(["started", "completed"]);
  });
  it("does not emit after the host expires the hook invocation", async () => {
    vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(
      memory as never,
    );
    await hooks.get("before_prompt_build")!(event, {
      ...ctx,
      hookInvocation: {
        assertActive() {
          throw new Error("expired");
        },
      },
    });
    expect(emit).not.toHaveBeenCalled();
  });
  it.each([
    "absent-registration-api",
    "throws",
    "rejects",
    "pending",
    "no-run-id",
  ])("preserves recall when event emission is %s", async (mode) => {
    vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(
      memory as never,
    );
    if (mode === "absent-registration-api") delete api.agent;
    if (mode === "throws") {
      emit.mockImplementation(() => {
        throw new Error("subscriber");
      });
    }
    if (mode === "rejects") emit.mockRejectedValue(new Error("subscriber"));
    if (mode === "pending") emit.mockReturnValue(new Promise(() => {}));
    const result = await hooks.get("before_prompt_build")!(
      event,
      mode === "no-run-id" ? { ...ctx, runId: undefined } : ctx,
    );
    expect(result).toEqual(
      expect.objectContaining({
        prependContext: expect.stringContaining("A fixture observation"),
      }),
    );
    if (mode === "no-run-id") expect(emit).not.toHaveBeenCalled();
    if (mode === "absent-registration-api")
      expect(emit).toHaveBeenCalledTimes(2);
  });

  it("skips recall when inputProvenance indicates an inter-session or subagent event", async () => {
    const recall = vi.spyOn(HindsightClient.prototype, "recall");
    const result = await hooks.get("before_prompt_build")!(event, {
      ...ctx,
      inputProvenance: {
        kind: "inter_session",
        sourceChannel: "internal",
        sourceTool: "subagent_settle",
      },
    });
    expect(result).toBeUndefined();
    expect(recall).not.toHaveBeenCalled();
  });

  it("skips recall when prompt is a subagent completion event even without inputProvenance", async () => {
    const recall = vi.spyOn(HindsightClient.prototype, "recall");
    const subagentEvent = {
      currentUserMessage: undefined,
      prompt: [
        "[Subagent Context] Every subagent in this batch has now settled, including its descendants.",
        "Child completion results:",
        "1. Child task: research crypto news",
      ].join("\n"),
      messages: [],
    };
    const result = await hooks.get("before_prompt_build")!(subagentEvent, ctx);
    expect(result).toBeUndefined();
    expect(recall).not.toHaveBeenCalled();
  });

  it("skips recall and progress emission on post-compaction continuation retry prompt", async () => {
    const recall = vi.spyOn(HindsightClient.prototype, "recall");
    const continuationEvent = {
      currentUserMessage:
        "Continue the current task from the existing transcript, preserving completed work. Do not repeat status text that was already sent to the user.",
      prompt:
        "Continue the current task from the existing transcript, preserving completed work. Do not repeat status text that was already sent to the user.",
      messages: [],
    };
    const result = await hooks.get("before_prompt_build")!(
      continuationEvent,
      ctx,
    );
    expect(result).toBeUndefined();
    expect(recall).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it("reuses completed recall result across sequential retry attempts with the same runId without calling recall again", async () => {
    const recall = vi
      .spyOn(HindsightClient.prototype, "recall")
      .mockResolvedValue(memory as never);

    const firstAttempt = await run();
    expect(firstAttempt).toEqual(
      expect.objectContaining({
        prependContext: expect.stringContaining("A fixture observation"),
      }),
    );
    expect(recall).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledTimes(2);

    // Simulate Attempt 2 of the same runId (e.g., preflight context overflow retry)
    const secondAttempt = await run();
    expect(secondAttempt).toEqual(firstAttempt);
    expect(recall).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledTimes(2);
  });

  it("caches empty recall results for the same run key, isolates distinct run/bank keys, and clears cache on service restart", async () => {
    const recall = vi
      .spyOn(HindsightClient.prototype, "recall")
      .mockResolvedValue({ results: [] } as never);

    // 1. Cached empty result (undefined) is reused for the same run/bank key
    const firstEmpty = await run();
    expect(firstEmpty).toBeUndefined();
    expect(recall).toHaveBeenCalledTimes(1);

    const secondEmpty = await run();
    expect(secondEmpty).toBeUndefined();
    expect(recall).toHaveBeenCalledTimes(1);

    // 2. Separate runId triggers a fresh recall
    recall.mockResolvedValueOnce(memory as never);
    const otherRunResult = await hooks.get("before_prompt_build")!(event, {
      ...ctx,
      runId: "other-run",
    });
    expect(otherRunResult).toEqual(
      expect.objectContaining({
        prependContext: expect.stringContaining("A fixture observation"),
      }),
    );
    expect(recall).toHaveBeenCalledTimes(2);

    // 3. Service restart clears the completed recall cache
    await service.stop();
    await service.start();
    recall.mockResolvedValueOnce(memory as never);
    const afterRestartResult = await run();
    expect(afterRestartResult).toEqual(
      expect.objectContaining({
        prependContext: expect.stringContaining("A fixture observation"),
      }),
    );
    expect(recall).toHaveBeenCalledTimes(3);
  });

  it("folds safe near-duplicate memories before topK so a later distinct result is injected", async () => {
    await service.stop();
    api = {
      ...api,
      pluginConfig: {
        ...api.pluginConfig,
        recall: { ...api.pluginConfig?.recall, topK: 3 },
      },
    };
    plugin.register!(api);
    await service.start();
    const shared =
      "主人核准 OpenClaw 監控腳本在指標過期超過十五分鐘時必須明確回報警告不可以靜默顯示綠色這是同一事件的長期規則需要保留在記憶裡供後續召回使用";
    const distinct =
      "proxmox pve cluster quorum depends on corosync ring0 and fences a lost node after the token timeout on the dedicated cluster network";
    vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue({
      results: [
        { id: "world", text: shared, type: "world" },
        {
          id: "observation",
          text: `觀察到${shared}`,
          type: "observation",
        },
        {
          id: "experience",
          text: `經驗紀錄${shared}`,
          type: "experience",
        },
        { id: "rule", text: distinct, type: "observation" },
      ],
    } as never);
    const block = (await run())?.prependContext ?? "";
    expect(block).toContain(shared);
    expect(block).toContain(distinct);
    expect(block).not.toContain(`觀察到${shared}`);
    expect(block).not.toContain(`經驗紀錄${shared}`);
    expect(emit.mock.calls.map(([event]) => event.data)).toContainEqual(
      expect.objectContaining({
        kind: "hindsight-memory.recall",
        state: "completed",
        resultCount: 2,
      }),
    );
  });

  it("keeps conflicting memories protected by the P0 hard-guard during auto-recall", async () => {
    await service.stop();
    api = {
      ...api,
      pluginConfig: {
        ...api.pluginConfig,
        recall: { ...api.pluginConfig?.recall, topK: 3 },
      },
    };
    plugin.register!(api);
    await service.start();
    const approve = "主人同意部署 OpenClaw 新版本到正式環境 wei-framework 節點";
    const reject =
      "主人不同意部署 OpenClaw 新版本到正式環境 wei-framework 節點";
    vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue({
      results: [
        { id: "approve", text: approve, type: "world" },
        { id: "reject", text: reject, type: "observation" },
      ],
    } as never);
    const block = (await run())?.prependContext ?? "";
    expect(block).toContain(approve);
    expect(block).toContain(reject);
    expect(emit.mock.calls.map(([event]) => event.data)).toContainEqual(
      expect.objectContaining({
        kind: "hindsight-memory.recall",
        state: "completed",
        resultCount: 2,
      }),
    );
  });

  it("runs semantic dedup in shadow mode without altering injected recall output and logs de-identified telemetry at default info level", async () => {
    await service.stop();
    const infoLogs: string[] = [];
    const evaluate = vi.fn(async () => ({
      status: "ok" as const,
      result: {
        model: "fixture",
        answers: {
          semantic_near_duplicate: {
            type: "choice" as const,
            choice: "equivalent",
            probabilities: { equivalent: 0.96 },
            confidence: 0.96,
          },
        },
        usage: { inputTokens: 80, outputTokens: 12 },
      },
      provenance: {
        providerId: "fixture",
        rubricVersion: "1",
        runtimeGeneration: "fixture",
      },
    }));
    api = {
      ...api,
      runtime: { decisions: { evaluate } as DecisionRuntimeV1 },
      pluginConfig: {
        ...api.pluginConfig,
        logging: undefined,
        bank: { agentMap: { main: "private-telemetry-bank-id" } },
        recall: {
          ...api.pluginConfig?.recall,
          topK: 2,
          semanticDedup: { enabled: true, mode: "shadow" },
        },
      },
      logger: {
        info: (message: string) => infoLogs.push(message),
        warn: () => {},
        error: () => {},
      },
    };
    plugin.register!(api);
    await service.start();
    const paraphraseA = "主人每天早晨都會喝手沖黑咖啡來提神醒腦";
    const paraphraseB = "使用者每天早晨都會喝手沖黑咖啡幫助提神";
    const distinct =
      "proxmox pve cluster quorum depends on corosync ring0 and fences a lost node after the token timeout";
    vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue({
      results: [
        { id: "m1", text: paraphraseA, type: "observation" },
        { id: "m2", text: paraphraseB, type: "observation" },
        { id: "m3", text: distinct, type: "observation" },
      ],
    } as never);
    const block = (await run())?.prependContext ?? "";
    // Shadow mode MUST NOT alter actual recall output (keeps m1 and m2 under topK=2)
    expect(block).toContain(paraphraseA);
    expect(block).toContain(paraphraseB);
    expect(block).not.toContain(distinct);
    await vi.waitFor(() => {
      const telemetryLine = infoLogs.find((line) =>
        line.includes("Recall semantic dedup:"),
      );
      expect(telemetryLine).toBeDefined();
      expect(telemetryLine).toContain('"mode":"shadow"');
      expect(telemetryLine).toContain('"shadowWouldFold":1');
      expect(telemetryLine).toContain('"semanticFolded":0');
      expect(telemetryLine).not.toContain("手沖黑咖啡");
      expect(telemetryLine).not.toContain("proxmox");
      expect(telemetryLine).not.toContain(event.currentUserMessage);
      expect(telemetryLine).not.toContain("private-telemetry-bank-id");
    });
    // Existing debug-only logs (e.g. P0 Recall dedup stats) stay gated at debug level.
    expect(
      infoLogs.some((line) => line.includes("[Hindsight] Recall dedup:")),
    ).toBe(false);
    expect(evaluate).toHaveBeenCalledTimes(1);
  });

  it("keeps shadow semantic dedup completely off the output-critical path when summaries are enabled", async () => {
    await service.stop();
    const debugLogs: string[] = [];
    const pendingShadow = deferred<DecisionOutcome>();
    const evaluate = vi.fn(() => pendingShadow.promise);
    summarize.mockResolvedValueOnce(
      "- Owner brews pour-over black coffee every morning [memory:m1]",
    );
    api = {
      ...api,
      runtime: { decisions: { evaluate } as DecisionRuntimeV1 },
      pluginConfig: {
        ...api.pluginConfig,
        logging: { level: "debug" },
        recall: {
          ...api.pluginConfig?.recall,
          topK: 2,
          summary: { enabled: true },
          semanticDedup: {
            enabled: true,
            mode: "shadow",
            timeoutMs: 5000,
            totalBudgetMs: 5000,
          },
        },
      },
      logger: {
        info: (message: string) => debugLogs.push(message),
        warn: () => {},
        error: () => {},
      },
    };
    plugin.register!(api);
    await service.start();
    const paraphraseA = "主人每天早晨都會喝手沖黑咖啡來提神醒腦";
    const paraphraseB = "使用者每天早晨都會喝手沖黑咖啡幫助提神";
    vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue({
      results: [
        { id: "m1", text: paraphraseA, type: "observation" },
        { id: "m2", text: paraphraseB, type: "observation" },
      ],
    } as never);

    // Hook MUST return the summarized output immediately while shadow judge is still pending!
    const block = (await run())?.prependContext ?? "";
    expect(block).toContain("Selected memories from past conversations.");
    expect(block).toContain(
      "Owner brews pour-over black coffee every morning [memory:m1]",
    );
    expect(block).not.toContain(paraphraseB);
    expect(summarize).toHaveBeenCalledTimes(1);

    // Resolve delayed shadow judge after hook completion and confirm de-identified telemetry logs cleanly.
    pendingShadow.resolve({
      status: "ok",
      result: {
        model: "fixture",
        answers: {
          semantic_near_duplicate: {
            type: "choice",
            choice: "equivalent",
            probabilities: { equivalent: 0.96 },
            confidence: 0.96,
          },
        },
      },
      provenance: {
        providerId: "fixture",
        rubricVersion: "1",
        runtimeGeneration: "fixture",
      },
    });
    await vi.waitFor(() => {
      const telemetryLine = debugLogs.find((line) =>
        line.includes("Recall semantic dedup:"),
      );
      expect(telemetryLine).toBeDefined();
      expect(telemetryLine).toContain('"mode":"shadow"');
      expect(telemetryLine).toContain('"shadowWouldFold":1');
    });
  });

  it("defers the entire shadow pass to a later event-loop turn (recall returns before judge is called) with byte-for-byte P0 output parity", async () => {
    const paraphraseA = "主人每天早晨都會喝手沖黑咖啡來提神醒腦";
    const paraphraseB = "使用者每天早晨都會喝手沖黑咖啡幫助提神";
    const recallPayload = {
      results: [
        { id: "m1", text: paraphraseA, type: "observation" as const },
        { id: "m2", text: paraphraseB, type: "observation" as const },
      ],
    };

    // Baseline P0-only output (semanticDedup disabled)
    await service.stop();
    api = {
      ...api,
      pluginConfig: {
        ...api.pluginConfig,
        recall: {
          ...api.pluginConfig?.recall,
          topK: 2,
          semanticDedup: { enabled: false },
        },
      },
    };
    plugin.register!(api);
    await service.start();
    vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(
      recallPayload as never,
    );
    const baselineBlock = (await run())?.prependContext ?? "";

    // Shadow mode output: record strict ordering between recall_returned and judge_called
    await service.stop();
    const order: string[] = [];
    const debugLogs: string[] = [];
    const evaluate = vi.fn(async () => {
      order.push("judge_called");
      return {
        status: "ok" as const,
        result: {
          model: "fixture",
          answers: {
            semantic_near_duplicate: {
              type: "choice" as const,
              choice: "equivalent",
              probabilities: { equivalent: 0.97 },
              confidence: 0.97,
            },
          },
        },
        provenance: {
          providerId: "fixture",
          rubricVersion: "1",
          runtimeGeneration: "fixture",
        },
      };
    });
    api = {
      ...api,
      runtime: { decisions: { evaluate } as DecisionRuntimeV1 },
      pluginConfig: {
        ...api.pluginConfig,
        logging: { level: "debug" },
        recall: {
          ...api.pluginConfig?.recall,
          topK: 2,
          semanticDedup: { enabled: true, mode: "shadow" },
        },
      },
      logger: {
        info: (message: string) => debugLogs.push(message),
        warn: () => {},
        error: () => {},
      },
    };
    plugin.register!(api);
    await service.start();
    vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(
      recallPayload as never,
    );

    const shadowBlock = (await run())?.prependContext ?? "";
    order.push("recall_returned");

    // Strict return-before-judge ordering: judge must NOT have been called yet!
    expect(order).toEqual(["recall_returned"]);
    expect(evaluate).not.toHaveBeenCalled();

    // Byte-for-byte parity with P0-only baseline (modulo minute timestamp if rolled over)
    const stripTime = (s: string) =>
      s.replace(
        /Current time \([^)]+\): \d{4}-\d{2}-\d{2} \d{2}:\d{2}/,
        "TIME",
      );
    expect(stripTime(shadowBlock)).toBe(stripTime(baselineBlock));

    // After yielding to the event loop, the deferred shadow pass runs and logs telemetry.
    await vi.waitFor(() => {
      expect(order).toEqual(["recall_returned", "judge_called"]);
      const telemetryLine = debugLogs.find((line) =>
        line.includes("Recall semantic dedup:"),
      );
      expect(telemetryLine).toBeDefined();
      expect(telemetryLine).toContain('"shadowWouldFold":1');
    });
  });

  it("folds approved semantic duplicates in active mode and backfills topK while leaving needs_memory_recall unchanged", async () => {
    await service.stop();
    const infoLogs: string[] = [];
    const evaluate = vi.fn(
      async (
        batch: Parameters<DecisionRuntimeV1["evaluate"]>[0],
        opts: Parameters<DecisionRuntimeV1["evaluate"]>[1],
      ) => {
        if (opts.purpose === "hindsight.auto_recall_gate") {
          expect(batch.questions).toHaveProperty("needs_memory_recall");
          return decisionAnswer({ type: "boolean", probabilityTrue: 0.92 });
        }
        expect(opts.purpose).toBe("hindsight.recall_semantic_dedup");
        return {
          status: "ok" as const,
          result: {
            model: "fixture",
            answers: {
              semantic_near_duplicate: {
                type: "choice" as const,
                choice: "equivalent",
                probabilities: { equivalent: 0.95 },
                confidence: 0.95,
              },
            },
          },
          provenance: {
            providerId: "fixture",
            rubricVersion: "1",
            runtimeGeneration: "fixture",
          },
        };
      },
    );
    api = {
      ...api,
      runtime: { decisions: { evaluate } as DecisionRuntimeV1 },
      pluginConfig: {
        ...api.pluginConfig,
        logging: { level: "info" },
        bank: { agentMap: { main: "private-active-bank-id" } },
        recall: {
          ...api.pluginConfig?.recall,
          topK: 2,
          decision: { enabled: true, threshold: 0.5 },
          semanticDedup: { enabled: true, mode: "active", threshold: 0.85 },
        },
      },
      logger: {
        info: (message: string) => infoLogs.push(message),
        warn: () => {},
        error: () => {},
      },
    };
    plugin.register!(api);
    await service.start();
    const paraphraseA = "主人每天早晨都會喝手沖黑咖啡來提神醒腦";
    const paraphraseB = "使用者每天早晨都會喝手沖黑咖啡幫助提神";
    const distinct =
      "proxmox pve cluster quorum depends on corosync ring0 and fences a lost node after the token timeout";
    vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue({
      results: [
        { id: "m1", text: paraphraseA, type: "observation" },
        { id: "m2", text: paraphraseB, type: "observation" },
        { id: "m3", text: distinct, type: "observation" },
      ],
    } as never);
    const block = (await run())?.prependContext ?? "";
    expect(block).toContain(paraphraseA);
    expect(block).not.toContain(paraphraseB);
    expect(block).toContain(distinct);
    expect(evaluate).toHaveBeenCalledTimes(2);
    const telemetryLine = infoLogs.find((line) =>
      line.includes("Recall semantic dedup:"),
    );
    expect(telemetryLine).toBeDefined();
    expect(telemetryLine).toContain('"mode":"active"');
    expect(telemetryLine).toContain('"semanticFolded":1');
    expect(telemetryLine).not.toContain("手沖黑咖啡");
    expect(telemetryLine).not.toContain("proxmox");
    expect(telemetryLine).not.toContain(event.currentUserMessage);
    expect(telemetryLine).not.toContain("private-active-bank-id");
    expect(
      infoLogs.some((line) => line.includes("[Hindsight] Recall dedup:")),
    ).toBe(false);
    expect(emit.mock.calls.map(([e]) => e.data)).toContainEqual(
      expect.objectContaining({
        kind: "hindsight-memory.decision",
        state: "completed",
        outcome: "allow",
        probability: 0.92,
      }),
    );
  });

  it("suppresses P2 semantic dedup info telemetry when logging.level is warning", async () => {
    await service.stop();
    const infoLogs: string[] = [];
    const evaluate = vi.fn(async () => ({
      status: "ok" as const,
      result: {
        model: "fixture",
        answers: {
          semantic_near_duplicate: {
            type: "choice" as const,
            choice: "equivalent",
            probabilities: { equivalent: 0.96 },
            confidence: 0.96,
          },
        },
      },
      provenance: {
        providerId: "fixture",
        rubricVersion: "1",
        runtimeGeneration: "fixture",
      },
    }));
    api = {
      ...api,
      runtime: { decisions: { evaluate } as DecisionRuntimeV1 },
      pluginConfig: {
        ...api.pluginConfig,
        logging: { level: "warning" },
        recall: {
          ...api.pluginConfig?.recall,
          topK: 2,
          semanticDedup: { enabled: true, mode: "active", threshold: 0.85 },
        },
      },
      logger: {
        info: (message: string) => infoLogs.push(message),
        warn: () => {},
        error: () => {},
      },
    };
    plugin.register!(api);
    await service.start();
    vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue({
      results: [
        {
          id: "m1",
          text: "主人每天早晨都會喝手沖黑咖啡來提神醒腦",
          type: "observation",
        },
        {
          id: "m2",
          text: "使用者每天早晨都會喝手沖黑咖啡幫助提神",
          type: "observation",
        },
      ],
    } as never);
    await run();
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(
      infoLogs.some((line) => line.includes("Recall semantic dedup:")),
    ).toBe(false);
  });

  it("never lets active semantic dedup override a P0 hard-guard protected pair", async () => {
    await service.stop();
    const evaluate = vi.fn(async () => ({
      status: "ok" as const,
      result: {
        model: "fixture",
        answers: {
          semantic_near_duplicate: {
            type: "choice" as const,
            choice: "equivalent",
            probabilities: { equivalent: 1.0 },
            confidence: 1.0,
          },
        },
      },
      provenance: {
        providerId: "fixture",
        rubricVersion: "1",
        runtimeGeneration: "fixture",
      },
    }));
    api = {
      ...api,
      runtime: { decisions: { evaluate } as DecisionRuntimeV1 },
      pluginConfig: {
        ...api.pluginConfig,
        recall: {
          ...api.pluginConfig?.recall,
          topK: 2,
          semanticDedup: { enabled: true, mode: "active", threshold: 0.5 },
        },
      },
    };
    plugin.register!(api);
    await service.start();
    const approve = "主人同意部署 OpenClaw 新版本到正式環境 wei-framework 節點";
    const reject =
      "主人不同意部署 OpenClaw 新版本到正式環境 wei-framework 節點";
    vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue({
      results: [
        { id: "approve", text: approve, type: "world" },
        { id: "reject", text: reject, type: "observation" },
      ],
    } as never);
    const block = (await run())?.prependContext ?? "";
    expect(block).toContain(approve);
    expect(block).toContain(reject);
    expect(evaluate).not.toHaveBeenCalled();
  });
});
