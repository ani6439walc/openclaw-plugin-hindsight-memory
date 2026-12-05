import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import {
  buildBackfillPlan as createBackfillPlan,
  loadPluginConfigFromOpenClawRoot,
  stableDocumentId,
} from "./backfill-lib.js";
import type { BackfillCliOptions } from "./backfill-lib.js";
import type { PluginConfig } from "./types.js";

// These fixtures exercise legacy files; SQLite contracts have their own suite.
function buildBackfillPlan(config: PluginConfig, options: BackfillCliOptions) {
  return createBackfillPlan(config, options, {
    prepare: async () => ({ pluginConfig: config, agentIds: [] }),
    discover: async () => ({ status: "unavailable", reason: "missing-store" }),
    read: async () => {
      throw new Error("Unexpected SQLite read in JSONL fixture");
    },
    close: async () => {},
  });
}

const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "hindsight-memory-backfill-"));
  tempDirs.push(dir);
  return dir;
}

function writeOpenClawConfig(root: string, config: Record<string, unknown>) {
  writeFileSync(join(root, "openclaw.json"), JSON.stringify(config, null, 2));
}

function writeSession(
  root: string,
  agentId: string,
  fileName: string,
  lines: unknown[],
  archive = false,
) {
  const dir = archive
    ? join(root, "agents", agentId, "sessions-archive-from-migration_backup")
    : join(root, "agents", agentId, "sessions");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, fileName),
    lines.map((line) => JSON.stringify(line)).join("\n") + "\n",
  );
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("backfill planning", () => {
  it.each([true, false])(
    "preserves each message's Conversation info sender in backfill content (fenced=%s)",
    async (fenced) => {
      const root = makeTempRoot();
      const message = (sender: Record<string, string>, text: string) => ({
        type: "message",
        message: {
          role: "user",
          content: `Conversation info: ⟦openclaw:ctx⟧\n${fenced ? "```json\n" : ""}${JSON.stringify({ sender, chat_id: "discard-chat" })}${fenced ? "\n```" : ""}\n\n${text}`,
        },
      });
      const alice = { id: "alice-id", name: "Alice", username: "alice" };
      const bob = { id: "bob-id", name: "Bob", username: "bob" };
      writeSession(root, "main", "speakers.jsonl", [
        {
          type: "session",
          id: "speakers",
          sessionKey: "agent:main:discord:group:test",
        },
        message(alice, "I cancelled my subscription."),
        message(bob, "Mine is still active."),
        {
          type: "message",
          message: { role: "user", content: "My sender is unavailable." },
        },
      ]);

      const result = await buildBackfillPlan(
        { bank: { dynamic: false, id: "test" } },
        {
          openclawRoot: root,
          includeArchive: false,
          bankStrategy: "mirror-config",
        },
      );

      expect(result.entries).toHaveLength(1);
      const retained = JSON.parse(result.entries[0].transcript);
      expect(
        retained.map((entry: { sender?: unknown }) => entry.sender),
      ).toEqual([alice, bob, undefined]);
      expect(result.entries[0].transcript).not.toContain("discard-chat");
    },
  );

  it("mirrors plugin bank routing from config by default", async () => {
    const root = makeTempRoot();
    writeOpenClawConfig(root, {
      plugins: {
        entries: {
          "hindsight-memory": {
            config: {
              bank: {
                dynamic: true,
                granularity: ["agent", "provider", "channel"],
              },
            },
          },
        },
      },
    });
    writeSession(root, "proj-run", "one.jsonl", [
      {
        type: "session",
        id: "session-1",
        sessionKey: "agent:proj-run:discord:channel:123",
      },
      { type: "message", message: { role: "user", content: "hello" } },
      { type: "message", message: { role: "assistant", content: "world" } },
    ]);

    const config = loadPluginConfigFromOpenClawRoot(root);
    const result = await buildBackfillPlan(config, {
      openclawRoot: root,
      includeArchive: true,
      bankStrategy: "mirror-config",
    });

    expect(result.discoveredSessions).toBe(1);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].bankId).toBe("proj-run::discord::channel%3A123");
    expect(result.entries[0].documentId).toBe(
      stableDocumentId(
        {
          filePath: result.entries[0].filePath,
          agentId: "proj-run",
          sessionId: "session-1",
          sessionKey: "agent:proj-run:discord:channel:123",
          messages: [],
        },
        result.entries[0].bankId,
      ),
    );
  });

  it("supports migration overrides for agent-only banks", async () => {
    const root = makeTempRoot();
    writeOpenClawConfig(root, {
      plugins: { entries: { "hindsight-memory": { config: {} } } },
    });
    writeSession(root, "proj-debug", "two.jsonl", [
      {
        type: "session",
        id: "session-2",
        sessionKey: "agent:proj-debug:discord:group:abc",
      },
      { type: "message", message: { role: "user", content: "hello" } },
      { type: "message", message: { role: "assistant", content: "world" } },
    ]);

    const config = loadPluginConfigFromOpenClawRoot(root);
    const result = await buildBackfillPlan(config, {
      openclawRoot: root,
      includeArchive: true,
      bankStrategy: "agent",
    });

    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].bankId).toBe("proj-debug");
  });

  it("can exclude archive sessions", async () => {
    const root = makeTempRoot();
    writeOpenClawConfig(root, {
      plugins: { entries: { "hindsight-memory": { config: {} } } },
    });
    writeSession(root, "main", "live.jsonl", [
      { type: "session", id: "live" },
      { type: "message", message: { role: "user", content: "live" } },
      { type: "message", message: { role: "assistant", content: "reply" } },
    ]);
    writeSession(
      root,
      "main",
      "archive.jsonl",
      [
        { type: "session", id: "archive" },
        { type: "message", message: { role: "user", content: "archived" } },
        { type: "message", message: { role: "assistant", content: "reply" } },
      ],
      true,
    );

    const config = loadPluginConfigFromOpenClawRoot(root);
    const result = await buildBackfillPlan(config, {
      openclawRoot: root,
      includeArchive: false,
      bankStrategy: "mirror-config",
    });

    expect(result.discoveredSessions).toBe(1);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].sessionId).toBe("live");
  });

  it("resolves env SecretRefs from caller env and <openclawRoot>/.env", () => {
    const root = makeTempRoot();
    writeOpenClawConfig(root, {
      plugins: {
        entries: {
          "hindsight-memory": {
            config: {
              baseUrl: "https://hindsight.example.test",
              apiKey: {
                source: "env",
                provider: "default",
                id: "HINDSIGHT_API_TOKEN",
              },
            },
          },
        },
      },
    });
    writeFileSync(
      join(root, ".env"),
      "HINDSIGHT_API_TOKEN=token-from-dotenv\n",
      "utf8",
    );

    const fromDotEnv = loadPluginConfigFromOpenClawRoot(root, {});
    expect(fromDotEnv.apiKey).toBe("token-from-dotenv");

    const fromCallerEnv = loadPluginConfigFromOpenClawRoot(root, {
      HINDSIGHT_API_TOKEN: "token-from-env",
    });
    expect(fromCallerEnv.apiKey).toBe("token-from-env");
  });

  it.each([
    { hindsightApiUrl: "https://obsolete.test" },
    { bank: { id: "valid", prefix: "obsolete" } },
    { apiKey: { source: "env", id: "MOCK_KEY", extra: true } },
    null,
  ])(
    "rejects invalid offline configuration before resolving references",
    (config) => {
      const root = makeTempRoot();
      writeOpenClawConfig(root, {
        plugins: { entries: { "hindsight-memory": { config } } },
      });
      expect(() =>
        loadPluginConfigFromOpenClawRoot(root, { MOCK_KEY: "fixture" }),
      ).toThrow(/Invalid hindsight-memory config/);
    },
  );
  it("keeps unresolved SecretRefs non-fatal when loading config for planning", () => {
    const root = makeTempRoot();
    const unresolvedRef = {
      source: "env",
      provider: "default",
      id: "MISSING_HINDSIGHT_API_TOKEN",
    };
    writeOpenClawConfig(root, {
      plugins: {
        entries: {
          "hindsight-memory": {
            config: { apiKey: unresolvedRef, bank: { id: "plan-bank" } },
          },
        },
      },
    });

    const config = loadPluginConfigFromOpenClawRoot(root, {});
    expect(config.bank?.id).toBe("plan-bank");
    expect(config.apiKey).toEqual(unresolvedRef);
  });
});
