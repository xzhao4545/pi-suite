# Goal

[Documentation index](../index.md)

A goal is a persistent objective for the main session. While a goal is active and not waiting, the suite keeps asking the model to continue after each turn until the model completes it, reports a blocker, or you pause it. Switch: `modules.goal`. Display: `goal.display`.

Each main session has one current goal, shared by all branches of that session tree. A new or forked session starts without a goal. Subagents do not inherit the goal.

## Commands

| Command | Effect |
| --- | --- |
| `/goal <objective>` | Create a goal and start working on it. Replacing an unfinished goal asks for confirmation. |
| `/goal --tokens 100k <objective>` | Create a goal with a token budget. `k` and `m` suffixes are accepted. |
| `/goal` or `/goal status` | Show the full objective, state, reason, ID, usage, turns, active time, progress and errors. |
| `/goal edit <text>` | Change the objective. A turn running for the old text is aborted. Editing a paused goal leaves it paused, even after Esc. |
| `/goal edit --tokens 200k` | Change the budget. Raise an exhausted budget, then `/goal resume`. |
| `/goal pause` | Pause and cancel pending continuation and waits. Progress, usage and evidence are kept. |
| `/goal resume` | Resume an unfinished goal. During a side chat, Pi reports `Goal resumed · waiting` and queues a separate run for when Pi is idle. |
| `/goal clear` | Remove the goal. |

Objectives are limited to 4000 characters; for longer requirements, point to a file. The budget counts total tokens reported by the provider, including input, output and cache tokens. Without `--tokens` there is no limit.

## States

The goal is stored as `active`, `paused` or `completed`. The status display shows four states:

| Display | Meaning |
| --- | --- |
| `🎯 goal 03:27` | `Running`: the model is working, or a continuation is scheduled. |
| `⏳ goal 03:27` | `Waiting`: waiting for you, for external work (`goal_wait`), or for Pi to finish a retry or compaction. |
| `⏸ goal 03:27` | `Paused`: `/goal` shows the reason. |
| `✅ goal 03:27` | `Completed`: shown for 5 seconds. |

The timer counts active work only, not waiting or paused time. `/goal status` shows wait deadlines in local time.

## Pausing and resuming

You can keep chatting while a goal is paused or completed. Ordinary messages give the model no goal access (`none`). It can use other tools, but cannot resume or complete the goal. These turns do not count toward the goal's tokens, turns or active time.

Use `/goal resume` to continue an unfinished goal or `/goal <objective>` to start a new one. A completed goal stays completed.

**Resuming during a chat.** If Pi is handling an ordinary message, a notification or a retry without goal access, that run keeps `none` throughout. It gets no goal tools, and none of its usage counts toward the goal. Even if the chat request fails or is cancelled, the queued goal run starts with `execute` when Pi is idle. To cancel the queued run, use `/goal pause`.

| Cause of pause | How to continue |
| --- | --- |
| Esc in the editor, a cancelled `ask_user` or compaction, failed manual compaction or overflow recovery | Run `/goal resume`. Editing the text does not resume work. |
| The model response was aborted (`response_aborted`) or Pi did not start the next turn (`continuation_interrupted`) | Check `/goal status`, then run `/goal resume` when ready. |
| `goal_blocked` or automatic stop (below) | Address the blocker or review progress, then run `/goal resume`. |
| Final request failure (`request_failed`) | Run `/goal resume` or retry that exact request as described below. |
| `/goal pause` | Run `/goal resume`. |
| Budget exhausted | Raise the budget first, then run `/goal resume`. |
| Quitting Pi, or a cold start of Pi | Run `/goal resume`. A new Pi process never continues a goal on its own. |

**Automatic compaction.** If summarization fails near the context threshold without a cancellation, Pi can keep working with the original context. The goal stays active even with unlimited retries off. `/goal status` shows the time, type, error category and outcome of the latest compaction issue, even after you resume.

**Retrying a failed request.** Automatic retries keep the current run's permissions. If the goal pauses after the final failure, `/retry` can restore goal access from the first request of the new run. Enter in an empty editor does the same when `runtime.retryOnEmptyEnter` is enabled (off by default).

- The failed assistant message ID must match the request that paused the goal. The session and branch binding, goal ID, revision and control version must all be unchanged since the pause.
- Reloading Pi, switching branches or editing the goal invalidates the match. Retrying a different request or one interrupted by Esc does not resume the goal. If all retry attempts fail, the goal pauses again.

Background notifications, `/reload`, tree navigation and compaction never restart a paused goal. While a goal is paused, notifications are still delivered; the model handles them in a turn without goal tools. The exception is a run you interrupted (Esc or a cancelled question): notifications then wait and arrive together with your next message, `/goal resume` or a new `/goal <objective>`; only a direct subagent's question still wakes the model. A notification alone never resumes a paused goal, even if the model then retries its reply successfully.

**Automatic stop.** By default, if 5 consecutive automatic turns make no tool calls, or repeat exactly the same tool calls and results, the goal pauses with reason `no_tools` or `repeated_tools`. This is a guard against loops; it does not judge quality. `/goal resume` restarts automatic work and resets the count.

**Optional unlimited retries.** Set `goal.disableAutoStop` (default `false`) to `true` in `/suite` or `pi-suite.json`, then run `/reload`. This disables both five-turn pauses and lets an executing goal [retry failed model requests indefinitely](../configuration.md#model-request-retries), even when ordinary retries are disabled or exhausted. It does not apply to side chats or subagents. **Permanent errors can trigger endless retries, and loops can keep incurring costs.**

During goal execution, Esc, `/goal pause`, `/goal clear`, replacing the goal and quitting Pi still stop the current work. Token budgets, `goal_blocked` and `goal_wait` still apply. Unhandled context overflow, failed manual compaction, cancelled compaction and invalid goal storage still stop automatic work.

An `ask_user` that is skipped or times out keeps the goal running. Neither result counts as your consent.

## Model tools

Only a run with `execute` access can use goal tools. The model receives the exact `goalId` in the goal context and must pass it to these tools.

| Tool | Use |
| --- | --- |
| `goal_complete(goalId, summary)` | Mark the goal complete. `summary` must audit each requirement with verification evidence. Ordinary chat cannot change the completion evidence. |
| `goal_blocked(goalId, reason, evidence, repeatedTurns)` | Pause because the same external blocker has repeated for at least 3 consecutive turns. Unfinished work is not a blocker. |
| `goal_wait(goalId, reason, waitFor?, resumeAfterMs?)` | Wait for work the model has already started. `waitFor` lists 1–50 `job_`/`agent_`/`wf_` IDs; the goal resumes when any of them settles. It also resumes at the optional `resumeAfterMs` deadline (1–2147483647 ms), on a monitor event or hands-free update from a listed job, or on a question from any direct subagent. Without `waitFor`, any notification resumes it. |

**Chatting during `goal_wait`.** The goal is still active. The model answers your message without goal access or usage charges against the goal. The wait list and deadline stay intact. If an awaited event arrives or the deadline passes during the chat, Pi starts a fresh run with goal access when idle. It does not give the chat goal access. Use `/goal pause` to cancel the wait and prevent automatic continuation.

Tool errors: `INVALID_ARGS` for blank arguments, `NOT_FOUND` for an unknown `goalId`, `NOT_RUNNING` when `goal_wait` or `goal_blocked` is called while the goal is not running automatically, and `STALE_BINDING` when the goal was edited or replaced, or the turn no longer owns it.

## Status display

With `goal.display: "status"` (default), the summary appears in the footer status; with `dock`, it appears in the Dock; with `hidden`, it is not shown. `/goal` opens a detail view with the usual reading keys (scroll, `/` search, `n`/`N`, Esc).

## Context use

The goal objective and execution rules are added to the conversation once per goal revision, as a session message. Small control messages are appended only when the state, budget or the model's allowed goal tools change. Usage, turns and progress stay in the suite's state and are not copied into every request, which keeps the request prefix stable across turns.
