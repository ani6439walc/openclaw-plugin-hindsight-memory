# Hindsight Memory contributor guide

## Runtime and configuration

Keep the six root fields in `openclaw.plugin.json`, `src/types.ts`, `src/config.ts` and the README aligned. The strict schema rejects removed fields, including `bank.granularity`. Bank routing uses `agentMap`, the encoded host agent ID, then `defaultId` for unidentified automatic calls. Recall uses user and assistant messages and built-in preambles. Retention uses structured blocks, built-in extraction guidance and source `openclaw`. Logging exposes only `level`. See the README migration list when changing deployment config.

`src/index.ts` wires one client lifecycle, outbox and set of hook caches per registration. `src/client.ts` validates health and Server >=1.3.0 with stored document text and cancels requests and health retry delays on stop. `src/outbox.ts` watches the outbox for new item files and handles, single-worker delivery and pending-only retries. Keep operation IDs stable through replay and stop. `src/retain-hooks.ts` applies scope/cadence rules and `src/retain.ts` builds append requests. Keep shared text cleanup in `src/sanitize.ts` and session exclusions in `src/session-patterns.ts`.

`src/bank-routing.ts` validates host-prepared audiences. `src/knowledge-tools.ts` registers local JSON schemas without contacting the server. Preserve `src/authority-guard.ts` checks on each HTTP attempt and before result release. Only full registrations own the shared v1 Context Engine contributor. Every registration must clean up on disposal. Operators provision banks on the server.

## Verification

Ubuntu CI runs Node 24.22.1 and 26.12.1. Use `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test`, `pnpm build`, and `pnpm test:plugin-loader` in order. The suite is serial and uses local fixtures. The build cleans `dist`. The compiled loader test checks hooks, service, disposal and tools against the manifest. The offline backfill CLI, integration-server suite and npm pack hooks were retired.

## Automatic recall and summary injection

The `before_prompt_build` hook and the optional v1 Context Engine contributor share `prepareHindsightTurnContext` in [src/recall.ts](src/recall.ts) for recall, deadlines, progress events, and the final injected block. [src/recall-summary.ts](src/recall-summary.ts) owns model selection, the tool-free completion, and citation validation. When changing model selection or host LLM permissions, check [Summarize automatic recall](README.md#summarize-automatic-recall) and keep the runtime defaults, manifest, and README in sync.

- Keep summarization opt-in. Select the introduction from the content actually returned. A successful nonempty summary includes the `memory_recall` lookup hint. A valid empty selection omits the whole block. A model error, invalid output, or timeout uses raw recall while the hook and audience are still current. Preserve the cancellation and audience checks before delivering either form.
- Give the model numbered results. Accept bare JSON or a single complete JSON code fence, validate each claim's one-based source indices, then build citations from the selected results. `[memory:ID]` can be opened with `memory_recall({"memory_id":"ID"})` in the authorized bank. `[doc:ID]` identifies the source document. Keep example IDs out of the citation syntax in the injected lookup hint.
- Format the injection timestamp for the same instant as its UTC offset. Use `agents.defaults.userTimezone`, falling back to the host timezone if unset or invalid. Cover midnight rollover and daylight-saving offsets when changing the formatter.
- Keep recall and summary events correlated by `runId` and `recallId`. Terminal `durationMs` measures the individual stage. A terminal summary also carries `totalDurationMs` from recall start, including empty, failed, and cancelled summaries. See the [recall progress event contract](README.md#recall-progress-event-contract).

For parser, model-selection, or lifecycle changes, run `pnpm exec vitest run src/recall-summary.test.ts src/recall-lifecycle.test.ts --maxWorkers=1 --no-file-parallelism`. The timestamp cases live in [src/index.test.ts](src/index.test.ts).
