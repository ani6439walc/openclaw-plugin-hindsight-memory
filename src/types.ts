import type { ParsedSecretRef } from "./backfill-secrets.js";
import type { MinScores } from "@vectorize-io/hindsight-client";
import type {
  OpenClawPluginApi,
  OpenClawPluginService,
  OpenClawPluginToolContext,
  OpenClawPluginToolFactory,
} from "openclaw/plugin-sdk/plugin-entry";

export type MemoryAudience = NonNullable<
  OpenClawPluginToolContext<2>["memoryAudience"]
>;

export type {
  OpenClawPluginApi,
  OpenClawPluginService,
  OpenClawPluginToolContext,
  OpenClawPluginToolFactory,
};

// Infer hook contracts from the public registration API: the SDK does not
// export the individual hook types through a public subpath.
declare const on: OpenClawPluginApi["on"];
export type PluginHookName = Parameters<typeof on>[0];
export type PluginHookHandler<K extends PluginHookName> = Parameters<
  typeof on<K>
>[1];
export type PluginHookEvent<K extends PluginHookName> = Parameters<
  PluginHookHandler<K>
>[0];
export type PluginHookAgentContext = Parameters<
  PluginHookHandler<"before_prompt_build">
>[1];
export type PluginHookSessionContext = Parameters<
  PluginHookHandler<"session_end">
>[1];

// Persisted transcripts can contain legacy provenance fields. Live hook
// contexts above always retain the host SDK's current contract.
export type InputProvenance = Partial<
  NonNullable<PluginHookAgentContext["inputProvenance"]>
> & {
  sourceRole?: string;
};

/** A single content block of an OpenClaw session message. */
export interface OpenClawMessageContentBlock {
  type?: string;
  text?: string;
  [key: string]: unknown;
}

/**
 * Minimal shape of an OpenClaw session message as seen by the plugin. Only the
 * fields used for turn classification are typed; anything else the host adds
 * (timestamps, tool ids, …) passes through untouched.
 */
export interface OpenClawMessage {
  role?: string;
  content?: string | Array<OpenClawMessageContentBlock | null | undefined>;
  trigger?: string;
  inputProvenance?: InputProvenance;
  provenance?: InputProvenance;
  [key: string]: unknown;
}

export type RetainDocumentRotation = "none" | "weekly" | "monthly";

export interface DecisionConfig {
  enabled?: boolean;
  threshold?: number;
  timeoutMs?: number;
  minChars?: number;
}

type MessageRole = "user" | "assistant" | "system" | "tool";

export interface PluginConfig {
  baseUrl?: string;
  apiKey?: string | ParsedSecretRef;
  bank?: {
    dynamic?: boolean;
    granularity?: Array<"agent" | "channel" | "user" | "provider">;
    id?: string;
    agentMap?: Record<string, string>;
  };
  recall?: {
    turnContextMode?: "hook" | "context-engine" | "auto";
    budget?: "low" | "mid" | "high";
    maxTokens?: number;
    topK?: number;
    types?: Array<"world" | "experience" | "observation">;
    preferObservations?: boolean;
    minScores?: MinScores;
    roles?: MessageRole[];
    contextTurns?: number;
    maxQueryChars?: number;
    minTriggerChars?: number;
    timeoutMs?: number;
    preamble?: string;
    skipSessions?: string[];
    decision?: DecisionConfig;
    summary?: { enabled?: boolean; model?: string };
  };
  retain?: {
    roles?: MessageRole[];
    toolCalls?: boolean;
    everyNTurns?: number;
    overlapTurns?: number;
    documentRotation?: RetainDocumentRotation;
    tags?: string[];
    source?: string;
    context?: string;
    skipSessions?: string[];
    queue?: { path?: string; maxAgeMs?: number; flushIntervalMs?: number };
  };
  logging?: {
    level?: "off" | "error" | "warning" | "info" | "debug";
    summaryIntervalMs?: number;
    perfTiming?: boolean;
  };
}

// -----------------------------------------------------------------------------
// Hindsight API types
// -----------------------------------------------------------------------------

// MemoryResult / RecallResponse / ReflectResponse come from the generated
// hindsight-client SDK. We alias MemoryResult → RecallResult so existing code
// paths (formatMemories, etc.) keep the old name.
export type {
  RecallResult as MemoryResult,
  RecallResponse,
  ReflectResponse,
} from "@vectorize-io/hindsight-client";

/**
 * Internal retain payload shape built by `buildRetainRequest`. Not a
 * re-export from the generated client — the generated client's retain()
 * takes bankId + content + options as positional args, whereas we build up a
 * single object inside the plugin and translate it at the call site. Keeping
 * this type local means tests can assert the shape without pulling in
 * generated types.
 */
export interface RetainRequest {
  content: string;
  documentId?: string;
  context?: string;
  metadata?: Record<string, unknown>;
  tags?: string[];
  /** Stable identity reused when an asynchronous retain is retried. */
  operationId?: string;
  /**
   * `'append'` concatenates this content to the existing document text
   * (Hindsight ≥ 0.5 only — older versions silently ignore the field and
   * overwrite). The plugin only sets this when capability detection at
   * service.start() confirmed support; otherwise it falls back to a
   * per-turn document id and leaves this unset.
   */
  updateMode?: "replace" | "append";
}

/**
 * Stats returned by `GET /v1/default/banks/{bank_id}/stats`. The generated
 * high-level client does not expose this endpoint yet; backfill calls it
 * directly via `fetch`.
 */
export interface BankStats {
  bank_id: string;
  total_nodes: number;
  total_links: number;
  total_documents: number;
  pending_operations: number;
  failed_operations: number;
  pending_consolidation: number;
  last_consolidated_at: string | null;
  total_observations: number;
  nodes_by_fact_type?: Record<string, number>;
  links_by_link_type?: Record<string, number>;
  links_by_fact_type?: Record<string, number>;
  links_breakdown?: Record<string, unknown>;
}
