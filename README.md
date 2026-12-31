# Hindsight Memory Plugin for OpenClaw

Biomimetic long-term memory for [OpenClaw](https://openclaw.ai) using [Hindsight](https://vectorize.io/hindsight). Automatically captures conversations and intelligently recalls relevant context.

## This fork

This fork started with [Vectorize Hindsight's `hindsight-integrations/openclaw`](https://github.com/hindsightai/hindsight/tree/87be3538bf93d3377abdd0569407348da2f10f58/hindsight-integrations/openclaw)
at upstream commit `87be3538bf93d3377abdd0569407348da2f10f58`
(`@vectorize-io/hindsight-openclaw` `v0.13.0`). The fork's initial import
commit is `3181a96`. It matches the contents of all 43 upstream integration
files and adds [LICENSE](LICENSE).

The fork adds automatic recall progress events for
[discord-activity](https://github.com/ani6439walc/openclaw-plugin-discord-activity).
It uses `@vectorize-io/hindsight-client` `1.4.1` to connect to a separately
operated Hindsight Server `1.3.0` or later with document text storage enabled.
The upstream integration was reviewed through [`4a32ba1d73`](https://github.com/vectorize-io/hindsight/commit/4a32ba1d73).
That 2026-12-17 commit changes only the integration's Vite dev dependency.
The integration runtime code is identical to the `v1.3.0` baseline.
The client pin matches the Hindsight 1.4.1 release. See [upstream tracking](AGENTS.md#upstream-tracking--provenance)
for the ported fixes and review decisions.
Original code is copyright Vectorize AI, Inc., licensed under [MIT](LICENSE).

The package name is `hindsight-memory`; the OpenClaw plugin ID is
`hindsight-memory`. Use this fork **in place of** the official integration, not
alongside it. This README does not assume the fork is published to npm.

## Quick Start

Requires OpenClaw `2026.12.21`, Node.js `>=24.16.0 <25 || >=26.1.0`,
and `pnpm@12.15.0` (matching `package.json`).

Build and check the package:

```bash
git clone https://github.com/ani6439walc/openclaw-plugin-hindsight-memory.git
cd openclaw-plugin-hindsight-memory
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
pnpm test:plugin-loader
```

Point OpenClaw at the built checkout using its plugin load path. Configure the remote endpoint and the hook permissions below, then inspect the loaded plugin with `openclaw plugins inspect hindsight-memory --runtime --json`.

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

The plugin ID is `hindsight-memory`; migrate the previous entry, allow/deny references,
and memory slot from `hindsight` when upgrading. The package name is unchanged.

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

- `below_min_chars` indicates the cleaned request is shorter than `recall.decision.minChars` with Decision enabled.
- `below_min_trigger_chars` indicates the cleaned request is shorter than `recall.minTriggerChars` with Decision disabled.
- `client_unavailable` indicates the Hindsight client was unavailable after recall started.

The `hindsight-memory.decision` payload shares `pluginId`, `recallId`, and the
optional `sessionKey` with the recall payload. A Decision evaluation emits
`started` and can emit one terminal event with its elapsed `durationMs`.

| Terminal state | Outcome    | Other fields                                                                                                                                               |
| -------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `completed`    | `allow`    | Finite `probability` and `threshold` in `[0, 1]`. The probability meets or exceeds the threshold.                                                          |
| `completed`    | `skip`     | The same numeric fields, with `reason: "below_threshold"`.                                                                                                 |
| `completed`    | `fallback` | `reason` is `timeout`, `unavailable`, `error`, `invalid`, or `missing_runtime`. `fallbackAction` is `skip` or `recall`, based on `recall.minTriggerChars`. |
| `cancelled`    |            | `reason` is `service_stopped` or `timeout` (the hook budget expired).                                                                                      |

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

### Remote server configuration

Set `plugins.entries.hindsight-memory.config.baseUrl` to your server's HTTP(S)
base URL. A blank or unset value uses `HINDSIGHT_API_URL` from the process environment.
Service startup and knowledge tool execution require a URL. The server manages its own
model credentials. If it requires authentication, configure the token as a SecretRef:

```bash
openclaw config set plugins.entries.hindsight-memory.config.apiKey \
    --ref-source env --ref-id HINDSIGHT_API_TOKEN
openclaw config validate
```

When upgrading from a plugin-managed server, migrate any memory banks you need to the
remote deployment and remove the old server and model settings from the plugin entry
before validation. Move existing remote connection and routing settings into the new configuration shape.

## Configuration

The plugin accepts six root fields: `baseUrl`, `apiKey`, `bank`, `recall`, `retain` and `logging`. Operators provision the target banks and configure their policies on the server.

```json
{
  "baseUrl": "https://hindsight.example.com",
  "bank": { "agentMap": { "main": "personal", "research": "team" } },
  "recall": { "budget": "mid", "skipSessions": ["agent:*:cron:**"] },
  "retain": { "documentRotation": "weekly" },
  "logging": { "level": "info" }
}
```

### Bank routing

An explicit entry in `bank.agentMap` is a **trust boundary**. Every session of every agent mapped to the same bank can recall its contents, including new automatic retains and manual writes from private sessions and shared channels. Mapping keys and values are trimmed and case-sensitive.

Automatic recall (including the Context Engine contributor), automatic retain and manual knowledge tools all route using the host-prepared `memoryAudience`. For unmapped sessions, an `owner-private` audience uses the percent-encoded agent ID. A `conversation` audience uses its own session key, including when inherited by a subagent. For example, an audience with key `agent:bot:discord:group:room` uses `bot::discord%3Agroup%3Aroom`. An audience with key `agent:bot:main` uses `bot::conversation%3Aagent%3Abot%3Amain`.

An unmapped session without a prepared audience skips memory access, including session-end tail retention or a Context Engine request whose host omits the audience. Invalid or conflicting audiences are rejected even for mapped agents. Calls without an identifiable agent skip memory access. Non-session calls with an explicit agent ID can access that agent's bank.

### Upgrading existing configurations

The schema rejects unknown properties at the root and in each section. Remove `bank.granularity`, `bank.dynamic` and `bank.id` before loading this version. If an agent serves both private and shared contexts, leave it unmapped to preserve isolation, or split those contexts across agents mapped to distinct banks. Map agents to the same existing server-side bank only when you intend all their sessions to share its history and future writes. Changing routing leaves existing data in its original bank.

Remove `recall.preferObservations`, `recall.preamble`, `recall.roles`, `retain.toolCalls`, `retain.roles`, `retain.tags`, `retain.source`, `retain.context`, `retain.queue`, `logging.summaryIntervalMs` and `logging.perfTiming`. The offline historical backfill CLI and npm tarball scripts have been removed. Drain a legacy JSONL queue or a custom queue directory before switching. Existing per-item outbox files in the default directory remain deliverable.

| Option                    | Default           | Description                                                                                                                                                                                                                                                                                     |
| ------------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bank.agentMap`           | {}                | Host agent ID to a bank shared by all its sessions.                                                                                                                                                                                                                                             |
| `bank.defaultId`          | "openclaw"        | Accepted for configuration compatibility. Unidentified calls skip memory access.                                                                                                                                                                                                                |
| `recall.skipSessions`     | `[]`              | Session-key globs that skip automatic recall. `["**"]` disables it globally; explicit tools are unaffected.                                                                                                                                                                                     |
| `retain.skipSessions`     | `[]`              | Session-key globs that skip automatic retention, including session-end tail retention. `["**"]` disables it globally; explicit tools are unaffected.                                                                                                                                            |
| `retain.everyNTurns`      | `1`               | Retain every Nth turn. `1` = every turn (default). Values > 1 enable chunked retention with a sliding window.                                                                                                                                                                                   |
| `retain.overlapTurns`     | `0`               | Extra prior turns included when chunked retention fires. Window = `retain.everyNTurns + retain.overlapTurns`. Only applies when `retain.everyNTurns > 1`.                                                                                                                                       |
| `retain.documentRotation` | `"none"`          | Rotate append-mode session documents by `"weekly"` ISO week or `"monthly"` calendar month. Rollover follows `agents.defaults.userTimezone`, falling back to the host timezone.                                                                                                                  |
| `recall.budget`           | `"mid"`           | Recall effort: `low`, `mid`, or `high`. Higher budgets use more retrieval strategies.                                                                                                                                                                                                           |
| `recall.maxTokens`        | `1024`            | Max tokens for recall response. Controls how much memory context is injected per turn.                                                                                                                                                                                                          |
| `recall.timeoutMs`        | `10000`           | Deadline for the auto-recall request, in ms. The minimum is `1000`. At the deadline the HTTP request itself is aborted, not just abandoned, so a slow recall stops consuming a connection.                                                                                                      |
| `recall.types`            | `["observation"]` | Memory types to recall. Options: `world`, `experience`, `observation`. Defaults to observations — the consolidated, deduplicated view — to avoid surfacing the same answer multiple times when many raw memories say the same thing.                                                            |
| `recall.minScores`        | `{}`              | Optional score floors for auto-recall, keyed by stage (for example `{"reranker": 0.3}`). Missing fields impose no floor; memories with missing or `null` scores pass. Reranker scores are query-local, so use this as a garbage gate rather than a calibrated relevance dial.                   |
| `recall.summary.enabled`  | `false`           | Use a tool-free model completion to summarize automatic recall before injection.                                                                                                                                                                                                                |
| `recall.summary.model`    | —                 | Optional summary model reference, resolved before the current run model and the agent's effective primary.                                                                                                                                                                                      |
| `recall.topK`             | —                 | Max number of memories to inject per turn. Hard cap applied after deterministic near-duplicate folding.                                                                                                                                                                                         |
| `recall.contextTurns`     | `1`               | Number of user turns to include when composing recall query context. `1` keeps latest-message-only behavior.                                                                                                                                                                                    |
| `recall.minTriggerChars`  | `5`               | Minimum cleaned current query length for automatic recall, before conversation context is added. Positive integer, counted in JavaScript UTF-16 code units (most Chinese characters count as one). Set to `1` to allow single-character requests; empty and operational inputs remain excluded. |
| `recall.decision`         | —                 | Optional [Decision gate](#gate-automatic-recall-with-a-decision-model) for automatic recall.                                                                                                                                                                                                    |
| `recall.semanticDedup`    | —                 | Optional [bounded semantic near-duplicate judgment](#bounded-semantic-near-duplicate-judgment-p1a--p2) (default disabled, `shadow` mode) via OpenClaw Decision Runtime.                                                                                                                         |
| `recall.maxQueryChars`    | `800`             | Maximum character length for the composed recall query before calling recall.                                                                                                                                                                                                                   |
| `recall.turnContextMode`  | `"hook"`          | For user-position recall, `hook` uses the prompt hook, `context-engine` delegates to the v1 Context Engine, and `auto` uses the hook if the engine made no attempt or deferred for a missing audience and the hook supplies one.                                                                |
| `baseUrl`                 | —                 | Required remote server URL; defaults to `HINDSIGHT_API_URL`                                                                                                                                                                                                                                     |
| `apiKey`                  | —                 | Auth token for external API. Falls back to `HINDSIGHT_API_TOKEN`. **Sensitive** — set via `openclaw config set ... --ref-source env --ref-id HINDSIGHT_API_TOKEN`.                                                                                                                              |
| `logging.level`           | `"info"`          | Choose `off`, `error`, `warning`, `info`, or `debug`.                                                                                                                                                                                                                                           |

Before `recall.topK`, automatic recall folds exact duplicates and hard-guard-verified safe near-duplicates in their original rank order (`src/recall-dedup.ts`, in-memory only; it never mutates the memory bank). Text longer than 1,500 characters (`oversized_text`) is checked before profiling: the exported guard returns `oversized_text`, while the bulk scan (`deduplicateRecallResultsWithStats`) keeps oversized (`> 1,500` chars) items before profiling and before recording `protectedByReason` counts. Before any fold is allowed, the deterministic P0 hard-guard (`evaluateHardGuard(a, b)`) compares the **raw** texts and fails closed: if the two memories differ in negation or authorization/permission polarity (Chinese or English), canonical URLs/Markdown link titles/domains/file paths (preserving bare URL trailing punctuation and link titles verbatim), versions/PR/issue numbers/commit SHAs, dates/times/weekdays/durations/relative time markers, numbers/units/ASCII & Unicode signs (`−`/`–`/`—`/`﹣`/`－`/`＋`)/percentages/currency/comparison operators, subjects/entities/`@mentions`/backtick or technical identifiers, or additive information (in either ordering), both memories are kept (`hardBlocked: true`, non-overridable by any future semantic layer). Non-identical pairs that cannot be reliably proven equivalent also fail closed (`unverifiable_difference`): outer and interior whitespace (including NBSP `\u00A0` and trailing/leading spaces) and internal punctuation (such as commas, colons, quotes, signs, and slashes) are never stripped, so only strict raw string equality (`a === b` -> `exact_duplicate`) and narrow lossless formatting/CRLF-to-LF/framing-prefix variants (`safe_near_duplicate`) are folded, allowing later distinct memories to backfill up to `recall.topK`. Only the first 64 results are compared; any further results stay unchanged. An item with missing or non-string text is kept. `deduplicateRecallResultsWithStats` returns low-cardinality de-identified telemetry (`totalInput`, `scanned`, `candidates`, `kept`, `folded`, `exactDuplicatesFolded`, `safeNearDuplicatesFolded`, `protected`, `protectedByReason`) with no raw memory text, logged at debug level when folding or protection occurs. No configuration field is added.

### Gate automatic recall with a Decision model

Set `recall.decision.enabled` in the Hindsight plugin's `config` to let OpenClaw's
Decision model judge whether the current request needs long-term memory. OpenClaw
selects the owning agent's effective `decisionModel`. For example, with the
TypeSafe provider configured, you can use this configuration fragment.

```json
{
  "agents": { "defaults": { "decisionModel": "typesafe/jev-latest" } },
  "plugins": {
    "entries": {
      "hindsight-memory": {
        "config": { "recall": { "decision": { "enabled": true } } }
      }
    }
  }
}
```

| Setting                     | Default | Behavior                                                                                                                                    |
| --------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `recall.decision.enabled`   | `false` | Use Decision to gate eligible automatic recall. With the gate disabled, `recall.minTriggerChars` alone sets the minimum length.             |
| `recall.decision.threshold` | `0.5`   | Recall when the Boolean `probabilityTrue` is at least this value. Accepts a finite number from `0` to `1`.                                  |
| `recall.decision.timeoutMs` | `1500`  | Decision budget in milliseconds, capped by the remaining prompt hook budget. Accepts an integer from `100` to `30000`.                      |
| `recall.decision.minChars`  | `2`     | Skip shorter cleaned requests before calling Decision, even when prior context is present. Accepts a positive integer in UTF-16 code units. |

Decision uses the current request and the user and assistant messages selected by `recall.contextTurns`. One turn sends only the current request. Larger values include preceding turns after filtering internal and operational content.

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
`recall.minTriggerChars` while the prompt hook and its audience are still current.

### Bounded semantic near-duplicate judgment (P1a + P2)

Set `recall.semanticDedup.enabled` to run bounded semantic near-duplicate
judgment through OpenClaw's existing Decision Runtime (`api.runtime.decisions`,
`purpose: "hindsight.recall_semantic_dedup"`, `priority: "optional"`). This
layer is independent of `recall.decision` (`needs_memory_recall`) and never
modifies the recall gate.

**Non-overridable P0 > P1a hierarchy**: the deterministic P0 hard-guard
(`evaluateHardGuard`) always runs first on raw memory text against **all**
currently-kept earlier items. Any candidate that is P0 hard-blocked
(`negation_or_auth_mismatch`, `url_or_path_mismatch`, `version_mismatch`,
`date_or_time_mismatch`, `numeric_or_unit_mismatch`,
`subject_or_entity_mismatch`, `additive_info`, `oversized_text`) against any
kept earlier item is vetoed and **never** sent to or overridden by the semantic
judge. Lexical similarity (Jaccard >= 0.25 or normalized substring containment)
is used only to select eligible candidate pairs from non-hard-blocked P0-kept
items.

| Setting                              | Default    | Behavior                                                                                                                                                                                                                                                                    |
| ------------------------------------ | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `recall.semanticDedup.enabled`       | `false`    | Enable bounded semantic near-duplicate judgment after P0 hard-guard filtering.                                                                                                                                                                                              |
| `recall.semanticDedup.mode`          | `"shadow"` | `"shadow"` runs off the output-critical path (never blocks recall/summary or alters P0 output) and logs P2 telemetry; `"active"` folds approved pairs before `recall.topK`.                                                                                                 |
| `recall.semanticDedup.threshold`     | `0.85`     | Minimum Decision confidence (`[0, 1]`) required to approve folding a strictly `equivalent` pair (no contradiction, no new information, and no superseding relationship; `supersedes` and `keep_both` always keep both memories and are never counted in `shadowWouldFold`). |
| `recall.semanticDedup.maxPairs`      | `4`        | Maximum candidate pairs evaluated per recall (`1` to `16`).                                                                                                                                                                                                                 |
| `recall.semanticDedup.timeoutMs`     | `800`      | Per-pair Decision timeout in milliseconds (`100` to `10000`).                                                                                                                                                                                                               |
| `recall.semanticDedup.totalBudgetMs` | `1500`     | Single monotonic total time budget in milliseconds per recall (`100` to `15000`); in `"active"` mode, further capped by remaining prompt hook budget (250 ms completion margin).                                                                                            |

**Fail-closed & off-critical-path guarantees**: a single monotonic deadline is
captured before profiling; expired or aborted passes stop scanning immediately
and veto any late approval. Every failure path — `timeout`, `unavailable`
(missing runtime or agent ID), `low_confidence`, `budget_exceeded` (`maxPairs`
or `totalBudgetMs`), `aborted`, or `error` (thrown error or malformed answer) —
always keeps both memories and increments a low-cardinality counter. Both
`shadow` and `active` modes share identical hypothetical fold simulation state
so they evaluate the exact same candidate pairs; in `shadow` mode, evaluation
runs off the output-critical path after building the P0-only output/summary so
a slow judge never deducts summary budget or triggers raw-memory fallback.
Semantic dedup runs strictly within a single recall's authorized bank/audience
and never mutates the input array or memory bank.

**P2 telemetry (de-identified logs)**: logged at `debug` level with zero raw
memory text, queries, or bank IDs (note: the configured local OpenClaw Decision
Runtime/provider still receives candidate pair text to perform semantic
judgment, including in `shadow` mode): `mode`, `candidates`, `p0Protected`
(total P0-protected items including `unverifiable_difference`),
`hardGuardBlocked` (true non-overridable P0 hard-blocks only),
`protectedByReason`, `hardGuardBlockedByReason`, `semanticEvaluated`,
`semanticFolded`, `shadowWouldFold`, `divergenceVsBaseline`,
`failuresOrTimeouts`, `latencyMs`, `latencyMsP50`, `latencyMsP95`,
`tokenUsage` (`{ inputTokens, outputTokens }` when reported by Decision
Runtime, else `null`), and `samplingDenominator` (`rawCount`, `eligiblePairs`,
`evaluatedPairs`, `skippedByBudget`). Un-annotated runtime
counters are never labeled as precision, recall, or false-merge rates.

**Shadow graduation & immediate rollback**: start with `mode: "shadow"` and
promote to `mode: "active"` only after confirming zero P0 hard-guard overrides,
P95 latency within `totalBudgetMs`, low `timeout`/`error` failure rates, and a
human-labeled shadow replay review. To roll back immediately without code
changes, set `recall.semanticDedup.mode` to `"shadow"` or
`recall.semanticDedup.enabled` to `false`.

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
          "recall": {
            "summary": { "enabled": true, "model": "bifrost/gpt-6.2-sol" }
          }
        }
      }
    }
  }
}
```

The prompt hook requests the same agent that owns the turn. OpenClaw 2026.11.12 normally runs this hook without a foreground tool binding, so passing that agent ID requires `llm.allowAgentIdOverride`. The summary model follows the same provider/model reference parsing as Skill Harness review. Omitting `config.recall.summary.model` selects the current run model, then the agent's effective primary. Using that primary needs only the agent permission. Selecting a different model, including through a per-turn model selection, also requires `llm.allowModelOverride` and a matching entry in any configured model allowlists. A denied completion falls back to the recalled list.

After retrieval and `recall.topK`, the selected model receives the cleaned current request and recalled evidence. It returns a short note for each relevant claim. Each note carries the selected memory unit IDs as `[memory:ID]` and, where available, document IDs as `[doc:ID]`. Call `memory_recall` with `{"memory_id":"ID"}` to read a cited unit in the caller's authorized bank. A document ID may cover an entire session. Empty selection omits memory context for the turn. Model errors, malformed citations, and summary deadline expiry fall back to the original recall list while the hook remains active. Service shutdown or loss of the hook or audience prevents delivery.

The introduction follows the content actually injected. Raw recall and error fallback use the raw-memory introduction. Summaries include a hint to look up a cited memory when a detail needs clarification. Both forms show the current time as `Current time (UTC+08:00): 2026-12-02 01:34`, using OpenClaw's `agents.defaults.userTimezone` or the host timezone when unset or invalid. The UTC offset follows daylight saving time for the displayed instant.

This adds one model completion for a non-empty recall on an uncached turn. It shares the prompt hook's time budget. The plugin emits separate recall and summary lifecycle events on `plugin:hindsight-memory` for Discord Activity; the events contain status, count and timing only, alongside routing identifiers.

### Manual Knowledge Tools

The plugin always registers explicit knowledge & memory tools with OpenClaw's V2 tool context (`contextVersion: 2`: `memory_recall`, `memory_reflect`, `memory_store`, `knowledge_page`). The automatic-memory exclusion lists does not restrict these tools or change their bank routing. Use `knowledge_page` to manage consolidated knowledge pages/mental models (`action: "list" | "get" | "create" | "update" | "delete"`). Use `memory_recall` for ordinary memory lookup. Use `memory_reflect` only for deliberate synthesis, retrospectives, or long-term preference/pattern questions; it retrieves memories and then calls the configured Reflect LLM to generate an answer. Use `memory_store` to upload documents or raw knowledge directly into the memory bank.

The V2 invocation and memory-audience guards run before every transport attempt, including retries, and before releasing results. A supplied audience must have a compatible agent identity. A conversation audience also needs a session ID and key. An unmapped session requires a host-prepared audience; an unmapped non-session invocation requires an explicit host agent ID.

`memory_reflect` uses conservative defaults: `budget: "low"`, `max_tokens: 1024`, and `fact_types: ["world", "experience", "observation"]`. Production deployments should also set a finite bank-level `reflect_source_facts_max_tokens` value, such as `4096` or `8192`, rather than leaving reflection source facts unlimited.

### Automatic memory scope

Automatic recall and retention are enabled by default for all session types, including cron, subagent and heartbeat. Use `recall.skipSessions` and `retain.skipSessions` to exclude sessions independently. No providers or session types are added to either list automatically. Internal coordination messages, ephemeral `temp:` sessions and invalid bank identities are still filtered.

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

Omitting either list leaves that action without scope exclusions. An empty list `[]` also imposes no scope exclusions. If a list contains patterns but the event has no session key, that action is skipped because the exclusion rules cannot be evaluated. An unknown configuration field, non-string pattern or empty pattern string is a configuration error.

**Example config** — exclude cron jobs from automatic memory entirely, allow subagents to recall but not retain:

```json
{
  "recall": { "skipSessions": ["agent:*:cron:**"] },
  "retain": { "skipSessions": ["agent:*:cron:**", "agent:*:subagent:**"] }
}
```

To disable an automatic action globally, set its list to `["**"]`. To disable both, set both lists to `["**"]`. The explicit memory and knowledge tools remain available.

### Migrating previous memory controls

This is a breaking configuration change. Remove the old fields from plugin config before loading this version; the strict configuration schema rejects them. There are no compatibility aliases.

| Removed setting                          | Replacement                                                                                                                                                                                   |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `autoRecall: false`                      | Add `"**"` to `recall.skipSessions`.                                                                                                                                                          |
| `autoRetain: false`                      | Add `"**"` to `retain.skipSessions`.                                                                                                                                                          |
| `autoRecall: true` / `autoRetain: true`  | Remove the setting; automatic memory is enabled by default.                                                                                                                                   |
| `ignoreSessionPatterns`                  | Copy its patterns into both skip lists.                                                                                                                                                       |
| `statelessSessionPatterns`               | Copy its patterns into `retain.skipSessions`; also copy them into `recall.skipSessions` if `skipStatelessSessions` was omitted or `true`.                                                     |
| `skipStatelessSessions`                  | Remove after migrating the stateless patterns; `false` meant recall remained allowed.                                                                                                         |
| `enableTools` / `enableKnowledgeTools`   | Remove; explicit tools are always registered when supported by the host. Disabling tools through plugin config is no longer supported.                                                        |
| `excludeProviders`                       | Remove; provider-wide exclusions have no lossless session-glob equivalent because provider and session namespace can differ. Choose exclusions from the actual session keys you want to skip. |
| `operationalSessionPolicy` (unpublished) | Remove; cron/subagent sessions are now eligible by default. Use the skip lists for sessions that should remain excluded.                                                                      |

Merge migrated patterns with any patterns already in the corresponding list. Existing cron, subagent and heartbeat sessions become eligible unless excluded by the new scope. To retain the old cron/subagent namespace exclusions, add `agent:*:cron:**` and `agent:*:subagent:**` to both lists. Heartbeat can also use an ordinary session key; only a dedicated heartbeat namespace can be excluded with `agent:*:heartbeat:**`. Session patterns cannot distinguish heartbeat from other runs sharing the same key.

### Durable conversation retention

Auto-retain persists each eligible transcript as a private per-item file under `$OPENCLAW_STATE_DIR/plugins/hindsight-memory/retain-queue.jsonl.d` (normally under `~/.openclaw`). Gateway startup scans for pending files. The Gateway watches for files published by any producer and rebinds its watcher when the outbox directory is replaced. If watcher coverage is lost, the Gateway retries until both directories are watched again, with delays capped at five seconds. Stopping the service cancels recovery. A healthy empty outbox has no polling timer. A service-owned turn can drain immediately. A one-shot 60-second retry runs only while items remain. Before selecting a batch of up to 50 items, the Gateway normalizes any legacy hash-only filenames so older items keep their place in FIFO order. It quarantines malformed files and removes acknowledged items. Pending files have no expiry. Each operation ID survives a lost acknowledgement or restart.

## Retention details

`retain.documentRotation` controls how automatic retains share a document for each OpenClaw `sessionKey`.

- `"none"` is the backward-compatible default. Each session appends to one document, `openclaw:<sessionKey>`.
- `"weekly"` appends to `openclaw:<sessionKey>:YYYY-Www` (for example, `:2026-W49`). The document rolls over at Monday midnight. `YYYY` is the ISO 8601 week-year, which can differ from the calendar year near New Year's Day.
- `"monthly"` appends to `openclaw:<sessionKey>:YYYY-MM` (for example, `:2026-12`). The document rolls over at midnight on the first day of the calendar month.

Rotation uses the time of the retain in `agents.defaults.userTimezone`. If the setting is absent or invalid, it uses the host timezone. Retains within the same period append to the same document, so long-lived sessions accumulate a separate document per period.

The service checks health and the minimum server version before delivery. An unavailable server leaves the same document ID and operation ID on disk.

Retained documents include metadata such as `session_key`, `agent_id`, `provider`, `channel_id`, `thread_id`, `sender_id`, `turn_index` and `retention_scope`. Each message in the retained JSON also carries a structured `timestamp` field (ISO 8601) lifted from OpenClaw's per-message time, so facts are not polluted by inline weekday/date prefixes.

Each retained user message preserves the `sender` object from its own leading OpenClaw `Conversation info` envelope, restricted to supplied string `id`, `name`, and `username` fields. Both fenced and unfenced JSON envelope bodies are supported. This keeps model role separate from the person speaking: two messages can both have `role: "user"` and different senders. Each JSON message stores `sender` beside `role` and `content`. Missing attribution remains absent, when the host supplies none. The plugin does not infer names from message text, copy a turn's sender to other messages, or attach human senders to assistant and synthetic tool-result messages. Other envelope fields, such as chat/message IDs, reply targets and recent-chat history, are stripped.

Built-in OpenClaw extraction guidance is sent separately from the transcript content and gives Hindsight's extraction LLM interpretation guidance for the retained document. The default distinguishes per-message speaker attribution from document-level routing metadata, explains that assistant-role first-person statements belong to the AI assistant, and prevents bank IDs or tags from being treated as the discussed project. Document-level `sender_id`, channel and provider values remain routing metadata; they do not identify every speaker in an appended conversation document.

Recall queries and retained transcripts strip complete Context Engine, Hindsight Memory, Skill Harness and native Active Memory injection blocks, including legacy memory tags. Host plugin steering messages are excluded from recall context, retained transcripts and turn counts. Standalone Context Engine messages are excluded from retention windows in every mode. Structured retention handles wrappers split across text blocks while preserving other block order. Messages containing only injected context are omitted. This cleanup affects the plugin's query and retention copies; it does not rewrite OpenClaw session history or the main model's input.

## OpenClaw compatibility

This fork builds against the official OpenClaw `2026.12.21` SDK and declares that
exact peer dependency. Older hosts are not supported by this release.

The entry uses `definePluginEntry` from `openclaw/plugin-sdk/plugin-entry` and
registers typed hooks with `api.on(...)`. Plugin settings come from the host's
resolved `api.pluginConfig`; SDK imports use focused public subpaths.

- `before_prompt_build` uses `currentUserMessage` when supplied. An explicit
  empty string skips recall, including image-only requests; it never falls back
  to history. The prepared prompt is used only when the harness omits the field.
  The hook has a budget of `recall.timeoutMs` plus 5,000 ms by default. The
  host's `plugins.entries.hindsight-memory.hooks.timeouts.before_prompt_build`
  takes precedence, followed by the entry's `hooks.timeoutMs`.
- `agent_end` captures turns at the configured retention cadence. `session_end`
  first requires an authorized bank route. OpenClaw's current `session_end` context
  omits `memoryAudience`, so an unmapped agent skips the tail before reading it.
  An explicit `bank.agentMap` entry authorizes the flush. See [Bank routing](#bank-routing).
  The handler reads pending turns through `ctx.endedTranscript.readTail(...)`, bounded to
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

Ubuntu CI uses Node 24.22.1 and 26.12.1. Run `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test` (serial), `pnpm build` (clean compilation), then `pnpm test:plugin-loader`. The loader check registers the compiled entry and compares its advertised tools with the manifest.

The entry point wires a registration-owned client and outbox to recall, retention, and the V2 knowledge tool factory. `src/config.ts` validates the manifest, `src/bank-routing.ts` resolves host identity and validates audiences for automatic and manual access, and `src/sanitize.ts` cleans transcript and query text. `src/recall.ts`, `src/retain.ts` and `src/retain-hooks.ts` implement the automatic paths. `src/recall.ts` runs `deduplicateRecallResultsWithStats` before `recall.topK` and logs de-identified dedup counts at debug level, followed by optional bounded semantic near-duplicate judgment (`src/recall-semantic-dedup.ts`) when `recall.semanticDedup.enabled` is true. `src/recall-dedup.ts` exports `evaluateHardGuard`, `canSafelyFoldNearDuplicate`, `deduplicateRecallResults`, and `deduplicateRecallResultsWithStats`, enforcing fail-closed P0 hard-guards on raw memory text (negation/authorization polarity, URLs/domains/paths, versions/PRs/SHAs, dates/times/relative markers, numbers/units/signs/operators, subjects/entities, additive information, and oversized text) before allowing any fold. `src/client.ts` owns connection readiness and cancellation; `src/outbox.ts` schedules delivery from `src/retain-queue.ts`. `src/knowledge-tools.ts` owns schemas and delegates. `src/turn-context-registry.ts` retains the shared v1 Context Engine contract.

## Links

- [Hindsight Documentation](https://vectorize.io/hindsight)
- [OpenClaw Documentation](https://openclaw.ai)
- [GitHub Repository](https://github.com/vectorize-io/hindsight)

## License

MIT
