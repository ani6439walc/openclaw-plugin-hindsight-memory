import { watch, existsSync, type FSWatcher } from "node:fs";
import { join } from "node:path";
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

export class RetainOutbox {
  private queue?: RetainQueue;
  private watcher?: FSWatcher;
  private draining = false;
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private readonly lifecycle: ClientLifecycle) {}
  private schedule() {
    if (!this.watcher || this.timer) return;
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
    const queue = this.queue;
    this.watcher = watch(
      queue.directory,
      { persistent: false },
      (_event, name) => {
        if (this.queue !== queue) return;
        if (
          name
            ? name.endsWith(".json") && existsSync(join(queue.directory, name))
            : queue.size() > 0
        )
          this.schedule();
      },
    );
    this.watcher.on("error", (error) =>
      log.error("retain queue watcher failed", error),
    );
    if (queue.size()) this.schedule();
  }
  stop() {
    this.watcher?.close();
    this.watcher = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.draining = false;
    this.queue = undefined;
  }
  async enqueue(bankId: string, request: RetainRequest, immediate: boolean) {
    this.queue ??= new RetainQueue(defaultRetainQueuePath());
    this.queue.enqueue(bankId, request);
    this.schedule();
    if (immediate && this.watcher) await this.drain();
  }
  private async drain() {
    const queue = this.queue,
      signal = this.lifecycle.signal;
    if (!this.watcher || !queue || this.draining || signal.aborted) return;
    this.draining = true;
    try {
      await flushRetainQueue(queue, () => this.lifecycle.ready(), signal);
    } finally {
      if (!signal.aborted && this.queue === queue) {
        this.draining = false;
        if (queue.size()) this.schedule();
        else {
          clearTimeout(this.timer);
          this.timer = undefined;
        }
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
