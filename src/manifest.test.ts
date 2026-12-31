import { REGISTERED_KNOWLEDGE_TOOL_NAMES } from "./knowledge-tools.js";
import { getPluginConfig } from "./config.js";
import { detectExternalApi } from "./client.js";
import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { createJsonSchemaValidatorProvider } from "openclaw/plugin-sdk/json-schema-validator";

const __dirname = dirname(fileURLToPath(import.meta.url));
const manifestPath = resolve(__dirname, "..", "openclaw.plugin.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const { configSchema, uiHints } = manifest;
const validator = createJsonSchemaValidatorProvider({
  dialect: "draft7",
  formats: new Map(),
}).getValidator(configSchema);

describe("plugin manifest and runtime config", () => {
  it("declares the host activation, tool and secret contracts", () => {
    expect(manifest.id).toBe("hindsight-memory");
    expect(manifest.kind).toBe("memory");
    expect(manifest.activation).toEqual({ onStartup: true });
    expect(manifest.categories).toEqual(["memory"]);
    expect(manifest.contracts.tools).toEqual(REGISTERED_KNOWLEDGE_TOOL_NAMES);
    expect(manifest.configContracts.secretInputs.paths).toEqual([
      { path: "apiKey", expected: "string" },
    ]);
    expect(Object.keys(configSchema.properties)).toEqual([
      "baseUrl",
      "apiKey",
      "bank",
      "recall",
      "retain",
      "logging",
    ]);
  });

  it("closes each schema object and matches runtime defaults and UI paths", () => {
    const defaults = getPluginConfig({});
    const paths: string[] = [];
    function visit(schema: typeof configSchema, path: string[]) {
      if (schema.properties || schema.patternProperties)
        expect(schema.additionalProperties).toBe(false);
      if ("default" in schema)
        expect(defaults).toHaveProperty(path, schema.default);
      if (path.length) paths.push(path.join("."));
      if (path[0] === "apiKey") return;
      for (const [key, child] of Object.entries(schema.properties ?? {}))
        visit(child, [...path, key]);
    }
    visit(configSchema, []);
    expect(Object.keys(uiHints).sort()).toEqual(paths.sort());
  });

  it.each([
    "hindsightApiUrl",
    "hindsightApiToken",
    "dynamicBankId",
    "dynamicBankGranularity",
    "bankId",
    "agentBankMap",
    "turnContextMode",
    "recallBudget",
    "recallMaxTokens",
    "recallTopK",
    "recallTypes",
    "preferObservations",
    "recallMinScores",
    "recallRoles",
    "recallContextTurns",
    "recallMaxQueryChars",
    "minTriggerChars",
    "recallTimeoutMs",
    "recallPromptPreamble",
    "scope",
    "decision",
    "summary",
    "retainRoles",
    "retainToolCalls",
    "retainEveryNTurns",
    "retainOverlapTurns",
    "retainDocumentRotation",
    "retainTags",
    "retainSource",
    "retainContext",
    "retainQueuePath",
    "retainQueueMaxAgeMs",
    "retainQueueFlushIntervalMs",
    "logLevel",
    "logSummaryIntervalMs",
    "debugPerfTiming",
    "bankMission",
    "retainMission",
    "observationsMission",
    "retainExtractionMode",
    "enableObservations",
    "enableAutoConsolidation",
    "dispositionSkepticism",
    "dispositionLiteralism",
    "dispositionEmpathy",
    "entityLabels",
    "bankIdPrefix",
    "debug",
    "retainFormat",
    "recallInjectionPosition",
    "senderPrefixPattern",
    "unknownSetting",
    "enableTools",
    "enableKnowledgeTools",
    "autoRecall",
    "autoRetain",
    "excludeProviders",
    "ignoreSessionPatterns",
    "statelessSessionPatterns",
    "skipStatelessSessions",
    "operationalSessionPolicy",
    "decisionGate",
    "semanticDedup",
    "recallSemanticDedup",
  ])("rejects obsolete or unknown root field %s", (key) => {
    const pluginConfig = { [key]: true };
    expect(validator.check(pluginConfig)).toBe(false);
    expect(() => getPluginConfig({ pluginConfig })).toThrow(key);
  });

  it.each([
    { bank: { granularity: ["agent"] } },
    { bank: { dynamic: false } },
    { bank: { id: "x" } },
    { recall: { roles: ["user"] } },
    { recall: { preamble: "text" } },
    { recall: { preferObservations: true } },
    { retain: { toolCalls: true } },
    { retain: { roles: ["user"] } },
    { retain: { tags: [] } },
    { retain: { source: "x" } },
    { retain: { context: "x" } },
    { retain: { queue: {} } },
    { logging: { summaryIntervalMs: 0 } },
    { logging: { perfTiming: false } },
    { bank: { unknown: 1 } },
    { bank: { agentMap: { other: 42 } } },
    { recall: { unknown: true } },
    { recall: { minScores: { other: 0 } } },
    { recall: { minScores: { semantic: 1.1 } } },
    { recall: { decision: { contextTurns: 1 } } },
    { recall: { summary: { other: 1 } } },
    { retain: { unknown: true } },
    { retain: { queue: { other: 1 } } },
    { logging: { extra: true } },
    { apiKey: { source: "env", id: "TEST", extra: true } },
    { apiKey: {} },
    { recall: { skipSessions: [""] } },
    { retain: { skipSessions: "**" } },
    { recall: { minTriggerChars: 0 } },
    { recall: { timeoutMs: 999 } },
    { recall: { topK: 1.5 } },
    { recall: { turnContextMode: "invalid" } },
    { recall: { preferObservations: "true" } },
    { recall: { decision: { threshold: 1.01 } } },
    { recall: { decision: { timeoutMs: 99 } } },
    { recall: { decision: { timeoutMs: 30001 } } },
    { recall: { decision: { minChars: 0 } } },
    { recall: { semanticDedup: { unknown: true } } },
    { recall: { semanticDedup: { mode: "off" } } },
    { recall: { semanticDedup: { threshold: -0.01 } } },
    { recall: { semanticDedup: { threshold: 1.01 } } },
    { recall: { semanticDedup: { maxPairs: 0 } } },
    { recall: { semanticDedup: { maxPairs: 17 } } },
    { recall: { semanticDedup: { maxPairs: 2.5 } } },
    { recall: { semanticDedup: { timeoutMs: 99 } } },
    { recall: { semanticDedup: { timeoutMs: 10001 } } },
    { recall: { semanticDedup: { totalBudgetMs: 99 } } },
    { recall: { semanticDedup: { totalBudgetMs: 15001 } } },
    { retain: { documentRotation: "daily" } },
    { retain: { toolCalls: 1 } },
    { retain: { queue: { path: 42 } } },
    { logging: { perfTiming: "debug" } },
  ])("rejects malformed nested settings %j", (pluginConfig) => {
    expect(validator.check(pluginConfig)).toBe(false);
    expect(() => getPluginConfig({ pluginConfig })).toThrow(
      /Invalid hindsight-memory config/,
    );
  });

  it("prefers configured credentials and fails closed on an unresolved live reference", () => {
    const env = {
      HINDSIGHT_API_URL: "https://from-env.test",
      HINDSIGHT_API_TOKEN: "fallback",
    };
    expect(detectExternalApi({}, env)).toEqual({
      apiUrl: env.HINDSIGHT_API_URL,
      apiToken: "fallback",
    });
    expect(
      detectExternalApi(
        { baseUrl: "https://configured.test", apiKey: "resolved" },
        env,
      ),
    ).toEqual({ apiUrl: "https://configured.test", apiToken: "resolved" });
    expect(() =>
      detectExternalApi({ apiKey: { source: "env", id: "OTHER_KEY" } }, env),
    ).toThrow(/unresolved/);
  });

  it("preserves connection, routing, recall, retention and logging overrides", () => {
    const pluginConfig = {
      baseUrl: "https://hindsight.test",
      apiKey: { source: "env", provider: "default", id: "HINDSIGHT_API_TOKEN" },
      bank: { defaultId: "shared", agentMap: { research: "team" } },
      recall: {
        skipSessions: ["**:cron:**"],
        topK: 3,
        turnContextMode: "auto",
        minScores: { final: null },
        decision: {
          enabled: true,
          threshold: 0.8,
          timeoutMs: 500,
          minChars: 3,
        },
        semanticDedup: {
          enabled: true,
          mode: "shadow",
          threshold: 0.9,
          maxPairs: 6,
          timeoutMs: 600,
          totalBudgetMs: 1200,
        },
        summary: { enabled: true, model: "provider/model" },
      },
      retain: {
        skipSessions: ["**:subagent:**"],
      },
      logging: { level: "debug" },
    };
    expect(validator.check(pluginConfig)).toBe(true);
    expect(getPluginConfig({ pluginConfig })).toMatchObject(pluginConfig);
  });
});
