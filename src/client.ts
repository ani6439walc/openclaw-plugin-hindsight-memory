import { setTimeout as sleep } from "node:timers/promises";
import { createRequire } from "node:module";
import {
  HindsightClient,
  type HindsightClientOptions,
  type MinScores,
} from "@vectorize-io/hindsight-client";
import type { PluginConfig, RecallResponse } from "./types.js";
import { verbose as debug } from "./logger.js";
function loadPackageVersion(): string {
  try {
    const require = createRequire(import.meta.url);
    const pkg = require("../package.json") as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export const USER_AGENT = `openclaw-plugin-hindsight-memory/${loadPackageVersion()}`;
interface BankScopedClient {
  readonly bankId: string;
  recall(
    req: {
      query: string;
      maxTokens?: number;
      budget?: "low" | "mid" | "high";
      types?: Array<"world" | "experience" | "observation">;
      minScores?: MinScores;
    },
    timeoutMs?: number,
    signal?: globalThis.AbortSignal,
  ): Promise<RecallResponse>;
}

export function scopeClient(
  c: HindsightClient,
  bankId: string,
): BankScopedClient {
  return {
    bankId,
    async recall(req, timeoutMs, signal) {
      signal?.throwIfAborted();
      // Two independent reasons to stop: the caller's service-owned signal (stop
      // or restart) and this call's own deadline. Compose them so the transport is
      // cancelled by whichever fires first, while the reason the caller classifies
      // on survives — a TimeoutError for the deadline, an AbortError for a stop.
      const deadline = new AbortController();
      const effective = signal
        ? AbortSignal.any([signal, deadline.signal])
        : deadline.signal;
      let onAbort!: () => void;
      const cancelled = new Promise<never>((_, reject) => {
        onAbort = () => reject(effective.reason);
        effective.addEventListener("abort", onAbort, { once: true });
      });
      const timer = timeoutMs
        ? setTimeout(
            () =>
              deadline.abort(
                new DOMException(
                  `Recall timed out after ${timeoutMs}ms`,
                  "TimeoutError",
                ),
              ),
            timeoutMs,
          )
        : undefined;
      try {
        // A race alone only stopped the hook's wait. Forward cancellation to the
        // client too, so its HTTP request receives the deadline and service stops.
        //
        // The race stays as a backstop for a transport that ignores the signal,
        // which is not hypothetical: from client 0.10.x recall routes through
        // `retryOnCapacity`, whose backoff sleeps in a plain setTimeout, so an
        // abort during a 429/503 wait does not interrupt it. (#4445)
        const response = await Promise.race([
          c.recall(bankId, req.query, {
            maxTokens: req.maxTokens,
            budget: req.budget,
            types: req.types,
            minScores: req.minScores,
            signal: effective,
          }),
          cancelled,
        ]);
        effective.throwIfAborted();
        return response;
      } finally {
        clearTimeout(timer);
        effective.removeEventListener("abort", onAbort);
      }
    },
  };
}
function resolveApiUrl(
  baseUrl: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const apiUrl = baseUrl?.trim() || env.HINDSIGHT_API_URL?.trim();
  if (!apiUrl) {
    throw new Error(
      "Hindsight remote API URL is required: configure plugins.entries.hindsight-memory.config.baseUrl or set HINDSIGHT_API_URL",
    );
  }
  return apiUrl;
}

export function detectExternalApi(
  pluginConfig?: PluginConfig,
  env: NodeJS.ProcessEnv = process.env,
): { apiUrl: string; apiToken: string | null } {
  const apiUrl = resolveApiUrl(pluginConfig?.baseUrl, env);
  if (pluginConfig?.apiKey && typeof pluginConfig.apiKey !== "string")
    throw new Error("Hindsight apiKey SecretRef is unresolved");
  return {
    apiUrl,
    apiToken:
      typeof pluginConfig?.apiKey === "string"
        ? pluginConfig.apiKey
        : (env.HINDSIGHT_API_TOKEN ?? null),
  };
}

export function buildClientOptions(
  externalApi: ReturnType<typeof detectExternalApi>,
): HindsightClientOptions {
  return {
    baseUrl: externalApi.apiUrl,
    apiKey: externalApi.apiToken ?? undefined,
  };
}
async function checkExternalApiHealth(
  apiUrl: string,
  apiToken: string | undefined,
  signal: AbortSignal,
): Promise<void> {
  const healthUrl = `${apiUrl.replace(/\/$/, "")}/health`;
  const maxRetries = 3;
  const retryDelay = 2000;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    signal.throwIfAborted();
    try {
      debug(
        `[Hindsight] Checking external API health at ${healthUrl}... (attempt ${attempt}/${maxRetries})`,
      );
      const headers: Record<string, string> = { "User-Agent": USER_AGENT };
      if (apiToken) {
        headers["Authorization"] = `Bearer ${apiToken}`;
      }
      const response = await fetch(healthUrl, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
        headers,
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }
      const data = (await response.json()) as { status?: string };
      debug(`[Hindsight] External API health: ${JSON.stringify(data)}`);
      return;
    } catch (error) {
      signal.throwIfAborted();
      if (attempt < maxRetries) {
        debug(
          `[Hindsight] Health check attempt ${attempt} failed, retrying in ${retryDelay}ms...`,
        );
        await sleep(retryDelay, undefined, { signal });
      } else {
        throw new Error(
          `Cannot connect to external Hindsight API at ${apiUrl}: ${error}`,
          {
            cause: error,
          },
        );
      }
    }
  }
}

async function connect(config: PluginConfig, signal: AbortSignal) {
  const options = buildClientOptions(detectExternalApi(config));
  await checkExternalApiHealth(options.baseUrl, options.apiKey, signal);
  signal.throwIfAborted();
  const response = await fetch(
    options.baseUrl.replace(/\/$/, "") + "/version",
    {
      headers: {
        "User-Agent": USER_AGENT,
        ...(options.apiKey && { Authorization: "Bearer " + options.apiKey }),
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    },
  );
  if (!response.ok)
    throw new Error(
      "Cannot verify Hindsight server version: HTTP " + response.status,
    );
  const payload = (await response.json()) as {
    api_version?: unknown;
    features?: { store_document_text?: boolean };
  } | null;
  const version = payload?.api_version;
  const parts =
    typeof version === "string" &&
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
  if (
    !parts ||
    parts[0] !== version ||
    Number(parts[1]) < 1 ||
    (Number(parts[1]) === 1 && Number(parts[2]) < 3)
  ) {
    throw new Error(
      "Hindsight Server >= 1.3.0 required; received " + String(version),
    );
  }
  if (
    payload?.features !== undefined &&
    payload.features?.store_document_text !== true
  )
    throw new Error(
      "Hindsight document text storage is required for append retention",
    );
  signal.throwIfAborted();
  return new HindsightClient(options);
}

export class ClientLifecycle {
  private controller = new AbortController();
  private pending?: Promise<HindsightClient>;
  private retryAfter = 0;
  constructor(private readonly config: PluginConfig) {}
  get signal(): globalThis.AbortSignal {
    return this.controller.signal;
  }
  reset() {
    this.stop();
    this.controller = new AbortController();
  }
  stop() {
    this.controller.abort();
    this.pending = undefined;
    this.retryAfter = 0;
  }
  ready(): Promise<HindsightClient> {
    const signal = this.signal;
    signal.throwIfAborted();
    if (!this.pending || (this.retryAfter && Date.now() >= this.retryAfter)) {
      this.retryAfter = 0;
      this.pending = connect(this.config, signal).catch((error) => {
        if (!signal.aborted) this.retryAfter = Date.now() + 30_000;
        throw error;
      });
    }
    return this.pending;
  }
}
