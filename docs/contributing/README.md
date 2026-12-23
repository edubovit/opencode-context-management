# Contributing

The [user guide](../../README.md) covers installation, controls and configuration. This guide maps the code and the evidence needed to change it. Keep the README user-focused, operational guides under `docs/` and developer references under `docs/contributing/`. Document current behavior rather than release history.

## Development workflow

- Work on `master` in the canonical development checkout. Create branches or development worktrees only on request. Check for existing changes before editing.
- Keep the live plugin in a separate frozen clone. OpenCode watches source and configuration; pulling into that clone can interrupt active, nested, background, helper and budget-paused work. Commit and push only on request. Deployment and shared-service restart or reload require separate authorization.
- Use a private synthetic provider and isolated hosts. Never edit a live conversation as a test fixture. Treat a local OpenCode research checkout as read-only. Keep local logs and captures in ignored `.local/`; public tests must work without them. Never commit workstation paths, private configuration, credentials or session data.
- Check the public [server plugin](https://opencode.ai/docs/build/plugins/server), [RPC](https://opencode.ai/docs/build/plugins/rpc) and [terminal plugin](https://opencode.ai/docs/build/plugins/cli) contracts, then verify the exact host version against installed declarations and behavior. Use public APIs. Do not import private Core modules, patch the host or duplicate its provider converter.
- Reproduce the transition first. Test the next same-model request immediately after each context change, before a later edit can hide a failure. Compare stored history, the inspector and provider traffic separately.

## Setup

Use Node.js **22+** and npm. On Windows, use `npm.cmd` if PowerShell blocks the shim. Keep optional platform packages. OpenCode loads the TypeScript entrypoints directly; there is no separate build, lint or formatter step.

```sh
npm ci --ignore-scripts
npm run check
```

OpenCode **>=2.4.3 <3** and OpenTUI **>=0.9.9 <0.10** are supported. Development targets OpenCode **2.6.7**, OpenTUI **0.9.18** and Effect **4.1.0**. Match the host's theme and runtime pins to avoid duplicate renderer or Effect instances. Exercise the minimum host separately. Use a current patch of Node 22 or newer: some transitive tools require at least 22.19 on that line. OpenTUI's Node backend has a higher engine floor. Renderer tests use the platform Bun executable from the lockfile instead, with the Solid preload and browser conditions.

### Dependency and release checks

- [package.json](../../package.json) declares entrypoints and peer ranges; npm generates [package-lock.json](../../package-lock.json). There is no vendored host or generated plugin source. Upgrade the public OpenCode packages together, matching the runtime the host supplies. Avoid forced peer resolution.
- The `gpt-tokenizer-legacy` and `gpt-tokenizer-410` aliases are exact saved-data codecs. Verify both encodings and every supported release on Unicode edges, mixed old/new cuts and canonical restoration. Counts and cuts key on library **and** encoding. A tokenizer change invalidates request accounting.
- The scoped `glob` and `minimatch` overrides supply patched matchers outside `@opencode/util`'s pins. Before changing them, verify physical resolution from that package, ordinary matching and ignores, workspace discovery and offline packaging/extraction. The JSX compiler's scoped [parse5 override](https://github.com/advisories/GHSA-wp8c-jm64-5g84) needs synchronous ESM loading. Test `parse`, `parseFragment` and `serialize` through the compiler's own `require` and run the renderer tests.
- Both audits currently flag `tar@7.5.24` ([advisory](https://github.com/advisories/GHSA-7c32-79xj-j3jp)). `pacote` and `node-gyp` in this tree require the tar 7 stream API. Upgrade the consumers when compatible releases are available; [pacote's migration](https://github.com/npm/pacote/pull/561) changes both packing and extraction. Keep install scripts disabled and use trusted locked inputs. A plugin override does not update an embedded host.
- Keep the package private. For a version change, align both lockfile root versions, the manifest and `VERSION` in `src/config.ts`. Server and terminal plugin versions must agree. Change persisted format numbers only when the corresponding contracts change.
- Before publication, install only public files into a clean directory, repeat the checks below and review the full diff, including new files, for paths, secrets and unintended changes. Keep tested source fixed throughout the installed-host run. After an authorized dependency deployment, coordinate the service restart and terminal reconnect when all affected work is idle.

## Testing

```sh
npm run typecheck
npm test
npm run test:tui
npm run check                 # runs all three above
git diff --check
npm ls --all
npm audit
npm audit --package-lock-only
```

The Node tests run `test/*.test.ts`. They exercise normalization, reversible edits, persistence, RPC, request accounting and cancellation. The Bun launcher discovers `test/*.test.tsx`, including real component rendering and terminal event subscriptions. Keep deterministic mixed-operation tests and frozen source/request hashes. A regression is a reason to investigate the transition, not to regenerate its expected fingerprint.

### Installed-host suites

Use the **absolute path to an executable**, not an npm `.cmd` shim. The integration command runs all single-version scenarios sequentially, including the terminal and large-context cases. The upgrade command needs a separate installed baseline. Neither command uses the shared service.

```sh
npm run test:integration -- /absolute/path/to/opencode
npm run test:upgrade -- /path/to/old-opencode /path/to/new-opencode /path/to/baseline/src
```

For a plugin-only upgrade, pass the same executable twice. The baseline must export `rememberPolicy` from `src/revert.ts`. The suite writes reductions with that baseline, restarts the same private host with current code, checks saved fingerprints, Unicode cuts, failed reasoning, partition siblings, background continuations, forked instructions and blob-backed media, then exercises restoration and another restart. Older ledger versions have self-contained fixtures in the default tests.

Run one suite with `node --import tsx script/<name>-smoke.ts /absolute/path/to/opencode`, replacing `<name>` with a literal name below. Append `--tui` for the terminal checks in `host`, `fork`, `revert` and `subturn`. `fork --small` skips the large round trip. `observation` and `takeback` always drive a terminal.

| Suite | What to verify |
| --- | --- |
| `host` | Discovery, real hooks and RPC, reductions and edits, refusal, streamed progress, Stop with pending input, movement, reload, restart and inspector controls |
| `usage`, `effort`, `routed-model` | Report matching, append-only effort switches on OpenAI Responses, encrypted reasoning replay, cache recovery, media filtering, helper limits, routed capacity, held tokenizer and refusal before dispatch |
| `nested-tool`, `shell-summary` | Native limits, custom spill versus intermediate return, full file bytes, original pairs and attachments, foreground and background shell placement |
| `subagent`, `continuation`, `observation` | Child ownership, exact-once delivery after primary idle, active and nested agents, passive refresh and navigation without mutation |
| `auto-range`, `subturn` | Exact range boundaries, split/merge, tool-only continuation summary and layered restoration, final-subturn protection, last-resort log and toast |
| `helper-idle`, `helper-model` | Extra input, pre-output provider retry, empty stop, independent fresh prompt, archived model selection and unchanged server default |
| `session-input` | Automation-only handoffs; on 2.6+, `/goal` with a reviewer continuation, real Persistent activation and switch-off, isolated helpers, capped window, transient files and chronological replay |
| `fork`, `revert`, `takeback` | Independent cutoffs, retained layers, file rollback, composer restoration and immediate edited resend |

`script/host-fixture.ts` owns a foreground server, authenticated loopback client and fake provider. It isolates HOME, configuration, data, cache, state and temporary files. A supplied destination must be new. Wait for plugin activation at the actual location, including after a move. A listening port, an idle session or a successful native fork response is insufficient.

Inspect `result.json` under each printed fixture root. Require **`result.passed: true` and `cleaned: true`**. Keep the first failure if shutdown also fails. `host.log`, `stdout.log`, `requests.json` and decoded terminal screens are private diagnostics. Stop only owned processes. Terminal tests use node-pty and xterm; wait for slash-command registration, send text and Return separately and capture the active screen before shutdown resets it.

Report the host versions, platform and checks actually run. Synthetic HTTP and terminal tests do not establish live summary quality, capacity, billing or universal signed/opaque transport support. Live-provider testing requires explicit provider, model and request-limit authorization.

### Optional long-history benchmark

```sh
node --max-old-space-size=9000 --import tsx script/performance-smoke.ts /absolute/path/to/opencode /absolute/path/to/plugin/src 120
```

Run sequentially for each checkout, using the same host and screenshot count. The script loads both halves of the specified plugin, including its ledger writer, and uses the private loopback fixture. The default 120 screenshots produce about 300 MB of synthetic stored history with 49 summaries. Allow several GB of free memory. Use `0` to isolate the text-only cost.

Compare the four gaps between the previous assistant's `time.completed` and the next one's `time.created`, plus state, inspector, delete and restore timings. The gap includes Core preparation. The inspector measurement includes RPC and replay, excluding terminal drawing. Check hidden material stays off the wire, all new tool results survive, and restoration returns the identical next generation request within each run. IDs and fingerprints vary across runs. Keep time comparisons out of the pass criteria.

### Optional prompt evaluation

`npm run eval:prompts -- /absolute/path/to/opencode provider/model 10 --show` sends ten sequential, potentially billable **stateless** generation requests to the configured OpenCode service. Use a named model (optionally `provider/model#variant`). The command requires the explicit count and runs separately from `check` and `test:integration`. It sends synthetic cases and their generated responses, never a saved session. Omit `--show` for counts and literal checks alone. OpenCode may retry provider errors; the request count is a limit on client calls.

Compare runs using the same model. Inspect attribution, exact constraints and tests, invented outcomes, background leakage, the synthetic secret and injection markers, language, and the answer to the continuation question. Check that the edit changes only the requested value and the merge reconciles the corrected target. Literal checks flag passages for human review; paraphrases can pass or fail them misleadingly. Token counts are local estimates. The stateless API flattens system and user text into one prompt; the isolated host suite checks actual role separation and review history.

## Architecture

All paths below are relative to `src/`.

| Workflow | Start here | Responsibility |
| --- | --- | --- |
| Plugin startup | `server.ts`, `config.ts` | Validate settings, register hidden deny-all agents, hooks and events, own shutdown |
| Session access | `host.ts`, `host-contract.ts`, `host-runtime.ts`, `host-sessions.ts`, `activity.ts` | Public host adapter, call-scoped history reads, coalesced initialization, idle evidence and final checked writes |
| Helpers | `host-helpers.ts`, `host-response.ts`, `summary-progress.ts` | Creation, owner and attempt lifetime, full response validation, streamed and saved progress |
| Inspector transport | `rpc.ts`, `server-rpc.ts`, `control.ts`, `inspection.ts` | Strict inputs, authenticated location-scoped methods and events, projected views and full inspection |
| History | `normalize.ts`, `model.ts`, `fingerprint.ts`, `history.ts` | Native identity, model visibility, stable hashes and active spans |
| Ledger replay | `ledger.ts`, `context.ts`, `blocks.ts`, `operations.ts`, `pruning.ts` | Decode, group, apply ordered edits, retain pre-images and expand layers |
| Fork and undo | `fork.ts`, `revert.ts`, `retention.ts` | Prove history correspondence, rebuild only retained layers and ownership |
| Request dispatch | `request-hook.ts`, `request-route.ts`, `projection.ts`, `tool-result.ts`, `budget.ts`, `budget-units.ts`, `reasoning.ts` | Resolve route and account, edit current canonical messages, forecast and record the outgoing request |
| Automatic cleanup | `autocompaction.ts`, `auto-state.ts`, `auto-plan.ts`, `auto-protection.ts`, `last-resort.ts` | Own a held hook, plan the next step, authorize edits and release or reject the request |
| Manual edits | `controller.ts`, `ranges.ts`, `compaction.ts`, `subturn-plan.ts` | Resolve selections, plan legal splits, verify snapshots and apply one checked batch |
| Summary dialogue | `prompts/`, `batch.ts`, `summarize.ts`, `summary-editor.ts` | Prompt text, frozen inputs, parallel attempts, reviews, proposals and application |
| Counts and files | `tokens.ts`, `metrics.ts`, `status.ts`, `text.ts`, `storage.ts`, `snapshot.ts` | Local estimates, pinned cuts, spill previews, captures, accounting cache and effective exports |
| Terminal | `tui.tsx`, `inspector-route.tsx`, `inspector.tsx`, `subagents.tsx` | Commands, routes, input ownership and child navigation |
| Inspector state and display | `inspector-session.ts`, `inspector-content.ts`, `inspector-view.ts`, `inspector-dialogs.tsx`, `batch-progress.tsx` | Refresh, selection, counts, diagnostics, modal controls and progress |

### From stored history to a request

1. The session adapter reads public active history. It cannot retrieve arbitrary pre-checkpoint history. `transcriptView` records native source hashes even for fields the UI does not render.
2. `project` runs one `Replay` over a detached history. Blocks represent effective context, with immutable pre-images for restoration. The controller and retention code can advance this same replay one operation at a time.
3. OpenCode lowers the native history before the context hook. `projectContext` edits the supplied `SessionRequestMessage` entries while replaying the ledger. Preserve current-hook redactions, system records, attachments, provider state and chronological tool updates. Do not reconstruct content from the transcript.
4. Validate selected role, source, call and result identity. Reject missing or ambiguous pairs, including stray duplicates. A known omitted background shell or cut assistant is a narrow exception. A summary over a tool-only subturn emptied by an earlier edit uses its original incoming slot. A host-omitted assistant range requires a uniquely provable gap. Expansion restores exactly the pre-edit entries, including an empty set.
5. The guard counts projected messages and available system/tool context. Cache only within this hook, keyed by the full policy hash; two alternatives can share a revision. The provider may still change framing or filter media. Stored history, effective blocks, hook messages, wire requests and exports are distinct.

An ordinary under-budget request with a settled ledger reads active history once. Start a fresh read after any older inspection. Reuse its native messages for accounting and its normalized view for the same routed model. Recheck session metadata before admission and dispatch. On observed changes reconcile and verify the native input again; a changed epoch or history prevents reuse. Neither IDs nor `time.updated` prove identical content across hooks. Compute matching, measured and pending prefix hashes by advancing one request-local digest over the canonical JSON array. Preserve exact historical bytes, including separators and the closing bracket at each boundary.

Runtime hooks expose `providerMetadata`; AI constructors normalize it to `native`. Use `TextPart.make` to construct text. Guard opaque state under either spelling, preserve proof on large-result edits and remove both spellings when replacing a result entirely. Keep native checkpoints read-only and refuse edits to unsettled shells or tools.

On 2.6.4+ with no `spill` option, skip `execute.after`: the runner applies `tool_output` after execution, keeps both ends and owns the saved file. Earlier hosts and explicitly configured previews use the plugin path. Its hook also sees nested tool and Code Mode calls. Spill only explicit text belonging to a verified direct running model call. Preserve file order and the full-output path in metadata. An error preview may carry only a textual path; never infer trusted metadata from tool text.

Read `session.context` in the invoking public Effect hook or RPC context. The Promise adapter alone captures activation services; on 2.6 a disk-backed attachment can become a `[media unavailable: …]` placeholder there. Never accept a placeholder as proof of the original bytes. Reconcile on the next checked inspection or dispatch. Test the fork hook, cold RPC, next provider request and restart independently. A reasoning-only assistant can reach the canonical hook and be omitted later by the OpenAI Chat adapter.

`experimental.step` appends durable synthetic records. Leave verified Persistent clock/deadline records in the chronological instructions. Treat automation tasks and described `/goal` kickoffs with `goalID` as prompts, retaining native ID and kind. Goal continuations and reminders stay context. A failed native compaction produces no model message. Exclude it from new selections while preserving its raw fingerprint. Existing source manifests pin earlier layouts; remap their roles through proved fork IDs and rebuild hashes from the copy.

Before 2.6.5, Code Mode `llm()` can reach `generate` with one anonymous user prompt and optional standalone system text. From 2.6.5 it uses stateless generation. Require full ownership evidence for all current `generate` calls with saved edits. The public stateless text result lacks the finish evidence needed for summary acceptance.

## Persistence

| State | Contract |
| --- | --- |
| Session ledger | `opencode_context_manager` metadata; write format **15**, read **7–15** |
| Strategy and pause notice | Separate metadata; only an in-memory gate owns a live pause |
| Effective export | Schema **9**; guard readings omit the retired multiplier |
| Usage cache | Format **3**; rebuild v1 and v2 samples, retaining scope and exclusions. Store hashes, message IDs and counts only. |

Decode older ledgers in memory. Never reset malformed or foreign state, guess missing proof, rewrite frozen hashes or remove the codecs that saved rules need. Older readers cannot necessarily read new operations. Normal maintenance only appends: `turnEnds`, `subturnOrigins`, `sources` and `epoch` are immutable.

Summary introductions participate in token counts, provider requests and the fingerprints of dependent operations. Format 15 records `summaryFormat: 2` on new compact, brief and revise operations. An absent marker selects the original introduction. Fork and revert reconstruction must retain the latest revision's text and format together. Keep the frozen legacy source and request hashes unchanged.

`historyHash` retains the historical field names and fixed `nativeVersion: 2` discriminator. These are hash inputs, not runtime switches. Do not infer a lost provider payload after a lossy host migration. Track derived visibility, shell status and `retainReasoning` outside the fingerprint. Keep interrupted reasoning when required by replay, and exclude host-omitted parts from counts, helper prompts and exports. The export hash identifies the replay state, not the filtered DTO.

### Reversible edits

- Match every operation's ordered source IDs and pre-edit hash. Split an ordinary block at a saved endpoint **when replay reaches that operation**. Later background completions remain outside the reduction. Never split a summary or deletion.
- A summary stores a stable ID; revising it adds no expansion layer. A deletion has sources and zero messages. `previous` holds prior blocks. Ordinary leaves own their pruning stack and tool signatures. A combined action restores together; disjoint selections restore only their named top layers.
- Never serialize `previous`, `pruning` or `segments` into provider messages, prompts or effective exports. An export still contains an audit ledger, which can include sensitive revisions.
- Split and Merge are ordered `partition` operations, not global turn boundaries. Cut only after a completed native assistant's entire settled tool batch. Use effective content tokens and the consuming model's tokenizer. Enforce minimum sizes at split time only. Reduce infeasible counts without allocating by the requested count. Preserve sibling stacks through merge and re-split; only verified original-user lineage permits a continuation to start a summary.
- Structural edits must leave the canonical request unchanged. The final part grows with appended work. Test split → prune → merge → restore, subsequent growth, clipped prefixes, restart and mutated sources.

### Children, forks and native undo

Ordinary children receive their own empty ledger after ancestor verification. Native forks have `fork.sessionID`. Match copied payloads in order at the cutoff, allowing reassigned IDs and only proved checkpoint pointer or job-list changes. A partial fork can supersede all chronological instruction notices when an old notice lacks a delta and a later update existed at fork time. Require exact agreement for every other record. Verify eager ownership with a fresh native read before opening the inspector.

Reconcile a copied ledger against the full source window in memory before mapping it. Never write ancestors, including unopened nested forks. Rebuild complete layers; open crossing summaries and deletions recursively. Preserve ordinary frozen endpoints as `turnEnds` and verified partition lineage as `subturnOrigins`. A tool boundary alone does not grant subturn status.

Staged undo locates the boundary in native order before filtering controls. Show the retained prefix without overwriting redo state. After commitment, verify ordered IDs, hashes, user flags and creation times through the last referenced source. Backfill missing times only from intact matching history. Reject holes, changed survivors, older replacement input or an unfamiliar checkpoint. Missing suffix placeholders exist solely for reconstruction: a discarded tool may have no bytes from which to rebuild its large-output pruning layer. Never grant that exception to visible sources.

Coalesce initialization and recheck policy, history, location, revert and disposal before persistence. Retry a stage/commit race once. Preserve unrelated metadata, discard obsolete pause notices and change the epoch after committed reconstruction. Forks and reconciled histories exclude inherited usage until they measure their own requests.

## Workflow invariants

### Admission and automatic cleanup

- Require `compaction.auto: false`. Claim primary request ownership before the first asynchronous read, including on tool continuations. Drain any already-admitted predecessor artifact writes before reading a successor's baseline.
- Match reports by request prefix, model, route, agent, variant, tokenizer and settings. Hash configured identity, capabilities, compatibility, effort and tool changes without persisting secrets. Ignore failed, filtered, unknown or incomplete responses. Count input and cache reads/writes once, and output and reasoning once.
- For an effort-only switch, require support for chronological updates and agreement between the saved native switches and the appended markers. Reconstruct the prior scope including earlier markers, variant settings and overrides. Only a paired report can cross that boundary. Keep the current scope and session selection strict for a held request.
- Use reported reasoning once per assistant step when matching encrypted content survives projection. Add only the remainder above visible reasoning text. The usage cache never contains ciphertext. The provider can discard replayed reasoning, so the generated total estimates its contribution. Keep character counts and helper source text independent of that estimate.
- Use `integration.connection.active` only for connection identity. A sample can miss a concurrent switch; the hook does not expose the resolved credential. Never resolve credentials. A different known stored account can explain an absent empty signed reasoning part; readable content and tool pairs still require exact evidence. Expansion always uses the current hook's entries.
- Compare against the effective target's input capacity minus headroom. Unknown target limits fail closed. Keep output caps intact. Use the local estimate directly without an anchor. For a matched request, forecast `input + output + added − credit`. Credit removals at their local cost, capped by their share of measured usage rounded down, separately for the prompt and the reply. This preserves unexplained overhead and prevents a local overcount from erasing the retained reply. For a reconstructed report only, keep the current local count as a floor. Use media allowances for typed attachments, excluding encoded bytes. Protect the last-resort tail using visible text and media alone because prefix replacement can invalidate encrypted reasoning.
- Protect steered and active inputs, including synthetic input preceding a steer. A summary may end at the preceding closed answer without persisting a partition. Only the final active subturn becomes the protected tail after a valid split. Follow the [range and fallback rules](../../README.md#how-auto-chooses-a-range); only a live AUTO owner may summarize inside the protected span after verifying the exempt tail.
- Last resort uses prefix-only helpers, at most four rounds and 64 calls, and requires a complete fitting result. Log once via the inherited Effect logger and emit the warning RPC event. Warnings do not navigate or grant authority.
- Manual writes go through the controller's checked apply path. Initial pause publication and maintenance check revision, fingerprint, idle or gate authority, protected history and native undo. Recheck after awaited reads; invoke the local synchronous guard immediately before native persistence. Only `{ revision, fingerprint }` crosses RPC as a precondition. Verify the proposed ledger prefix against the latest policy even if both native reads saw the same replacement. Do not promise rollback after admission or a transaction against external writers.
- Resume the original held hook. Stop, movement, deletion, reload, unload or event loss revokes authority. Stale events and late cleanup cannot cancel or overwrite a successor. An idle observation is evidence, not a lock. A timeout does not interrupt the session; unloading cancels the shared wait.
- Let Core deliver pending input. On 2.6.5+ an interrupt with resume and a pending steer can drain queued work after that steer. Clearing a revert without pending wakeable work can leave history unchanged; a parked fork notice waits for input. Test the order and exact number of requests.

### Helpers and terminal

Create standalone helpers without a model or `parentID`. Archive before model selection, deny tool execution and strip both current and chronological tool declarations. For Persistent, inherit default effort and block explicit selection. On non-OpenAI providers the distinguishing variant has `id: "persistent"` and `settings.reasoningEffort: "disabled"`. Expose only the derived flag to the picker.

Recheck owner location and undo before admission. Pin a fresh prompt ID before calling `prompt`. Check ownership, native input and its outgoing user ID before dispatch, including on a resumed inbox. Only a live manual job skips local capacity rejection. A single unfinished, empty assistant with a retry marker can resume before output. Veto continuations after empty or truncated replies and unexpected input, and validate the entire admitted sequence again after idle. Discard a failed edit dialogue before retry. Retired jobs can retry removal but cannot generate.

Freeze one effective snapshot per batch. Only the selected range is source material; isolation controls surrounding context. Detailed mode reviews the complete wrapped replacement outside the inclusive 2×–20× band at most once. Brief mode is single-pass. Validate **every** assistant response associated with the admitted prompt, including extra steered or idle-hook input. Reject failed, empty, unfinished or truncated sequences. A later stop cannot repair an earlier length limit.

The request hook supplies the shared system prompt once. The initial user message contains the mode, source boundaries and permitted background; only a review includes the reduction ratio. Reviews reuse the same dialogue and refer to the original range ID. Edits and last-resort chunks get new delimiters on every call. Budget for the largest phase and check each request before admission.

Lock before asynchronous preflight. Retry failed ranges only and apply a complete batch atomically. Summary edits use a separate summary-only dialogue and require explicit application. Progress belongs to an attempt, not a timestamp. Join deltas by assistant, type and type-relative ordinal; authoritative end text and persisted parts replace overlapping live text. Tokenize joined text with the helper's basis. Progress never authorizes application.

`inspectView` and `observeView` replay on the server. Send the original turn index, model selection, usage, fingerprint, policy and current blocks, including top pruning targets per merged leaf. Omit `raw`, `previous`, `pruning`, `segments` and the duplicate metadata ledger. Only full replay may open a hidden layer. The server validates proposed operations against fresh history before writing. Retain `inspect` and `observe` for callers needing the full normalized transcript. Quiet state polls, catalog reads and helper progress checks should avoid loading owner history. A live suspension still needs fresh validation.

Use public theme, router and keymap APIs. Native dialogs and readers own input. Exercise small screens, cursor reveal, selection anchors, footer bounds, busy guards and stale responses. An observer calls only passive `children`, `observeView` and `observe` paths, never initialization, reconciliation or live gate validation. Refuse mutations independently in the remote adapter and controller. Polling is coalesced; readers freeze a snapshot. Ignore late responses and revoke navigation on disposal.

## Storage and privacy

`Storage` keys `~/.local/state/opencode-context-manager/<directory-hash>/` by the absolute working directory. Publish complete files by rename and remove temporary files on failure. Only spills older than seven days expire automatically. Captures, exports, native history and audit summaries may contain sensitive text. Keep raw credentials, headers, prompts and private paths out of public diagnostics. Do not delete accounting data to force a held request through.

Known limits include remote artifact transport, orphan-helper crash recovery, arbitrary history repair, exact provider billing, universal stateful replay and lossless summarization.
