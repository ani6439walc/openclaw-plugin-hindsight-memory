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

async function createTestBank(client: HindsightClient): Promise<string> {
  const id = `${RUN_PREFIX}_http_${bankIds.length + 1}`;
  await client.createBank(id);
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
    const bankId = await createTestBank(client);

    const response = await client.retain(
      bankId,
      JSON.stringify([
        { role: "user", content: "My name is Alice and I love hiking." },
        { role: "assistant", content: "Nice to meet you, Alice!" },
      ]),
      {
        documentId: "http-retain-test-1",
        metadata: { channel_type: "slack", sender_id: "U001" },
        async: true,
      },
    );

    expect(response).toBeDefined();
  });

  it("should retain with auto-generated document id", async () => {
    const bankId = await createTestBank(client);

    const response = await client.retain(
      bankId,
      JSON.stringify([
        { role: "user", content: "I work at TechCorp as a software engineer." },
      ]),
      { async: true },
    );

    expect(response).toBeDefined();
  });

  it("should recall from an empty bank without error", async () => {
    const bankId = await createTestBank(client);
    const response = await client.recall(bankId, "What do I like?", {
      maxTokens: 512,
    });
    expect(response).toBeDefined();
    expect(Array.isArray(response.results)).toBe(true);
  });

  it("should retain and then recall relevant memories", async () => {
    const bankId = await createTestBank(client);

    await client.retain(
      bankId,
      JSON.stringify([
        {
          role: "user",
          content: "My favorite programming language is Python.",
        },
        { role: "assistant", content: "Python is a great choice!" },
      ]),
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
    const bankId = await createTestBank(client);
    const response = await client.recall(bankId, "anything", {
      maxTokens: 256,
    });
    expect(response).toBeDefined();
    expect(Array.isArray(response.results)).toBe(true);
  });

  it("should map recall results to the RecallResult shape", async () => {
    const bankId = await createTestBank(client);

    await client.retain(
      bankId,
      JSON.stringify([
        { role: "user", content: "I enjoy reading science fiction books." },
        { role: "assistant", content: "Sounds like a great hobby!" },
      ]),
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
