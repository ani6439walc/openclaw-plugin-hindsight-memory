/** Exercise the published client transport against a synthetic loopback server. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createServer, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  OpenClawPluginApi,
  OpenClawPluginService,
  PluginHookHandler,
} from "./types.js";

const plugin = (await import("./index.js")).default;

let server: Server;
let service: OpenClawPluginService;
let hook: PluginHookHandler<"before_prompt_build">;
let directory: string;
let requests: number;
let respond: (response: ServerResponse) => void;
const memory = {
  results: [
    { id: "fixture", text: "A fixture observation", type: "observation" },
  ],
};
const ctx = {
  agentId: "main",
  sessionKey: "agent:main:telegram:direct:test-user",
  messageProvider: "telegram",
  channelId: "test-user",
  senderId: "test-user",
};
function recall() {
  return hook(
    {
      currentUserMessage: "What was the project decision?",
      prompt: "What was the project decision?",
      messages: [],
    },
    ctx,
  );
}
function json(response: ServerResponse, body: unknown, status = 200) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "hindsight-recall-http-"));
  vi.stubEnv("OPENCLAW_STATE_DIR", directory);
  requests = 0;
  respond = (response) => json(response, memory);
  server = createServer(async (request, response) => {
    // Consume the whole request before responding, as the real API does.
    for await (const _chunk of request) {
      /* drain */
    }
    if (request.url?.endsWith("/recall")) {
      requests++;
      respond(response);
    } else {
      json(response, {
        api_version: "1.3.1",
        features: { store_document_text: true },
      });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("No test listener");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const nativeFetch = globalThis.fetch;
  vi.stubGlobal("fetch", ((input, options) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith(`${baseUrl}/`))
      throw new Error("Unexpected external request in fixture");
    return nativeFetch(input, options);
  }) as typeof fetch);
  const api: OpenClawPluginApi = {
    config: {},
    pluginConfig: {
      baseUrl: baseUrl,
      bank: { agentMap: { main: "test-bank" } },
      retain: {
        skipSessions: ["**"],
      },
      recall: { timeoutMs: 1000 },
      logging: { level: "error" },
    },
    registerService: (registered) => {
      service = registered;
    },
    on: (name, handler) => {
      if (name === "before_prompt_build") hook = handler;
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  };
  plugin.register!(api);
  await service.start();
});
afterEach(async () => {
  await service.stop();
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(directory, { recursive: true, force: true });
});

it("disconnects an unanswered HTTP recall when its deadline expires", async () => {
  let disconnected = false;
  respond = (response) => {
    response.on("close", () => {
      disconnected = true;
    });
  };
  expect(await recall()).toBeUndefined();
  await vi.waitFor(() => expect(disconnected).toBe(true));
  expect(requests).toBe(1);
});
