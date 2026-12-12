import type {
  MemoryAudience,
  OpenClawPluginToolContext,
  PluginConfig,
  PluginHookAgentContext,
} from "./types.js";
import * as log from "./logger.js";
interface ParsedSessionKey {
  agentId?: string;
  provider?: string;
  channel?: string;
}

export function parseSessionKey(sessionKey: string): ParsedSessionKey {
  const parts = sessionKey.split(":");
  if (parts[0] !== "agent" || parts.length < 3 || !parts[1]?.trim()) return {};
  if (parts.length === 3 && parts[2] === "main") {
    return {
      agentId: parts[1],
      provider: "main",
      channel: "main",
    };
  }
  // OpenClaw's Control UI creates `agent:<id>:dashboard:<opaque-id>` keys.
  // Recover only the agent identity: "dashboard" is a session namespace, not
  // a delivery provider or chat identifier.
  if (parts.length >= 4 && parts[2] === "dashboard") {
    return {
      agentId: parts[1],
    };
  }
  if (
    parts.length >= 4 &&
    ["cron", "heartbeat", "subagent"].includes(parts[2])
  ) {
    return {
      agentId: parts[1],
      provider: parts[2],
      channel: parts.slice(3).join(":"),
    };
  }
  if (parts.length < 5) return { agentId: parts[1] };
  // parts[1] = agentId, parts[2] = provider, parts[3] = channelType, parts[4..] = channelId + extras
  return {
    agentId: parts[1],
    provider: parts[2],
    // Rejoin from channelType onward as the channel identifier (e.g. "group:-1003825475854:topic:42")
    channel: parts.slice(3).join(":"),
  };
}
export function normalizeNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
export function resolveSessionIdentity(
  ctx: PluginHookAgentContext | undefined,
): PluginHookAgentContext | undefined {
  if (!ctx) return undefined;

  const sessionParsed = ctx.sessionKey ? parseSessionKey(ctx.sessionKey) : {};
  const messageProvider =
    normalizeNonEmptyString(ctx.messageProvider) ||
    normalizeNonEmptyString(ctx.channel) ||
    sessionParsed.provider;
  return {
    ...ctx,
    agentId: normalizeNonEmptyString(ctx.agentId) ?? sessionParsed.agentId,
    messageProvider,
    channelId:
      normalizeNonEmptyString(ctx.channelId) ??
      sessionParsed.channel ??
      ctx.chatId ??
      ctx.channelContext?.chat?.id,
    senderId:
      normalizeNonEmptyString(ctx.senderId) ??
      normalizeNonEmptyString(ctx.channelContext?.sender?.id),
  };
}
export function normalizeAgentBankMap(
  input: unknown,
): Record<string, string> | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input))
    return undefined;

  const normalized: Record<string, string> = Object.create(null);
  const dropped: string[] = [];
  for (const [agentId, bankId] of Object.entries(
    input as Record<string, unknown>,
  )) {
    const trimmedAgentId = agentId.trim();
    const trimmedBank = typeof bankId === "string" ? bankId.trim() : "";
    if (!trimmedAgentId || !trimmedBank) {
      dropped.push(agentId);
      continue;
    }
    // Key on the trimmed id. Storing the raw key would keep an entry that can
    // never match a resolved agent id — inert rather than wrong, and silent.
    normalized[trimmedAgentId] = trimmedBank;
  }

  // Silently dropped config keys have bitten this plugin before (#1443), so say so.
  if (dropped.length > 0) {
    log.warn(
      `bank.agentMap: ignoring ${dropped.length} entr${dropped.length === 1 ? "y" : "ies"} with a missing or blank bank id (${dropped.join(", ")})`,
    );
  }

  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function mappedBankIdForAgent(
  agentId: string | undefined,
  config: PluginConfig,
) {
  const map = config.bank?.agentMap;
  if (agentId && map && Object.hasOwn(map, agentId))
    return normalizeNonEmptyString(map[agentId]);
}
function externalChannelScope(
  provider?: string,
  channel?: string,
): string | undefined {
  if (
    !channel ||
    channel === "main" ||
    (provider && ["main", "cron", "heartbeat", "subagent"].includes(provider))
  )
    return undefined;
  return provider ? `${provider}:${channel}` : channel;
}
function bankForScope(
  agent: string | undefined,
  scope: string | undefined,
  config: PluginConfig,
): string {
  if (!agent) return config.bank?.defaultId?.trim() || "openclaw";
  const mapped = mappedBankIdForAgent(agent, config);
  if (mapped) return mapped;
  const privateBank = encodeURIComponent(agent);
  return scope ? `${privateBank}::${encodeURIComponent(scope)}` : privateBank;
}

export function deriveBankId(
  ctx: PluginHookAgentContext | undefined,
  config: PluginConfig,
): string {
  const parsed = ctx?.sessionKey ? parseSessionKey(ctx.sessionKey) : {};
  // A host key includes the channel type and topic even when channelId is just a native ID.
  const scope =
    externalChannelScope(parsed.provider, parsed.channel) ??
    externalChannelScope(
      normalizeNonEmptyString(ctx?.messageProvider) ??
        normalizeNonEmptyString(ctx?.channel) ??
        parsed.provider,
      normalizeNonEmptyString(ctx?.channelId) ??
        normalizeNonEmptyString(ctx?.chatId) ??
        normalizeNonEmptyString(ctx?.channelContext?.chat?.id),
    );
  return bankForScope(
    normalizeNonEmptyString(ctx?.agentId) ?? parsed.agentId,
    scope,
    config,
  );
}
interface KnowledgeToolBankResolution {
  bankId: string;
  resolvedCtx: PluginHookAgentContext | undefined;
  identityError?: string;
}

function validateMemoryAudienceForToolContext(
  audience: MemoryAudience | undefined,
  ctxAgentId: string | undefined,
  ctxSessionKey: string | undefined,
): string | undefined {
  if (audience === undefined) return undefined;
  if (!audience || typeof audience !== "object") {
    return "Hindsight knowledge tools skipped: malformed memoryAudience.";
  }
  const audienceAgentId = normalizeNonEmptyString(audience.agentId);
  if (!audienceAgentId) {
    return "Hindsight knowledge tools skipped: memoryAudience is missing agentId.";
  }
  if (ctxAgentId && ctxAgentId !== audienceAgentId) {
    return "Hindsight knowledge tools skipped: memoryAudience agent does not match tool context agent.";
  }
  const parsedCtxAgentId = ctxSessionKey
    ? parseSessionKey(ctxSessionKey).agentId
    : undefined;
  if (parsedCtxAgentId && parsedCtxAgentId !== audienceAgentId) {
    return "Hindsight knowledge tools skipped: memoryAudience agent does not match session key agent.";
  }
  if (audience.kind === "owner-private") {
    return undefined;
  }
  if (audience.kind === "conversation") {
    if (!ctxSessionKey) {
      return "Hindsight knowledge tools skipped: conversation memoryAudience requires an active session context.";
    }
    const audienceSessionKey = normalizeNonEmptyString(audience.sessionKey);
    const audienceSessionId = normalizeNonEmptyString(audience.sessionId);
    if (!audienceSessionKey || !audienceSessionId) {
      return "Hindsight knowledge tools skipped: conversation memoryAudience is missing sessionKey or sessionId.";
    }
    const parsedAudienceAgentId = parseSessionKey(audienceSessionKey).agentId;
    if (parsedAudienceAgentId && parsedAudienceAgentId !== audienceAgentId) {
      return "Hindsight knowledge tools skipped: conversation memoryAudience sessionKey does not match its agentId.";
    }
    return undefined;
  }
  return "Hindsight knowledge tools skipped: unsupported memoryAudience kind.";
}

export function resolveBankIdForKnowledgeTools(
  ctx: OpenClawPluginToolContext,
  config: PluginConfig,
): KnowledgeToolBankResolution {
  const agentId = normalizeNonEmptyString(ctx.agentId);
  const sessionKey = normalizeNonEmptyString(ctx.sessionKey);
  const audience = ctx.memoryAudience;
  const resolvedCtx = resolveSessionIdentity({
    agentId: normalizeNonEmptyString(audience?.agentId) ?? agentId,
    sessionKey,
  });
  let identityError = validateMemoryAudienceForToolContext(
    audience,
    agentId,
    sessionKey,
  );
  if (!identityError && !mappedBankIdForAgent(resolvedCtx?.agentId, config)) {
    if ((sessionKey || normalizeNonEmptyString(ctx.sessionId)) && !audience)
      identityError =
        "Hindsight knowledge tools skipped: missing host-prepared memoryAudience for session.";
    if (!sessionKey && !agentId)
      identityError =
        "Hindsight knowledge tools skipped: missing agent identity for non-session invocation.";
  }
  let scope: string | undefined;
  if (!identityError && audience?.kind === "conversation") {
    const audienceKey = audience.sessionKey.trim();
    const parsed = parseSessionKey(audienceKey);
    scope =
      externalChannelScope(parsed.provider, parsed.channel) ??
      `conversation:${audienceKey}`;
  }
  return {
    bankId: bankForScope(resolvedCtx?.agentId, scope, config),
    resolvedCtx,
    identityError,
  };
}
