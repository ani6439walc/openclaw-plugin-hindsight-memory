/** Durable per-item retain outbox. Producers add files; the Gateway drains them. */
import {
  readFileSync,
  writeFileSync,
  existsSync,
  renameSync,
  unlinkSync,
  mkdirSync,
  readdirSync,
  openSync,
  closeSync,
  fsyncSync,
} from "fs";
import { readdir, readFile, rename } from "fs/promises";
import { randomUUID, createHash } from "crypto";
import { dirname, join, resolve } from "path";

const ORDERED_FILENAME = /^\d{16}-\d{30}-[a-f0-9]{64}\.json$/;

interface QueuedRetainPayload {
  content: string;
  documentId?: string;
  context?: string;
  metadata?: Record<string, unknown>;
  tags?: string[];
  operationId?: string;
  updateMode?: "replace" | "append";
}
interface QueuedRetain extends QueuedRetainPayload {
  id: string;
  bankId: string;
  documentId: string;
  metadata: Record<string, unknown>;
  createdAt: string;
  createdOrder?: string;
}
function parseQueuedRetain(raw: string): QueuedRetain | undefined {
  try {
    const item = JSON.parse(raw);
    if (
      item &&
      typeof item.id === "string" &&
      typeof item.content === "string" &&
      typeof item.bankId === "string" &&
      typeof item.createdAt === "string" &&
      Number.isFinite(Date.parse(item.createdAt)) &&
      (item.createdOrder === undefined ||
        (typeof item.createdOrder === "string" &&
          /^\d{30}$/.test(item.createdOrder)))
    )
      return item;
  } catch {
    /* preserve invalid data for recovery */
  }
  return undefined;
}
function compareQueuedRetains(a: QueuedRetain, b: QueuedRetain): number {
  return (
    a.createdAt.localeCompare(b.createdAt) ||
    (a.createdOrder ?? a.id).localeCompare(b.createdOrder ?? b.id)
  );
}

export class RetainQueue {
  readonly directory: string;
  private readonly files = new Map<string, string>();
  constructor(directory: string) {
    this.directory = resolve(directory);
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    this.syncDirectory(dirname(this.directory));
  }
  enqueue(
    bankId: string,
    request: QueuedRetainPayload,
    metadata?: Record<string, unknown>,
  ): string {
    const item: QueuedRetain = {
      ...request,
      id: randomUUID(),
      bankId,
      documentId: request.documentId || "conversation",
      metadata: metadata || request.metadata || {},
      createdAt: new Date().toISOString(),
      createdOrder: process.hrtime.bigint().toString().padStart(30, "0"),
    };
    this.write(item);
    return item.id;
  }
  peek(limit = 50): QueuedRetain[] {
    return this.readAll().sort(compareQueuedRetains).slice(0, limit);
  }
  /** One asynchronous snapshot per worker cycle; producers can keep adding files. */
  async batch(
    limit = 50,
    signal?: AbortSignal,
  ): Promise<{ items: QueuedRetain[]; pending: number }> {
    signal?.throwIfAborted();
    const listCandidates = async () =>
      (await readdir(this.directory)).filter((name) => name.endsWith(".json"));
    let names = await listCandidates();
    const legacy = names.filter((name) => !ORDERED_FILENAME.test(name));
    if (legacy.length) {
      for (const name of legacy) {
        signal?.throwIfAborted();
        const path = join(this.directory, name);
        try {
          const item = parseQueuedRetain(
            await readFile(path, { encoding: "utf8", signal }),
          );
          signal?.throwIfAborted();
          await rename(path, item ? this.orderedPath(item) : path + ".corrupt");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      this.syncDirectory();
      names = await listCandidates();
    }
    names.sort();
    this.indexFiles(names);
    const items: QueuedRetain[] = [];
    let pending = names.length;
    for (const name of names) {
      signal?.throwIfAborted();
      if (items.length >= limit) break;
      const path = join(this.directory, name);
      let raw: string;
      try {
        raw = await readFile(path, { encoding: "utf8", signal });
        signal?.throwIfAborted();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          pending--;
          continue;
        }
        throw error;
      }
      const item = parseQueuedRetain(raw);
      if (!item) {
        try {
          await rename(path, path + ".corrupt");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        pending--;
      } else {
        this.files.set(this.hash(item.id), path);
        items.push(item);
      }
    }
    return { items: items.sort(compareQueuedRetains), pending };
  }

  remove(id: string): void {
    try {
      unlinkSync(this.path(id));
      this.files.delete(this.hash(id));
      this.syncDirectory();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  ensureOperationId(id: string, operationId: string): string | undefined {
    let raw: string;
    try {
      raw = readFileSync(this.path(id), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const item = parseQueuedRetain(raw);
    if (!item) return undefined;
    if (item.operationId) return item.operationId;
    item.operationId = operationId;
    this.write(item);
    return operationId;
  }
  has(id: string): boolean {
    return existsSync(this.path(id));
  }
  /** Candidate count; malformed candidates are quarantined by the next scan. */
  size(): number {
    return readdirSync(this.directory).filter((name) => name.endsWith(".json"))
      .length;
  }
  private hash(id: string): string {
    return createHash("sha256").update(id).digest("hex");
  }
  private orderedPath(item: QueuedRetain): string {
    return join(
      this.directory,
      `${String(Date.parse(item.createdAt)).padStart(16, "0")}-${item.createdOrder ?? "0".repeat(30)}-${this.hash(item.id)}.json`,
    );
  }
  private indexFiles(names: string[]): void {
    this.files.clear();
    for (const name of names) {
      const hash = /([a-f0-9]{64})\.json$/.exec(name)?.[1];
      if (hash) this.files.set(hash, join(this.directory, name));
    }
  }
  private path(id: string): string {
    const hash = this.hash(id);
    let path = this.files.get(hash);
    if (!path) {
      this.indexFiles(readdirSync(this.directory));
      path = this.files.get(hash);
    }
    return path ?? join(this.directory, hash + ".json");
  }
  private readAll(): QueuedRetain[] {
    const items: QueuedRetain[] = [];
    const names = readdirSync(this.directory);
    this.indexFiles(names);
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      let raw: string;
      try {
        raw = readFileSync(join(this.directory, name), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      const item = parseQueuedRetain(raw);
      if (item) {
        this.files.set(this.hash(item.id), join(this.directory, name));
        items.push(item);
      } else {
        const path = join(this.directory, name);
        try {
          renameSync(path, path + ".corrupt");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
    }
    return items;
  }
  private write(item: QueuedRetain): void {
    const temporary = join(this.directory, randomUUID() + ".tmp");
    const fd = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(item) + "\n", "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const target = this.files.get(this.hash(item.id)) ?? this.orderedPath(item);
    renameSync(temporary, target);
    // Persist the directory entry too, so a committed enqueue survives a crash.
    this.syncDirectory();
  }
  private syncDirectory(directory = this.directory): void {
    // Node cannot open directory handles on Windows. File fsync still runs;
    // POSIX directory errors must propagate rather than hide durability failures.
    if (process.platform === "win32") return;
    const dir = openSync(directory, "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  }
}
