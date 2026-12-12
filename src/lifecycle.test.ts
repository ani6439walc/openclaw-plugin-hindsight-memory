import { RetainQueue } from "./retain-queue.js";
import { defaultRetainQueuePath } from "./outbox.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import plugin from "./index.js";
import { readCached, setCappedMapValue } from "./cache.js";
import type { OpenClawPluginApi } from "./types.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hindsight-lifecycle-"));
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});
function register() {
  let service!: { start(): Promise<void>; stop(): Promise<void> },
    dispose!: () => void;
  plugin.register!({
    config: {},
    pluginConfig: {
      baseUrl: "http://hindsight.test",
      logging: { level: "off" },
    },
    on() {},
    registerService(value: typeof service) {
      service = value;
    },
    lifecycle: {
      onDispose(fn: () => void) {
        dispose = fn;
      },
    },
  } as unknown as OpenClawPluginApi);
  return { service, dispose };
}
it("evicts the least recently used session including an empty-string key", () => {
  const entries = new Map<string, number>();
  setCappedMapValue(entries, "main", 1);
  setCappedMapValue(entries, "", 2);
  for (let i = 0; i < 9998; i++) setCappedMapValue(entries, String(i), i);
  setCappedMapValue(entries, "main", 3);
  setCappedMapValue(entries, "new", 5);
  expect(entries.size).toBe(10_000);
  expect(entries.has("")).toBe(false);
  expect(readCached(entries, "0")).toBe(0);
  setCappedMapValue(entries, "newer", 6);
  expect(entries.get("main")).toBe(3);
  expect(entries.has("0")).toBe(true);
  expect(entries.has("1")).toBe(false);
});
it.each(["stop", "dispose"] as const)(
  "aborts a pending health request on %s in hook mode",
  async (action) => {
    let transportSignal: AbortSignal | undefined;
    const fetchMock = vi.fn((_url: unknown, options: RequestInit) => {
      transportSignal = options.signal!;
      return new Promise((_resolve, reject) =>
        transportSignal!.addEventListener(
          "abort",
          () => reject(transportSignal!.reason),
          { once: true },
        ),
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    const { service, dispose } = register();
    const started = expect(service.start()).rejects.toMatchObject({
      name: "AbortError",
    });
    try {
      expect(fetchMock).toHaveBeenCalledTimes(1);
      if (action === "stop") await service.stop();
      else dispose();
      await started;
      expect(transportSignal?.aborted).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
    }
  },
);
it("interrupts the health retry delay before another HTTP attempt", async () => {
  const fetchMock = vi.fn().mockRejectedValue(new Error("offline"));
  vi.stubGlobal("fetch", fetchMock);
  const { service, dispose } = register();
  const failed = expect(service.start()).rejects.toMatchObject({
    name: "AbortError",
  });
  await new Promise((resolve) => setImmediate(resolve));
  dispose();
  await failed;
  expect(fetchMock).toHaveBeenCalledTimes(1);
}, 1000);
it.each(["1.2.99", "1.bad.0", null])(
  "rejects unsupported server version %j without repeating startup",
  async (version) => {
    const fetchMock = vi.fn(async () =>
      Response.json({ api_version: version }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { service, dispose } = register();
    try {
      await expect(service.start()).rejects.toThrow(/>= 1.3.0 required/);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      dispose();
    }
  },
);
it("sleeps on an empty outbox and wakes for a file published by another producer", async () => {
  vi.useFakeTimers();
  const batch = vi.spyOn(RetainQueue.prototype, "batch");
  const size = vi.spyOn(RetainQueue.prototype, "size");
  const fetchMock = vi.fn(async () =>
    Response.json({ api_version: "1.3.0", success: true }),
  );
  vi.stubGlobal("fetch", fetchMock);
  const { service, dispose } = register();
  try {
    await service.start();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(size).toHaveBeenCalledTimes(1);
    expect(batch).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    const producer = new RetainQueue(defaultRetainQueuePath());
    producer.enqueue("main", {
      content: "published independently",
      operationId: "existing",
    });
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(producer.peek()).toHaveLength(0));
    expect(batch).toHaveBeenCalledTimes(1);
    const scans = size.mock.calls.length;
    await vi.advanceTimersByTimeAsync(180_000);
    expect(size).toHaveBeenCalledTimes(scans);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    dispose();
  }
});

it("rebinds to a recreated empty directory and drains a later independent publication", async () => {
  vi.useFakeTimers();
  const size = vi.spyOn(RetainQueue.prototype, "size");
  const batch = vi.spyOn(RetainQueue.prototype, "batch");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ api_version: "1.3.0", success: true })),
  );
  const { service, dispose } = register();
  try {
    await service.start();
    expect(vi.getTimerCount()).toBe(0);
    const directory = defaultRetainQueuePath();
    rmSync(directory, { recursive: true });
    mkdirSync(directory);
    await vi.waitFor(() => expect(size.mock.calls.length).toBeGreaterThan(1));
    expect(vi.getTimerCount()).toBe(0);
    const producer = new RetainQueue(directory);
    producer.enqueue("bot", {
      content: "after recreation",
      operationId: "recreated",
    });
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(producer.size()).toBe(0));
    const scans = size.mock.calls.length;
    await vi.advanceTimersByTimeAsync(180_000);
    expect(size).toHaveBeenCalledTimes(scans);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    dispose();
  }
});
