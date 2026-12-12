import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { TurnContextRequest } from "./turn-context-registry.js";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  PluginConfig,
  PluginHookHandler,
  MemoryAudience,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
  OpenClawPluginToolFactory,
} from "./types.js";

type RegisteredDescriptor = {
  contextVersion: 2;
  create: (ctx: OpenClawPluginToolContext<2>) => Array<{
    name: string;
    execute(id: string, params: Record<string, unknown>): Promise<unknown>;
  }>;
};

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function extractFetchUrl(input: unknown): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  if (input && typeof input === "object" && "url" in input) {
    return String((input as { url: unknown }).url);
  }
  return String(input);
}

describe("knowledge tools V2 authority & prepared memoryAudience (#13)", () => {
  let stateDir: string;
  let promptHook: PluginHookHandler<"before_prompt_build">;
  let retainHook: PluginHookHandler<"agent_end">;
  let pluginModule: typeof import("./index.js");
  let HindsightClient: typeof import("@vectorize-io/hindsight-client").HindsightClient;
  let registeredDescriptor: RegisteredDescriptor | undefined;
  let registeredMeta: { names?: string[]; optional?: boolean } | undefined;
  let registeredService:
    | {
        start?: (ctx: unknown) => Promise<void>;
        stop?: (ctx: unknown) => Promise<void>;
      }
    | undefined;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    stateDir = mkdtempSync(join(tmpdir(), "hindsight-authority-"));
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    vi.resetModules();
    registeredDescriptor = undefined;
    registeredMeta = undefined;
    registeredService = undefined;
    pluginModule = await import("./index.js");
    HindsightClient = (await import("@vectorize-io/hindsight-client"))
      .HindsightClient;

    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = extractFetchUrl(input);
      if (url.endsWith("/version")) {
        return new Response(
          JSON.stringify({
            api_version: "1.3.1",
            features: { store_document_text: true },
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          url,
          results: [{ id: "1", text: "verified-fact", type: "world" }],
          text: "synthesized answer",
          items: [],
          success: true,
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(async () => {
    await registeredService?.stop?.({
      config: {},
      logger: { info() {}, warn() {}, error() {} },
    });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(stateDir, { recursive: true, force: true });
  });

  function registerPluginWithConfig(
    pluginConfig: PluginConfig = {},
  ): RegisteredDescriptor {
    const api: Partial<OpenClawPluginApi> = {
      config: {},
      pluginConfig: {
        baseUrl: "https://hindsight.authority.test",
        apiKey: "secret-token",
        logging: { level: "off" },
        ...pluginConfig,
      },
      registerService(svc: unknown) {
        registeredService = svc as {
          start?: (ctx: unknown) => Promise<void>;
          stop?: (ctx: unknown) => Promise<void>;
        };
      },
      registerTool(factory: OpenClawPluginToolFactory, meta?: unknown) {
        registeredDescriptor = factory as unknown as RegisteredDescriptor;
        registeredMeta = meta as { names?: string[]; optional?: boolean };
      },
      on(name, handler) {
        if (name === "before_prompt_build")
          promptHook = handler as typeof promptHook;
        if (name === "agent_end") retainHook = handler as typeof retainHook;
      },
      logger: { info() {}, warn() {}, error() {} },
    };

    pluginModule.default.register(api as OpenClawPluginApi);
    if (!registeredDescriptor) {
      throw new Error("Expected registerTool to be called");
    }
    return registeredDescriptor;
  }

  function lastFetchUrl(): string {
    const lastCall = fetchMock.mock.calls.at(-1);
    return extractFetchUrl(lastCall?.[0]);
  }

  const hostKey = "agent:bot:main";
  const owner: MemoryAudience = { kind: "owner-private", agentId: "bot" };
  const conversation = (sessionKey: string): MemoryAudience => ({
    kind: "conversation",
    agentId: "bot",
    sessionId: "parent",
    sessionKey,
  });
  const prompt = "Remember the Tuesday meeting.";
  const messages = [{ role: "user", content: prompt }];
  async function prepareContributor(authority: Partial<TurnContextRequest>) {
    const { getOrCreateTurnContextRegistry } =
      await import("./turn-context-registry.js");
    const contributor = getOrCreateTurnContextRegistry()
      .list()
      .find((c) => c.id === "hindsight-memory")!;
    return contributor.prepareTurnContext({
      assemblyId: "assembly",
      sessionId: "active",
      prompt,
      messages: [],
      signal: new AbortController().signal,
      budgetMs: 1000,
      ...authority,
    });
  }
  it.each([
    [owner, undefined, "bot"],
    [
      conversation(hostKey),
      undefined,
      "bot::conversation%3Aagent%3Abot%3Amain",
    ],
    [
      conversation("agent:bot:discord:group:room"),
      undefined,
      "bot::discord%3Agroup%3Aroom",
    ],
    [undefined, "team", "team"],
  ] as const)(
    "uses the same authorized bank for tools, both recall entry points and the retain outbox (%j, %s)",
    async (memoryAudience, mappedBank, expected) => {
      const descriptor = registerPluginWithConfig({
        bank: { agentMap: mappedBank ? { bot: mappedBank } : {} },
        recall: { turnContextMode: "auto" },
      });
      const ctx = {
        agentId: "bot",
        sessionKey: hostKey,
        sessionId: "active",
        memoryAudience,
        assertInvocationCurrent() {},
      };
      const tools = descriptor.create(ctx);
      await tools
        .find((t) => t.name === "memory_recall")!
        .execute("manual", { query: prompt });
      expect(lastFetchUrl()).toContain(
        `/banks/${encodeURIComponent(expected)}/memories/recall`,
      );
      const recall = vi
        .spyOn(HindsightClient.prototype, "recall")
        .mockResolvedValue({ results: [] });
      await promptHook({ prompt, messages }, ctx);
      await prepareContributor({ run: { ...ctx, capturedAtMs: 0 } });
      await prepareContributor({
        agentId: ctx.agentId,
        sessionKey: ctx.sessionKey,
        memoryAudience,
      });
      expect(recall.mock.calls.map(([bank]) => bank)).toEqual([
        expected,
        expected,
        expected,
      ]);
      await retainHook({ messages, success: true }, ctx);
      const { RetainQueue } = await import("./retain-queue.js");
      const { defaultRetainQueuePath } = await import("./outbox.js");
      expect(new RetainQueue(defaultRetainQueuePath()).peek()).toMatchObject([
        { bankId: expected },
      ]);
    },
  );
  it.each([
    [undefined, undefined],
    [{ kind: "owner-private", agentId: "other" }, undefined],
    [{ kind: "conversation", agentId: "bot", sessionKey: hostKey }, undefined],
    [{ kind: "owner-private", agentId: "other" }, "team"],
  ] as const)(
    "skips all automatic I/O for an unauthorized session (%j, %s)",
    async (memoryAudience, mappedBank) => {
      registerPluginWithConfig({
        bank: { agentMap: mappedBank ? { bot: mappedBank } : {} },
        recall: { turnContextMode: "auto" },
      });
      const ctx = {
        agentId: "bot",
        sessionKey: hostKey,
        sessionId: "active",
        memoryAudience: memoryAudience as MemoryAudience,
      };
      expect(await promptHook({ prompt, messages }, ctx)).toBeUndefined();
      expect(
        await prepareContributor({ run: { ...ctx, capturedAtMs: 0 } }),
      ).toBeNull();
      await retainHook({ messages, success: true }, ctx);
      expect(fetchMock).not.toHaveBeenCalled();
      const { defaultRetainQueuePath } = await import("./outbox.js");
      expect(existsSync(defaultRetainQueuePath())).toBe(false);
    },
  );

  it.each([undefined, "", "previous"])(
    "requires a matching captured session incarnation before inheriting its audience (sessionId=%s)",
    async (sessionId) => {
      registerPluginWithConfig({ recall: { turnContextMode: "auto" } });
      const assertMemoryAudienceCurrent = vi.fn();
      const result = await prepareContributor({
        agentId: "bot",
        sessionKey: hostKey,
        run: {
          agentId: "bot",
          sessionKey: hostKey,
          sessionId,
          memoryAudience: owner,
          assertMemoryAudienceCurrent,
          capturedAtMs: 0,
        },
      });
      expect(result).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(assertMemoryAudienceCurrent).not.toHaveBeenCalled();
    },
  );

  it.each(["auto", "context-engine"] as const)(
    "hands off a v1 missing-audience skip only in auto mode (%s)",
    async (mode) => {
      registerPluginWithConfig({ recall: { turnContextMode: mode } });
      const { getOrCreateTurnContextRegistry, hashTurnPrompt } =
        await import("./turn-context-registry.js");
      const registry = getOrCreateTurnContextRegistry();
      const sessionId = "v1-legacy-" + mode;
      const ctx = { agentId: "bot", sessionKey: hostKey, sessionId };
      try {
        expect(await prepareContributor(ctx)).toBeNull();
        registry.markAttempted({
          contributorId: "hindsight-memory",
          sessionId,
          record: {
            assemblyId: "assembly",
            status: "skipped",
            promptHash: hashTurnPrompt(prompt),
            attemptedAtMs: Date.now(),
          },
        });
        expect(await promptHook({ prompt, messages }, ctx)).toBeUndefined();
        expect(fetchMock).not.toHaveBeenCalled();
        const hookCtx = { ...ctx, memoryAudience: owner };
        const result = await promptHook({ prompt, messages }, hookCtx);
        if (mode === "auto")
          expect(result?.prependContext).toContain("verified-fact");
        else expect(result).toBeUndefined();
        expect(await promptHook({ prompt, messages }, hookCtx)).toBeUndefined();
        expect(
          fetchMock.mock.calls.filter(([url]) =>
            extractFetchUrl(url).includes("/memories/recall"),
          ),
        ).toHaveLength(mode === "auto" ? 1 : 0);
      } finally {
        registry.clearAttempts({ sessionId });
      }
    },
  );

  it("registers V2 tool descriptor ({ contextVersion: 2, create }) and allows metadata-only catalog creation", () => {
    const descriptor = registerPluginWithConfig();

    expect(descriptor.contextVersion).toBe(2);
    expect(descriptor.create).toBeTypeOf("function");
    expect(registeredMeta).toEqual({
      names: [
        "memory_recall",
        "memory_reflect",
        "memory_store",
        "knowledge_page",
      ],
      optional: false,
    });

    // OpenClaw calls `descriptor.create(ctx)` during catalog/schema inspection
    // when no admitted run is active (`assertInvocationCurrent` throws).
    const catalogTools = descriptor.create({
      assertInvocationCurrent() {
        throw new Error(
          "Plugin tool invocation authority is unavailable outside an admitted run or request",
        );
      },
    });
    expect(catalogTools.map((t) => t.name)).toEqual([
      "memory_recall",
      "memory_reflect",
      "memory_store",
      "knowledge_page",
    ]);
  });

  it("discovers tools without a URL and rejects service, lazy client and tool initialization before HTTP", async () => {
    vi.stubEnv("HINDSIGHT_API_URL", " ");
    const descriptor = registerPluginWithConfig({
      baseUrl: " ",
    });
    const tools = descriptor.create({
      agentId: "main",
      assertInvocationCurrent() {},
    });
    expect(tools.map((t) => t.name)).toEqual(registeredMeta?.names);
    const message = /baseUrl or set HINDSIGHT_API_URL/;
    await expect(registeredService!.start!({})).rejects.toThrow(message);
    for (const tool of tools)
      await expect(tool.execute("missing", {})).rejects.toThrow(message);
    expect(fetchMock).not.toHaveBeenCalled();

    vi.stubEnv("HINDSIGHT_API_URL", " https://env.example.test ");
    await tools
      .find((t) => t.name === "memory_recall")!
      .execute("configured", { memory_id: "test-unit" });
    expect(new URL(lastFetchUrl()).origin).toBe("https://env.example.test");
  });

  it("reads an exact cited unit in the authorized bank and rejects ambiguous inputs", async () => {
    const descriptor = registerPluginWithConfig({
      bank: { agentMap: { main: "readback" } },
    });
    const recall = descriptor
      .create({
        agentId: "main",
        sessionKey: "agent:main:main",
        memoryAudience: {
          kind: "conversation",
          agentId: "main",
          sessionId: "cited",
          sessionKey: "agent:main:main",
        },
        assertInvocationCurrent() {},
      })
      .find((t) => t.name === "memory_recall")!;
    const result = await recall.execute("read", { memory_id: "unit-123" });
    expect(lastFetchUrl()).toMatch(/\/banks\/readback\/memories\/unit-123$/);
    expect(result.details).toMatchObject({ ok: true });
    const count = fetchMock.mock.calls.length;
    await expect(
      recall.execute("ambiguous", { memory_id: "unit-123", query: "topic" }),
    ).rejects.toThrow();
    await expect(
      recall.execute("bad", { memory_id: "../other" }),
    ).rejects.toThrow();
    expect(fetchMock.mock.calls).toHaveLength(count);
  });

  it("rejects pre-revoked invocation or memory-audience guards with zero SDK or HTTP calls", async () => {
    const descriptor = registerPluginWithConfig();

    const sessionKey = "agent:main:discord:channel:ops";
    const revokedInvocationTools = descriptor.create({
      agentId: "main",
      sessionKey,
      requesterSenderId: "user-1",
      messageChannel: "discord",
      nativeChannelId: "ops",
      memoryAudience: {
        kind: "conversation",
        agentId: "main",
        sessionKey,
        sessionId: "sess-1",
      },
      assertInvocationCurrent() {
        throw new Error("invocation cancelled before dispatch");
      },
      assertMemoryAudienceCurrent() {},
    });
    const recallTool1 = revokedInvocationTools.find(
      (t) => t.name === "memory_recall",
    )!;
    await expect(
      recallTool1.execute("call-1", { query: "status" }),
    ).rejects.toThrow("invocation cancelled before dispatch");

    const revokedAudienceTools = descriptor.create({
      agentId: "main",
      sessionKey,
      requesterSenderId: "user-1",
      messageChannel: "discord",
      nativeChannelId: "ops",
      memoryAudience: {
        kind: "conversation",
        agentId: "main",
        sessionKey,
        sessionId: "sess-1",
      },
      assertInvocationCurrent() {},
      assertMemoryAudienceCurrent() {
        throw new Error("memory audience revoked before dispatch");
      },
    });
    const pageTool = revokedAudienceTools.find(
      (t) => t.name === "knowledge_page",
    )!;
    await expect(
      pageTool.execute("call-2", { action: "list" }),
    ).rejects.toThrow("memory audience revoked before dispatch");

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("withholds memory_recall and knowledge_page results when authority is revoked while a read is in flight", async () => {
    const recallStarted = createDeferred<void>();
    const releaseRecall = createDeferred<void>();
    const pageStarted = createDeferred<void>();
    const releasePage = createDeferred<void>();

    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = extractFetchUrl(input);
      if (url.includes("/memories/recall")) {
        recallStarted.resolve();
        await releaseRecall.promise;
        return new Response(
          JSON.stringify({
            results: [
              {
                id: "mem-secret",
                text: "ULTRA_SENSITIVE_MEMORY_FACT",
                type: "world",
              },
            ],
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      pageStarted.resolve();
      await releasePage.promise;
      return new Response(
        JSON.stringify({
          id: "private-notes",
          name: "Private Notes",
          content: "CONFIDENTIAL_MENTAL_MODEL_BODY",
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    });

    const descriptor = registerPluginWithConfig();
    const sessionKey = "agent:main:discord:channel:secure";

    // 1. memory_recall with invocation revoked in flight
    let invocationRevoked = false;
    const recallTools = descriptor.create({
      agentId: "main",
      sessionKey,
      requesterSenderId: "alice",
      messageChannel: "discord",
      nativeChannelId: "secure",
      memoryAudience: {
        kind: "conversation",
        agentId: "main",
        sessionKey,
        sessionId: "sess-alice",
      },
      assertInvocationCurrent() {
        if (invocationRevoked) {
          throw new Error("invocation cancelled mid-read");
        }
      },
      assertMemoryAudienceCurrent() {},
    });
    const pendingRecall = recallTools
      .find((t) => t.name === "memory_recall")!
      .execute("read-1", { query: "secrets" });

    await recallStarted.promise;
    invocationRevoked = true;
    releaseRecall.resolve();

    let caughtRecallErr: unknown;
    try {
      await pendingRecall;
    } catch (err) {
      caughtRecallErr = err;
    }
    expect(caughtRecallErr).toBeInstanceOf(Error);
    expect((caughtRecallErr as Error).message).toBe(
      "invocation cancelled mid-read",
    );
    expect(String(caughtRecallErr)).not.toContain(
      "ULTRA_SENSITIVE_MEMORY_FACT",
    );

    // 2. knowledge_page get with memoryAudience revoked in flight
    let audienceRevoked = false;
    const pageTools = descriptor.create({
      agentId: "main",
      sessionKey,
      requesterSenderId: "alice",
      messageChannel: "discord",
      nativeChannelId: "secure",
      memoryAudience: {
        kind: "conversation",
        agentId: "main",
        sessionKey,
        sessionId: "sess-alice",
      },
      assertInvocationCurrent() {},
      assertMemoryAudienceCurrent() {
        if (audienceRevoked) {
          throw new Error("conversation audience invalidated mid-read");
        }
      },
    });
    const pendingPage = pageTools
      .find((t) => t.name === "knowledge_page")!
      .execute("read-2", { action: "get", page_id: "private-notes" });

    await pageStarted.promise;
    audienceRevoked = true;
    releasePage.resolve();

    let caughtPageErr: unknown;
    try {
      await pendingPage;
    } catch (err) {
      caughtPageErr = err;
    }
    expect(caughtPageErr).toBeInstanceOf(Error);
    expect((caughtPageErr as Error).message).toBe(
      "conversation audience invalidated mid-read",
    );
    expect(String(caughtPageErr)).not.toContain(
      "CONFIDENTIAL_MENTAL_MODEL_BODY",
    );
  });

  it("routes valid owner-private, conversation, and conversation-subagent audiences across all 4 knowledge tools", async () => {
    const descriptor = registerPluginWithConfig({});

    // 1. owner-private audience
    const ownerTools = descriptor.create({
      agentId: "main",
      sessionKey: "agent:main:main",
      memoryAudience: {
        kind: "owner-private",
        agentId: "main",
      },
      assertInvocationCurrent() {},
      assertMemoryAudienceCurrent() {},
    });

    const expectedOwnerEncoded = encodeURIComponent("main");

    await ownerTools
      .find((t) => t.name === "memory_recall")!
      .execute("owner-recall", { query: "preferences" });
    expect(lastFetchUrl()).toContain(
      `/v1/default/banks/${expectedOwnerEncoded}/memories/recall`,
    );

    await ownerTools
      .find((t) => t.name === "memory_reflect")!
      .execute("owner-reflect", { query: "summarize preferences" });
    expect(lastFetchUrl()).toContain(
      `/v1/default/banks/${expectedOwnerEncoded}/reflect`,
    );

    // 2. conversation-spawned subagent inheriting parent conversation audience
    const parentSessionKey = "agent:main:telegram:direct:554433";
    const subagentTools = descriptor.create({
      agentId: "main",
      sessionKey: "agent:main:subagent:research-helper",
      memoryAudience: {
        kind: "conversation",
        agentId: "main",
        sessionKey: parentSessionKey,
        sessionId: "sess-telegram-554433",
      },
      assertInvocationCurrent() {},
      assertMemoryAudienceCurrent() {},
    });

    const expectedSubagentEncoded = encodeURIComponent(
      "main::telegram%3Adirect%3A554433",
    );

    await subagentTools
      .find((t) => t.name === "memory_store")!
      .execute("subagent-store", {
        title: "Architecture Spec",
        content: "Use Postgres with pgvector.",
      });
    expect(lastFetchUrl()).toContain(
      `/v1/default/banks/${expectedSubagentEncoded}/memories`,
    );

    await subagentTools
      .find((t) => t.name === "knowledge_page")!
      .execute("subagent-pages", { action: "list" });
    expect(lastFetchUrl()).toContain(
      `/v1/default/banks/${expectedSubagentEncoded}/mental-models?detail=metadata`,
    );
  });

  it("blocks session dynamic bank routing when memoryAudience is absent, while allowing agentBankMap, and valid non-session calls", async () => {
    // 1. Dynamic session turn missing memoryAudience -> rejected with zero SDK/HTTP calls
    const dynamicDescriptor = registerPluginWithConfig({
      bank: { agentMap: { mapped_agent: "explicit-team-bank" } },
    });
    const unverifiedSessionTools = dynamicDescriptor.create({
      agentId: "main",
      sessionKey: "agent:main:telegram:direct:999888",
      requesterSenderId: "999888",
      messageChannel: "telegram",
      nativeChannelId: "direct:999888",
      assertInvocationCurrent() {},
    });
    const deniedResult = (await unverifiedSessionTools
      .find((t) => t.name === "memory_recall")!
      .execute("denied-1", { query: "test" })) as {
      details?: { error?: string };
    };
    expect(deniedResult.details?.error).toMatch(
      /missing host-prepared memoryAudience/,
    );
    expect(fetchMock).not.toHaveBeenCalled();

    // 2. Deliberate agentBankMap policy -> allowed without memoryAudience
    const mappedTools = dynamicDescriptor.create({
      agentId: "mapped_agent",
      sessionKey: "agent:mapped_agent:cron:hourly",
      assertInvocationCurrent() {},
    });
    await mappedTools
      .find((t) => t.name === "memory_recall")!
      .execute("mapped-1", { query: "team status" });
    expect(lastFetchUrl()).toContain(
      "/v1/default/banks/explicit-team-bank/memories/recall",
    );

    // 3. Valid non-session tool invocation (no sessionKey) -> allowed via explicit host fields
    const nonSessionTools = dynamicDescriptor.create({
      agentId: "main",
      requesterSenderId: "cli-operator-7",
      messageChannel: "cli",
      nativeChannelId: "local",
      assertInvocationCurrent() {},
    });
    await nonSessionTools
      .find((t) => t.name === "memory_recall")!
      .execute("non-session-1", { query: "operator notes" });
    expect(lastFetchUrl()).toContain("/v1/default/banks/main/memories/recall");
  });

  it.each(["invocation", "audience"] as const)(
    "blocks HTTP dispatch with zero fetch calls when %s authority is revoked during asynchronous SDK request preparation",
    async (revokedGuard) => {
      const descriptor = registerPluginWithConfig();
      const sessionKey = `agent:main:discord:channel:prep-${revokedGuard}`;
      const expectedMessage =
        revokedGuard === "invocation"
          ? "invocation revoked during async request prep"
          : "memory audience revoked during async request prep";

      // 1. memory_store (`retainBatch` -> `POST /memories`)
      let storeRevoked = false;
      const origRetainBatch = HindsightClient.prototype.retainBatch;
      const retainBatchSpy = vi
        .spyOn(HindsightClient.prototype, "retainBatch")
        .mockImplementation(function (
          this: InstanceType<typeof HindsightClient>,
          ...args
        ) {
          queueMicrotask(() => {
            storeRevoked = true;
          });
          return origRetainBatch.apply(this, args);
        });

      const storeTools = descriptor.create({
        agentId: "main",
        sessionKey,
        requesterSenderId: "user-prep",
        messageChannel: "discord",
        nativeChannelId: `prep-${revokedGuard}`,
        memoryAudience: {
          kind: "conversation",
          agentId: "main",
          sessionKey,
          sessionId: `sess-prep-${revokedGuard}`,
        },
        assertInvocationCurrent() {
          if (storeRevoked && revokedGuard === "invocation") {
            throw new Error(expectedMessage);
          }
        },
        assertMemoryAudienceCurrent() {
          if (storeRevoked && revokedGuard === "audience") {
            throw new Error(expectedMessage);
          }
        },
      });

      await expect(
        storeTools
          .find((t) => t.name === "memory_store")!
          .execute("prep-1", {
            title: "Uncommitted Write",
            content: "Must never leave the process",
          }),
      ).rejects.toThrow(expectedMessage);
      expect(retainBatchSpy).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
      retainBatchSpy.mockRestore();

      // 2. knowledge_page create (`sdk.createMentalModel` -> `POST /mental-models`)
      let createPageChecks = 0;
      let createPageRevoked = false;
      const createPageTools = descriptor.create({
        agentId: "main",
        sessionKey,
        requesterSenderId: "user-prep",
        messageChannel: "discord",
        nativeChannelId: `prep-${revokedGuard}`,
        memoryAudience: {
          kind: "conversation",
          agentId: "main",
          sessionKey,
          sessionId: `sess-prep-${revokedGuard}`,
        },
        assertInvocationCurrent() {
          if (revokedGuard === "invocation") {
            createPageChecks += 1;
            if (createPageRevoked) {
              throw new Error(expectedMessage);
            }
            if (createPageChecks === 2) {
              // Check #2 is the pre-SDK check immediately before `sdk.createMentalModel`.
              // Schedule revocation so it fires during `await beforeRequest(options)`.
              queueMicrotask(() => {
                createPageRevoked = true;
              });
            }
          }
        },
        assertMemoryAudienceCurrent() {
          if (revokedGuard === "audience") {
            createPageChecks += 1;
            if (createPageRevoked) {
              throw new Error(expectedMessage);
            }
            if (createPageChecks === 2) {
              queueMicrotask(() => {
                createPageRevoked = true;
              });
            }
          }
        },
      });

      await expect(
        createPageTools
          .find((t) => t.name === "knowledge_page")!
          .execute("prep-2", {
            action: "create",
            page_id: "aborted-page",
            name: "Aborted Page",
            source_query: "Should never be created",
          }),
      ).rejects.toThrow(expectedMessage);
      expect(createPageChecks).toBe(3);
      expect(fetchMock).not.toHaveBeenCalled();

      // 3. knowledge_page delete (`deleteMentalModel` -> `DELETE /mental-models/...`)
      let deleteRevoked = false;
      const origDeleteMentalModel = HindsightClient.prototype.deleteMentalModel;
      const deleteSpy = vi
        .spyOn(HindsightClient.prototype, "deleteMentalModel")
        .mockImplementation(function (
          this: InstanceType<typeof HindsightClient>,
          ...args
        ) {
          queueMicrotask(() => {
            deleteRevoked = true;
          });
          return origDeleteMentalModel.apply(this, args);
        });

      const deletePageTools = descriptor.create({
        agentId: "main",
        sessionKey,
        requesterSenderId: "user-prep",
        messageChannel: "discord",
        nativeChannelId: `prep-${revokedGuard}`,
        memoryAudience: {
          kind: "conversation",
          agentId: "main",
          sessionKey,
          sessionId: `sess-prep-${revokedGuard}`,
        },
        assertInvocationCurrent() {
          if (deleteRevoked && revokedGuard === "invocation") {
            throw new Error(expectedMessage);
          }
        },
        assertMemoryAudienceCurrent() {
          if (deleteRevoked && revokedGuard === "audience") {
            throw new Error(expectedMessage);
          }
        },
      });

      await expect(
        deletePageTools
          .find((t) => t.name === "knowledge_page")!
          .execute("prep-3", {
            action: "delete",
            page_id: "protected-page",
          }),
      ).rejects.toThrow(expectedMessage);
      expect(deleteSpy).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each(["invocation", "audience"] as const)(
    "re-checks %s authority synchronously before capacity retry dispatches for memory_recall and memory_reflect",
    async (revokedGuard) => {
      const descriptor = registerPluginWithConfig();
      const sessionKey = `agent:main:discord:channel:retry-${revokedGuard}`;
      const expectedMessage =
        revokedGuard === "invocation"
          ? "invocation revoked before capacity retry"
          : "audience revoked before capacity retry";

      for (const toolName of ["memory_recall", "memory_reflect"] as const) {
        fetchMock.mockReset();
        let revokedAfterFirstAttempt = false;
        fetchMock.mockImplementation(async () => {
          // Schedule revocation after Attempt 1's response is returned to
          // `retryOnCapacity`, so Attempt 1 remains valid while Attempt 2 hits
          // the transport guard synchronously before dispatching fetch.
          setTimeout(() => {
            revokedAfterFirstAttempt = true;
          }, 0);
          return new Response(JSON.stringify({ detail: "at capacity" }), {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "Retry-After": "0.02",
            },
          });
        });

        const tools = descriptor.create({
          agentId: "main",
          sessionKey,
          requesterSenderId: `retry-user-${revokedGuard}`,
          messageChannel: "discord",
          nativeChannelId: `retry-${revokedGuard}`,
          memoryAudience: {
            kind: "conversation",
            agentId: "main",
            sessionKey,
            sessionId: `sess-retry-${revokedGuard}`,
          },
          assertInvocationCurrent() {
            if (revokedAfterFirstAttempt && revokedGuard === "invocation") {
              throw new Error(expectedMessage);
            }
          },
          assertMemoryAudienceCurrent() {
            if (revokedAfterFirstAttempt && revokedGuard === "audience") {
              throw new Error(expectedMessage);
            }
          },
        });

        await expect(
          tools
            .find((t) => t.name === toolName)!
            .execute(`retry-${toolName}`, { query: "capacity check" }),
        ).rejects.toThrow(expectedMessage);

        // Attempt 1 dispatched prior to revocation; zero retry dispatches occurred after revocation.
        expect(fetchMock).toHaveBeenCalledTimes(1);
      }
    },
  );

  it("preserves post-operation authority guards when authority is revoked while streaming the response body", async () => {
    const descriptor = registerPluginWithConfig();
    const sessionKey = "agent:main:discord:channel:body-stream";
    let audienceRevokedDuringBodyRead = false;

    // Revoke inside `pull()` so revocation occurs strictly during `response.text()`
    // after `guardedFetch` has returned the 200 OK `Response` headers.
    fetchMock.mockImplementationOnce(async () => {
      const encoder = new TextEncoder();
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent) {
            sent = true;
            audienceRevokedDuringBodyRead = true;
            controller.enqueue(
              encoder.encode(
                JSON.stringify({
                  results: [
                    {
                      id: "stream-1",
                      text: "SECRET_STREAMED_PAYLOAD",
                      type: "world",
                    },
                  ],
                }),
              ),
            );
            controller.close();
          }
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const tools = descriptor.create({
      agentId: "main",
      sessionKey,
      requesterSenderId: "stream-user",
      messageChannel: "discord",
      nativeChannelId: "body-stream",
      memoryAudience: {
        kind: "conversation",
        agentId: "main",
        sessionKey,
        sessionId: "sess-stream",
      },
      assertInvocationCurrent() {},
      assertMemoryAudienceCurrent() {
        if (audienceRevokedDuringBodyRead) {
          throw new Error("audience revoked while reading response body");
        }
      },
    });

    let caughtErr: unknown;
    try {
      await tools
        .find((t) => t.name === "memory_recall")!
        .execute("stream-call", { query: "streamed" });
    } catch (err) {
      caughtErr = err;
    }
    expect(caughtErr).toBeInstanceOf(Error);
    expect((caughtErr as Error).message).toBe(
      "audience revoked while reading response body",
    );
    expect(String(caughtErr)).not.toContain("SECRET_STREAMED_PAYLOAD");
  });
});
