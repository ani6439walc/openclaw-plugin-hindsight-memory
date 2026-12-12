import { flushRetainQueue } from "./outbox.js";
import { buildRetainRequest } from "./retain.js";
import { createHash, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { HindsightClient } from "@vectorize-io/hindsight-client";

import { RetainQueue } from "./retain-queue.js";

const tempDirs: string[] = [];

function makeQueuePath(): string {
  const dir = mkdtempSync(join(tmpdir(), "hindsight-retain-queue-"));
  tempDirs.push(dir);
  return join(dir, "retains.jsonl");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("RetainQueue operation id persistence", () => {
  it("reuses the initial operation id after a lost acknowledgement and restart", async () => {
    const queuePath = makeQueuePath();
    const operationId = randomUUID();
    const request = buildRetainRequest(
      "remember this",
      1,
      {},
      {},
      1_700_000_000_000,
      {
        turnIndex: 1,
        operationId,
      },
    );
    const retain = vi
      .fn()
      .mockRejectedValueOnce(new Error("acknowledgement lost"))
      .mockResolvedValueOnce({});
    const rawClient = { retain } as unknown as HindsightClient;
    const queue = new RetainQueue(queuePath);
    queue.enqueue("bank-1", request);
    await flushRetainQueue(
      queue,
      async () => rawClient,
      new AbortController().signal,
    );
    const initialOperationId = retain.mock.calls[0][2].operationId;

    const reloadedQueue = new RetainQueue(queuePath);
    expect(reloadedQueue.peek()).toHaveLength(1);
    expect(reloadedQueue.peek()[0].operationId).toBe(initialOperationId);

    await flushRetainQueue(
      reloadedQueue,
      async () => rawClient,
      new AbortController().signal,
    );

    expect(retain).toHaveBeenCalledTimes(2);
    expect(retain.mock.calls[1][2].operationId).toBe(initialOperationId);
    expect(reloadedQueue.size()).toBe(0);
  });

  it("persists an id before the first supported replay of a legacy row", async () => {
    const queuePath = makeQueuePath();
    const queue = new RetainQueue(queuePath);
    queue.enqueue("bank-1", { content: "legacy", documentId: "conversation" });
    const retain = vi
      .fn()
      .mockRejectedValueOnce(new Error("second acknowledgement lost"))
      .mockResolvedValueOnce({});
    const rawClient = { retain } as unknown as HindsightClient;

    await flushRetainQueue(
      queue,
      async () => rawClient,
      new AbortController().signal,
    );

    const firstReplayOperationId = retain.mock.calls[0][2].operationId;
    expect(firstReplayOperationId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    const afterFailure = new RetainQueue(queuePath);
    expect(afterFailure.peek()[0].operationId).toBe(firstReplayOperationId);

    await flushRetainQueue(
      afterFailure,
      async () => rawClient,
      new AbortController().signal,
    );

    expect(retain.mock.calls[1][2].operationId).toBe(firstReplayOperationId);
    expect(afterFailure.size()).toBe(0);
  });

  it("checkpoints an acknowledged legacy item before a later send is aborted", async () => {
    const queuePath = makeQueuePath();
    const queue = new RetainQueue(queuePath);
    queue.enqueue("bank-1", { content: "first" });
    queue.enqueue("bank-1", { content: "second" });
    const controller = new AbortController();
    const retain = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockImplementationOnce(async () => {
        controller.abort();
        throw new DOMException("service stopped", "AbortError");
      });
    const rawClient = { retain } as unknown as HindsightClient;

    await flushRetainQueue(queue, async () => rawClient, controller.signal);

    expect(queue.peek().map((item) => item.content)).toEqual(["second"]);
  });
});

it("normalizes older hash-only files before taking the first 50 items", async () => {
  const queue = new RetainQueue(makeQueuePath());
  for (let n = 0; n < 55; n++)
    queue.enqueue("bank", { content: String(n), documentId: "conversation" });
  const id = "old-14";
  const hash = createHash("sha256").update(id).digest("hex");
  const item = {
    id,
    bankId: "bank",
    content: "oldest",
    documentId: "conversation",
    createdAt: "2020-01-01T00:00:00.000Z",
    metadata: {},
  };
  writeFileSync(join(queue.directory, hash + ".json"), JSON.stringify(item));
  writeFileSync(join(queue.directory, "broken.json"), "invalid");
  const { items, pending } = await queue.batch(50);
  expect(items).toHaveLength(50);
  expect(items[0]).toEqual(item);
  expect(pending).toBe(56);
  expect(readdirSync(queue.directory)).toContain("broken.json.corrupt");
  expect(readdirSync(queue.directory)).not.toContain(hash + ".json");
  queue.remove(id);
  expect(queue.size()).toBe(55);
});
