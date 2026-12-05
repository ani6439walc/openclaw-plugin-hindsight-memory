import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { createJsonSchemaValidatorProvider } from "openclaw/plugin-sdk/json-schema-validator";
import { getPluginConfig, REGISTERED_KNOWLEDGE_TOOL_NAMES } from "./index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const manifestPath = resolve(__dirname, "..", "openclaw.plugin.json");
const typesPath = resolve(__dirname, "types.ts");

function extractPluginConfigKeys(): Set<string> {
  const src = readFileSync(typesPath, "utf-8");
  const block = src.match(/export interface PluginConfig\s*\{([\s\S]*?)^\}/m);
  if (!block)
    throw new Error("Could not locate PluginConfig interface in types.ts");
  // Capture identifier before `?:` or `:` at the start of a property line.
  // Matches lines like `  fooBar?: number;` and skips JSDoc / nested objects.
  const keys = new Set<string>();
  for (const match of block[1].matchAll(/^\s*(\w+)\??:\s*/gm)) {
    keys.add(match[1]);
  }
  return keys;
}

describe("openclaw.plugin.json", () => {
  it("is valid JSON", () => {
    const raw = readFileSync(manifestPath, "utf-8");
    expect(() => JSON.parse(raw)).not.toThrow();
  });

  it("has required top-level fields", () => {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
    expect(manifest.id).toBe("hindsight-memory");
    expect(manifest.name).toBeTypeOf("string");
    expect(manifest.configSchema).toBeDefined();
    expect(manifest.configSchema.properties).toBeDefined();
  });

  it("declares intentional memory startup activation", () => {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
    expect(manifest.kind).toBe("memory");
    expect(manifest.categories).toEqual(["memory"]);
    expect(manifest.activation).toEqual({ onStartup: true });
  });

  it("defaults recalled memories to user context", () => {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
    expect(
      manifest.configSchema.properties.recallInjectionPosition.default,
    ).toBe("user");
  });

  it("declares every PluginConfig field in configSchema and uiHints", () => {
    // Manifest must stay in sync with the runtime type or OpenClaw's strict
    // schema validation (additionalProperties: false) will reject user config
    // for fields the plugin actually accepts. (#1443 was the same drift class
    // applied to our internal whitelist.)
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
    const schemaKeys = new Set<string>(
      Object.keys(manifest.configSchema.properties),
    );
    const uiKeys = new Set<string>(Object.keys(manifest.uiHints ?? {}));
    const typeKeys = extractPluginConfigKeys();

    const missingFromSchema = [...typeKeys].filter((k) => !schemaKeys.has(k));
    const missingFromUi = [...typeKeys].filter((k) => !uiKeys.has(k));
    const extraInSchema = [...schemaKeys].filter((k) => !typeKeys.has(k));

    expect(
      missingFromSchema,
      "PluginConfig fields missing from configSchema",
    ).toEqual([]);
    expect(missingFromUi, "PluginConfig fields missing from uiHints").toEqual(
      [],
    );
    expect(
      extraInSchema,
      "configSchema declares fields not in PluginConfig",
    ).toEqual([]);
  });

  it("validates a strict schema and only declares the remote API token as a secret", () => {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
    expect(manifest.configSchema.additionalProperties).toBe(false);
    expect(manifest.configContracts.secretInputs.paths).toEqual([
      { path: "hindsightApiToken", expected: "string" },
    ]);
  });

  it("declares contracts.tools matching registered knowledge tool names", () => {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
    expect(manifest.contracts.tools).toEqual(REGISTERED_KNOWLEDGE_TOOL_NAMES);
  });
});

describe("decision configuration", () => {
  const { configSchema, uiHints } = JSON.parse(
    readFileSync(manifestPath, "utf-8"),
  );
  const validator = createJsonSchemaValidatorProvider({
    dialect: "draft7",
    formats: new Map(),
  }).getValidator(configSchema);
  const defaults = {
    enabled: false,
    threshold: 0.5,
    timeoutMs: 1500,
    minChars: 2,
  };

  it("uses the same defaults in the SDK manifest and runtime", () => {
    expect(validator.check({})).toBe(true);
    expect(validator.check({ decision: {} })).toBe(true);
    expect(getPluginConfig({}).decision).toEqual(defaults);
    expect(
      getPluginConfig({ pluginConfig: { decision: {} } }).decision,
    ).toEqual(defaults);
    expect(Object.keys(configSchema.properties.decision.properties)).toEqual(
      Object.keys(defaults),
    );
    for (const [key, value] of Object.entries(defaults)) {
      expect(configSchema.properties.decision.properties[key].default).toBe(
        value,
      );
      expect(uiHints[`decision.${key}`]?.label).toBeTypeOf("string");
    }
  });

  it("rejects the former decisionGate key without a runtime alias", () => {
    const pluginConfig = { decisionGate: { enabled: true } };
    expect(validator.check(pluginConfig)).toBe(false);
    expect(validator.check({ ...pluginConfig, decision: {} })).toBe(false);
    expect(uiHints).not.toHaveProperty("decisionGate");
    expect(getPluginConfig({ pluginConfig }).decision).toEqual(defaults);
  });

  it("rejects the removed decision.contextTurns setting", () => {
    const pluginConfig = { decision: { contextTurns: 2 } };
    expect(validator.check(pluginConfig)).toBe(false);
    expect(uiHints).not.toHaveProperty(["decision.contextTurns"]);
    expect(getPluginConfig({ pluginConfig }).decision).toEqual(defaults);
  });

  it.each([
    {
      enabled: false,
      threshold: 0,
      timeoutMs: 100,
      minChars: 1,
    },
    {
      enabled: true,
      threshold: 1,
      timeoutMs: 30_000,
      minChars: 15,
    },
  ])("accepts valid settings %j", (decision) => {
    expect(validator.check({ decision })).toBe(true);
    expect(getPluginConfig({ pluginConfig: { decision } }).decision).toEqual(
      decision,
    );
  });

  it.each([
    ["enabled", "true"],
    ["threshold", "0.5"],
    ["threshold", -0.01],
    ["threshold", 1.01],
    ["threshold", NaN],
    ["threshold", Infinity],
    ["timeoutMs", 99],
    ["timeoutMs", 30_001],
    ["timeoutMs", 1500.5],
    ["timeoutMs", "1500"],
    ["minChars", 0],
    ["minChars", 2.5],
    ["minChars", "2"],
    ["unsupported", true],
  ])(
    "rejects %s=%s at the manifest and defaults invalid runtime values",
    (key, value) => {
      const pluginConfig = { decision: { [key]: value } };
      expect(validator.check(pluginConfig)).toBe(false);
      expect(getPluginConfig({ pluginConfig }).decision).toEqual(defaults);
    },
  );

  it.each([null, false, 1, "enabled", []])(
    "rejects non-object gate config %j",
    (decision) => {
      const pluginConfig = { decision };
      expect(validator.check(pluginConfig)).toBe(false);
      expect(getPluginConfig({ pluginConfig }).decision).toEqual(defaults);
    },
  );
});

describe("turnContextMode configuration", () => {
  const { configSchema } = JSON.parse(readFileSync(manifestPath, "utf-8"));
  const validator = createJsonSchemaValidatorProvider({
    dialect: "draft7",
    formats: new Map(),
  }).getValidator(configSchema);
  it("defaults to hook in runtime and manifest", () => {
    expect(configSchema.properties.turnContextMode.default).toBe("hook");
    expect(getPluginConfig({}).turnContextMode).toBe("hook");
  });
  it.each(["hook", "auto", "context-engine"])(
    "accepts %s",
    (turnContextMode) => {
      expect(validator.check({ turnContextMode })).toBe(true);
      expect(
        getPluginConfig({ pluginConfig: { turnContextMode } }).turnContextMode,
      ).toBe(turnContextMode);
    },
  );
  it.each(["", "invalid", false, 0, null, {}])(
    "rejects %j",
    (turnContextMode) => {
      expect(validator.check({ turnContextMode })).toBe(false);
      expect(() =>
        getPluginConfig({ pluginConfig: { turnContextMode } }),
      ).toThrow(/turnContextMode/);
    },
  );
});
