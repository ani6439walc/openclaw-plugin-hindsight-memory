/**
 * Integration tests for the Hindsight OpenClaw integration.
 *
 * Requires a running test Hindsight server at HINDSIGHT_API_URL.
 * Run:
 *   npm run test:integration
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { HindsightClient } from "@vectorize-io/hindsight-client";

// ---------------------------------------------------------------------------
// Test configuration (driven by environment variables)
// ---------------------------------------------------------------------------

const HINDSIGHT_API_URL = process.env.HINDSIGHT_API_URL?.trim();
if (!HINDSIGHT_API_URL)
  throw new Error("Set HINDSIGHT_API_URL to a test Hindsight server");
const RUN_PREFIX = `openclaw_test_${Date.now()}_${randomUUID().slice(0, 8)}`;
const bankIds: string[] = [];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function randomBankId(): string {
  const id = `${RUN_PREFIX}_http_${bankIds.length + 1}`;
  bankIds.push(id);
  return id;
}

async function waitForApi(url: string, maxMs = 5000): Promise<boolean> {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (res.ok) return true;
    } catch {
      // not ready yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

// ---------------------------------------------------------------------------
// HTTP Mode Tests
// ---------------------------------------------------------------------------

describe("openclaw integration — HTTP mode", () => {
  let client: HindsightClient;

  beforeAll(async () => {
    const reachable = await waitForApi(HINDSIGHT_API_URL);
    if (!reachable) {
      throw new Error(
        `Hindsight API not reachable at ${HINDSIGHT_API_URL}. ` +
          "Start the server before running integration tests.",
      );
    }

    client = new HindsightClient({
      baseUrl: HINDSIGHT_API_URL,
      apiKey: process.env.HINDSIGHT_API_TOKEN,
    });
    console.info(
      `[Integration] HTTP version: ${JSON.stringify(await client.getVersion())}`,
    );
  });

  it("should retain a conversation", async () => {
    const bankId = randomBankId();

    const response = await client.retain(
      bankId,
      "[role: user]\nMy name is Alice and I love hiking.\n[user:end]\n\n" +
        "[role: assistant]\nNice to meet you, Alice!\n[assistant:end]",
      {
        documentId: "http-retain-test-1",
        metadata: { channel_type: "slack", sender_id: "U001" },
        async: true,
      },
    );

    expect(response).toBeDefined();
  });

  it("should retain with auto-generated document id", async () => {
    const bankId = randomBankId();

    const response = await client.retain(
      bankId,
      "[role: user]\nI work at TechCorp as a software engineer.\n[user:end]",
      { async: true },
    );

    expect(response).toBeDefined();
  });

  it("should recall from an empty bank without error", async () => {
    const bankId = randomBankId();
    await client.createBank(bankId);
    const response = await client.recall(bankId, "What do I like?", {
      maxTokens: 512,
    });
    expect(response).toBeDefined();
    expect(Array.isArray(response.results)).toBe(true);
  });

  it("should set bank mission via createBank after retain creates the bank", async () => {
    const bankId = randomBankId();
    await client.retain(bankId, "[role: user]\nHello\n[user:end]", {
      async: true,
    });
    await expect(
      client.createBank(bankId, {
        reflectMission: "You are a helpful AI assistant.",
      }),
    ).resolves.toBeDefined();
  });

  it("should retain and then recall relevant memories", async () => {
    const bankId = randomBankId();

    await client.retain(
      bankId,
      "[role: user]\nMy favorite programming language is Python.\n[user:end]\n\n" +
        "[role: assistant]\nPython is a great choice!\n[assistant:end]",
      { documentId: `session-${Date.now()}`, async: false },
    );

    const response = await client.recall(
      bankId,
      "What programming language do I like?",
      {
        maxTokens: 1024,
      },
    );

    expect(response).toBeDefined();
    expect(response.results.some((result) => /Python/i.test(result.text))).toBe(
      true,
    );
  });

  it("should use custom maxTokens in recall request", async () => {
    const bankId = randomBankId();
    await client.createBank(bankId);
    const response = await client.recall(bankId, "anything", {
      maxTokens: 256,
    });
    expect(response).toBeDefined();
    expect(Array.isArray(response.results)).toBe(true);
  });

  it("should map recall results to the RecallResult shape", async () => {
    const bankId = randomBankId();

    await client.retain(
      bankId,
      "[role: user]\nI enjoy reading science fiction books.\n[user:end]\n\n" +
        "[role: assistant]\nSounds like a great hobby!\n[assistant:end]",
      { documentId: "mapping-test", async: false },
    );

    const response = await client.recall(bankId, "What are my hobbies?", {
      maxTokens: 1024,
    });

    expect(response.results.length).toBeGreaterThan(0);
    for (const result of response.results) {
      expect(typeof result.id).toBe("string");
      expect(typeof result.text).toBe("string");
    }
  });
});

afterAll(() =>
  console.info(`[Integration] Retained test banks: ${bankIds.join(", ")}`),
);
