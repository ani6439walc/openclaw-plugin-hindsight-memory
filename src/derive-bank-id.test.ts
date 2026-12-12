import { expect, it } from "vitest";
import { resolveMemoryBank } from "./bank-routing.js";
const config = { bank: { defaultId: "fallback", agentMap: { "a/b": "team" } } };
it("accepts a mapped session agent or explicit non-session agent and rejects unidentified calls", () => {
  expect(resolveMemoryBank({ sessionKey: "agent:a/b:main" }, config)).toEqual({
    bankId: "team",
  });
  expect(resolveMemoryBank({ agentId: "b/c" }, config)).toEqual({
    bankId: "b%2Fc",
  });
  expect(resolveMemoryBank({ agentId: "constructor" }, config)).toEqual({
    bankId: "constructor",
  });
  expect(resolveMemoryBank(undefined, config)).toEqual({
    identityError: expect.stringMatching(/missing agent/),
  });
  expect(
    resolveMemoryBank({ sessionId: "active", agentId: "bot" }, config),
  ).toEqual({ identityError: expect.stringMatching(/memoryAudience/) });
});
it("validates supplied audiences on mapped agents and requires a non-session agent", () => {
  for (const memoryAudience of [
    null,
    {},
    { kind: "owner-private", agentId: "other" },
    { kind: "conversation", agentId: "a/b", sessionKey: "agent:a/b:main" },
  ]) {
    expect(
      resolveMemoryBank(
        {
          agentId: "a/b",
          sessionKey: "agent:a/b:main",
          memoryAudience,
        } as never,
        config,
      ).identityError,
    ).toBeTruthy();
  }
  expect(
    resolveMemoryBank(
      {
        memoryAudience: { kind: "owner-private", agentId: "unmapped" },
      } as never,
      config,
    ).identityError,
  ).toMatch(/missing agent/);
});

it.each([
  "main",
  "dashboard:ui",
  "cron:job",
  "heartbeat:tick",
  "subagent:worker",
])("keeps an internal %s session in the private agent bank", (suffix) =>
  expect(
    resolveMemoryBank(
      {
        sessionKey: "agent:bot:" + suffix,
        memoryAudience: { kind: "owner-private", agentId: "bot" },
      },
      {},
    ),
  ).toEqual({ bankId: "bot" }),
);
