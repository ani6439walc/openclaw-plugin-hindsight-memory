import { watch, mkdtempSync, rmSync, type FSWatcher } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ClientLifecycle } from "./client.js";
import { RetainOutbox, defaultRetainQueuePath } from "./outbox.js";
import { RetainQueue } from "./retain-queue.js";

vi.mock("node:fs", async (load) => {
  const fs = await load<typeof import("node:fs")>();
  return { ...fs, watch: vi.fn(fs.watch) };
});

let root: string, outbox: RetainOutbox;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hindsight-watch-"));
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  vi.useFakeTimers();
  vi.mocked(watch).mockClear();
  outbox = new RetainOutbox({
    signal: new AbortController().signal,
    ready: vi.fn(),
  } as unknown as ClientLifecycle);
  outbox.start();
});
afterEach(() => {
  outbox.stop();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
function queueWatchAttempts() {
  return vi
    .mocked(watch)
    .mock.calls.filter(([directory]) => directory === defaultRetainQueuePath())
    .length;
}

it.each(["error", "close"])(
  "replaces a watcher after an unexpected %s and clears its pending timer on stop",
  async (event) => {
    const watcher: FSWatcher = vi.mocked(watch).mock.results.at(-1)!.value;
    if (event === "error") watcher.emit("error", new Error("watch failed"));
    else watcher.close();
    await vi.waitFor(() => expect(queueWatchAttempts()).toBe(2));
    expect(vi.getTimerCount()).toBe(0);
    new RetainQueue(defaultRetainQueuePath()).enqueue("agent", {
      content: "external write",
    });
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
    outbox.stop();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("bounds retries for a missing directory and wakes on parent publication after exhaustion", async () => {
  rmSync(defaultRetainQueuePath(), { recursive: true });
  await vi.waitFor(() => expect(queueWatchAttempts()).toBeGreaterThan(1));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(vi.getTimerCount()).toBe(0);
  const attempts = queueWatchAttempts();
  await vi.advanceTimersByTimeAsync(180_000);
  expect(queueWatchAttempts()).toBe(attempts);
  const producer = new RetainQueue(defaultRetainQueuePath());
  producer.enqueue("agent", { content: "external write" });
  await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
});

it("cancels recovery and detaches the parent watcher on stop", async () => {
  rmSync(defaultRetainQueuePath(), { recursive: true });
  await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
  outbox.stop();
  const attempts = queueWatchAttempts();
  new RetainQueue(defaultRetainQueuePath());
  await vi.advanceTimersByTimeAsync(60_000);
  expect(queueWatchAttempts()).toBe(attempts);
  expect(vi.getTimerCount()).toBe(0);
});
