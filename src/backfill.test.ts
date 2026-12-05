import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { pathToFileURL } from "url";
import type { BankStats, PluginConfig } from "./types.js";
import type { BackfillCheckpoint, BackfillPlanEntry } from "./backfill-lib.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makeEntry(bankId: string, sessionId: string): BackfillPlanEntry {
  return {
    filePath: `/tmp/${sessionId}.jsonl`,
    source: { kind: "jsonl", filePath: `/tmp/${sessionId}.jsonl` },
    agentId: bankId,
    sessionId,
    bankId,
    documentId: `backfill::${bankId}::${sessionId}`,
    transcript: JSON.stringify([{ role: "user", content: "hello" }]),
    messageCount: 1,
  };
}

function makeStats(overrides: Partial<BankStats> = {}): BankStats {
  return {
    bank_id: "bank",
    total_nodes: 0,
    total_links: 0,
    total_documents: 0,
    pending_operations: 0,
    failed_operations: 0,
    pending_consolidation: 0,
    last_consolidated_at: null,
    total_observations: 0,
    ...overrides,
  };
}

describe("backfill helpers", () => {
  it("resume skips only completed entries", async () => {
    const { filterEntriesForResume, splitResumeEntries } =
      await import("./backfill.js");
    const entries = [
      makeEntry("bank-a", "1"),
      makeEntry("bank-a", "2"),
      makeEntry("bank-a", "3"),
    ];
    const checkpoint: BackfillCheckpoint = {
      version: 1,
      entries: {
        "bank-a::backfill::bank-a::1": {
          status: "completed",
          bankId: "bank-a",
          filePath: "/tmp/1",
          sessionId: "1",
          updatedAt: "now",
        },
        "bank-a::backfill::bank-a::2": {
          status: "enqueued",
          bankId: "bank-a",
          filePath: "/tmp/2",
          sessionId: "2",
          updatedAt: "now",
        },
        "bank-a::backfill::bank-a::3": {
          status: "failed",
          bankId: "bank-a",
          filePath: "/tmp/3",
          sessionId: "3",
          updatedAt: "now",
        },
      },
    };
    const resumable = filterEntriesForResume(entries, checkpoint, true);
    expect(resumable.map((entry) => entry.sessionId)).toEqual(["2", "3"]);
    expect(
      splitResumeEntries(resumable, checkpoint, false).entriesToEnqueue.map(
        (entry) => entry.sessionId,
      ),
    ).toEqual(["2", "3"]);
    expect(splitResumeEntries(resumable, checkpoint, true)).toEqual({
      entriesToEnqueue: [entries[2]],
      alreadyEnqueuedKeys: ["bank-a::backfill::bank-a::2"],
    });
  });

  it("normalizes legacy queued checkpoint entries", async () => {
    const { loadCheckpoint } = await import("./backfill-lib.js");
    const dir = mkdtempSync(join(tmpdir(), "hindsight-backfill-"));
    const checkpointPath = join(dir, "checkpoint.json");
    writeFileSync(
      checkpointPath,
      JSON.stringify({
        version: 1,
        entries: {
          legacy: {
            status: "queued",
            bankId: "bank-a",
            filePath: "/tmp/a",
            sessionId: "a",
            updatedAt: "now",
          },
        },
      }),
      "utf8",
    );

    const checkpoint = loadCheckpoint(checkpointPath);
    expect(checkpoint.entries.legacy.status).toBe("enqueued");
  });

  it("marks drained entries completed and leaves aggregate-failure banks enqueued", async () => {
    const { applyDrainResults } = await import("./backfill.js");
    const checkpoint: BackfillCheckpoint = {
      version: 1,
      entries: {
        a: {
          status: "enqueued",
          bankId: "bank-a",
          filePath: "/tmp/a",
          sessionId: "a",
          updatedAt: "now",
        },
        b: {
          status: "enqueued",
          bankId: "bank-b",
          filePath: "/tmp/b",
          sessionId: "b",
          updatedAt: "now",
        },
      },
    };
    const touchedEntriesByBank = new Map([
      ["bank-a", ["a"]],
      ["bank-b", ["b"]],
    ]);
    const finalStatsByBank = new Map<string, BankStats>([
      [
        "bank-a",
        makeStats({
          bank_id: "bank-a",
          pending_operations: 0,
          failed_operations: 0,
        }),
      ],
      [
        "bank-b",
        makeStats({
          bank_id: "bank-b",
          pending_operations: 0,
          failed_operations: 2,
        }),
      ],
    ]);
    const initialFailedByBank = new Map([
      ["bank-a", 0],
      ["bank-b", 0],
    ]);

    const result = applyDrainResults(
      checkpoint,
      touchedEntriesByBank,
      finalStatsByBank,
      initialFailedByBank,
    );
    expect(result.completed).toBe(1);
    expect(result.unresolved).toBe(1);
    expect(result.warnings).toEqual([
      "bank bank-b reported 2 new failed operations during drain; leaving 1 checkpoint entries enqueued",
    ]);
    expect(checkpoint.entries.a.status).toBe("completed");
    expect(checkpoint.entries.b.status).toBe("enqueued");
  });

  it("requires a remote URL even when a token is supplied", async () => {
    const { createBackfillRuntime } = await import("./backfill.js");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      createBackfillRuntime({ baseUrl: " " }, undefined, "token", {
        env: { HINDSIGHT_API_URL: " " },
      }),
    ).rejects.toThrow(/baseUrl or set HINDSIGHT_API_URL/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("prefers the CLI URL, then configuration, then the environment", async () => {
    const { createBackfillRuntime } = await import("./backfill.js");
    const options = {
      env: { HINDSIGHT_API_URL: " https://env.example.test " },
    };
    const config = { baseUrl: " https://config.example.test " };
    expect(
      (
        await createBackfillRuntime(
          config,
          "https://cli.example.test",
          undefined,
          options,
        )
      ).apiUrl,
    ).toBe("https://cli.example.test");
    expect(
      (await createBackfillRuntime(config, undefined, undefined, options))
        .apiUrl,
    ).toBe("https://config.example.test");
    expect(
      (
        await createBackfillRuntime(
          { baseUrl: " " },
          undefined,
          undefined,
          options,
        )
      ).apiUrl,
    ).toBe("https://env.example.test");
  });

  it("falls back to absolute paths when canonicalization fails", async () => {
    const { isDirectExecution } = await import("./backfill.js");
    const missing = join(tmpdir(), "hindsight-missing", "backfill.js");
    expect(isDirectExecution(missing, pathToFileURL(missing).href)).toBe(true);
    expect(isDirectExecution("", pathToFileURL(missing).href)).toBe(false);
  });

  it("treats a symlinked bin path as direct execution", async () => {
    const { isDirectExecution } = await import("./backfill.js");
    const dir = mkdtempSync(join(tmpdir(), "hindsight-backfill-bin-"));
    const modulePath = join(dir, "backfill.js");
    const symlinkPath = join(dir, "hindsight-memory-backfill");
    writeFileSync(modulePath, "#!/usr/bin/env node\n", "utf8");
    symlinkSync(modulePath, symlinkPath);

    const moduleUrl = pathToFileURL(modulePath).href;
    expect(isDirectExecution(symlinkPath, moduleUrl)).toBe(true);
    expect(isDirectExecution(join(dir, "other-entrypoint"), moduleUrl)).toBe(
      false,
    );
  });

  it("uses the token environment fallback when no key is configured", async () => {
    const { createBackfillRuntime } = await import("./backfill.js");
    const env = {
      HINDSIGHT_API_TOKEN: "fallback",
      HINDSIGHT_API_URL: "https://hindsight.test",
    };
    expect(
      await createBackfillRuntime({}, undefined, undefined, { env }),
    ).toEqual({ apiUrl: env.HINDSIGHT_API_URL, apiToken: "fallback" });
  });

  it("resolves apiKey SecretRef via resolveSecret callback and .env fallback", async () => {
    const { createBackfillRuntime } = await import("./backfill.js");
    const secretRef = {
      source: "env" as const,
      provider: "default",
      id: "HINDSIGHT_API_TOKEN",
    };
    const pluginConfig = {
      baseUrl: "https://hindsight.example.test",
      apiKey: secretRef,
    } satisfies PluginConfig;

    const resolveSecret = vi.fn(async () => "host-resolved-token");
    const viaHost = await createBackfillRuntime(
      pluginConfig,
      undefined,
      undefined,
      { resolveSecret },
    );
    expect(resolveSecret).toHaveBeenCalledWith("apiKey");
    expect(viaHost.apiToken).toBe("host-resolved-token");

    const root = mkdtempSync(join(tmpdir(), "hindsight-backfill-dotenv-"));
    writeFileSync(
      join(root, ".env"),
      "HINDSIGHT_API_TOKEN=dotenv-resolved-token\n",
      "utf8",
    );
    const viaDotEnv = await createBackfillRuntime(
      pluginConfig,
      undefined,
      undefined,
      { openclawRoot: root, env: {} },
    );
    expect(viaDotEnv.apiToken).toBe("dotenv-resolved-token");

    const overridden = await createBackfillRuntime(
      pluginConfig,
      undefined,
      "explicit-cli-token",
      {
        resolveSecret: vi.fn(async () => {
          throw new Error("should not resolve when --api-token is given");
        }),
      },
    );
    expect(overridden.apiToken).toBe("explicit-cli-token");
  });

  it("fails closed when apiKey SecretRef cannot be resolved", async () => {
    const { createBackfillRuntime } = await import("./backfill.js");
    const pluginConfig = {
      baseUrl: "https://hindsight.example.test",
      apiKey: {
        source: "env" as const,
        provider: "default",
        id: "UNSET_HINDSIGHT_API_TOKEN",
      },
    } satisfies PluginConfig;

    await expect(
      createBackfillRuntime(pluginConfig, undefined, undefined, { env: {} }),
    ).rejects.toThrow(/UNSET_HINDSIGHT_API_TOKEN/);
  });

  it("enforces secrets.defaults and provider allowlists on the offline fallback path", async () => {
    const { createBackfillRuntime } = await import("./backfill.js");
    const root = mkdtempSync(join(tmpdir(), "hindsight-backfill-allowlist-"));
    try {
      writeFileSync(
        join(root, "openclaw.json"),
        JSON.stringify({
          secrets: {
            defaults: { env: "restricted" },
            providers: {
              restricted: {
                source: "env" as const,
                allowlist: ["ALLOWED_TOKEN"],
              },
            },
          },
        }),
        "utf8",
      );
      writeFileSync(
        join(root, ".env"),
        "ALLOWED_TOKEN=ok-tok\nBLOCKED_TOKEN=nope-tok\n",
        "utf8",
      );

      const blockedConfig = {
        baseUrl: "https://hindsight.example.test",
        apiKey: {
          source: "env" as const,
          id: "BLOCKED_TOKEN",
        },
      } satisfies PluginConfig;
      await expect(
        createBackfillRuntime(blockedConfig, undefined, undefined, {
          openclawRoot: root,
          env: {},
        }),
      ).rejects.toThrow(/not allowlisted/);

      const allowedConfig = {
        baseUrl: "https://hindsight.example.test",
        apiKey: {
          source: "env" as const,
          id: "ALLOWED_TOKEN",
        },
      } satisfies PluginConfig;
      const runtime = await createBackfillRuntime(
        allowedConfig,
        undefined,
        undefined,
        { openclawRoot: root, env: {} },
      );
      expect(runtime.apiToken).toBe("ok-tok");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
