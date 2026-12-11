---
name: async-tasks
description: Run long shell commands (builds, test suites, servers, watchers) as async tasks and collect them correctly. Use when a command may outlive a minute, when a dev server or watcher must keep running, when a watch condition must gate progress, or when you would otherwise wait for a result with a bash sleep or polling loop.
---

# Async shell tasks

`pi-async` runs shell commands as managed tasks: start them detached, observe their output, collect the result later. It exists for the commands that would otherwise block you — not for replacing `bash`.

## Choose the mode

| Situation | Call |
|---|---|
| Quick read/grep/ls, or a command that finishes in seconds | `bash` |
| Build, test suite, or anything that may take more than ~60s | `async_run` (default `mode=background`); end the turn and read the result later with `async_logs` |
| Dev server, watcher, `tail -f`, anything that never exits | `async_run` `mode=background` + `watch` |
| Start later (cool-down, retry window) | `async_run` `mode=delayed` with `delayMs` |

## Never wait in bash

- Never wrap a long command in a `sleep`/`until`/`while` loop to wait for it: `async_run` + `watch` replaces exactly
  that, and the watch reports the condition you actually care about instead of a guessed duration.
- Never `async_run` and then `bash` a `sleep` to wait for the result. The task is already detached: a bash sleep
  burns the turn and returns nothing. End the turn; the completion notification wakes you.
- Nothing to report yet is a complete turn. A reply with no message, or one short line naming what is still
  running, is the correct ending — sleeping is not how you wait for an async task.

## When not to use async

- Anything that finishes in seconds — a read, a grep, `ls`, `git status` — belongs in `bash`: one call,
  output on screen. `async_run` costs a receipt plus an `async_logs` round-trip for the same text.
- The next step needs what the command prints and it will finish within a minute — `bash` returns it
  inline; `async_run` then `async_logs` is strictly slower.
- Nothing else to do while it runs and it is short. Async pays only when the wait overlaps real work,
  or when the command outlives the turn.
- Never as an escape hatch for a command that keeps failing: a detached task hides its exit code
  behind a receipt.

## Plan the batch first

Before the first edit, scan the request for commands that are (a) likely to outlive ~60s and
(b) independent of each other: build, test suite, lint, install, `docker pull`, a watcher.
Start them **together in one message** (several `async_run` calls in a single tool batch), then do the
file work while they run, and collect the whole set when you need the results (or let the completion
notifications wake you; a legion child must always collect before reporting a verdict).

- Two independent five-minute builds started together take five minutes, not ten.
- Do not serialize: start the second build/test while the first still runs when nothing depends on it.
- Do not pre-launch commands you may never need — a task you never collect still costs a notification and a rail entry.

## Collect, do not poll

- `async_wait` is **not registered by default**: a host only exposes it when it sets `PI_ASYNC_EXPOSE_WAIT=1`. Where it exists, it blocks until the tasks finish or the budget expires, and it never kills them.
- Ending a turn with tasks still running is fine: the completion notification wakes the session. Read a result when you need one now with `async_logs` (or `async_wait` where it is exposed); `async_status` shows what is still in flight.
- `async_logs` reads output while the task is still running (bounded to 50 KiB by default, ANSI stripped).
- `async_status` lists active tasks; `includeHistory: true` shows recent finished ones (newest first).
- `async_kill` terminates the task and its whole process group.
- `async_extend` moves a running task's next reminder and/or its hard-timeout deadline (`0` clears either). It never kills.

## Reminders are not kills

A background task with no `watch` gets a runtime reminder after **20 minutes** by default (`remindAfterMs` overrides it, `0` disables it); reminders back off 2× and stop after three. When one arrives the task is still running and **will not be killed automatically** — either renew it with `async_extend` (moving `remindAfterMs` and/or `taskTimeoutMs`) or stop it with `async_kill`. Ignoring a reminder only means the task keeps running unobserved.

## Timeouts are two different knobs

- `taskTimeoutMs` (any mode): kills the task after that many milliseconds. Use it for a hard deadline, not as a way to avoid blocking.
- `remindAfterMs` (any mode): when to be reminded that the task is still running (default 20 minutes for a background task without `watch`; `0` disables). A reminder never kills and never changes the task's status.

There is no blocking run: `async_run` always returns a receipt, and the wait is either a later `async_logs` read or the completion notification.

## Watch conditions

`watch: { intervalMs, timeoutMs, success_when, failure_when, blind_checks }`

A complete spec — every condition carries a `type` discriminator, and `intervalMs`/`timeoutMs` are required:

```json
{ "intervalMs": 1000, "timeoutMs": 60000,
  "success_when": [{ "type": "stdout_contains", "value": "READY" }],
  "failure_when": [{ "type": "exit_code", "equals": 1 },
                   { "type": "output_matches", "regex": "(fatal|panic)" }] }
```

Payload per `type`: `stdout_contains`/`stderr_contains` take `value` (a literal substring), `json_path_exists` takes `path`, `output_matches` takes `regex`, `exit_code` takes `equals`.

Two shapes that are rejected before any task is created: `output_matches` regexes with inline flags (`(?i)READY` — JavaScript has no inline flags here, the pattern is compiled with `m` only; write `[Rr][Ee][Aa][Dd][Yy]` or use `stdout_contains`), and `delayMs` without `mode: "delayed"`.

- Polling interval is at least 1000 ms, and both `intervalMs` and `timeoutMs` are required. `output_matches` sees only the trailing **64K characters** of output (UTF-16 code units, not bytes), so a marker far from the tail falls out of the window; `stdout_contains` / `stderr_contains` scan the captured stream beyond that. The watch reads a bounded tail (8 MiB per stream) on every poll, so output older than that is invisible to every condition — read the `outputFile` with `bash` when you need the head or the middle, not `async_logs` (capped at 50 KiB, head or tail only).
- Every `output_matches` evaluation runs in a worker thread under a hard **25 ms** budget, so a catastrophic regex cannot freeze the session. Over budget is **not** a failure: that round's verdict is abandoned and counts as no match (`blind_checks` and `timeoutMs` untouched, nothing killed), the per-task `matchBudgetExceeded` counter shows up in `async_status`, and you are told once. Because the verdict was abandoned rather than measured, a real match or failure can be missed — a pattern that keeps burning its budget may never produce a verdict, so prefer `stdout_contains` or narrow the regex.
- Conditions inside a group are OR-ed: the first match wins. There is no AND mode; when you need a conjunction, use one condition with a richer `stdout_contains` value.
- A `success_when` match does **not** kill the process: the task is marked `completed`, and process lifetime stays with `taskTimeoutMs` / `async_kill`.
- `blind_checks` counts only infrastructure failures (unreadable output, malformed check) and defaults to 3. "Not yet decidable" is a pending state and does not accumulate.
- Available conditions: `exit_code{equals}`, `stdout_contains{value}`, `stderr_contains{value}`, `json_path_exists{path}` (must start with `$`), `output_matches{regex}`.

### Write checks that cannot lie

1. Never swallow errors with `|| true`; let a non-zero exit reach the check.
2. Map unknown states to failure, not success: `case "$s" in ready) exit 0;; failed) exit 1;; *) exit 2;; esac`.
3. Prefer structured output with `jq -e` so a missing field becomes a non-zero exit.
4. Anchor `output_matches` regexes. The regex is compiled with the `m` flag, so `^`/`$` bind to line boundaries and `^READY$` matches any line — anchor to the exact shape you mean. Nested quantifiers such as `(a+)+` are rejected at validation.
5. For plain substrings prefer `stdout_contains` over a regex.

## Legion children

Before returning a verdict, collect every task you started: `async_status` tells you what is still in flight and `async_logs` reads it (use `async_wait` when the host exposes it with `PI_ASYNC_EXPOSE_WAIT=1`). The settle guard reminds you up to three times; an aborted run gets one follow-up reminder. A verdict reported while work is in flight loses that work's output.

## Naming

Pass `name` so later calls use the handle instead of the opaque taskId. Names are capped at 48 characters; ambiguous names are rejected with the candidate ids, and unknown ids/names are an error rather than a silent success.
