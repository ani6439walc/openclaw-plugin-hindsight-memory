import { watch, mkdtempSync, rmSync, type FSWatcher } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ClientLifecycle } from "./client.js";
import { RetainOutbox, defaultRetainQueuePath } from "./outbox.js";
import { RetainQueue } from "./retain-queue.js";

vi.mock("node:fs", async (load) => {
  const fs = await load<typeof import("node:fs")>();
  return { ...fs, watch: vi.fn(fs.watch) };
});

const retain = vi.fn();
let root: string, outbox: RetainOutbox;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hindsight-watch-"));
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  vi.useFakeTimers();
  vi.mocked(watch).mockClear();
  retain.mockReset().mockResolvedValue({});
  outbox = new RetainOutbox({
    signal: new AbortController().signal,
    ready: async () => ({ retain }),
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

it("recovers after prolonged loss of both watched directories and returns to idle after delivery", async () => {
  const directory = defaultRetainQueuePath();
  const size = vi.spyOn(RetainQueue.prototype, "size");
  try {
    rmSync(dirname(directory), { recursive: true });
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
    await vi.advanceTimersByTimeAsync(90_000);
    const attempts = vi.mocked(watch).mock.calls.length;
    expect(attempts).toBeGreaterThan(10);
    await vi.advanceTimersByTimeAsync(5000);
    expect(vi.mocked(watch).mock.calls.length).toBeGreaterThan(attempts);
    const producer = new RetainQueue(directory);
    producer.enqueue("agent", { content: "after parent replacement" });
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(producer.peek()).toHaveLength(0));
    expect(retain).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    const scans = size.mock.calls.length;
    await vi.advanceTimersByTimeAsync(180_000);
    expect(size).toHaveBeenCalledTimes(scans);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    size.mockRestore();
  }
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
