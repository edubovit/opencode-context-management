# OpenCode Context Manager

Control what stays in an OpenCode session's model context. Split large turns into manageable subturns, prune reasoning or tool results, summarize or delete selected ranges, and restore them later without deleting the stored conversation.

This is a source-based OpenCode V2 plugin, not a published npm package. Summarization uses your provider and can cost money. Summaries are lossy, token counts are estimates, and pruning is not secure erasure.

## Install

Requires OpenCode **>=2.4.3 <3**, Node.js **22+**, and npm. Upgrade OpenCode before updating the plugin. Existing saved plugin data remains supported.

1. In the repository, install dependencies:

   ```sh
   npm ci --ignore-scripts
   ```

   Keep optional platform dependencies. On Windows, use `npm.cmd` if PowerShell blocks npm's shim. No build step is needed.

2. Merge this into project or global `opencode.json(c)`:

   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
     "compaction": { "auto": false },
     "plugins": [
       {
         "package": "file:///absolute/path/opencode-context-management/src",
         "options": {}
       }
     ]
   }
   ```

   Point to the **`src` directory**, not an entrypoint file. OpenCode discovers both server and terminal plugins there; do not register the terminal plugin separately. Generate an escaped directory URL from the repository:

   ```sh
   node --input-type=module -e "import {pathToFileURL} from 'node:url'; console.log(pathToFileURL(process.cwd()+'/src').href)"
   ```

3. Open a session and run **`/context-manager`**, or choose **Context manager** from the command palette.

**`compaction.auto: false` is required.** OpenCode checks for automatic compaction before the plugin sees the request. This setting disables the host's automatic checkpoints, background summaries and overflow recovery, not Context Manager's cleanup. Use `/context-manager`, not `/compact`: OpenCode can accept a manual compaction request, but the plugin blocks generation of a new native summary or provider checkpoint. Disabling native automation does not undo existing checkpoints.

OpenCode watches plugin/config changes. Coordinate updates with active work; dependency updates require a service restart and terminal reconnect. If you develop the plugin, keep the live installation in a separate frozen clone. See [Contributing](docs/contributing/README.md).

RPC supports remote connections, but installation and artifact delivery are not fully remote: source entrypoints must be available to the terminal, and exports/spills remain on the server. See [OpenCode plugin configuration](https://opencode.ai/docs/build/plugins).

## Select and reduce context

Close a range with **Space → move → Space**. Repeat to select disjoint ranges. Press **c** to choose an action: arrows navigate, Space toggles, Enter runs, and Esc cancels. The initial action is detailed summarization.

| Action | Effect |
| --- | --- |
| Prune reasoning | Remove safe reasoning parts. Preserve visible assistant text and the host's treatment of failed/interrupted attempts. |
| Prune tools (large) | Keep a token-budgeted beginning and end with an omission notice. Preserve inputs and attachments. |
| Prune tools (all) | Replace completed/error results, including attachments, with `[Tool output pruned]`. Keep calls and inputs. |
| Prune tools (delete) | Remove entire tool calls and results. Requires reasoning pruning. |
| Summarize (detailed) | Create a detailed replacement, with at most one size-review follow-up. |
| Summarize (brief) | Create a shorter, single-pass replacement. |
| Delete | Remove the selected range from effective context and keep a selectable **DELETED** row for restoration. |
| Split into subturns | Divide one ordinary turn or subturn into separately selectable parts; enter a requested count. |
| Merge subturns | Join contiguous ordinary sibling subturns from the same original user turn. |

Reasoning pruning combines with one tool mode. Summary modes, Delete, Split and Merge are standalone. Pruning, deletion, restoration, splitting and merging make no model calls, do not change past tool execution, and do not disable future tools.

Background subagents can finish after the primary agent becomes idle. Saved reductions keep their original range: later results and resumed work remain outside it. Restoring that range leaves the new results intact. A continuation may appear as a separate row with the same turn number.

A range may start with completed direct shell input, shown as **SHELL** with its command/output. For a background shell, include its visible completion or subsequent user context; the omitted shell record alone is not a model-visible range. Running shells and native checkpoints remain protected. Expansion restores the original shell/completion placement without rerunning the command.

An interrupted attempt is not necessarily discarded. OpenCode can replay reasoning followed by visible output or a tool that ran, while omitting an unfinished tail. Context Manager preserves that distinction in summaries, local counts and effective exports without changing stored history or the fingerprints of saved reductions. Reasoning pruning does not remove visible text by guessing where it came from. These turns use the normal **reasoning pruned** status.

Deleted ranges contribute no messages, placeholder text or local content tokens. They remain indivisible until restored. A wider deletion can contain prior summaries, pruning or deletions; an already-deleted-only selection is rejected without a write.

### Split and merge subturns

Select **one ordinary turn or subturn**, press **c**, choose **Split into subturns**, and enter a whole-number count **≥2**. With default settings, the selected source must contain **at least 50,000 tokens**, and every resulting part must contain **at least 10,000 tokens at split time**. Later pruning or summarization may reduce a part below that minimum.

Cuts follow a settled assistant message's **complete native tool batch**. Calls within one message are never split apart. The requested count is reduced to the feasible count if necessary; fewer than two valid parts means no split. Counts use current effective content and the consuming main model's tokenizer, excluding hidden restoration content, provider overhead and runtime background.

Select **two or more contiguous ordinary siblings from the same original user turn** and choose **Merge subturns** to join them. Expand any summary or DELETED row first. Each sibling's independent restoration layers survive merging. Split and Merge change grouping metadata only: provider content stays unchanged. Later appended work grows the final subturn rather than creating fixed-size chunks.

## Summaries and progress

Selected ranges generate in parallel from one frozen effective-context snapshot. **Only a complete successful batch applies**, in one checked write. If a range fails, successful drafts stay pending; **g** retries only failed ranges. Initial summaries apply automatically. Inspect, edit or restore them afterward.

A summary starting at a continuation subturn does not insert a duplicate of the original user prompt.

The batch screen shows:

- Ready ranges out of the total.
- Each agent's status and elapsed time.
- **Revising: too large / too small** when a detailed summary receives its one size-review prompt. This refers to the first draft and the soft review guide, not a provider limit or an error.
- Estimated output and reasoning token counts while running.
- The accepted draft's estimated token count when ready.

Counts marked **≈** use the helper model's local tokenizer mapping or configured fallback, not provider billing totals. Live counts cover generated output across the helper conversation, including size reviews, but exclude input text. Ready counts measure only the accepted draft. Stream fragments are joined before counting; estimates can adjust as text arrives. These counters stay in tokens even when local context totals are switched to characters. They are not completion percentages or ETAs. Providers can buffer output or omit reasoning. Missing updates do not prove an agent is stuck; a progress-read failure does not stop generation or authorize applying a draft.

Summary and edit helpers run in separate, tool-free sessions. The plugin archives each helper before selecting its model so it cannot change the default for new sessions. Helpers do not report completion to the main session or start another main-model request.

Empty, failed, cancelled, provider-blocked or incomplete output is rejected. If any assistant response to a helper prompt hits its output limit, a later successful continuation does not make it acceptable: the plugin neither assembles truncated chunks nor accepts only the continuation tail. An additional user or synthetic input before result extraction also rejects the result, including follow-ups admitted by an idle hook.

### Choose the helper's context

In **c**, select detailed or brief summarization and optionally toggle one isolation setting:

| Setting | Helper receives |
| --- | --- |
| Both off | Selected range, full effective history and captured runtime background. |
| Isolated summarization (head included) | Selected range and preceding effective history; no later history or runtime background. |
| Isolated summarization (total) | Only the selected range; no surrounding history or runtime background. |

The options are mutually exclusive, off by default, and available only for summaries. Switching detailed/brief preserves isolation; switching to another action clears it. These are inspector choices, not global options. Summarization instructions are always included.

Each range uses its own boundary against the frozen snapshot. Sibling summaries never become another helper's background. Retries and automatic size reviews keep the chosen scope.

**Manual summaries let the provider decide whether input fits.** The plugin does not veto user-started summaries, size reviews or saved-summary edits based on a local token estimate. Host/provider limits still apply. Without isolation, splitting the selection into smaller ranges does not shrink each helper's full background. Total isolation can help, but the selected range must still fit. Isolation does not reduce unselected main-session history or bypass Resume checks.

## Read, edit and restore

| Key | Action |
| --- | --- |
| Enter | Read the focused turn or summary. Readers omit tool activity/reasoning and label unfinished answers. |
| Ctrl+E | Immediately restore one layer for each selected item, without a preview or confirmation. |
| e / r in a summary | Edit manually / request a model-assisted edit. |
| Ctrl+S in an editor | Save, send or explicitly apply, according to the editor mode. |
| m / t | Choose summary model / effort. |
| a | Save the session's cleanup strategy; does not start work. |
| g | Retry failed batch ranges, or explicitly run AUTO while paused. |
| v | Cycle Overview → Details → Content → Runtime. |
| n | Switch local token/character counts; request guards stay in tokens. |
| s | Browse subagent contexts. |
| Tab | Switch panes. Below 80 columns, panes use the full width. |
| f / o / ? | Reload / export / help. |
| Esc | Cancel the current selection, editor or running agents; otherwise go back. A paused exit offers Stay, Resume or Abort. |

Restoration is local to the selection:

- A summary expands to its pre-summary effective state, retaining any earlier pruning.
- A DELETED range restores its pre-deletion turns, summaries and pruning.
- A pruned ordinary turn restores its latest effective pruning action. Combined reasoning/tool pruning restores together; separate actions restore one layer at a time.
- Restore a summary or deleted range before restoring layers hidden inside it. Other turns remain unchanged, even if a pruning operation originally covered a wider range.

Restoration makes no model call and can increase context size. The normal Resume guard still applies. It cannot recover content removed by OpenCode or replace a stored spill preview with the full external output file.

Model-assisted summary editing starts a separate dialogue containing only the saved summary and edit request. Proposals require explicit application; they do not receive the original range or full session background.

## Observe subagents

Run **`/context-agents`** from the parent session, choose **Subagent contexts** in the command palette, or press **s** in Context Manager.

- **Enter** opens the selected child's effective context: turns, applied summaries/pruning, local counts, request budget and automatic-compaction state.
- **s** browses that child's children; **Esc** goes back. **n/p** pages through long child lists.
- The list refreshes every five seconds; an open context refreshes every two seconds. **f** refreshes immediately. Cursor and closed range selections are retained where their sources remain visible.
- **v** cycles Overview, Details, Content and Runtime. Content includes effective reasoning and tool records. Enter opens a reader snapshot; close it to return to refreshing context.

This observation screen stays **read-only**, including after the child finishes. Pruning, restoration, summary editing, model requests, export, strategy changes, Resume and Abort are disabled. Closing it never stops or resumes the child. Internal summary/edit helpers are excluded from the child list.

These are effective-context snapshots, not a live output stream or exact provider request. Request captures and usage are historical; Details shows their capture time. A failed refresh leaves the last snapshot visible with a stale warning. A child whose saved state needs initialization or repair may be unavailable until its normal execution handles that state; observation does not repair or rewrite it.

## Automatic cleanup and request budgets

The plugin checks every main model request, including tool continuations. When the request exceeds its cleanup threshold, it holds that request rather than sending oversized context.

| Strategy | Behavior |
| --- | --- |
| AUTO_PER_TURN — default | Split the first eligible oversized turn when possible, then group eligible turns/subturns oldest first until a contiguous range exceeds `minRangeTokens`; try the earlier prefix once if necessary. |
| AUTO_SESSION | Try the earlier prefix once. |
| MANUAL | Pause for cleanup; explicitly resume only when the estimate fits. Top-level sessions only. |

AUTO_PER_TURN uses current effective source-content tokens, measured with the main model's tokenizer. With the default **10,000**, turns of 4,000, 5,000, 2,000, 6,000 and 7,000 tokens select **turns 1–3** for one summary. Equality is not enough: a 10,000-token range includes the next eligible turn if available, including when splitting produces exactly 10,000-token parts. Existing summaries, deleted ranges and already-attempted turns separate ordinary ranges. If no contiguous eligible range exceeds the minimum, the earlier-prefix fallback still runs once, even when that prefix is smaller. The setting is not a required saving, a new request threshold or a lower post-cleanup target. AUTO rechecks the request budget after each applied summary and resumes as soon as it fits.

Automatic splitting applies only in AUTO_PER_TURN, to an eligible ordinary turn/subturn **strictly above `splitThresholdTokens` (100,000 by default)**. It requests `ceil(content tokens / maxSubturnTokens)` parts, using the same split safeguards and minimum as manual splitting. The default **50,000-token maximum is a soft target**: legal tool boundaries can force larger parts; the minimum remains mandatory. If no valid split exists, normal summary/prefix/last-resort paths remain available. AUTO_SESSION and manual range selection do not automatically split.

Normal cleanup protects active execution and steered inputs, including a fork notice or background result delivered before the latest prompt. AUTO_PER_TURN can split an oversized active turn; **only the final subturn of that original active turn remains protected**, while earlier subturns become eligible. Other active/steered groups remain protected.

If ordinary AUTO attempts cannot make the request fit, **last resort** summarizes the largest safe prefix before the retained tail, even within an unfinished turn. It preserves whole messages/tool pairs, existing summaries, live system instructions and tool definitions. Entry into last resort writes a warning to the log and notifies connected TUIs; splitting does not guarantee its elimination.

Last resort uses independent prefix-only helpers, with at most **four rounds and 64 requests**. It applies only a complete result that makes the request fit. If no safe prefix exists, generation fails, or the result is still too large, AUTO ends with an error—not a manual pause or an oversized dispatch. Smaller tasks, a larger model or a smaller retained tail may help.

Child sessions have independent ledgers and accounting. Inherited/selected MANUAL becomes AUTO_PER_TURN for children. Summary/edit helpers do not recursively compact. Automatic helpers enforce estimated input capacity; manual helpers leave capacity decisions to the provider.

Resume releases the **original held request**, without a fabricated continuation prompt. Stop, move, deletion, reload and unload revoke its authority. Saved pause notices cannot resume work after restart. Queued inputs are not silently discarded.

### Understand the numbers

The overview separates local text totals from the **Last request guard** or **Live guard** during a pause. The meter compares the forecast with the cleanup threshold, not the model's full context window. Missing samples or a changed model do not get an invented percentage. Details contains full accounting/model/tokenizer information.

Input capacity is a positive explicit input limit, or otherwise **context limit − output limit**, capped by a known positive context limit. The cleanup threshold is **input capacity − headroom**; equality fits. The plugin preserves the host/provider output cap.

The guard uses compatible provider-reported usage plus estimated changes since that request. Added content receives a conservative multiplier; removed content receives only its unscaled local estimate as credit. Unexplained provider overhead is retained. The same estimate governs cleanup candidates and Resume.

- **provider-matched:** a captured outgoing request paired with its usage report.
- **provider-unpaired:** conservative reconstruction without a captured request sample.
- **local-fallback:** no compatible report; local estimates use the configured multiplier.

Host upgrades and changes to the model, variant, agent, tokenizer, provider route, configured identity or model capabilities invalidate incompatible measurements. Changing the session’s model or effort while a request is held does not let Resume send the old request under the new selection. Forks and reconciled native reverts measure their own subsequent requests rather than treating inherited usage as current.

These are forecasts, not exact provider counts. The guard uses rough allowances for images and PDFs and estimates inline audio and video from payload size. It does not tokenize typed attachments as base64 prose. Genuine text/JSON/error payloads remain text-counted. OpenCode can filter unsupported attachments or retry a rejected payload with older media removed after the guard runs, even with automatic compaction off. Keep headroom for unknown overhead.

If another plugin routes a request to a different model, the guard needs the **target model’s** input limit. Make that target available in the OpenCode model catalog. If it is hidden and its limits cannot be verified, Context Manager refuses the guarded request rather than using the visible router’s capacity.

## Options

Set `options` on the plugin entry in project or global **`opencode.json(c)`**, not `cli.json`. Global configuration normally lives under `~/.config/opencode/`; `XDG_CONFIG_HOME` can change that root. Preserve unrelated providers, permissions and plugins when merging settings.

Every option is optional. `{}` uses the defaults below. Unknown keys and invalid values are rejected, including explicit `null`, numeric strings and booleans in numeric fields. Omitted fields keep their own defaults; they are not automatically adjusted to fit other overrides. Cleanup strategy is selected per session with **a**, not a configuration option.

### Complete configuration example

This includes every configurable parameter. Numeric values and fallback encoding are defaults. Replace the illustrative model IDs, or omit `summarizer` to inherit the main model/effort. Use an empty `overrides` object unless an explicit tokenizer mapping is needed.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "compaction": { "auto": false },
  "plugins": [
    {
      "package": "file:///absolute/path/opencode-context-management/src",
      "options": {
        "ui": { "maxLinesPerTurn": 4 },
        "autocompaction": {
          "headroom": 30000,
          "estimateMultiplier": 1.3,
          "lastResortKeepTokens": 20000,
          "minRangeTokens": 10000,
          "splitThresholdTokens": 100000,
          "maxSubturnTokens": 50000
        },
        "subturns": { "minTokens": 10000, "minSplitTokens": 50000 },
        "spill": { "maxLines": 2000, "maxBytes": 51200, "headShare": 0.5 },
        "prune": { "threshold": 3000, "head": 1000, "tail": 500 },
        "tokenizer": {
          "fallbackEncoding": "o200k_base",
          "overrides": { "my-provider/my-model": "o200k_base" }
        },
        "summarizer": {
          "providerID": "my-provider",
          "modelID": "my-model",
          "variant": "default"
        }
      }
    }
  ]
}
```

### Layout and cleanup

| Parameter | Default | Meaning and constraint |
| --- | --- | --- |
| `ui.maxLinesPerTurn` | `4` | Integer ≥ 3. Maximum row height, including heading, status and preview. Does not truncate context. |
| `autocompaction.headroom` | `30000` | Integer ≥ 0, in estimated input tokens; must be smaller than input capacity. Larger values start cleanup earlier. |
| `autocompaction.estimateMultiplier` | `1.3` | Finite number ≥ 1. Conservative fallback/growth multiplier for main guards and automatic helpers, not a manual-summary veto. |
| `autocompaction.lastResortKeepTokens` | `20000` | Integer ≥ 0. Newest local tokens retained during emergency cleanup. Whole-message/tool-pair boundaries can make the tail larger. |
| `autocompaction.minRangeTokens` | `10000` | Integer ≥ 0. AUTO_PER_TURN groups contiguous eligible turns until their effective source-content tokens strictly exceed this value. `0` selects the first positive-content range. Does not constrain AUTO_SESSION, prefix fallback, last resort or manual selections. |
| `autocompaction.splitThresholdTokens` | `100000` | Positive integer ≥ `subturns.minSplitTokens`. AUTO_PER_TURN considers splitting an eligible ordinary turn/subturn strictly above this value. |
| `autocompaction.maxSubturnTokens` | `50000` | Positive integer ≥ `subturns.minTokens`. Soft automatic part-size target; tool boundaries can force larger parts. |
| `subturns.minTokens` | `10000` | Positive integer. Hard minimum effective content tokens per resulting part, checked only when splitting. |
| `subturns.minSplitTokens` | `50000` | Positive integer ≥ twice `subturns.minTokens`. Minimum source size for a manual or automatic split; equality is eligible. |

An observed provider/local ratio can exceed the configured multiplier. Setting it to `1` does not disable the guard. A retained tail of `0` requests no exempt tail; source, checkpoint and unsettled-tool safeguards still apply.

### New tool-output previews: `spill`

When the text of a successful model-requested tool result exceeds either limit, the plugin saves the captured text to a server-local file and returns a bounded preview with that path. Non-text attachments remain intact. Intermediate values returned to another tool or Code Mode script are not conversation output; their callers receive the original result.

| Parameter | Default | Meaning and constraint |
| --- | --- | --- |
| `spill.maxLines` | `2000` | Integer ≥ 2. Trigger and retained beginning/end line budget. |
| `spill.maxBytes` | `51200` | Integer ≥ 8. Trigger and retained beginning/end UTF-8 byte budget; 51200 is 50 KiB. |
| `spill.headShare` | `0.5` | Number from 0 through 1. Share of both budgets for the beginning; the rest goes to the end. |

Each section must fit both budgets. Notices and paths add overhead beyond them. Unicode characters are not split. These settings affect new results, not existing history. Restoring a later prune restores the stored preview, not the external file. Spill files older than seven days are cleaned on startup; they are not permanent archives.

### Existing tool-result pruning: `prune`

These settings apply only to **Prune tools (large)**, not all-output or whole-call deletion. Changing them does not run pruning.

| Parameter | Default | Meaning and constraint |
| --- | --- | --- |
| `prune.threshold` | `3000` | Integer ≥ 1. Only results strictly above this local-token count are eligible. |
| `prune.head` | `1000` | Integer ≥ 0. Maximum beginning tokens retained. |
| `prune.tail` | `500` | Integer ≥ 0. Maximum ending tokens retained. |

**`head + tail < threshold` is required.** With defaults, a result above 3,000 tokens keeps up to 1,000 beginning and 500 ending tokens, plus omission/path notices. Non-saving reductions are skipped. Lowering the threshold to `1500` also requires lowering head and/or tail.

Inputs and attachments stay intact. Saved operations pin their rule and tokenizer, so configuration or dependency changes do not reinterpret applied cuts. New operations use the current tokenizer; older cuts replay with their original versions. Do not downgrade after writing operations with a tokenizer the older plugin cannot read. Ctrl+E restores one pruning layer.

### Tokenizer and summary model

| Parameter | Default | Meaning and constraint |
| --- | --- | --- |
| `tokenizer.fallbackEncoding` | `"o200k_base"` | `"o200k_base"` or `"cl100k_base"`; used when no override or built-in model mapping applies. |
| `tokenizer.overrides` | `{}` | Exact `"providerID/modelID"` keys mapped to either supported encoding; overrides built-in mappings. |
| `summarizer.providerID` | Inherit main provider | Nonempty available provider ID; supply together with `modelID`. |
| `summarizer.modelID` | Inherit main model | Nonempty model ID under that provider; supply together with `providerID`. |
| `summarizer.variant` | Inherit effort with main model; otherwise helper model's default | `"default"` or a variant supported by the selected model. |

Tokenizer overrides change local estimates and pruning, not real model capacity or the provider's tokenizer. Pruning uses the consuming main model's basis; helpers may use another encoding.

Omit `summarizer` or use `{}` to follow the main model and effort. If the session has no explicit model, the inspector uses its most recent assistant model and effort when available. Otherwise, choose a model with **m**. A dedicated helper model without a variant uses its own default, not the main model's effort. You may set only `variant`; `"default"` explicitly selects the model default. Inspector **m/t** choices override these settings locally without rewriting configuration or switching the main model.

Model IDs select existing OpenCode models; they do not configure providers, credentials or output limits. Choose sufficient input capacity for the selected helper scope.

## Forking sessions

Use OpenCode's **/fork**. Fully copied summaries, pruning and deleted ranges stay applied and independently reversible. Ctrl+E in the fork never changes the original session.

Forking at a user message copies history **before** it and puts that prompt in the input box. A summary/deleted range crossing the cutoff opens to its retained earlier content; complete inner layers remain. For example, forking at turn 19 from summaries 1–10 and 11–20 keeps summary 1–10 and turns 11–18, with turn 19 as a draft.

Initialization verifies the source and copied history without writing the source ledger. Afterward the fork survives restart or source-session deletion. OpenCode does not transfer ownership of background jobs to the fork. If a native checkpoint refers to history outside the available window, the plugin can refuse inheritance rather than guess which content was copied. If opening a crossing summary enlarges context, normal budget protection applies.

## Reverting a session

Use OpenCode's **Revert** message action or **/undo**. The selected user message returns to the input box; only preceding history remains effective:

```text
Before:  summary 1–10, turn 11
Revert:  turn 8
After:   turns 1–7, with turn 8 in the input box
```

Crossing summaries/deletions open to retained content. Complete earlier reductions remain applied and reversible, including in initialized forks and across plugin-created last-resort boundaries. No summarizer runs.

Before submission, **/redo** restores the original view. The inspector can display the staged prefix, but editing is blocked while native undo is staged. Submitting the edited prompt commits the cutoff; the plugin reconciles the retained ledger before the next model request. **/redo cannot undo a committed cutoff.** OpenCode owns [file rollback](https://opencode.ai/docs/snapshots); those file changes can remain committed even if a later provider request fails.

Stopping a response before it produces an answer or runs a tool can return the last prompt to an empty composer. Unlike `/undo`, this commits the cutoff immediately without rolling back files. You can edit and resend the prompt; earlier reductions remain applied.

Open the inspector on intact history before reverting so source provenance is available. The plugin cannot repair already-truncated history lacking that provenance. Changed retained content, interior holes and unfamiliar checkpoint windows are refused. Do not clear metadata or disable the plugin as a repair. Revert/restoration never bypass budget checks.

## Storage, privacy and limits

- Ledgers and strategies live in OpenCode session metadata. Malformed or foreign state is preserved and refused, never silently reset.
- Captures, accounting caches, spills and exports live under `~/.local/state/opencode-context-manager/<directory-hash>/` on the server. The key is derived from the absolute working directory. Only expired spill files are automatically cleaned.
- Control uses authenticated native RPC, without a separate listener or credential file.
- Exports contain effective normalized context, not the final provider request. Hidden restoration layers are excluded, but the audit ledger can contain summary revisions and other sensitive text.
- Native checkpoints are read-only. Historical running/streaming tools must settle before editing. Opaque provider state has additional guards; signed reasoning, encrypted checkpoints and stateful transports are not universally supported.
- Original history and spills remain. Disabling the plugin exposes stored context again. Pruning/deletion is not secure erasure.
- There is no automatic repair of damaged summaries, orphan-helper crash recovery, exact billing count, losslessness guarantee or transaction against arbitrary external metadata writers.
- Do not downgrade to a plugin that cannot read the session's persisted formats. See [persistence rules](docs/contributing/README.md#persistence) and [testing](docs/contributing/README.md#testing).

Provider replay data is read from the current host's `native` fields. The established fingerprint representation remains unchanged so existing saved reductions can replay; content changes still fail validation. Host migrations that merge or discard previously distinct provider state cannot always preserve those fingerprints. Such histories remain refused rather than guessed or reset; keep a backup before upgrading OpenCode and do not clear the ledger to force continuation.
