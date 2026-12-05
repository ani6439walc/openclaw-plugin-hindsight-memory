# Hindsight Memory contributor guide

## Remote server connection

The Gateway service, lazy initialization, knowledge tool execution, and backfill use
the remote Hindsight HTTP API. Resolve the configured `baseUrl` before
`HINDSIGHT_API_URL`. Backfill also accepts an explicit `--api-url` override.
Keep registration and tool catalog discovery independent of endpoint availability.
Validate the endpoint before connecting, and check live invocation and audience
authority before resolving a tool's bank or dispatching HTTP. Backfill planning
and `--help` must work offline. The API token is the only plugin secret input.

## Configuration and bank ownership

Keep the manifest, nested `PluginConfig` type, runtime defaults, backfill, and UI paths in sync. The only root fields are `baseUrl`, `apiKey`, `bank`, `recall`, `retain`, and `logging`. Validate live and offline settings against the manifest. The host resolves the `apiKey` SecretRef for live use. Backfill plans can retain an unresolved reference until execution.

Operators provision banks and configure their policies on the Hindsight server. Resolve explicit agent mappings first, then dynamic or static routing. Recall, retention, tools, and backfill must never create a bank or patch bank settings. Keep invocation and audience checks on every knowledge-tool transport attempt and before returning results.

Automatic recall uses user context in both supported delivery paths. Retention emits JSON with typed blocks by default or strings when `retain.toolCalls` is false. Both paths strip injected context and preserve per-message speaker attribution.

## Automatic recall and summary injection

The `before_prompt_build` hook and the optional v1 Context Engine contributor share `prepareHindsightTurnContext` in [src/index.ts](src/index.ts) for recall, deadlines, progress events, and the final injected block. [src/recall-summary.ts](src/recall-summary.ts) owns model selection, the tool-free completion, and citation validation. When changing model selection or host LLM permissions, check [Summarize automatic recall](README.md#summarize-automatic-recall) and keep the runtime defaults, manifest, and README in sync.

- Keep summarization opt-in. Select the introduction from the content actually returned. A successful nonempty summary includes the `memory_recall` lookup hint, including with a custom `recall.preamble`. A valid empty selection omits the whole block. A model error, invalid output, or timeout uses raw recall while the hook and audience are still current. Preserve the cancellation and audience checks before delivering either form.
- Give the model numbered results. Accept bare JSON or a single complete JSON code fence, validate each claim's one-based source indices, then build citations from the selected results. `[memory:ID]` can be opened with `memory_recall({"memory_id":"ID"})` in the authorized bank. `[doc:ID]` identifies the source document. Keep example IDs out of the citation syntax in the injected lookup hint.
- Format the injection timestamp for the same instant as its UTC offset. Use `agents.defaults.userTimezone`, falling back to the host timezone if unset or invalid. Cover midnight rollover and daylight-saving offsets when changing the formatter.
- Keep recall and summary events correlated by `runId` and `recallId`. Terminal `durationMs` measures the individual stage. A terminal summary also carries `totalDurationMs` from recall start, including empty, failed, and cancelled summaries. See the [recall progress event contract](README.md#recall-progress-event-contract).

For parser, model-selection, or lifecycle changes, run `pnpm exec vitest run src/recall-summary.test.ts src/recall-lifecycle.test.ts --maxWorkers=1 --no-file-parallelism`. The timestamp cases live in [src/index.test.ts](src/index.test.ts). For package changes, use the repository's [CI workflow](.github/workflows/ci.yml), including the check that packing restores the manifest.
