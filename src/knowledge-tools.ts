import {
  createAuthorityGuardHandle,
  withAuthorityGuardedClient,
  type AuthorityGuardHandle,
} from "./authority-guard.js";
import {
  createClient,
  createConfig,
  DEFAULT_MAX_ATTEMPTS,
  HindsightClient,
  retryOnCapacity,
  sdk,
} from "@vectorize-io/hindsight-client";
import type {
  OpenClawPluginToolContext,
  OpenClawPluginToolFactory,
  OpenClawPluginApi,
  PluginConfig,
} from "./types.js";
import type { AnyAgentTool } from "openclaw/plugin-sdk/plugin-entry";
import { buildClientOptions, detectExternalApi, USER_AGENT } from "./client.js";
import { resolveMemoryBank, normalizeNonEmptyString } from "./bank-routing.js";
import * as log from "./logger.js";
const catalogTools = [
  {
    name: "memory_recall",
    label: "Search memories",
    description:
      "Search across all retained conversations and documents for specific facts, numbers, or details not covered by your knowledge pages. To read a cited unit, supply memory_id instead of query.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "What to search for",
        },
        max_tokens: {
          type: "number",
          description: "Token budget for recall results (default 1024).",
        },
        fact_types: {
          type: "array",
          items: {
            type: "string",
            enum: ["world", "experience", "observation"],
          },
          description:
            "Memory types to recall. Defaults to world and experience. Include observation for consolidated knowledge pages/rules/preferences.",
        },
        types: {
          type: "array",
          items: {
            type: "string",
            enum: ["world", "experience", "observation"],
          },
          description: "Alias for fact_types.",
        },
        memory_id: {
          type: "string",
          description:
            "Read this exact memory unit in the current bank. Supply the ID from [memory:ID] instead of query.",
        },
      },
      required: [],
    },
  },
  {
    name: "memory_reflect",
    label: "Reflect on memories",
    description:
      "Generate a concise answer using the memory bank. Use for deliberate synthesis, retrospectives, or long-term preference/pattern questions; use memory_recall for ordinary lookup.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Question or synthesis prompt",
        },
        budget: {
          type: "string",
          enum: ["low", "mid", "high"],
          description: "Retrieval/reasoning budget (default low)",
        },
        max_tokens: {
          type: "number",
          description:
            "Maximum output tokens for the generated answer (default 1024)",
        },
        fact_types: {
          type: "array",
          items: {
            type: "string",
            enum: ["world", "experience", "observation"],
          },
          description:
            "Memory types to use. Defaults to world, experience, and observation.",
        },
        include_facts: {
          type: "boolean",
          description:
            "Include supporting facts/evidence in the tool result (default false)",
        },
        exclude_mental_models: {
          type: "boolean",
          description:
            "Exclude stored knowledge pages/mental models from reflection (default false)",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "memory_store",
    label: "Store a document in memory",
    description:
      "Upload a document into your memory bank. Pass the full raw content — never summarize before ingesting. The system handles chunking and fact extraction. The title becomes the document ID (re-ingesting replaces it).",
    parameters: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "Document title (becomes the document ID)",
        },
        content: {
          type: "string",
          description: "Full raw document content",
        },
      },
      required: ["title", "content"],
    },
  },
];
const PAGE_TOOL_ACTION_MAP: Record<string, string> = {
  list: "agent_knowledge_list_pages",
  get: "agent_knowledge_get_page",
  create: "agent_knowledge_create_page",
  update: "agent_knowledge_update_page",
  delete: "agent_knowledge_delete_page",
};

export const KNOWLEDGE_PAGE_TOOL_DEFINITION = {
  name: "knowledge_page",
  label: "Manage knowledge pages",
  description:
    "Manage synthesized knowledge pages (mental models). Actions: list, get, create, update, or delete. Knowledge pages auto-update over time based on conversation observations and their source_query.",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["list", "get", "create", "update", "delete"],
        description:
          "Operation to perform: 'list' (list all pages), 'get' (read full page content), 'create' (create new page), 'update' (update page metadata), 'delete' (delete page).",
      },
      page_id: {
        type: "string",
        description:
          "Unique page ID, lowercase with hyphens (e.g. 'user-preferences'). Required for get, create, update, and delete.",
      },
      name: {
        type: "string",
        description:
          "Human-readable page name. Required for create, optional for update.",
      },
      source_query: {
        type: "string",
        description:
          "The recurring question used during consolidation to rebuild the page content (e.g. 'What are the user\\'s editorial preferences?'). Required for create, optional for update.",
      },
    },
    required: ["action"],
  },
};

export const REGISTERED_KNOWLEDGE_TOOL_NAMES: readonly string[] = [
  "memory_recall",
  "memory_reflect",
  "memory_store",
  KNOWLEDGE_PAGE_TOOL_DEFINITION.name,
];

export async function executeKnowledgePageAction<Result>(
  rawToolsByName: Map<
    string,
    { execute: (params: Record<string, unknown>) => Promise<Result> }
  >,
  params: Record<string, unknown>,
): Promise<Result> {
  const action = String(params?.action || "")
    .toLowerCase()
    .trim();
  const targetToolName = PAGE_TOOL_ACTION_MAP[action];
  if (!targetToolName) {
    const validActions = Object.keys(PAGE_TOOL_ACTION_MAP).join(", ");
    throw new Error(
      `Unsupported action "${params?.action}". Supported actions: ${validActions}.`,
    );
  }

  if (
    action !== "list" &&
    (!params?.page_id ||
      typeof params.page_id !== "string" ||
      !params.page_id.trim())
  ) {
    throw new Error(`page_id is required for action "${action}".`);
  }

  if (action === "create") {
    if (
      !params?.name ||
      typeof params.name !== "string" ||
      !params.name.trim()
    ) {
      throw new Error(`name is required for action "create".`);
    }
    if (
      !params?.source_query ||
      typeof params.source_query !== "string" ||
      !params.source_query.trim()
    ) {
      throw new Error(`source_query is required for action "create".`);
    }
  }

  const delegate = rawToolsByName.get(targetToolName);
  if (!delegate) {
    throw new Error(`Underlying tool ${targetToolName} not found`);
  }

  return await delegate.execute(params);
}

type KnowledgeFactType = "world" | "experience" | "observation";
const KNOWLEDGE_FACT_TYPES: readonly KnowledgeFactType[] = [
  "world",
  "experience",
  "observation",
];
const DEFAULT_KNOWLEDGE_RECALL_FACT_TYPES: readonly KnowledgeFactType[] = [
  "world",
  "experience",
];
const DEFAULT_KNOWLEDGE_REFLECT_FACT_TYPES: readonly KnowledgeFactType[] =
  KNOWLEDGE_FACT_TYPES;
const DEFAULT_KNOWLEDGE_RECALL_MAX_TOKENS = 1024;
const KNOWLEDGE_PAGE_TRIGGER_DEFAULTS = {
  mode: "delta" as const,
  refresh_after_consolidation: true,
  exclude_mental_models: true,
  fact_types: ["observation" as const],
};

type InvocationKnowledgeToolResult = {
  content: Array<{ type: "text"; text: string }>;
};

type InvocationKnowledgeDelegate = {
  execute: (
    params: Record<string, unknown>,
  ) => Promise<InvocationKnowledgeToolResult>;
};

function formatKnowledgeToolResult(
  data: unknown,
): InvocationKnowledgeToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

function normalizeKnowledgeFactTypes(
  input: unknown,
  defaultTypes: readonly KnowledgeFactType[],
): KnowledgeFactType[] {
  if (input === undefined || input === null) {
    return [...defaultTypes];
  }
  const raw = Array.isArray(input)
    ? input
    : typeof input === "string"
      ? input.split(/[\s,]+/).filter(Boolean)
      : [];
  const normalized = raw.filter(
    (t): t is KnowledgeFactType =>
      typeof t === "string" &&
      (KNOWLEDGE_FACT_TYPES as readonly string[]).includes(t),
  );
  if (normalized.length !== raw.length || normalized.length === 0) {
    throw new Error(
      `Invalid fact_types/types. Expected one or more of: ${KNOWLEDGE_FACT_TYPES.join(", ")}`,
    );
  }
  return [...new Set(normalized)];
}

function parseKnowledgeRecallMaxTokens(input: unknown): number {
  if (input === undefined || input === null) {
    return DEFAULT_KNOWLEDGE_RECALL_MAX_TOKENS;
  }
  const n = Math.floor(Number(input));
  if (!Number.isFinite(n) || n < 1) {
    return DEFAULT_KNOWLEDGE_RECALL_MAX_TOKENS;
  }
  return n;
}

function createInvocationKnowledgeTools(opts: {
  apiUrl: string;
  apiToken: string | undefined;
  bankId: string;
  userAgent: string;
  guard: AuthorityGuardHandle;
}): Map<string, InvocationKnowledgeDelegate> {
  const baseClient = new HindsightClient({
    baseUrl: opts.apiUrl,
    apiKey: opts.apiToken,
    userAgent: opts.userAgent,
  });
  const invocationClient = withAuthorityGuardedClient(baseClient, opts.guard);
  const lowLevel = createClient(
    createConfig({
      baseUrl: opts.apiUrl,
      headers: {
        ...(opts.apiToken ? { Authorization: `Bearer ${opts.apiToken}` } : {}),
        "User-Agent": opts.userAgent,
      },
      fetch: opts.guard.guardedFetch,
    }),
  );
  const { bankId, guard } = opts;

  return new Map<string, InvocationKnowledgeDelegate>([
    [
      "agent_knowledge_list_pages",
      {
        async execute() {
          const resp = await sdk.listMentalModels({
            client: lowLevel,
            path: { bank_id: bankId },
            query: { detail: "metadata" },
          });
          guard.rethrowAuthorityError();
          if (resp.error) {
            throw new Error(
              `agent_knowledge_list_pages failed: ${JSON.stringify(resp.error)}`,
            );
          }
          return formatKnowledgeToolResult(resp.data);
        },
      },
    ],
    [
      "agent_knowledge_get_page",
      {
        async execute(params) {
          const resp = await sdk.getMentalModel({
            client: lowLevel,
            path: {
              bank_id: bankId,
              mental_model_id: String(params.page_id ?? ""),
            },
            query: { detail: "content" },
          });
          guard.rethrowAuthorityError();
          if (resp.error) {
            throw new Error(
              `agent_knowledge_get_page failed: ${JSON.stringify(resp.error)}`,
            );
          }
          return formatKnowledgeToolResult(resp.data);
        },
      },
    ],
    [
      "agent_knowledge_create_page",
      {
        async execute(params) {
          const resp = await sdk.createMentalModel({
            client: lowLevel,
            path: { bank_id: bankId },
            body: {
              id: String(params.page_id ?? ""),
              name: String(params.name ?? ""),
              source_query: String(params.source_query ?? ""),
              max_tokens: 4096,
              trigger: {
                ...KNOWLEDGE_PAGE_TRIGGER_DEFAULTS,
                fact_types: [...KNOWLEDGE_PAGE_TRIGGER_DEFAULTS.fact_types],
              },
            },
          });
          guard.rethrowAuthorityError();
          if (resp.error) {
            throw new Error(
              `agent_knowledge_create_page failed: ${JSON.stringify(resp.error)}`,
            );
          }
          return formatKnowledgeToolResult(resp.data);
        },
      },
    ],
    [
      "agent_knowledge_update_page",
      {
        async execute(params) {
          const result = await invocationClient.updateMentalModel(
            bankId,
            String(params.page_id ?? ""),
            {
              name: typeof params.name === "string" ? params.name : undefined,
              sourceQuery:
                typeof params.source_query === "string"
                  ? params.source_query
                  : undefined,
            },
          );
          guard.rethrowAuthorityError();
          return formatKnowledgeToolResult(result);
        },
      },
    ],
    [
      "agent_knowledge_delete_page",
      {
        async execute(params) {
          await invocationClient.deleteMentalModel(
            bankId,
            String(params.page_id ?? ""),
          );
          guard.rethrowAuthorityError();
          return formatKnowledgeToolResult({ success: true });
        },
      },
    ],
    [
      "memory_recall",
      {
        async execute(params) {
          if (params.memory_id !== undefined) {
            const id = normalizeNonEmptyString(params.memory_id);
            if (
              !id ||
              !/^[A-Za-z0-9_-]+$/.test(id) ||
              params.query !== undefined
            ) {
              throw new Error(
                "Pass either a search query or a single memory_id from a [memory:…] reference.",
              );
            }
            const response = await sdk.getMemory({
              client: lowLevel,
              path: { bank_id: bankId, memory_id: id },
            });
            guard.rethrowAuthorityError();
            if (response.error || response.data == null)
              throw new Error(
                "Unable to read the referenced memory in this bank.",
              );
            return formatKnowledgeToolResult(response.data);
          }
          if (!normalizeNonEmptyString(params.query))
            throw new Error("A query or memory_id is required.");
          const maxTokens = parseKnowledgeRecallMaxTokens(params.max_tokens);
          const types = normalizeKnowledgeFactTypes(
            params.fact_types ?? params.types,
            DEFAULT_KNOWLEDGE_RECALL_FACT_TYPES,
          );
          const result = await invocationClient.recall(
            bankId,
            String(params.query ?? ""),
            {
              maxTokens,
              types,
            },
          );
          guard.rethrowAuthorityError();
          return formatKnowledgeToolResult(result);
        },
      },
    ],
    [
      "memory_reflect",
      {
        async execute(params) {
          const factTypes = normalizeKnowledgeFactTypes(
            params.fact_types,
            DEFAULT_KNOWLEDGE_REFLECT_FACT_TYPES,
          );
          const parsedMaxTokens = Math.floor(Number(params.max_tokens ?? 1024));
          const maxTokens = Number.isFinite(parsedMaxTokens)
            ? Math.max(1, parsedMaxTokens)
            : 1024;
          const budget =
            params.budget === "mid" ||
            params.budget === "high" ||
            params.budget === "low"
              ? params.budget
              : "low";
          const resp = await retryOnCapacity(
            () =>
              sdk.reflect({
                client: lowLevel,
                path: { bank_id: bankId },
                body: {
                  query: String(params.query ?? ""),
                  budget,
                  max_tokens: maxTokens,
                  fact_types: [...factTypes],
                  include:
                    params.include_facts === true ? { facts: {} } : undefined,
                  exclude_mental_models:
                    typeof params.exclude_mental_models === "boolean"
                      ? params.exclude_mental_models
                      : undefined,
                },
              }),
            DEFAULT_MAX_ATTEMPTS,
          );
          guard.rethrowAuthorityError();
          if (resp.error) {
            throw new Error(
              `memory_reflect failed: ${JSON.stringify(resp.error)}`,
            );
          }
          return formatKnowledgeToolResult(resp.data);
        },
      },
    ],
    [
      "memory_store",
      {
        async execute(params) {
          const docId = String(params.title ?? "")
            .toLowerCase()
            .replace(/ /g, "-");
          const result = await invocationClient.retainBatch(
            bankId,
            [{ content: String(params.content ?? ""), document_id: docId }],
            { async: true },
          );
          guard.rethrowAuthorityError();
          return formatKnowledgeToolResult(result);
        },
      },
    ],
  ]);
}

/**
 * Structured payload for a knowledge tool result.
 *
 * The SDK returns the payload only as JSON text in `content[0].text`. OpenClaw's
 * Code Mode hands a tool result's `details` (and nothing else) to the guest as the
 * structured value, so `details: {}` made every knowledge tool look empty there
 * (#4308). Parse the text back into an object; a non-object payload is wrapped and
 * unparseable text yields `{}` as before.
 */
export function knowledgeToolDetails(result: unknown): Record<string, unknown> {
  const content = (result as { content?: unknown })?.content;
  const first = Array.isArray(content)
    ? (content[0] as { text?: unknown } | undefined)
    : undefined;
  const text = first?.text;
  if (typeof text !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { result: parsed };
  } catch {
    return {};
  }
}

export function registerKnowledgeTools(
  api: OpenClawPluginApi,
  config: PluginConfig,
) {
  if (!api.registerTool) return;
  const assertLiveToolAuthority = (ctx: OpenClawPluginToolContext<2>): void => {
    if (typeof ctx.assertInvocationCurrent !== "function") {
      throw new Error(
        "Plugin tool invocation authority is unavailable outside an admitted run or request",
      );
    }
    ctx.assertInvocationCurrent();
    ctx.assertMemoryAudienceCurrent?.();
  };

  // V2 tool factory: `create(ctx)` can run during metadata-only catalog
  // inspection when no admitted invocation is active, so live authority
  // checks and bank resolution run inside `execute()` across initialization,
  // synchronous HTTP transport dispatch (including retries), and result
  // release. (#13)
  const factory: OpenClawPluginToolFactory<2> = {
    contextVersion: 2,
    create(ctx: OpenClawPluginToolContext<2>) {
      const executeAuthorized = async (
        runOperation: (
          rawToolsByName: Map<string, InvocationKnowledgeDelegate>,
        ) => Promise<InvocationKnowledgeToolResult>,
      ) => {
        const guard = createAuthorityGuardHandle(() =>
          assertLiveToolAuthority(ctx),
        );
        guard.assertAuthority();
        const resolution = resolveMemoryBank(ctx, config);
        if (resolution.identityError !== undefined) {
          const message = `Hindsight knowledge tools skipped: ${resolution.identityError}`;
          return {
            content: [{ type: "text" as const, text: message }],
            details: { error: message },
          };
        }
        const options = buildClientOptions(detectExternalApi(config));
        const rawToolsByName = createInvocationKnowledgeTools({
          apiUrl: options.baseUrl,
          apiToken: options.apiKey,
          bankId: resolution.bankId,
          userAgent: USER_AGENT,
          guard,
        });

        guard.assertAuthority();
        let result: InvocationKnowledgeToolResult;
        try {
          result = await runOperation(rawToolsByName);
        } catch (err) {
          // Surface explicit invocation/audience revocation ahead of
          // downstream transport or abort errors when revoked in flight.
          guard.rethrowAuthorityError();
          guard.assertAuthority();
          throw err;
        }
        guard.rethrowAuthorityError();
        guard.assertAuthority();
        return { ...result, details: knowledgeToolDetails(result) };
      };

      const pageTool: AnyAgentTool = {
        name: KNOWLEDGE_PAGE_TOOL_DEFINITION.name,
        label: KNOWLEDGE_PAGE_TOOL_DEFINITION.label,
        description: KNOWLEDGE_PAGE_TOOL_DEFINITION.description,
        parameters: KNOWLEDGE_PAGE_TOOL_DEFINITION.parameters,
        async execute(_id: string, params: Record<string, unknown>) {
          return await executeAuthorized((rawToolsByName) =>
            executeKnowledgePageAction(rawToolsByName, params),
          );
        },
      };

      const memoryTools = catalogTools.map((definition): AnyAgentTool => ({
        ...definition,
        async execute(_id: string, params: Record<string, unknown>) {
          return await executeAuthorized(async (rawToolsByName) => {
            const delegate = rawToolsByName.get(definition.name);
            if (!delegate) {
              throw new Error(`Underlying tool ${definition.name} not found`);
            }
            return await delegate.execute(params);
          });
        },
      }));

      return [...memoryTools, pageTool];
    },
  };

  api.registerTool(factory, {
    names: [...REGISTERED_KNOWLEDGE_TOOL_NAMES],
    optional: false,
  });
  log.info("knowledge tools registered");
}
