# Hindsight Memory contributor guide

## Upstream tracking & provenance

The [upstream integration directory][upstream] for
`@vectorize-io/hindsight-openclaw` `v0.13.0` is pinned to
`87be3538bf93d3377abdd0569407348da2f10f58`.
The fork's initial import commit is `3181a96`. It matches the contents of all
43 upstream integration files and adds [LICENSE](LICENSE). Two shell scripts
have different executable bits in the import.
Preserve the Vectorize AI, Inc. MIT copyright notice in [LICENSE](LICENSE).
`package.json` pins `@vectorize-io/hindsight-client` to `1.4.1`. The remote
Hindsight Server must be at least `1.3.0` and have document text storage enabled.

- **Last reviewed upstream commit** — [`4a32ba1d73`][upstream-reviewed] updates Vite for the OpenClaw integration. The 2026-12-17 commit changes only the Vite dev dependency in `hindsight-integrations/openclaw`. Integration runtime code is identical to the `v1.3.0` baseline. The client pin matches the Hindsight 1.4.1 release.
- Ported [#7483 (`b14b59ccd1`)][upstream-steering] to exclude plugin steering before recall, retention and turn counting. Ported [#7485 (`be2e51aeeb`)][upstream-timeout] to give the prompt hook a budget based on the configured recall deadline.
- [#7487 (`11f9503cc3`)][upstream-client-lifecycle] addresses upstream's global client handle. This fork uses registration-owned client lifecycles, `registrationMode`, and a stacked turn-context registry so temporary registrations preserve active contributors.
- [#7489 (`c26c27f549`)][upstream-reset] changes document identity at session reset. This fork uses its existing per-session rotation policy, including `retain.documentRotation: "weekly"`.
- [#7488 (`36cbc9976f`)][upstream-backfill] updates bank routing for the retired offline backfill CLI.

1. On each OpenClaw or Hindsight Memory upgrade, check `vectorize-io/hindsight`
   `hindsight-integrations/openclaw` and `@vectorize-io/hindsight-client` for new
   versions or commits.
2. Review any updates against the **last reviewed upstream commit** (and the
   pinned `@vectorize-io/hindsight-client` version) using commit diffs or
   changelogs.
3. Port any new behavior or fixes this fork needs.
4. Keep the historical upstream and fork import SHAs fixed; update the **last
   reviewed upstream commit** (and `@vectorize-io/hindsight-client` version, if
   changed) in this guide in the same change or PR. Update the README too
   wherever it records the client or server version baseline.

[upstream]: https://github.com/hindsightai/hindsight/tree/87be3538bf93d3377abdd0569407348da2f10f58/hindsight-integrations/openclaw
[upstream-reviewed]: https://github.com/vectorize-io/hindsight/commit/4a32ba1d73
[upstream-client-lifecycle]: https://github.com/vectorize-io/hindsight/commit/11f9503cc3
[upstream-steering]: https://github.com/vectorize-io/hindsight/commit/b14b59ccd1
[upstream-timeout]: https://github.com/vectorize-io/hindsight/commit/be2e51aeeb
[upstream-reset]: https://github.com/vectorize-io/hindsight/commit/c26c27f549
[upstream-backfill]: https://github.com/vectorize-io/hindsight/commit/36cbc9976f

## Runtime and configuration

Build and test against the exact OpenClaw SDK version `2026.12.21`.

Keep the six root fields in `openclaw.plugin.json`, `src/types.ts`, `src/config.ts` and the README aligned. The strict schema rejects removed fields, including `bank.granularity`. Treat `bank.agentMap` as a trust boundary. All sessions of agents mapped to one bank share its history and new retain writes. For mixed private/shared use, leave the agent unmapped or split it into agents mapped to distinct banks. All automatic recall (hook and Context Engine), automatic retain (including session end), and manual tools must call `resolveMemoryBank` before memory I/O. Unmapped sessions require a valid host-prepared `memoryAudience`. Use the encoded agent ID for owner-private access and the prepared session key for conversation isolation, including inherited conversations. Skip unidentified calls and reject malformed or mismatched audiences even for mapped agents. `bank.defaultId` remains accepted for configuration compatibility. Recall uses user and assistant messages and built-in preambles. Retention uses structured blocks, built-in extraction guidance and source `openclaw`. Logging exposes only `level`. See the README migration list when changing deployment config.

`src/index.ts` wires one client lifecycle, outbox and set of hook caches per registration. `src/client.ts` validates health and Server >=1.3.0 with stored document text and cancels requests and health retry delays on stop. `src/outbox.ts` watches the outbox and its parent for publication and directory replacement. Keep retrying missing watch coverage with a capped delay until both watches recover, stop all watchers and timers on disposal, and avoid polling healthy empty queues. Normalize legacy per-item filenames before selecting a FIFO delivery batch. Keep operation IDs stable through replay and stop. `src/retain-hooks.ts` applies scope/cadence rules and `src/retain.ts` builds append requests. Keep shared text cleanup in `src/sanitize.ts` and session exclusions in `src/session-patterns.ts`.

`src/bank-routing.ts` validates host-prepared audiences. `src/knowledge-tools.ts` registers local JSON schemas without contacting the server. Preserve `src/authority-guard.ts` checks on each HTTP attempt and before result release. Only full registrations own the shared v1 Context Engine contributor. Every registration must clean up on disposal. Operators provision banks on the server.

`src/turn-context-registry.ts` shares the v1 registration contract with Context
Engine and Skill Harness. Each contributor ID has a stack of active
registrations. Disposal removes only the owning registration. Removing an entry
below the top keeps the current contributor active. Only removing the top can
restore the next still-registered contributor. An entry removed earlier stays
removed when the top is later removed.

## Verification

Ubuntu CI runs Node 24.22.1 and 26.12.1. For local verification, run `pnpm format:check`. CI runs `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test`, `pnpm build`, and `pnpm test:plugin-loader` in order. The suite is serial and uses local fixtures. The build cleans `dist`. The compiled loader test checks hooks, service, disposal and tools against the manifest. The offline backfill CLI, integration-server suite and npm pack hooks were retired.

## Automatic recall and summary injection

The `before_prompt_build` hook and the optional v1 Context Engine contributor share `prepareHindsightTurnContext` in [src/recall.ts](src/recall.ts) for recall, deadlines, progress events, and the final injected block. [src/recall-summary.ts](src/recall-summary.ts) owns model selection, the tool-free completion, and citation validation. When changing model selection or host LLM permissions, check [Summarize automatic recall](README.md#summarize-automatic-recall) and keep the runtime defaults, manifest, and README in sync.

- Keep summarization opt-in. Select the introduction from the content actually returned. A successful nonempty summary includes the `memory_recall` lookup hint. A valid empty selection omits the whole block. A model error, invalid output, or timeout uses raw recall while the hook and audience are still current. Preserve the cancellation and audience checks before delivering either form.
- Give the model numbered results. Accept bare JSON or a single complete JSON code fence, validate each claim's one-based source indices, then build citations from the selected results. `[memory:ID]` can be opened with `memory_recall({"memory_id":"ID"})` in the authorized bank. `[doc:ID]` identifies the source document. Keep example IDs out of the citation syntax in the injected lookup hint.
- Format the injection timestamp for the same instant as its UTC offset. Use `agents.defaults.userTimezone`, falling back to the host timezone if unset or invalid. Cover midnight rollover and daylight-saving offsets when changing the formatter.
- Keep recall and summary events correlated by `runId` and `recallId`. Terminal `durationMs` measures the individual stage. A terminal summary also carries `totalDurationMs` from recall start, including empty, failed, and cancelled summaries. See the [recall progress event contract](README.md#recall-progress-event-contract).
- Before `recall.topK`, [src/recall-dedup.ts](src/recall-dedup.ts) folds duplicate and safe near-duplicate results in rank order (in-memory only; never mutates the bank or input array). Every candidate pair is checked against the exported deterministic P0 hard-guard (`evaluateHardGuard(a, b)` / `canSafelyFoldNearDuplicate(a, b)`) on the **raw** texts before folding. Only exact duplicates (identical raw text or identical after trivial whitespace/line-ending normalization -> `exact_duplicate`) and proven safe near-duplicates (`safe_near_duplicate`, differing only in trivial case/punctuation/formatting, lossless Markdown link wrappers, or a closed allowlist of non-substantive recall framing prefixes with zero guard mismatches) are folded. Any mismatch in negation or authorization/permission polarity (`negation_or_auth_mismatch`), URLs/domains/file paths (`url_or_path_mismatch`), versions/PR/issue numbers/commit SHAs (`version_mismatch`), dates/times/weekdays/durations/relative time markers (`date_or_time_mismatch`), numbers/units/signs/percentages/currency/comparison operators (`numeric_or_unit_mismatch`), subjects/entities/`@mentions`/backtick/technical identifiers (`subject_or_entity_mismatch`), additive information in either order (`additive_info`), or text exceeding 1,500 characters (`oversized_text`) sets `hardBlocked: true` and keeps both items; future semantic layers (P1a) MUST NOT override a hard-guard block. Any other non-identical pair fails closed (`unverifiable_difference`) and keeps both. Canonical URL extraction preserves Markdown destination punctuation, balanced parentheses, adjacent links, and skips optional titles (including URLs inside titles). `deduplicateRecallResultsWithStats` returns low-cardinality de-identified telemetry (`totalInput`, `scanned`, `candidates`, `kept`, `folded`, `exactDuplicatesFolded`, `safeNearDuplicatesFolded`, `protected`, `protectedByReason`) with no raw memory text; `src/recall.ts` logs it at debug level when items are folded or protected. Compare only the first 64 results and append any remainder unchanged. Keep an item whose `text` is missing or not a string. Do not add a config field for this fold.

For parser, model-selection, or lifecycle changes, run `pnpm exec vitest run src/recall-summary.test.ts src/recall-lifecycle.test.ts --maxWorkers=1 --no-file-parallelism`. The timestamp cases live in [src/index.test.ts](src/index.test.ts).
