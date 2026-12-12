import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import plugin from "../dist/index.js";
const manifest = JSON.parse(
  await readFile(new URL("../openclaw.plugin.json", import.meta.url)),
);
assert.equal(plugin.id, manifest.id);
const hooks = new Set();
let service, toolNames, dispose;
plugin.register({
  config: {},
  pluginConfig: {},
  on(name) {
    hooks.add(name);
  },
  registerService(value) {
    service = value;
  },
  registerTool(factory) {
    toolNames = factory.create({}).map((t) => t.name);
  },
  lifecycle: {
    onDispose(fn) {
      dispose = fn;
    },
  },
});
assert.equal(service.id, manifest.id);
assert.deepEqual(toolNames, manifest.contracts.tools);
assert.deepEqual(
  hooks,
  new Set(["agent_end", "session_end", "before_prompt_build"]),
);
dispose();
await service.stop();
