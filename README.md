# Hindsight Memory Plugin for OpenClaw

Biomimetic long-term memory for [OpenClaw](https://openclaw.ai) using [Hindsight](https://vectorize.io/hindsight). Automatically captures conversations and intelligently recalls relevant context.

## This fork

This repository contains only the OpenClaw integration from Vectorize's Hindsight
monorepo, with automatic recall progress events for
[discord-activity](https://github.com/ani6439walc/openclaw-plugin-discord-activity).
The Hindsight engine and SDK dependencies remain upstream packages. See
[UPSTREAM.md](UPSTREAM.md) for the exact source revision and update procedure.
Original code is copyright Vectorize AI, Inc., licensed under [MIT](LICENSE).

The package name is `hindsight-memory`; the OpenClaw plugin ID is
`hindsight-memory`. Use this fork **in place of** the official integration, not
alongside it. This README does not assume the fork is published to npm.

## Quick Start

Requires OpenClaw `2026.10.4`, Node.js `>=24.16.0 <25 || >=26.1.0`,
and `pnpm@12.8.1` (matching `package.json`).

Build and check the package:

```bash
git clone https://github.com/ani6439walc/openclaw-plugin-hindsight-memory.git
cd openclaw-plugin-hindsight-memory
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
npm pack --pack-destination /tmp
```

Installing or replacing the plugin is a separate operator action. Save your
OpenClaw configuration first, then install the archive produced above (adjust the
version after updates):

```bash
openclaw plugins install npm-pack:/tmp/hindsight-memory-2026.10.4.tgz --force

# Optional: configure a new installation using this checkout's setup wizard.
node dist/setup.js

openclaw plugins inspect hindsight-memory --runtime --json
```

`--force` replaces an existing installation of the same plugin. Existing
installations do not need to rerun the setup wizard. Verify
`plugins.entries.hindsight-memory.config` and the hook permissions below before
using the plugin. The `npm-pack:` install path exercises OpenClaw's managed
runtime dependency installation, as recommended by the
[official plugin guide](https://docs.openclaw.ai/plugins/building-plugins).

For an existing checkout, `pnpm build` only rebuilds `dist/`. After deliberately
installing/replacing the package or updating the loaded checkout, reload its code
with `openclaw plugins reload hindsight-memory`. Building and testing alone do
not reload plugin code or restart the Gateway. With the default hybrid reload
mode, plugin configuration and hook-policy changes replace the plugin runtime
automatically.

Recall progress uses the `plugin:hindsight-memory` agent event stream through
`emitAgentEvent` from `openclaw/plugin-sdk/agent-harness-runtime`. A compatible
discord-activity version can display the recall status, elapsed time, and result
count. Events do not include the query or recalled memory content; a reporting
failure must not prevent recall.

`node dist/setup.js` walks you through picking one of three modes:

- **Cloud** — managed Hindsight. Paste your cloud API token, done.
- **External API** — your own running Hindsight deployment. Prompts for the URL and optional token.
- **Embedded daemon** — spawns a local `hindsight-embed` daemon on this machine. Prompts for the LLM provider (OpenAI / Anthropic / Gemini / Groq / Claude Code / Codex / Ollama) and its API key.

The interactive wizard stores credentials **inline** in `openclaw.json` for simplicity — the value is masked as you paste it. For CI / production you can store credentials as a `SecretRef` (resolved from an env var, file, or exec source at startup) by using the non-interactive flags with `--token-env` / `--api-key-env`, or by switching an existing field afterwards with `openclaw config set ... --ref-source env --ref-id …`.

The plugin ID is `hindsight-memory`; migrate the previous entry, allow/deny references,
and memory slot from `hindsight` when upgrading. The npm package and CLI
commands keep their existing names, and recall progress emits to the `plugin:hindsight-memory`
event stream.

### Recall progress event contract

Decision, recall, and summary events use stream `plugin:hindsight-memory` and
the host's `runId` and optional `sessionKey` envelope fields. Emission requires a
hook context `runId`. All stages in one hook invocation share a UUID
`recallId`. The host
SDK emitter works inside agent-scoped prompt hooks, where the registration API
method `api.agent.events.emitAgentEvent` can return `global side effects disabled`.
Expired hook invocations do not emit events. The event payloads contain routing
identifiers, status, and metrics. User text, queries, bank IDs, memory content,
and raw provider errors stay out of the event stream.

The `hindsight-memory.recall` event payload contains the following fields.

| Field         | Meaning                                                                                                                |
| ------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `kind`        | Always `hindsight-memory.recall`.                                                                                      |
| `pluginId`    | Plugin ID (`hindsight-memory`).                                                                                        |
| `recallId`    | UUID shared by the invocation's Decision, recall, and summary events.                                                  |
| `sessionKey`  | Session routing key, when available.                                                                                   |
| `state`       | `started` can be followed by `completed`, `failed`, `cancelled`, or `skipped`. Length-floor skips emit only `skipped`. |
| `durationMs`  | Elapsed milliseconds for a terminal event, including client readiness and initialization. Zero for length-floor skips. |
| `resultCount` | Completed events only: number of retrieved results, including zero.                                                    |
| `reason`      | Failures use `timeout` or `error`. Cancellation uses `service_stopped`. A skip uses one of the codes below.            |

- `below_min_chars` indicates the cleaned request is shorter than `decision.minChars` with Decision enabled.
- `below_min_trigger_chars` indicates the cleaned request is shorter than `minTriggerChars` with Decision disabled.
- `client_unavailable` indicates the Hindsight client was unavailable after recall started.

The `hindsight-memory.decision` payload shares `pluginId`, `recallId`, and the
optional `sessionKey` with the recall payload. A Decision evaluation emits
`started` and can emit one terminal event with its elapsed `durationMs`.

| Terminal state | Outcome    | Other fields                                                                                                                                        |
| -------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `completed`    | `allow`    | Finite `probability` and `threshold` in `[0, 1]`. The probability meets or exceeds the threshold.                                                   |
| `completed`    | `skip`     | The same numeric fields, with `reason: "below_threshold"`.                                                                                          |
| `completed`    | `fallback` | `reason` is `timeout`, `unavailable`, `error`, `invalid`, or `missing_runtime`. `fallbackAction` is `skip` or `recall`, based on `minTriggerChars`. |
| `cancelled`    |            | `reason` is `service_stopped` or `timeout` (the hook budget expired).                                                                               |

A missing Decision runtime or agent identity emits a single `completed` fallback
with `durationMs: 0`. Recall after an allow or a fallback of `recall` uses the same
`recallId`. A host cancellation or loss of hook or audience authority can leave
the `started` event as the last Decision event.

When summarization runs, `hindsight-memory.summary` events share the same
`recallId`. Each terminal summary event reports the summary stage duration in
`durationMs` and the elapsed time since recall started in `totalDurationMs`,
including when the summary fails or is cancelled.

Filtered sessions, missing authorized identity, empty or metadata-only requests,
and operational noise emit no events. Correlate events by `recallId` and discard
stale run or session events. A `completed` recall event confirms retrieval.

### Manual configuration (without the wizard)

The wizard is a convenience wrapper — all of the same fields can be set directly with `openclaw config set`:

```bash
# Embedded daemon with OpenAI
openclaw config set plugins.entries.hindsight-memory.config.llmProvider openai
openclaw config set plugins.entries.hindsight-memory.config.llmApiKey \
    --ref-source env --ref-provider default --ref-id OPENAI_API_KEY

# Or: Claude Code (no API key needed)
openclaw config set plugins.entries.hindsight-memory.config.llmProvider claude-code

# Or: point at an external Hindsight API
openclaw config set plugins.entries.hindsight-memory.config.hindsightApiUrl https://mcp.hindsight.example.com
openclaw config set plugins.entries.hindsight-memory.config.hindsightApiToken \
    --ref-source env --ref-id HINDSIGHT_API_TOKEN
```

## Migrating from 0.5.x

0.6.0 removes all process-environment reads from the plugin. Configuration that
previously came from shell env vars must now go through OpenClaw's plugin config
(with SecretRef for credentials). Concrete mappings:

| Old (0.5.x)                              | New (0.6.0)                                                                                                                                                                                            |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `OPENAI_API_KEY=…` (auto-detected)       | `openclaw config set plugins.entries.hindsight-memory.config.llmProvider openai` <br> `openclaw config set plugins.entries.hindsight-memory.config.llmApiKey --ref-source env --ref-id OPENAI_API_KEY` |
| `HINDSIGHT_API_LLM_PROVIDER=…`           | `openclaw config set plugins.entries.hindsight-memory.config.llmProvider …`                                                                                                                            |
| `HINDSIGHT_API_LLM_MODEL=…`              | `openclaw config set plugins.entries.hindsight-memory.config.llmModel …`                                                                                                                               |
| `HINDSIGHT_API_LLM_API_KEY=…`            | `openclaw config set plugins.entries.hindsight-memory.config.llmApiKey --ref-source env --ref-id …`                                                                                                    |
| `HINDSIGHT_API_LLM_BASE_URL=…`           | `openclaw config set plugins.entries.hindsight-memory.config.llmBaseUrl …`                                                                                                                             |
| `HINDSIGHT_EMBED_API_URL=…`              | `openclaw config set plugins.entries.hindsight-memory.config.hindsightApiUrl …`                                                                                                                        |
| `HINDSIGHT_EMBED_API_TOKEN=…`            | `openclaw config set plugins.entries.hindsight-memory.config.hindsightApiToken --ref-source env --ref-id …`                                                                                            |
| `HINDSIGHT_BANK_ID=…`                    | `openclaw config set plugins.entries.hindsight-memory.config.bankId …`                                                                                                                                 |
| `llmApiKeyEnv: "MY_KEY"` (plugin config) | `llmApiKey` configured as a SecretRef with `--ref-id MY_KEY`                                                                                                                                           |

If your shell already exports `OPENAI_API_KEY`, the SecretRef config above resolves
to the same value at startup — no need to change your shell setup, just point the
plugin at the variable explicitly. Run `openclaw config validate` after migrating
to confirm the new shape parses cleanly.

## Features

- **Auto-capture** and **auto-recall** of memories each turn, injected into model context so recalled memories stay out of the visible chat transcript
- **Memory isolation** — configurable per agent, channel, user, or provider via `dynamicBankGranularity`
- **Historical backfill CLI** — import prior OpenClaw session history into Hindsight using the active plugin bank-routing config by default
- **Retention controls** — choose which message roles to retain, toggle auto-retain on/off, and stamp retained documents with consistent tags/source metadata

## Configuration

Optional settings in `~/.openclaw/openclaw.json` under `plugins.entries.hindsight-memory.config`:

| Option                     | Default                        | Description                                                                                                                                                                                                                                                                                                      |
| -------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apiPort`                  | `9077`                         | Port for the local Hindsight daemon                                                                                                                                                                                                                                                                              |
| `embedPort`                | `0`                            | Port for `hindsight-embed` server (`0` = auto-assign)                                                                                                                                                                                                                                                            |
| `embedVersion`             | `"latest"`                     | hindsight-embed version                                                                                                                                                                                                                                                                                          |
| `embedPackagePath`         | —                              | Local path to `hindsight-embed` package for development                                                                                                                                                                                                                                                          |
| `bankMission`              | —                              | Mission stamped onto the bank's `reflect_mission` column on first use. **Only affects the `reflect` operation** — does not steer retain or recall. Leave unset (or empty) to manage missions out-of-band via `PATCH /banks/{id}`.                                                                                |
| `retainMission`            | —                              | Mission stamped onto the bank's `retain_mission` column on first use. Steers what gets extracted as facts during retain. Leave unset to use built-in extraction rules.                                                                                                                                           |
| `observationsMission`      | —                              | Mission stamped onto the bank's `observations_mission` column on first use. Controls what gets synthesised into observations during consolidation.                                                                                                                                                               |
| `retainExtractionMode`     | —                              | Fact extraction mode stamped on each bank's first use: `concise`, `verbose`, `custom`, `verbatim`, or `chunks`. Use with dynamic banks so per-user banks match your analytics/base bank settings.                                                                                                                |
| `enableObservations`       | —                              | When set, stamped on first bank use to toggle observation consolidation after retain.                                                                                                                                                                                                                            |
| `enableAutoConsolidation`  | —                              | When set, stamped on first bank use (via bank config API) to toggle automatic consolidation scheduling.                                                                                                                                                                                                          |
| `dispositionSkepticism`    | —                              | Reflect skepticism trait (`1`–`5`) stamped on first bank use.                                                                                                                                                                                                                                                    |
| `dispositionLiteralism`    | —                              | Reflect literalism trait (`1`–`5`) stamped on first bank use.                                                                                                                                                                                                                                                    |
| `dispositionEmpathy`       | —                              | Reflect empathy trait (`1`–`5`) stamped on first bank use.                                                                                                                                                                                                                                                       |
| `entityLabels`             | —                              | Controlled vocabulary for entity labels. Either a list of attribute defs (see example below) or a `{ "attributes": [...] }` object — other shapes are ignored. Passed through to `PATCH /banks/{id}/config` as `entity_labels` on first bank use.                                                                |
| `llmProvider`              | —                              | LLM provider for memory extraction (`openai`, `anthropic`, `gemini`, `groq`, `ollama`, `openai-codex`, `claude-code`). Required unless `hindsightApiUrl` is set.                                                                                                                                                 |
| `llmModel`                 | provider default               | LLM model used with `llmProvider`                                                                                                                                                                                                                                                                                |
| `llmApiKey`                | —                              | API key for the LLM provider. **Sensitive** — set via `openclaw config set ... --ref-source env --ref-id OPENAI_API_KEY` to reference an env var (or `--ref-source file`/`exec` for mounted-secret/Vault sources).                                                                                               |
| `llmBaseUrl`               | —                              | Optional base URL override for OpenAI-compatible providers (e.g. `https://openrouter.ai/api/v1`)                                                                                                                                                                                                                 |
| `dynamicBankId`            | `true`                         | Enable per-context memory banks                                                                                                                                                                                                                                                                                  |
| `bankId`                   | —                              | Static bank ID used when `dynamicBankId` is `false`.                                                                                                                                                                                                                                                             |
| `bankIdPrefix`             | —                              | Prefix for bank IDs (e.g. `"prod"`)                                                                                                                                                                                                                                                                              |
| `agentBankMap`             | —                              | Explicit `agentId` → `bankId` routing, checked before static/dynamic derivation. Lets a group of agents share one named bank while others keep derived banks (e.g. `{"inbound": "ps-technology", "limpieza": "ps-limpieza"}`). Mapped names are used exactly as given — `bankIdPrefix` is not applied.           |
| `retainTags`               | `[]`                           | Tags applied to every retained document, useful for cross-agent/source labeling (e.g. `source_system:openclaw`, `agent:agentname`). Auto-retain also merges inline per-message tags from `<retain_tags>...</retain_tags>` or `<hindsight_retain_tags>...</hindsight_retain_tags>` blocks in user messages.       |
| `retainSource`             | `"openclaw"`                   | `source` value written into retained document metadata                                                                                                                                                                                                                                                           |
| `retainContext`            | built-in OpenClaw guidance     | Interpretation guidance sent through the Hindsight retain API `context` field. The default tells the extraction LLM that sender/channel/provider metadata, bank IDs, session keys, source systems, and tags are operational routing metadata, not human names, project names, or organizations.                  |
| `senderPrefixPattern`      | —                              | Regex matching a human display-name prefix some channels prepend to user text (e.g. `Alice: today weather?`). Give the name part only (`Alice\|Bob`, `[A-Za-z ]{1,20}`) — the `:` and anchoring are added. Strips it from recall queries and retained transcripts. Unset strips nothing; invalid regex ignored.  |
| `dynamicBankGranularity`   | `["agent", "channel", "user"]` | Fields used to derive bank ID. Options: `agent`, `channel`, `user`, `provider`                                                                                                                                                                                                                                   |
| `scope.skipRecallSessions` | `[]`                           | Session-key globs that skip automatic recall. `["**"]` disables it globally; explicit tools are unaffected.                                                                                                                                                                                                      |
| `scope.skipRetainSessions` | `[]`                           | Session-key globs that skip automatic retention, including session-end tail retention. `["**"]` disables it globally; explicit tools are unaffected.                                                                                                                                                             |
| `retainRoles`              | `["user", "assistant"]`        | Which message roles to retain. Options: `user`, `assistant`, `system`, `tool`                                                                                                                                                                                                                                    |
| `retainFormat`             | `"json"`                       | Serialization format for retained conversation content. `"json"` emits a structured array of `{role, content}` messages (matches Claude Code). `"text"` emits legacy `[role: x] … [x:end]` markers.                                                                                                              |
| `retainToolCalls`          | `true`                         | With `retainFormat: "json"`, each message's content is an Anthropic-shaped block array (`text` / `tool_use` / `tool_result`). Tool results are truncated at 2000 chars. Hindsight's own MCP tools (recall/retain/search/…) are filtered to prevent feedback loops. Set `false` to retain text-only content.      |
| `retainEveryNTurns`        | `1`                            | Retain every Nth turn. `1` = every turn (default). Values > 1 enable chunked retention with a sliding window.                                                                                                                                                                                                    |
| `retainOverlapTurns`       | `0`                            | Extra prior turns included when chunked retention fires. Window = `retainEveryNTurns + retainOverlapTurns`. Only applies when `retainEveryNTurns > 1`.                                                                                                                                                           |
| `retainDocumentRotation`   | `"none"`                       | Rotate append-mode session documents by `"weekly"` ISO week or `"monthly"` calendar month. Rollover follows `agents.defaults.userTimezone`, falling back to the host timezone.                                                                                                                                   |
| `recallBudget`             | `"mid"`                        | Recall effort: `low`, `mid`, or `high`. Higher budgets use more retrieval strategies.                                                                                                                                                                                                                            |
| `recallMaxTokens`          | `1024`                         | Max tokens for recall response. Controls how much memory context is injected per turn.                                                                                                                                                                                                                           |
| `recallTimeoutMs`          | `10000`                        | Deadline for the auto-recall request, in ms. Values below `1000` are ignored. At the deadline the HTTP request itself is aborted, not just abandoned, so a slow recall stops consuming a connection.                                                                                                             |
| `recallTypes`              | `["observation"]`              | Memory types to recall. Options: `world`, `experience`, `observation`. Defaults to observations — the consolidated, deduplicated view — to avoid surfacing the same answer multiple times when many raw memories say the same thing.                                                                             |
| `preferObservations`       | `false`                        | When `true`, recall drops raw facts already consolidated into an observation while keeping unconsolidated ones. Pair with a `recallTypes` that includes raw types (e.g. `["observation", "world", "experience"]`) to surface just-retained facts before consolidation, without duplicating consolidated content. |
| `recallMinScores`          | `{}`                           | Optional score floors for auto-recall, keyed by stage (for example `{"reranker": 0.3}`). Missing fields impose no floor; memories with missing or `null` scores pass. Reranker scores are query-local, so use this as a garbage gate rather than a calibrated relevance dial.                                    |
| `recallRoles`              | `["user", "assistant"]`        | Roles included when building prior context for recall query composition. Options: `user`, `assistant`, `system`, `tool`.                                                                                                                                                                                         |
| `summary.enabled`          | `false`                        | Use a tool-free model completion to summarize automatic recall before injection.                                                                                                                                                                                                                                 |
| `summary.model`            | —                              | Optional summary model reference, resolved before the current run model and the agent's effective primary.                                                                                                                                                                                                       |
| `recallTopK`               | —                              | Max number of memories to inject per turn. Applied after API response as a hard cap.                                                                                                                                                                                                                             |
| `recallContextTurns`       | `1`                            | Number of user turns to include when composing recall query context. `1` keeps latest-message-only behavior.                                                                                                                                                                                                     |
| `minTriggerChars`          | `5`                            | Minimum cleaned current query length for automatic recall, before conversation context is added. Positive integer, counted in JavaScript UTF-16 code units (most Chinese characters count as one). Set to `1` to allow single-character requests; empty and operational inputs remain excluded.                  |
| `decision`                 | —                              | Optional [Decision gate](#gate-automatic-recall-with-a-decision-model) for automatic recall.                                                                                                                                                                                                                     |
| `recallMaxQueryChars`      | `800`                          | Maximum character length for the composed recall query before calling recall.                                                                                                                                                                                                                                    |
| `recallPromptPreamble`     | built-in string                | Optional introduction for raw memories and summaries. A successful summary also includes the citation lookup hint.                                                                                                                                                                                               |
| `turnContextMode`          | `"hook"`                       | For user-position recall, `hook` uses the prompt hook, `context-engine` delegates to the v1 Context Engine, and `auto` uses the hook when the engine has no attempt recorded for this turn. System-position recall always uses the hook.                                                                         |
| `recallInjectionPosition`  | `"user"`                       | Where to inject recalled memories: `user` places them before the user message and preserves the system prompt cache; `prepend` and `append` place them at the start or end of the system prompt.                                                                                                                 |
| `hindsightApiUrl`          | —                              | External Hindsight API URL (skips local daemon)                                                                                                                                                                                                                                                                  |
| `hindsightApiToken`        | —                              | Auth token for external API. **Sensitive** — set via `openclaw config set ... --ref-source env --ref-id HINDSIGHT_API_TOKEN`.                                                                                                                                                                                    |
| `debugPerfTiming`          | `false`                        | Emit one info-level perf line per `before_prompt_build` (recall path) and `agent_end` (retain path) so you can spot whether latency is in the plugin or upstream. Off by default. Format: `perf: <hook> hook_total=Xms <hook-specific fields>`. Safe in production — uses the existing logger.                   |

### Per-agent bank mapping

`dynamicBankId` is all-or-nothing: either every agent shares one bank, or every agent gets its own derived one. `agentBankMap` adds the middle ground — name the bank for specific agents and leave the rest alone:

```json
{
  "dynamicBankId": true,
  "dynamicBankGranularity": ["agent", "channel", "user"],
  "agentBankMap": {
    "inbound": "ps-technology",
    "outbound": "ps-technology",
    "limpieza": "ps-limpieza"
  }
}
```

`inbound` and `outbound` share `ps-technology`, `limpieza` gets `ps-limpieza`, and every other agent keeps the per-agent/channel/user bank it had before. The map is consulted first, so it also overrides a static `bankId` — one gateway can pin most traffic to a shared bank while carving out named banks for a few agents.

Details worth knowing:

- **Mapped names are used verbatim.** `bankIdPrefix` is not applied, because you named the bank yourself.
- **Retain, recall and the knowledge tools all follow the map** — they resolve the bank through the same path.
- **Bank defaults still apply.** A mapped bank is stamped with the configured missions, extraction mode, entity labels and so on when it is first used, exactly like a derived bank.
- **Agent ids match exactly** — the lookup is case-sensitive and not fuzzy, so `Inbound` is not `inbound`. Keys are trimmed, values too.
- **Mapped agents are exempt from the sender/surface skips.** A session whose sender cannot be resolved, or whose dispatch surface differs from the session's provider, is normally skipped rather than routed into a bank keyed by the wrong thing. A mapped agent's bank depends on neither, so those sessions are retained as intended. Cron, heartbeat and subagent sessions are eligible unless excluded by `scope`; `temp:` sessions and internal coordination messages remain excluded.
- **Entries with a blank or non-string bank are ignored** (and logged), rather than routing an agent to a bank named `""`.

### Per-user dynamic bank defaults

When `dynamicBankId` is enabled (default), OpenClaw derives a separate Hindsight bank per context (e.g. per Slack user). New banks otherwise inherit only Hindsight server defaults (`concise` extraction, no entity labels, etc.). Set the options below in plugin config to stamp **full bank defaults on first use** — before the first retain or recall touches that bank:

```json
{
  "dynamicBankId": true,
  "dynamicBankGranularity": ["agent", "channel", "user"],
  "retainExtractionMode": "verbose",
  "enableObservations": true,
  "enableAutoConsolidation": true,
  "dispositionSkepticism": 3,
  "dispositionLiteralism": 3,
  "dispositionEmpathy": 4,
  "entityLabels": [
    { "name": "person", "description": "A human user or contact" },
    { "name": "project", "description": "A software project or product" }
  ],
  "retainMission": "Extract durable preferences, decisions, and project context.",
  "observationsMission": "Synthesise stable user preferences and active projects.",
  "bankMission": "You are a helpful assistant with long-term memory across channels."
}
```

Unset options are not sent — existing behaviour is unchanged when you only configure missions (as before). Each bank is configured at most once per gateway process.

### Gate automatic recall with a Decision model

Set `decision.enabled` in the Hindsight plugin's `config` to let OpenClaw's
Decision model judge whether the current request needs long-term memory. OpenClaw
selects the owning agent's effective `decisionModel`. For example, with the
TypeSafe provider configured, you can use this configuration fragment.

```json
{
  "agents": { "defaults": { "decisionModel": "typesafe/jev-latest" } },
  "plugins": {
    "entries": {
      "hindsight-memory": { "config": { "decision": { "enabled": true } } }
    }
  }
}
```

| Setting              | Default | Behavior                                                                                                                                    |
| -------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `decision.enabled`   | `false` | Use Decision to gate eligible automatic recall. With the gate disabled, `minTriggerChars` alone sets the minimum length.                    |
| `decision.threshold` | `0.5`   | Recall when the Boolean `probabilityTrue` is at least this value. Accepts a finite number from `0` to `1`.                                  |
| `decision.timeoutMs` | `1500`  | Decision budget in milliseconds, capped by the remaining prompt hook budget. Accepts an integer from `100` to `30000`.                      |
| `decision.minChars`  | `2`     | Skip shorter cleaned requests before calling Decision, even when prior context is present. Accepts a positive integer in UTF-16 code units. |

Decision reuses the plugin's outer `recallContextTurns` and `recallRoles`
settings. The default `recallContextTurns: 1` sends only the current request.
Set `recallContextTurns: 3`, for example, to include messages from up to three
preceding user turns. Decision uses only the `user` and `assistant` roles
selected by `recallRoles`, which defaults to both. It filters internal and
operational turns, tool blocks, and injected memory context.

The provider receives up to 4,000 UTF-16 code units in `latestUserMessage` and
up to 1,000 per message in `recentTurns`, with a 6,000-code-unit total for
`recentTurns`. The newest messages get priority within that budget.

The Decision rubric (V3) asks whether answering requires information missing
from `recentTurns`. That information can come from earlier turns in the same
conversation, including turns omitted after compaction, or from prior sessions.
It treats short confirmations, approvals, and continuations of an immediate
action as self-contained when `recentTurns` already supplies the details. A
short follow-up such as `京都` can still pass the gate when it needs missing
information.

A low probability produces a Decision skip. If Decision is unavailable, times
out, fails, or returns an invalid answer, automatic recall falls back to
`minTriggerChars` while the prompt hook and its audience are still current. The
plugin schema accepts `decision` as the setting name.

### Summarize automatic recall

In `openclaw.json`, the plugin entry contains both the feature configuration and OpenClaw's LLM permissions. For example, to use a specific model:

```json
{
  "plugins": {
    "entries": {
      "hindsight-memory": {
        "llm": {
          "allowAgentIdOverride": true,
          "allowModelOverride": true,
          "allowedModels": ["bifrost/gpt-6.2-sol"]
        },
        "config": {
          "summary": { "enabled": true, "model": "bifrost/gpt-6.2-sol" }
        }
      }
    }
  }
}
```

The prompt hook requests the same agent that owns the turn. OpenClaw 2026.11.12 normally runs this hook without a foreground tool binding, so passing that agent ID requires `llm.allowAgentIdOverride`. The summary model follows the same provider/model reference parsing as Skill Harness review. Omitting `config.summary.model` selects the current run model, then the agent's effective primary. Using that primary needs only the agent permission. Selecting a different model, including through a per-turn model selection, also requires `llm.allowModelOverride` and a matching entry in any configured model allowlists. A denied completion falls back to the recalled list.

After retrieval and `recallTopK`, the selected model receives the cleaned current request and recalled evidence. It returns a short note for each relevant claim. Each note carries the selected memory unit IDs as `[memory:ID]` and, where available, document IDs as `[doc:ID]`. Call `memory_recall` with `{"memory_id":"ID"}` to read a cited unit in the caller's authorized bank. A document ID may cover an entire session. Empty selection omits memory context for the turn. Model errors, malformed citations, and summary deadline expiry fall back to the original recall list while the hook remains active. Service shutdown or loss of the hook or audience prevents delivery.

The introduction follows the content actually injected. Raw recall and error fallback use the raw-memory introduction. Summaries include a hint to look up a cited memory when a detail needs clarification. Both forms show the current time as `Current time (UTC+08:00): 2026-12-02 01:34`, using OpenClaw's `agents.defaults.userTimezone` or the host timezone when unset or invalid. The UTC offset follows daylight saving time for the displayed instant.

This adds one model completion for a non-empty recall on an uncached turn. It shares the prompt hook's time budget. The plugin emits separate recall and summary lifecycle events on `plugin:hindsight-memory` for Discord Activity; the events contain status, count and timing only, alongside routing identifiers.

### Manual Knowledge Tools

The plugin always registers explicit knowledge & memory tools with OpenClaw's V2 tool context (`contextVersion: 2`: `memory_recall`, `memory_reflect`, `memory_store`, `knowledge_page`). The automatic-memory `scope` does not restrict these tools or change their bank routing. Use `knowledge_page` to manage consolidated knowledge pages/mental models (`action: "list" | "get" | "create" | "update" | "delete"`). Use `memory_recall` for ordinary memory lookup. Use `memory_reflect` only for deliberate synthesis, retrospectives, or long-term preference/pattern questions; it retrieves memories and then calls the configured Reflect LLM to generate an answer. Use `memory_store` to upload documents or raw knowledge directly into the memory bank.

Every knowledge-tool execution enforces live host authority (`assertInvocationCurrent()` and `assertMemoryAudienceCurrent?.()`) before bank-default initialization, before dispatching Hindsight SDK/HTTP operations, and before returning any retrieved memory payload — so cancelled or superseded runs cannot initialize banks or release stale memory data. On session turns (`sessionKey` present), dynamic bank derivation requires a host-prepared `memoryAudience` (`owner-private` or `conversation`, including conversation-spawned subagents carrying their parent conversation audience) and runs the shared trusted identity-resolution path (`resolveAndCacheIdentity`); authority is never inferred from `sessionKey` patterns alone. When `memoryAudience` is absent on a session turn, only deliberate shared-bank policies (`dynamicBankId: false` or an explicit `agentBankMap` entry) are permitted. Admitted non-session invocations (without `sessionKey`) route strictly from explicit host context fields while still enforcing user-scoped sender guards rather than falling back to `openclaw` or `anonymous`. Configured bank defaults (missions, extraction mode, entity labels, etc.) are applied on first authorized knowledge-tool use, matching `getClientForContext` behavior.

`memory_reflect` uses conservative defaults: `budget: "low"`, `max_tokens: 1024`, and `fact_types: ["world", "experience", "observation"]`. Production deployments should also set a finite bank-level `reflect_source_facts_max_tokens` value, such as `4096` or `8192`, rather than leaving reflection source facts unlimited.

### Automatic memory scope

Automatic recall and retention are enabled by default for all session types, including cron, subagent and heartbeat. Use `scope.skipRecallSessions` and `scope.skipRetainSessions` to exclude sessions independently. No providers or session types are added to either list automatically. Internal coordination messages, ephemeral `temp:` sessions and invalid bank identities are still filtered.

Both options accept glob patterns matched against the entire session key, such as `agent:<agentId>:cron:<jobId>:run:<sessionId>`. Session keys describe the session namespace; they do not necessarily contain the actual message provider.

Glob syntax:

- `*` — matches any characters except `:` (single segment)
- `**` — matches anything including `:` (multiple segments)
- A session is skipped when any pattern matches. There is no negation or allow-override syntax.

| Pattern               | Matches                                              |
| --------------------- | ---------------------------------------------------- |
| `agent:*:cron:**`     | All cron sessions for any agent                      |
| `agent:*:subagent:**` | All subagent sessions for any agent                  |
| `agent:main:**`       | All sessions under the `main` agent                  |
| `**`                  | All sessions, including events without a session key |

Omitting `scope`, using `{}`, or omitting either list leaves that action without scope exclusions. An empty list `[]` also imposes no scope exclusions. If a list contains patterns but the event has no session key, that action is skipped because the exclusion rules cannot be evaluated. A malformed scope, unknown scope field, non-string pattern or empty pattern string is a configuration error.

**Example config** — exclude cron jobs from automatic memory entirely, allow subagents to recall but not retain:

```json
{
  "scope": {
    "skipRecallSessions": ["agent:*:cron:**"],
    "skipRetainSessions": ["agent:*:cron:**", "agent:*:subagent:**"]
  }
}
```

To disable an automatic action globally, set its list to `["**"]`. To disable both, set both lists to `["**"]`. The explicit memory and knowledge tools remain available.

### Migrating previous memory controls

This is a breaking configuration change. Remove the old fields from plugin config before loading this version; the strict configuration schema rejects them. There are no compatibility aliases.

| Removed setting                          | Replacement                                                                                                                                                                                   |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `autoRecall: false`                      | Add `"**"` to `scope.skipRecallSessions`.                                                                                                                                                     |
| `autoRetain: false`                      | Add `"**"` to `scope.skipRetainSessions`.                                                                                                                                                     |
| `autoRecall: true` / `autoRetain: true`  | Remove the setting; automatic memory is enabled by default.                                                                                                                                   |
| `ignoreSessionPatterns`                  | Copy its patterns into both skip lists.                                                                                                                                                       |
| `statelessSessionPatterns`               | Copy its patterns into `skipRetainSessions`; also copy them into `skipRecallSessions` if `skipStatelessSessions` was omitted or `true`.                                                       |
| `skipStatelessSessions`                  | Remove after migrating the stateless patterns; `false` meant recall remained allowed.                                                                                                         |
| `enableTools` / `enableKnowledgeTools`   | Remove; explicit tools are always registered when supported by the host. Disabling tools through plugin config is no longer supported.                                                        |
| `excludeProviders`                       | Remove; provider-wide exclusions have no lossless session-glob equivalent because provider and session namespace can differ. Choose exclusions from the actual session keys you want to skip. |
| `operationalSessionPolicy` (unpublished) | Remove; cron/subagent sessions are now eligible by default. Use the skip lists for sessions that should remain excluded.                                                                      |

Merge migrated patterns with any patterns already in the corresponding list. Existing cron, subagent and heartbeat sessions become eligible unless excluded by the new scope. To retain the old cron/subagent namespace exclusions, add `agent:*:cron:**` and `agent:*:subagent:**` to both lists. Heartbeat can also use an ordinary session key; only a dedicated heartbeat namespace can be excluded with `agent:*:heartbeat:**`. Session patterns cannot distinguish heartbeat from other runs sharing the same key.

### Durable conversation retention

Auto-retain saves each eligible transcript before any API initialization or network request. Agent-scoped plugin instances enqueue only; the Gateway service delivers queued items on its existing timer (60 seconds by default, configurable with `retainQueueFlushIntervalMs`). A running service can also drain immediately after a turn.

`retainQueuePath` remains the queue base path, defaulting to `~/.openclaw/plugins/hindsight-memory/retain-queue.jsonl`. New items are JSON files with POSIX permissions `0600` in the adjacent `<retainQueuePath>.d` directory. On Windows, access is governed by directory ACLs; file contents are synced, while directory fsync is unavailable. Existing JSONL entries are migrated, and the original file is preserved as `.migrated` for recovery. Stop older plugin versions before upgrading so they cannot continue writing the legacy JSONL.

Each worker cycle sorts a filename snapshot and asynchronously reads only the candidates needed for up to 50 deliverable items; expired or corrupt candidates are skipped. Corrupt files are preserved with a `.corrupt` suffix and excluded from future scans. Older hash-only outbox filenames are normalized once, asynchronously, before batching to preserve FIFO order. The worker removes an item only after the API accepts it. Initialization failures, request failures, and service retirement leave it available for the next retry or restart. The same operation ID is retained across attempts; servers supporting operation IDs can deduplicate a lost acknowledgement. Older servers cannot guarantee duplicate-free replay. Delivery means the asynchronous retain request was accepted, not that fact extraction has completed.

If server capability detection is unavailable, items stay queued until it succeeds. If disk persistence fails, the plugin reports an error and lets the agent reply continue. `retainQueueMaxAgeMs` still controls optional expiration; the default keeps items indefinitely. Only one Gateway process should drain a queue directory.

## Retention details

When Hindsight supports `update_mode: 'append'`, `retainDocumentRotation` controls how automatic retains share a document for each OpenClaw `sessionKey`.

- `"none"` is the backward-compatible default. Each session appends to one document, `openclaw:<sessionKey>`.
- `"weekly"` appends to `openclaw:<sessionKey>:YYYY-Www` (for example, `:2026-W49`). The document rolls over at Monday midnight. `YYYY` is the ISO 8601 week-year, which can differ from the calendar year near New Year's Day.
- `"monthly"` appends to `openclaw:<sessionKey>:YYYY-MM` (for example, `:2026-12`). The document rolls over at midnight on the first day of the calendar month.

Rotation uses the time of the retain in `agents.defaults.userTimezone`. If the setting is absent or invalid, it uses the host timezone. Retains within the same period append to the same document, so long-lived sessions accumulate a separate document per period.

Legacy APIs without append support use per-retain IDs such as `...:turn:<boot>:000001` or `...:window:<boot>:000002` for chunked retention. The per-process `<boot>` token prevents a restart from reusing IDs and overwriting previous retains.

Retained documents include metadata such as `session_key`, `agent_id`, `provider`, `channel_id`, `thread_id`, `sender_id`, `turn_index`, and `retention_scope`. Each message in the retained JSON also carries a structured `timestamp` field (ISO 8601) lifted from OpenClaw's per-message time, so facts are not polluted by inline weekday/date prefixes.

Each retained user message preserves the `sender` object from its own leading OpenClaw `Conversation info` envelope, restricted to supplied string `id`, `name`, and `username` fields. Both fenced and unfenced JSON envelope bodies are supported. This keeps model role separate from the person speaking: two messages can both have `role: "user"` and different senders. JSON transcripts store `sender` beside `role` and `content`; text transcripts use a `[sender: {...}]` line. Missing attribution remains absent, including in old backfill sources. The plugin does not infer names from message text or configured display-name prefixes, copy a turn's sender to other messages, or attach human senders to assistant and synthetic tool-result messages. Other envelope fields, such as chat/message IDs, reply targets and recent-chat history, are stripped. Backfill uses the same extraction when the source text contains the envelope; existing stored memories are not rewritten automatically.

`retainContext` is sent separately from the transcript content and gives Hindsight's extraction LLM interpretation guidance for the retained document. The default distinguishes per-message speaker attribution from document-level routing metadata, explains that assistant-role first-person statements belong to the AI assistant, and prevents bank IDs or tags from being treated as the discussed project. Document-level `sender_id`, channel and provider values remain routing metadata; they do not identify every speaker in an appended conversation document.

Recall queries and retained transcripts strip complete Context Engine, Hindsight Memory, Skill Harness and native Active Memory injection blocks, including legacy memory tags. Standalone Context Engine messages are excluded from retention windows in every mode. Structured retention handles wrappers split across text blocks while preserving other block order. Messages containing only injected context are omitted. This cleanup affects the plugin's query and retention copies; it does not rewrite OpenClaw session history or the main model's input.

## OpenClaw compatibility

This fork builds against the official OpenClaw `2026.10.4` SDK and declares that
exact peer dependency. Older hosts are not supported by this release.

The entry uses `definePluginEntry` from `openclaw/plugin-sdk/plugin-entry` and
registers typed hooks with `api.on(...)`. Plugin settings come from the host's
resolved `api.pluginConfig`; SDK imports use focused public subpaths.

- `before_prompt_build` uses `currentUserMessage` when supplied. An explicit
  empty string skips recall, including image-only requests; it never falls back
  to history. The prepared prompt is used only when the harness omits the field.
- `agent_end` captures turns at the configured retention cadence. `session_end`
  flushes pending turns through `ctx.endedTranscript.readTail(...)`, bounded to
  1,000 messages and 2 MiB, while the handler is active. If the reader is absent or unavailable, the flush is
  skipped; the plugin does not read a session JSONL file as a fallback. The host
  may truncate the tail to its limits, so very large pending windows can be
  incomplete. Shutdown/restart gives all session-end handlers a shared two-second
  drain budget. Pending retains are persisted to the local outbox before any
  delivery attempt to Hindsight.
- Recall progress keeps the public SDK `emitAgentEvent` import because the
  registration API's event facade disallows global side effects in agent-scoped
  prompt hooks.

### Hook permissions

As a non-bundled plugin, automatic recall and retention require explicit
conversation access. Merge these keys into the existing entry in
`~/.openclaw/openclaw.json`; `hooks` is alongside `config`:

```json
{
  "plugins": {
    "entries": {
      "hindsight-memory": {
        "enabled": true,
        "hooks": {
          "allowConversationAccess": true,
          "allowPromptModification": true
        }
      }
    }
  }
}
```

`allowConversationAccess` admits conversation hooks, including
`before_prompt_build` and `agent_end`, and grants access to the bounded ended
transcript when the host has a safe source. `session_end` itself can still run as
a metadata-only hook without the grant. `allowPromptModification` defaults to
allowed; explicitly setting it to `false` blocks `before_prompt_build`, disabling
automatic recall injection. It does not grant conversation access. See the
[official hook permissions](https://docs.openclaw.ai/plugins/hooks#permissions-and-scope)
and [session lifecycle contract](https://docs.openclaw.ai/plugins/hooks/reference#hook-catalog).

The memory-slot switch from `memory-core` to `hindsight-memory` is expected:
Hindsight replaces OpenClaw's built-in memory plugin. A doctor report that
`memory-core` is not selected for that slot is therefore expected as well.

## Documentation

For full documentation, configuration options, troubleshooting, and development guide, see:

**[OpenClaw Integration Documentation](https://vectorize.io/hindsight/sdks/integrations/openclaw)**

## Development

To test local changes to the Hindsight package before publishing:

1. Add `embedPackagePath` to your plugin config in `~/.openclaw/openclaw.json`:

```json
{
  "plugins": {
    "entries": {
      "hindsight-memory": {
        "enabled": true,
        "config": {
          "embedPackagePath": "/path/to/hindsight-wt3/hindsight-embed"
        }
      }
    }
  }
}
```

2. The plugin will use `uv run --directory <path> hindsight-embed` instead of `uvx hindsight-embed@latest`

3. To use a specific profile for testing:

```bash
# Check daemon status
uvx hindsight-embed@latest -p openclaw daemon status

# View logs
tail -f ~/.hindsight/profiles/openclaw.log

# List profiles
uvx hindsight-embed@latest profile list
```

## Backfilling Existing OpenClaw History

The package includes a config-aware backfill CLI for importing historical OpenClaw sessions into Hindsight.

Backfill discovers active SQLite transcripts through the host and continues to read legacy JSONL files, including the existing migration archive directory. Retained/reset SQLite transcripts require `--include-retained-sqlite`; this is separate from `--include-archive` / `--exclude-archive`, which keep their migration JSONL meaning. Host reset/deleted file archives and compressed artifacts are not added automatically.

Backfill works with stock OpenClaw `2026.11.6`; no core source patch or custom host build is required. It uses the host's released corpus compatibility function and public session-store and agent-session helpers, without reading the core database schema directly.

`--openclaw-root` selects the configuration and state root. A separate source process reads configuration and resolves the host's canonical store paths. SQLite's online backup API captures each physical store through a read-only connection, including committed WAL data. Another process reads that private snapshot using an isolated state root, home directory and minimal configuration; host admission, restoration or repair can affect only the snapshot. The private layout preserves configured agent ownership and the distinction between default, templated and fixed stores. Before reading, the isolated process must resolve the expected private database; a mismatch stops planning. Original session-store overrides remain authoritative in source metadata. `--profile` is a reporting label and does not select another data directory.

Snapshots are private temporary files outside the selected state root and are removed after their readers exit. They require space for the selected databases. External cold archive files are not copied or read through a fallback to the original store; an unavailable archive makes planning fail before Hindsight initialization. Stores that the host refuses because they require schema or canonical session-key migration also stop planning. Backfill does not run Doctor or migrate the original state.

By default it mirrors the active plugin settings for:

- `dynamicBankId`
- `dynamicBankGranularity`
- `bankIdPrefix`
- local daemon vs external `hindsightApiUrl`

Dry-run example:

```bash
node dist/backfill.js \
  --openclaw-root ~/.openclaw \
  --dry-run
```

Direct invocation from a built checkout:

```bash
node dist/backfill.js --openclaw-root ~/.openclaw --dry-run
```

Migration-oriented overrides are explicit:

```bash
node dist/backfill.js \
  --openclaw-root ~/.openclaw \
  --bank-strategy agent \
  --agent proj-run \
  --resume \
  --max-pending-operations 10
```

Useful options:

- `--agent <id>` limit import to selected agents
- `--exclude-archive` ignore `sessions-archive-from-migration_backup`
- `--include-retained-sqlite` also include retained/reset SQLite transcripts; off by default, independently of migration archives
- `--bank-strategy mirror-config|agent|fixed`
- `--resume` skip only entries already finalized as completed
- `--checkpoint <path>` store progress outside the default location
- `--wait-until-drained` block until the touched bank queues have finished and checkpoint state can be finalized

Planning retains each source's original messages, tool calls/results, recorded timestamps, provenance and per-message sender attribution, then applies the same retention filtering used by live turns. SQLite snapshots follow the host's visible branch. Missing attribution or timestamps are left unknown.

The plan deduplicates copies by agent and session identity, prefers SQLite as the canonical source, and rejects conflicting copies rather than silently choosing different content. Traversal is deterministic and duplicate copies do not consume the session limit. Document IDs remain `backfill::<bankId>::<agentId>::<sessionId>`, and checkpoint version 1 remains readable. New checkpoint rows record source identity; `filePath` / `file_path` refer only to real JSONL files, while SQLite metadata preserves the host's logical store selector.

Dry-run never initializes Hindsight, enqueues retain requests, saves a checkpoint, or invokes a writable host reader against the original store. The summary distinguishes missing stores, filtered/empty transcripts and duplicate sources. Refused, unreadable, unavailable or conflicting selected sources stop the plan before any Hindsight initialization; `--json` reports an incomplete source plan with `plan_complete: false`. A matching original session header is required to distinguish a valid empty transcript from missing data. Read-only SQLite access may use normal coordination sidecars, so this contract concerns original source data and writable lifecycle operations rather than promising that the filesystem never changes.

Resume still skips only completed checkpoint entries. Entries previously enqueued retain their existing behavior: `--wait-until-drained` waits for that work; otherwise they can be sent again. This does not provide exactly-once delivery after a lost acknowledgement, and existing remote memories are not rewritten by a dry-run.

## Links

- [Hindsight Documentation](https://vectorize.io/hindsight)
- [OpenClaw Documentation](https://openclaw.ai)
- [GitHub Repository](https://github.com/vectorize-io/hindsight)

## License

MIT
