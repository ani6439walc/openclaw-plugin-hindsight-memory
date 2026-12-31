import { createJsonSchemaValidatorProvider } from "openclaw/plugin-sdk/json-schema-validator";
import { createRequire } from "module";
import type { PluginConfig, OpenClawPluginApi } from "./types.js";
import {
  normalizeAgentBankMap,
  normalizeNonEmptyString,
} from "./bank-routing.js";
import { resolveDecisionConfig } from "./recall-decision-gate.js";
import { resolveSemanticDedupConfig } from "./recall-semantic-dedup.js";
const DEFAULT_RECALL_TIMEOUT_MS = 10_000;
const configValidator = createJsonSchemaValidatorProvider({
  dialect: "draft7",
  formats: new Map(),
}).getValidator(
  createRequire(import.meta.url)("../openclaw.plugin.json").configSchema,
);

export function getPluginConfig(api: Pick<OpenClawPluginApi, "pluginConfig">) {
  return parsePluginConfig(api.pluginConfig);
}

function parsePluginConfig(raw: unknown = {}) {
  if (!configValidator.check(raw)) {
    const details = configValidator
      .errors(raw)
      .map((error) =>
        [
          error.instancePath || "config",
          error.message,
          error.params?.additionalProperties,
        ]
          .filter(Boolean)
          .join(" "),
      );
    throw new Error("Invalid hindsight-memory config: " + details.join("; "));
  }
  const { baseUrl, apiKey, bank, recall, retain, logging } =
    raw as PluginConfig;
  return {
    baseUrl,
    apiKey,
    bank: {
      defaultId: bank?.defaultId?.trim() || "openclaw",
      agentMap: normalizeAgentBankMap(bank?.agentMap) ?? {},
    },
    recall: {
      ...recall,
      turnContextMode: recall?.turnContextMode ?? "hook",
      budget: recall?.budget ?? "mid",
      maxTokens: recall?.maxTokens ?? 1024,
      types: recall?.types ?? ["observation"],
      contextTurns: recall?.contextTurns ?? 1,
      maxQueryChars: recall?.maxQueryChars ?? 800,
      minTriggerChars: recall?.minTriggerChars ?? 5,
      timeoutMs: recall?.timeoutMs ?? DEFAULT_RECALL_TIMEOUT_MS,
      skipSessions: recall?.skipSessions ?? [],
      decision: resolveDecisionConfig(recall?.decision),
      summary: {
        enabled: recall?.summary?.enabled ?? false,
        model: normalizeNonEmptyString(recall?.summary?.model),
      },
      semanticDedup: resolveSemanticDedupConfig(recall?.semanticDedup),
    },
    retain: {
      everyNTurns: retain?.everyNTurns ?? 1,
      overlapTurns: retain?.overlapTurns ?? 0,
      documentRotation: retain?.documentRotation ?? "none",
      skipSessions: retain?.skipSessions ?? [],
    },
    logging: {
      level: logging?.level ?? "info",
    },
  } satisfies PluginConfig;
}

export type ResolvedConfig = ReturnType<typeof parsePluginConfig>;
