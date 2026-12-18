# max-context

Pi extension to keep context usage near a configurable soft limit with a `/max-context` command.

## Usage

- `/max-context 256k`
- `/max-context 128000`
- `/max-context 1.5m`
- `/max-context off`
- `/max-context status off` — hide the plugin's status bar info
- `/max-context status on` — show it again (default)

Status visibility does not affect auto-compaction. The preference lasts for the current Pi process and resets to shown on restart. Status info is only displayed when a soft limit is set. It refreshes after every turn, so during a long run it can show usage above the limit; the extension compacts only once the run ends.

When enabled, the extension auto-compacts once a prompt's run has fully settled (after Pi's own retries and follow-ups) if context usage approaches the configured limit, so it never interrupts a run. Setting a limit while Pi is busy, for example during a running compaction, doesn't interrupt it either; the extension compacts at the next idle point instead. A prompt that triggers compaction is held and replayed afterward, with skill and prompt-template expansion preserved. Messages from other extensions, such as a goal runner's next turn, are held and replayed the same way, as raw text. While compaction is running, Pi's interactive UI queues new submissions; the extension also holds input events delivered before its compaction callback completes. RPC/API clients must wait for compaction to finish before submitting prompts, as Pi rejects those submissions before extension input handlers run.

This is a soft limit: Pi's compaction settings, current model, system prompt, tools, and recent messages determine the final context size.

Successful compaction rearms the soft limit using the resulting context size. If compaction fails or leaves usage above the threshold, retries wait for further growth to avoid a loop. Switching sessions clears pending input and compaction retry state.

The soft limit is saved in the session as a custom entry, which the model never sees. Restarting Pi, resuming, or forking a session restores the limit last set on the active branch, and `/tree` navigation switches to the limit recorded on the target branch. New sessions start without a limit.

## Development

Run `npm test` with Node.js 22.13+ (or Node.js 24+) for the compaction and input-queue regression tests.

## Install

```bash
pi install npm:max-context
```

Or install from GitHub:

```bash
pi install git:github.com/indie-arch/max-context
```
