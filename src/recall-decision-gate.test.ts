import { afterEach, expect, it, vi } from "vitest";
import * as logger from "./logger.js";
import { evaluateRecallDecision } from "./recall-decision-gate.js";

afterEach(() => vi.restoreAllMocks());

it.each([
  ["not-configured", "not-configured"],
  ["disabled", "disabled"],
  ["unsupported-input", "unsupported-input"],
  ["private user input", "unknown"],
])("logs only the unavailable reason code (%s)", async (reason, diagnostic) => {
  const debug = vi.spyOn(logger, "verbose").mockImplementation(() => {});
  const evaluate = vi.fn().mockResolvedValue({ status: "unavailable", reason });
  const result = await evaluateRecallDecision(
    { evaluate },
    "private user input",
    [{ role: "assistant", text: "private conversation history" }],
    { agentId: "main", timeoutMs: 500, signal: new AbortController().signal },
  );
  expect(result).toStrictEqual({ status: "fallback", reason: "unavailable" });
  expect(debug.mock.calls).toEqual([[`decision unavailable: ${diagnostic}`]]);
});
