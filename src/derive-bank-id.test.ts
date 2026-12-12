import { expect, it } from "vitest";
import {
  deriveBankId,
  resolveBankIdForKnowledgeTools,
} from "./bank-routing.js";
const config = { bank: { defaultId: "fallback", agentMap: { "a/b": "team" } } };
it("prefers the explicit agent, then the session agent, then the default", () => {
  expect(
    deriveBankId({ agentId: "a/b", sessionKey: "agent:other:main" }, config),
  ).toBe("team");
  expect(deriveBankId({ sessionKey: "agent:b/c:main" }, config)).toBe("b%2Fc");
  expect(deriveBankId(undefined, config)).toBe("fallback");
  expect(deriveBankId(undefined, {})).toBe("openclaw");
  expect(deriveBankId({ agentId: "constructor" }, config)).toBe("constructor");
});
it("validates supplied audiences on mapped agents and requires a non-session agent", () => {
  for (const memoryAudience of [
    null,
    {},
    { kind: "owner-private", agentId: "other" },
    { kind: "conversation", agentId: "a/b", sessionKey: "agent:a/b:main" },
  ]) {
    expect(
      resolveBankIdForKnowledgeTools(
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
    resolveBankIdForKnowledgeTools(
      {
        memoryAudience: { kind: "owner-private", agentId: "unmapped" },
      } as never,
      config,
    ).identityError,
  ).toMatch(/missing agent/);
});
