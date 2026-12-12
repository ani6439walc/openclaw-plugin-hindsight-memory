import { watch, existsSync, type FSWatcher } from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";
import { RetainQueue } from "./retain-queue.js";
import type { RetainRequest } from "./types.js";
import type { HindsightClient } from "@vectorize-io/hindsight-client";
import type { ClientLifecycle } from "./client.js";
import * as log from "./logger.js";

// The Gateway watches atomic item publication, including from other processes.
const RETRY_MS = 60_000;
export function defaultRetainQueuePath() {
  return join(
    resolveStateDir(),
    "plugins",
    "hindsight-memory",
    "retain-queue.jsonl.d",
  );
}
function toStringMetadata(
  input: Record<string, unknown> | undefined,
): Record<string, string> | undefined {
  if (!input) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined || v === null) continue;
    out[k] = typeof v === "string" ? v : String(v);
  }
  return out;
}

// Keep a parent watch while the directory is missing. A recreated directory
// can reuse its inode, so directory rename events always invalidate the watch.
function watchQueue(
  queue: RetainQueue,
  setPending: (pending: boolean) => void,
): () => void {
  const directoryName = basename(queue.directory);
  const options = { persistent: false };
  let parent: FSWatcher | undefined;
  let child: FSWatcher | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let retryDelayMs = 50;
  let stopped = false;

  function rebind() {
    if (stopped) return;
    clearTimeout(retry);
    retry = undefined;
    child?.close();
    child = undefined;
    parent?.close();
    parent = undefined;
    try {
      const parentDir = dirname(queue.directory);
      const parentWatch = watch(parentDir, options, (event, name) => {
        if (
          parent === parentWatch &&
          (!name ||
            name === directoryName ||
            (event === "rename" && name === basename(parentDir)))
        )
          rebind();
      });
      parent = parentWatch;
      const replaceParent = () => {
        if (parent === parentWatch) rebind();
      };
      parentWatch.on("error", replaceParent).on("close", replaceParent);
      const watcher = watch(queue.directory, options, (event, name) => {
        if (child !== watcher) return;
        if (!name || (event === "rename" && name === directoryName)) rebind();
        else if (
          name.endsWith(".json") &&
          existsSync(join(queue.directory, name))
        )
          setPending(true);
      });
      child = watcher;
      const replaceChild = () => {
        if (child === watcher) rebind();
      };
      watcher.on("error", replaceChild).on("close", replaceChild);
      setPending(queue.size() > 0);
      retryDelayMs = 50;
    } catch (error) {
      child?.close();
      child = undefined;
      if (retryDelayMs === 50)
        log.warn(
          "retain queue watcher unavailable, retrying: " + String(error),
        );
      retry = setTimeout(rebind, retryDelayMs);
      retry.unref();
      retryDelayMs = Math.min(retryDelayMs * 2, 5000);
    }
  }

  rebind();
  return () => {
    stopped = true;
    clearTimeout(retry);
    child?.close();
    child = undefined;
    parent?.close();
    parent = undefined;
  };
}

export class RetainOutbox {
  private queue?: RetainQueue;
  private stopWatching?: () => void;
  private draining = false;
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private readonly lifecycle: ClientLifecycle) {}
  private setPending(pending: boolean) {
    if (!pending) {
      clearTimeout(this.timer);
      this.timer = undefined;
      return;
    }
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.drain().catch((error) =>
        log.error("retain queue flush failed", error),
      );
    }, RETRY_MS);
    this.timer.unref();
  }
  start() {
    this.stop();
    this.queue = new RetainQueue(defaultRetainQueuePath());
    this.stopWatching = watchQueue(this.queue, (pending) =>
      this.setPending(pending),
    );
  }
  stop() {
    this.stopWatching?.();
    this.stopWatching = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.draining = false;
    this.queue = undefined;
  }
  async enqueue(bankId: string, request: RetainRequest, immediate: boolean) {
    this.queue ??= new RetainQueue(defaultRetainQueuePath());
    this.queue.enqueue(bankId, request);
    if (this.stopWatching) {
      this.setPending(true);
      if (immediate) await this.drain();
    }
  }
  private async drain() {
    const queue = this.queue,
      signal = this.lifecycle.signal;
    if (!this.stopWatching || !queue || this.draining || signal.aborted) return;
    this.draining = true;
    try {
      await flushRetainQueue(queue, () => this.lifecycle.ready(), signal);
    } finally {
      if (!signal.aborted && this.queue === queue) {
        this.draining = false;
        this.setPending(queue.size() > 0);
      }
    }
  }
}
const flushOwnersKey = Symbol.for("hindsight.retainQueue.flushOwners");
const processState = globalThis as typeof globalThis & {
  [key: symbol]: Set<string> | undefined;
};
const flushOwners = (processState[flushOwnersKey] ??= new Set<string>());

export async function flushRetainQueue(
  queue: RetainQueue,
  getClient: () => Promise<HindsightClient>,
  signal: AbortSignal,
) {
  if (flushOwners.has(queue.directory) || signal.aborted) return;
  flushOwners.add(queue.directory);
  try {
    const { items } = await queue.batch(50, signal);
    if (!items.length) return;
    const client = await getClient();
    for (const item of items) {
      signal.throwIfAborted();
      const operationId =
        item.operationId ?? queue.ensureOperationId(item.id, randomUUID());
      if (!operationId || !queue.has(item.id)) continue;
      await client.retain(item.bankId, item.content, {
        documentId: item.documentId,
        context: item.context,
        metadata: toStringMetadata(item.metadata),
        tags: item.tags,
        updateMode: item.updateMode,
        async: true,
        signal,
        operationId,
      });
      signal.throwIfAborted();
      queue.remove(item.id);
    }
  } catch (error) {
    if (!signal.aborted) log.warn("retain delivery deferred: " + String(error));
  } finally {
    flushOwners.delete(queue.directory);
  }
}
