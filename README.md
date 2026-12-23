# OpenCode Context Manager

Use **`/context-manager`** to split long turns, prune reasoning or tool results, summarize or delete ranges, and [restore them](#restore-selected-context) one layer at a time. This changes what OpenCode sends to the model (the **effective context**) while keeping the stored conversation.

[Automatic cleanup](#automatic-cleanup-and-request-budgets) is on by default. Summaries and assisted edits can incur provider charges. Summaries may lose detail, token counts are estimates, and removing context is [not secure erasure](#storage-privacy-and-limits).

## Install

Install from source with OpenCode **>=2.4.3 <3**, Node.js **22+** and npm. There is no published npm package or build step.

1. From the repository root, install dependencies and print the `src` directory URL:

   ```sh
   npm ci --ignore-scripts
   node --input-type=module -e "import {pathToFileURL} from 'node:url'; console.log(pathToFileURL(process.cwd()+'/src').href)"
   ```

   Keep optional platform dependencies. Use `npm.cmd` if Windows PowerShell blocks npm's shim.

2. Merge this into `opencode.json(c)` in your project root, `.opencode/` or the global config directory (`~/.config/opencode/` or `$XDG_CONFIG_HOME/opencode/`). Replace `package` with the printed URL, keeping your other plugins and settings.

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

   One [plugin entry](https://opencode.ai/docs/build/plugins#load) pointing to the **`src` directory** loads both server and terminal components. No separate `cli.json` entry is needed. See [Options](#options) to customize cleanup.

3. In an open terminal session, run **`/context-manager`** or choose **Context manager** from the command palette (**Ctrl+P**).

**`compaction.auto: false` is required.** OpenCode checks for [native compaction](https://opencode.ai/docs/compaction) before the plugin runs. This setting disables OpenCode's automatic checkpoints, background summaries and overflow recovery. It leaves existing checkpoints and plugin cleanup intact. Use `/context-manager` and avoid `/compact`. OpenCode can still accept a manual request or reuse a summary prepared before the plugin was enabled. The plugin refuses fresh native compaction calls. A failed attempt leaves the preceding turn editable.

**Updating:** Upgrade OpenCode first. Configuration and plugin changes can reload live. Update dependencies between sessions, then restart the service and reconnect the terminal so plugin versions match. For [development](docs/contributing/README.md), keep the live installation in a separate frozen clone.

Version 4.13 reads session ledgers 7–15 and writes format 15. Existing summaries keep their original wording and restoration layers. Back up before upgrading: older versions may be unable to read the current cache, ledger or turn boundaries. Older configurations may still contain `autocompaction.estimateMultiplier`; valid values are accepted and ignored. Use `headroom` to set the safety margin.

## Select and reduce context

Edit when the session is idle or paused for manual cleanup.

1. Press **Space** on the first and last rows of a range, or twice on one row. Repeat for nonoverlapping ranges. Adjacent ranges stay separate. **Space** inside a closed range removes it.
2. Press **c**. Move with **↑/↓**, toggle with **Space**, then press **Enter** to run. **Summarize (detailed)** starts checked. **Esc** cancels the menu or an open range, then goes back.

| Action | Effect |
| --- | --- |
| Prune reasoning | Remove eligible reasoning parts, keeping visible assistant text. Protected reasoning in failed or interrupted attempts may still reach the model. |
| Prune tools (large) | Keep the beginning and end of large results, an omission notice, inputs and attachments. |
| Prune tools (all) | Replace completed and error results, including attachments, with `[Tool output pruned]`. Keep calls and inputs. |
| Prune tools (delete) | Remove whole calls and results. Reasoning pruning is required and selected automatically. |
| Summarize (detailed) | Detailed replacement per range, with at most one review for size and accuracy. |
| Summarize (brief) | Shorter, single-pass replacement per range. |
| Delete | Leave a selectable **DELETED** row. It contributes no messages, placeholder or content tokens. |
| Split into subturns | Make parts of a long turn independently selectable. |
| Merge subturns | Join adjacent sibling subturns. |

Reasoning pruning can combine with one tool mode. All other actions run separately. Only summaries and assisted edits call a model. Context edits never rerun commands, reverse tool effects or disable future tools.

### Inspect the result

| Key | Action |
| --- | --- |
| ↑/↓ or k/j | Move one row, Shift for five. PageUp/PageDown move a page; Home/End jump to either end. |
| Enter | Read a summary or a turn's prompt and final answer. Readers flag unfinished answers and hide tools and reasoning. Arrows scroll 10 lines. |
| v | Cycle Overview → Details → Content (including reasoning and tools) → Runtime (latest capture). |
| Tab | Switch panes. Below 80 columns, one pane fills the width. |
| n | Toggle local token/character totals. Request guards and summary progress always use tokens. |
| f / o / ? | Refresh / export effective context / open help. |

Counts, summaries and exports follow OpenCode's partial replay of interrupted attempts, even on rows marked **reasoning pruned**. Late background results and resumed work stay outside saved reductions and may appear as a continuation with the same turn number.

OpenCode 2.6 automation tasks and new `/goal` objectives start their own **USER** turns. The latest task is protected during cleanup, just like a typed prompt. Goal feedback, reminders and ordinary background notices stay with the surrounding work. Previously saved ranges keep their original boundaries. Persistent clock and deadline reminders stay in the model request as instructions and cannot be selected for deletion.

### Split and merge subturns

**Split:** Select one ordinary user turn or subturn and request a whole number of parts ≥ 2. Defaults require **50,000 tokens** or more in the source and at least **10,000 per part** at split time. Later reductions can leave smaller parts.

Cuts follow complete tool batches in settled assistant messages. Calls in one message stay together. The count may drop to fit; fewer than two valid parts means no split. Sizes use the main model's tokenizer on effective content, excluding hidden layers, runtime background and provider overhead.

**Merge:** Select one range of at least two adjacent ordinary subturns from the same original user turn. Expand summaries and DELETED rows first. Both actions preserve model content and independent restoration layers. Appended work grows the final subturn.

### Restore selected context

Select ranges and press **Ctrl+E** to restore **one layer per selected item immediately**, without preview or confirmation. Unselected turns stay unchanged, even after a wider prune.

- A **summary** expands to its previous context, keeping earlier pruning. If you delete the calls in a tool-only subturn and then summarize it, restore once to expand the summary, again to recover the calls.
- A **DELETED** row restores its prior turns, summaries, pruning and nested deletions. You can include deleted rows in a wider deletion, but cannot delete them alone.
- A **pruned turn** restores its last pruning action. Combined reasoning and tool pruning restore together.

Summaries and deletions stay indivisible until expanded. Restoring can raise context above the Resume threshold. It cannot recover content omitted by OpenCode or replace a stored preview with the full external file.

## Summarize and edit ranges

Start with a user message, a subturn or a completed direct shell command (**SHELL**). For a background shell, include its visible completion or later user context. Expansion restores the original placement. Summarizing a continuation subturn does not repeat the original prompt.

Choose **detailed** when you need to continue the work. The helper prioritizes requirements, permissions, corrections and open questions, then decisions, changes, verification results and exact references. It reconciles earlier summaries with later evidence inside the selection. For example, an edit followed by a failed test should retain the failure and its cause if known. A fix outside the selection stays in its original place.

Choose **brief** for a short account of the request, decisive constraints and outcome or blocker. Both modes ask the helper to use the conversation's language, distinguish proposals from verified results and leave unfinished work open. Press **Enter** to check important details before relying on them.

### Choose what the helper sees

Press **m** for model or **t** for effort. In **c**, choose detailed or brief, then optionally toggle one isolation setting. Each helper receives instructions, its selected range (with attachment descriptions) and this background:

| Inspector setting | Additional background |
| --- | --- |
| Both off (default) | All other effective history and captured runtime context. |
| Isolated summarization (head included) | Preceding effective history only. |
| Isolated summarization (total) | None. |

Isolation persists across summary modes, reviews and retries. Other actions clear it. Helpers run in parallel from one frozen snapshot without seeing each other's drafts.

**If input is too large**, try total isolation or a larger helper model. Smaller selections still send the full background by default. OpenCode and the provider enforce input limits for manual summaries, reviews and edits. Isolation affects only helper input; the main session's Resume check still applies.

### Track or retry a batch

**The whole batch applies automatically** once every draft succeeds and the snapshot passes validation. Ready drafts wait if another fails. Use **m/t** to switch model or effort and **g** to retry only failed ranges. **Esc** cancels helpers or discards a pending batch. A write already in progress may finish.

The screen shows ready/total, status and elapsed time. **Revising: too large / too small** means the complete replacement fell outside the soft 2×–20× reduction guide. The same helper gets one chance to check the draft against the selected evidence, correct omissions and tighten or expand the text. A draft inside the band gets no second pass. Manual summaries need not save tokens.

**≈** estimates generated output and reasoning, including reviews and excluding input. Ready counts measure only the accepted draft. Estimates can change as fragments join or a completed response supplies a reasoning count. Buffered output, hidden reasoning or missing updates need not mean a stalled job. Counts are neither billing totals nor time estimates.

Helpers reject empty, failed, cancelled, blocked or incomplete responses. They stop before spending another call on a continuation of an empty or truncated draft. OpenCode can still retry a transient provider failure before output begins. Extra user or synthetic input invalidates the draft. Retrying a failed or cancelled assisted edit starts a fresh dialogue with the last usable text.

### Edit an applied summary

Focus a summary and press **Enter**:

- **e** edits manually; **Ctrl+S** saves and **Esc** cancels.
- **r** requests a model edit. **Ctrl+O / Ctrl+T** choose model/effort in the request editor. **Ctrl+S** sends the request. Review the proposal, request another change or press **Ctrl+S** again to apply. Leaving the reader discards unapplied proposals.

The edit helper sees only the summary and editing dialogue. It is asked to preserve unrelated wording, facts and uncertainty, so supply missing evidence in the change request. Saved revisions have no separate undo. Both types of helper run in separate, archived, tool-free sessions. They neither change new-session model defaults nor trigger follow-ups in the main session.

## Observe subagents

Run **`/context-agents`** from the parent session, choose **Subagent contexts** in the palette or press **s** in Context Manager. Internal summary and edit helpers are excluded.

- **Enter** opens the child's turns, reductions, counts, budget and cleanup state. **s** shows its children, **n/p** page through the list and **Esc** goes back.
- The list refreshes every 5 seconds, an open context every 2 seconds. **f** refreshes now. Cursor and selections follow visible sources. **Enter** freezes a reader snapshot until closed.
- **Details** shows capture times. Usage and requests are historical snapshots, not a live stream. A failed refresh marks the snapshot stale. Children awaiting initialization or repair may be unavailable.

Observation stays **read-only**, even after completion. You can select ranges for counts, but cannot edit, run helpers, export, change strategy, resume or abort. Leaving never affects execution.

## Automatic cleanup and request budgets

Context Manager checks every main-model request, including tool continuations. It holds requests above **input capacity − `headroom`**. Equality fits. Capacity is the positive input limit, otherwise context minus output, capped by any known positive context limit. If the model reports only a context window and an unknown (`0`) output limit, the plugin reserves 16,000 tokens for the reply before subtracting headroom. It leaves the model's output settings intact.

OpenCode 2.6 caps some Claude and GPT windows in its model catalog. These caps apply even with native compaction disabled. For example, a 432,000-token window with a larger advertised input limit and 30,000 headroom gives a plugin threshold of 402,000 tokens. **Details** shows which model and limits the guard used.

Press **a** to choose a strategy. **Enter** saves it for this session without starting cleanup.

| Strategy | Behavior |
| --- | --- |
| `AUTO_PER_TURN` (default) | Summarize consecutive eligible turns or subturns, oldest first. If needed, try all history before protected input once. |
| `AUTO_SESSION` | Summarize all history before protected input once, without automatic splitting. |
| `MANUAL` | Pause for cleanup and explicit Resume. Top-level sessions only. |

Children track reductions and usage independently and use `AUTO_PER_TURN` in place of `MANUAL`. Automatic helpers check estimated input capacity. Helpers never compact recursively.

### Resume a paused request

In `/context-manager`, reduce earlier context or choose an AUTO strategy with **a** and start it with **g**. Press **Esc** for **Stay** (**s** or **Esc**), **Resume** (**r**, when the live estimate fits) or **Abort** (**a**). AUTO resumes as soon as the request fits.

Resume releases the original request without adding a prompt or dropping queued input. Stop, moving or deleting the session, changing its model or effort, and reloading or unloading the plugin invalidate the pause. A saved notice cannot restart work.

### How AUTO chooses a range

`AUTO_PER_TURN` groups turns until their effective content **exceeds** `minRangeTokens`, measured with the main model's tokenizer. At the default **10,000**, a sequence of 4,000, 5,000, 2,000, 6,000 and 7,000 tokens gives one summary for **turns 1–3**. Exactly 10,000 needs another eligible turn. Summaries, deletions and previously attempted turns break a range. The fallback can be smaller.

Both AUTO strategies request detailed summaries with full background. They apply only reductions that lower the forecast and recheck the budget after each. `minRangeTokens` sets neither a required saving nor a new Resume threshold.

Only `AUTO_PER_TURN` tries to split eligible turns or subturns **above** `splitThresholdTokens` (default 100,000). It requests `ceil(content tokens / maxSubturnTokens)` parts, at least two, using the [manual split rules](#split-and-merge-subturns). Tool boundaries can force parts above the 50,000-token target. If no split works, cleanup continues.

Normal cleanup protects active work and steered inputs, including fork notices and background results before the latest prompt. After exhausting earlier ranges, `AUTO_PER_TURN` may split an oversized active turn. Only its final subturn stays protected; other active and steered groups keep their protection.

**Last resort:** If normal cleanup falls short, AUTO logs a warning and notifies connected terminals. Separate helpers summarize only the largest safe prefix before the retained tail, even within an unfinished turn. The cut keeps messages, tool pairs and summaries whole. Live instructions and tool definitions stay in place.

If the prefix fits one helper, it gets a single continuation summary. Otherwise helpers extract notes from numbered chunks and merge them in order. Chunk boundaries can fall inside a tool result. The retained tail stays out of all helper requests.

Last resort allows up to **four rounds and 64 requests**. It applies only a complete result that fits. Otherwise AUTO fails without pausing for manual cleanup or sending the oversized request. Try a smaller task, larger model or lower `lastResortKeepTokens`.

### Read the guard

Overview separates the **Local total** from the historical **Last request guard** or paused **Live guard**. The meter compares the forecast with the cleanup threshold. Missing or incompatible samples may leave it blank. **Details** shows the model, tokenizer and estimate source:

- `provider-matched`: the provider measured a known request. The guard starts with that input and reply, including caching and reasoning, then adjusts for additions and removals. The forecast can be below the local total.
- `provider-unpaired`: a compatible report is available without a matching capture. The guard reconstructs the earlier request and keeps the larger of the adjusted forecast and the current local estimate.
- `local-fallback`: no compatible report. The guard uses the local estimate directly.

Cleanup and Resume use the same forecast. New input, including tool results, adds its estimated token count. A removal can save at most its local count and its share of measured usage. The default **30,000-token headroom** provides a safety margin. A provider can still reject a request.

For retained encrypted reasoning, token estimates use the response's reported reasoning count once, with visible reasoning text as a minimum. Character counts use visible text alone. The provider may [drop earlier reasoning after a prefix change](https://developers.openai.com/api/docs/guides/preserved-reasoning). Generated tokens can therefore overstate what a future request will use. Last-resort cleanup protects the configured tail of visible content and attachments even if the provider drops encrypted reasoning.

On supported routes, switching only reasoning effort (for example `max` → `medium`) can keep the previous measurement when OpenCode appends a matching effort update. This avoids unnecessary cleanup; provider cache hits remain up to the provider. Other changes to the host, agent, tokenizer, model, limits, settings, route or account can invalidate samples. Changing effort or account **during a pause** still invalidates Resume. Forks and committed reverts establish fresh measurements.

The guard estimates images and PDFs with fixed allowances and inline audio/video by payload size. It includes names that may accompany tool images, audio and video as text. Text, JSON and errors count as text. OpenCode may filter media or retry without older attachments after the check. Leave headroom for unknown overhead.

If a router changes models, expose the **target model** in OpenCode's catalog. The guard refuses requests when it cannot verify that model's limits. During a pause, the inspector uses the target model's tokenizer for counts, splits and pruning, even when the session selector still shows the router.

## Fork or revert a session

Both operations keep earlier reductions reversible, even across last-resort boundaries. A summary or deletion crossing the cutoff expands to reveal only the retained content, including complete nested layers. This can increase context without calling a summarizer. The request guard still applies.

### Fork with `/fork`

A full fork keeps all applied reductions. Forking at a user message copies history **before** it. For example, forking at turn 19 from summaries 1–10 and 11–20 keeps summary 1–10 and turns 11–18, with turn 19 as a draft in the composer.

The plugin verifies the copy without changing the source, even immediately after a committed revert. Once initialized, the fork survives restart or source deletion. **Ctrl+E** affects only the fork. Background jobs stay with the original session.

### Revert with `/undo` or the Revert message action

Open the inspector before reverting so the plugin can verify older reductions against intact history. `/undo` stages a rollback of the latest user turn; **Revert** lets you select an earlier message.

```text
Before:  summary 1–10, turn 11
Revert:  turn 8
After:   turns 1–7, with turn 8 in the input box
```

While staged, you can inspect the retained history but edits are blocked. **`/redo`** cancels the rollback. Submitting the edited prompt commits the cutoff; **`/redo` no longer works**. The plugin verifies retained reductions before the next request. OpenCode handles [file rollback](https://opencode.ai/docs/snapshots), which can persist even if that request fails.

Stopping before the agent answers or runs a tool can return the last prompt to an empty composer. This commits the cutoff immediately, without rolling back files. Edit and resend the prompt; earlier reductions remain applied.

## Options

Set `options` on the plugin entry in `opencode.json(c)`. `{}` uses all defaults. Omitted fields keep their defaults regardless of other overrides. Unknown keys and `null` are rejected. Numeric fields require finite numbers, not strings or booleans; integers must be safe integers. Choose the strategy per session with **a**.

### Complete configuration example

Numeric values and the fallback encoding are defaults. Replace the sample path. Substitute real model IDs or omit `summarizer` to inherit the main model and effort. Use `"overrides": {}` unless you need a tokenizer mapping.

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

| Option | Default | Meaning and constraints |
| --- | --- | --- |
| `ui.maxLinesPerTurn` | `4` | Integer ≥ 3. Display lines per row, including heading, status and preview. |
| `autocompaction.headroom` | `30000` | Integer ≥ 0 and below input capacity. More reserved tokens start cleanup earlier. |
| `autocompaction.lastResortKeepTokens` | `20000` | Integer ≥ 0. Newest tokens to retain; whole messages may retain more. `0` exempts no tail but keeps safety checks. |
| `autocompaction.minRangeTokens` | `10000` | Integer ≥ 0. Only ordinary `AUTO_PER_TURN` ranges must exceed this size. `0` selects the first positive range. |
| `autocompaction.splitThresholdTokens` | `100000` | Positive integer ≥ `subturns.minSplitTokens`. Only larger turns qualify for automatic splitting. |
| `autocompaction.maxSubturnTokens` | `50000` | Positive integer ≥ `subturns.minTokens`. Soft automatic part-size target. |
| `subturns.minTokens` | `10000` | Positive integer. Hard minimum per new part at split time. |
| `subturns.minSplitTokens` | `50000` | Positive integer ≥ twice `subturns.minTokens`. Minimum source size for any split, inclusive. |

### Limit tool output

**New results.** On OpenCode **2.6.4+**, omit `spill` to use OpenCode's built-in head-and-tail previews. The host saves full output on the server and applies its [`tool_output.max_lines` and `tool_output.max_bytes`](https://opencode.ai/docs/config#output) limits (defaults: 2,000 lines and 50 KiB). This avoids a full session read for each tool result.

**Custom previews (`spill`).** Setting `spill`, even to `{}`, selects the plugin's limits and storage for eligible successful tool text. This is also the default on older hosts. Choose this mode for a different `headShare` or separate limits. Each end fits both budgets without splitting Unicode characters. Notices and paths are extra. The plugin preserves attachments, leaves nested and Code Mode intermediate results alone and marks handled results to prevent a second cut. OpenCode handles errors and results already truncated by a tool.

**Existing results (`prune`).** Only **Prune tools (large)** uses these limits. `head + tail < threshold` is required. With defaults, results over 3,000 tokens keep up to 1,000 beginning and 500 ending tokens plus an omission notice and any full-output path supplied in metadata. An error may have a path only in its text; restore the pruning layer to see the original preview. Lowering the threshold to `1500` also requires lowering head or tail. Cuts that save nothing are skipped.

| Option | Default | Meaning and constraints |
| --- | --- | --- |
| `spill.maxLines` | `2000` | Integer ≥ 2. Line limit and combined preview line budget. |
| `spill.maxBytes` | `51200` | Integer ≥ 8. UTF-8 byte limit and combined preview byte budget (default 50 KiB). |
| `spill.headShare` | `0.5` | Number from 0 through 1. Fraction of both budgets for the beginning; the end gets the rest. |
| `prune.threshold` | `3000` | Integer ≥ 1. Only existing results above this local token count qualify. |
| `prune.head` | `1000` | Integer ≥ 0. Maximum tokens kept at the beginning. |
| `prune.tail` | `500` | Integer ≥ 0. Maximum tokens kept at the end. |

Changing options never runs pruning. Saved cuts keep their original rule and tokenizer version.

### Tokenizer and summary model

| Option | Default | Meaning and constraints |
| --- | --- | --- |
| `tokenizer.fallbackEncoding` | `"o200k_base"` | `"o200k_base"` or `"cl100k_base"` when no override or built-in mapping applies. |
| `tokenizer.overrides` | `{}` | Exact `"providerID/modelID"` keys mapped to either encoding. Overrides built-in mappings. |
| `summarizer.providerID` | Main provider | Nonblank connected provider ID. Set both IDs or neither. |
| `summarizer.modelID` | Main model | Nonblank model ID available under that provider. |
| `summarizer.variant` | Main effort if inherited; otherwise helper default | `"default"` for model default or a supported nonblank variant. Can be set alone. |

Tokenizer settings affect local estimates and pruning, never provider tokenization or capacity. Pruning uses the main model's encoding; helpers can use another.

Without an explicit session model, the inspector uses the latest assistant model and effort when available. **m/t** override the helper locally without changing configuration or the main model. IDs select existing models; configure providers, credentials and limits in OpenCode.

When the main session uses **Persistent**, helpers inherit the model with **default** effort. The mode injects extra prompts, so the picker excludes it and explicit requests are rejected before dispatch. This covers OpenAI and the additional providers supported by OpenCode 2.6.7. An unrelated custom variant with the same name stays available.

## Storage, privacy and limits

- **Session data:** OpenCode metadata stores reductions and strategy. Pruning and deletion leave original messages and spills intact. Disabling the plugin can expose stored context again.
- **Long sessions:** The inspector receives the current blocks and restoration targets. Hidden layers stay on the server. OpenCode and the plugin still read stored history to prepare requests, including attachments inside earlier summaries. If a media-heavy session remains slow, carry a short handoff into a fresh session. A full fork copies that history.
- **Summary privacy:** Helpers are instructed to omit secret values from their replies. This provides no guaranteed redaction. Selected text and any included background reach the helper model before it answers. Use an appropriate provider and keep sensitive data out of its input.
- **Server files:** Runtime captures, accounting caches, plugin spills and exports live under `~/.local/state/opencode-context-manager/<directory-hash>/`, keyed by the absolute working directory. Only plugin spills older than seven days are cleaned automatically at startup. OpenCode manages its own `tool-output` directory and retention.
- **Exports:** **o** saves normalized effective context before provider conversion. Hidden restoration layers are excluded. Audit history can contain summary revisions and sensitive text; captures can include instructions and tool definitions. OpenCode Desktop's Context panel and native Markdown and JSON exports read stored messages and may include material you removed from effective context.
- **Other OpenCode features:** Search, memory and `/goal` can read stored history. A goal review can include earlier user excerpts or request native compaction on overflow. Avoid using context edits to hide sensitive data from these features. Standalone Code Mode `llm()` requests carry their own input; session generations with history use the plugin's edits.
- **Remote use:** Controls use OpenCode's authenticated RPC without a separate listener or credentials file. The terminal needs access to plugin source. Exports and spills stay on the server.
- **Editing:** Wait for running shells and streaming tools to finish. Native checkpoints are read-only. Signed reasoning, encrypted checkpoints and stateful transports have limited support. There is no automatic summary repair, orphaned-helper crash recovery or protection against concurrent external metadata writes.
- **History checks:** Existing saved reductions remain supported. The plugin refuses to apply or reset malformed or foreign data. Changed or missing messages and unverifiable fork or revert boundaries can block replay. Back up before upgrading OpenCode: migrations that merge or discard provider state can invalidate saved fingerprints. Avoid downgrades that cannot read saved formats or tokenizer rules. Never clear metadata or disable the plugin to force recovery.

See [persistence rules](docs/contributing/README.md#persistence) and [testing](docs/contributing/README.md#testing).
