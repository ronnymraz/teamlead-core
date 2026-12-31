# TeamLead V2 Core

TeamLead helps you plan work with coding agents, approve assignments, and pick up a session after a restart. It works in a regular T3 Code chat. The [TeamLead dashboard](https://github.com/ronnymraz/t3code_teamlead/tree/teamlead/v2) is optional.

This is an independent, unofficial project. It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

## Get the source

```sh
git clone https://github.com/ronnymraz/teamlead-core.git
cd teamlead-core
```

Review the installer before running it. To run the tests locally without installing the skill, use Node 24 and run `node --test test.mjs *.test.mjs evals/*/*.test.mjs`. See the [behavior replay](./evals/behavior/README.md), [reviewer evals](./evals/review/README.md) and [correction worker evals](./evals/worker/README.md). The offline controls verify the graders. They do not measure actual model quality.

Use `node teamlead-v2/tl.mjs brief review`, `node teamlead-v2/tl.mjs brief evaluation` or `node teamlead-v2/tl.mjs brief worker` to print the corresponding assignment instructions. Include the applicable brief alongside the exact assignment and evidence. These commands do not start work or change a board.

## Install once on this Mac

Use Node 22 or later, a trusted primary Git checkout and a signed-in T3 provider with stock orchestration tools. From this Core folder run the following once per user on the host that runs your providers.

    node install.mjs --global

The installer prints a one-time registration request with absolute paths for this Mac. Paste that line into a trusted full-access chat in the stock T3 environment where you work. It asks T3 to register the read-only `teamlead` command using its built-in tool manager, with **Start with every session** enabled. Check the entry in **Settings > Tools**. Use the same setup for all projects in this environment.

Stock T3 starts the command over standard input and output for the provider session and ends it with the session. There is no additional T3 build, listening port or service to run. A local Node process is started even for ordinary sessions. There is no need to clone T3, switch frontends or install a skill in each repository. The installer changes the following user files, never T3 settings or accounts.

| Provider | Shared installation |
|---|---|
| Codex | Uses the skill and helper under `~/.agents/skills/teamlead-v2`. The installer merges SessionStart and UserPromptSubmit into `$CODEX_HOME/hooks.json` (default `~/.codex`). For this extra recovery path, use the Codex CLI in a trusted folder, run `/hooks`, review and trust the two TeamLead commands once. Untrusted hooks are skipped. |
| Claude Code | Registers the skill under `$CLAUDE_CONFIG_DIR/skills` and merges both hooks into `settings.json` there (default `~/.claude`). |
| Antigravity, including Gemini | Registers the skill in `~/.gemini/config/skills` and a rule in `~/.gemini/config/rules/teamlead-v2.md`. Stock T3 isolates Antigravity hooks. The rule asks the agent to check the current thread. Gemini Neon recovered a paused lead in a fresh provider session on stock T3 0.1.18. A separate chat in the same project received no lead role. |

The installer records file hashes and hook registrations in `~/.agents/teamlead-v2-install.json`. Existing or edited skills are protected.

Restart provider sessions after installation. In T3 open any project at its Git root and choose a lead provider with the skill. Select **$teamlead-v2** once at the start of a new conversation. Use a normal thread for unrelated work. A project copy of an older skill can shadow the shared version. Preserve it separately before upgrading. Leave the legacy **$teamlead** alone.

    $teamlead-v2 Add a CSV export for the current report. Include tests and an independent review. Local changes only.

Ask a question or request just a plan to avoid starting workers. Review the proposed settings, scope and limits. Specify provider, effort or exclusions in normal language. To stop say “Halt this work and summarize where we left off.” Pause suspends new assignments. A halt also requests cancellation. Check the board for unresolved work. Only the owner can resume. To leave a final handoff ask to close the session explicitly.

## Choose who reviews your changes

TeamLead follows your project's process by default. Tell the lead how your project works or set a personal default and override it in a specific checkout. For example, use PR reviews across your projects and request a TeamLead reviewer in one repository.

```sh
git config --global teamlead.reviewWorkflow pull-request
git config --local teamlead.reviewWorkflow teamlead
node "$HOME/.agents/skills/teamlead-v2/tl.mjs" workflow
```

- `project` follows the agreed checks and reviewer choices without adding a TeamLead review.
- `pull-request` lets you open an authorized PR first. A reviewer such as Devin can then run on the PR. TeamLead leaves merging to the PR workflow.
- `teamlead` requires an independent reviewer after local checks and acceptance. A third provider evaluates each report before correction or integration, including clean rechecks and changes prepared by the lead.

Check the saved source and the proposed reviewers with `tlv2 board`. For TeamLead reviews on new teams, include a review task depending on the implementation and an evaluation task depending on that review. Each needs a distinct provider and approved catalog target. The lead can select automatically or request Gemini Neon via Antigravity when available. A missing role blocks the plan. After a verdict Core saves the queue immediately. The lead dispatches through stock T3, checks actual execution and reconciles the report. On restart use `tlv2 startup`, `tlv2 controls` and `tlv2 ready` to resume safely. See [evaluation steps](teamlead-v2/EVENTS.md#evaluate-every-review).

You can override the default for one implementation in the proposal. The approved choice stays with that assignment across restarts. Older approvals keep their original review requirements. A workflow selection grants no permission to publish, merge or install. See [review workflows](teamlead-v2/EVENTS.md#choose-the-review-workflow).

## Review the team before it starts

The lead proposes a team in chat. Check the starting commit, repositories, task boundaries, order, model choices, effort, reviewer assignments, checks and limits. Ask for changes by task, add or remove an assignment, decline the proposal or approve that specific version. A revision needs a new decision. The lead checks available models against the catalog before dispatch. If an approved model disappears, choose a replacement before work continues.

The proposal survives a restart. A proposal can be pending while earlier work finishes. Approving a proposal leaves a pause or halt in effect and gives no permission to publish. The local helper checks recorded approvals when a lead reserves work. Stock T3 still owns actual dispatch. The helper cannot authenticate the person speaking to the agent or prevent a separate tool call outside this cooperative process.

Open a worker through the link the lead posts in chat. When work finishes, ask for the delivery report or run the following command in the project.

    node "$HOME/.agents/skills/teamlead-v2/tl.mjs" delivery

The report separates a worker commit from the checkout where the lead integrated the result. A local commit alone cannot show that a remote branch changed or a new build was installed. Check the time of each observation. Refresh evidence before relying on it after a checkout changes.

Local acceptance lets a reviewer start. To check whether a result is ready to integrate, ask the lead for its remaining checks or run the following command with the task ID.

    node "$HOME/.agents/skills/teamlead-v2/tl.mjs" integration ID

A verified review links a separate provider's review task to the exact commit. An advisory comment cannot clear a rejection. If the result changes, the lead repeats the checks and follows the project's review requirements. The Git preflight simulates the merge without changing either checkout. It stops on conflicts, changed branches, uncommitted edits or incomplete history. See the [event guide](teamlead-v2/EVENTS.md#independent-review-and-integration) for the inputs and separate delivery check.

New teams use adaptive corrections within the approved scope. There is no default numeric cap. Continue only for a verified benefit and a credible next approach, then check the exact change again. Stop when resolved or when no supported improvement remains. Keep explicit owner caps, deadlines, holds and older board decisions. A new proposal never silently rewrites an older limit.

Every retry or correction needs an independent progress decision, even without a report. Continue on evidence of progress or a credible distinct remedy. Stop unsupported repetition. A confirmed provider interruption without a verdict automatically routes eligible review work to another provider with a separate evaluator. Rotation needs two eligible providers besides the author and the interrupted reviewer. Preserve safety restrictions, objections, checks and uncertain launches. Releasing an unused reservation preserves the approved direction and any required correction evidence.

The default is attended. Ask before deferring any finding. With explicit unattended approval, record every evaluator deferral and its rationale, then continue otherwise eligible dependencies and deliveries. Use `tlv2 morning` for the private handoff with commits, PRs, decisions and outstanding work. Overnight runs have no deadline unless the owner sets one. Reporting never ends the run.

Choose [delivery mode](teamlead-v2/EVENTS.md#delivery) separately from review. Keep current permissions by default. Offer local-only, PR-only or iterative reviewed PR landing. A preference can preselect a proposal option. Standing authority requires an approved session, target and destination with separate PR opening and merging grants. Reconcile each durable claim before retrying. Installation and cleanup always need separate authorization.

For [multi-root dispatch](teamlead-v2/EVENTS.md#dispatch-events), declare every writer's paths and verify the actual isolated child checkout after setup, before editing and when HEAD advances. A local Git check of a reported path cannot establish native routing or prevent later filesystem changes.

## Work from another computer

Use the [outside-agent MCP guide](examples/outside-agent.md) to start, list, inspect, message or stop T3 threads. It explains how to monitor a TeamLead session and distinguish a thread stop from a durable team halt.

## Run several teams in one project

Start a separate TeamLead conversation for each goal. You can leave the first one open. Each lead has its own queue, decisions, worker links and recovery state. Pausing, stopping or closing one team leaves the others alone. Settling a conversation in T3 does not close its board. Project memory is shared.

Ask a lead which assignments can start or run these commands in the primary checkout.

    node "$HOME/.agents/skills/teamlead-v2/tl.mjs" sessions
    node "$HOME/.agents/skills/teamlead-v2/tl.mjs" ready --session ID

Use the ID from the matching environment, project and lead. The readiness report checks each assignment separately. Every reservation and launch rechecks owner limits, host and provider capacity and path ownership. Unknown host capacity permits only serial work and counts every active lead. An idle board has no seat cost. A worker whose launch is still uncertain keeps its seat until the lead reconciles it.

If another team advances the local branch, the readiness report flags the changed checkout. Approve a revised proposal with the new base before starting that work.

Review the write paths in each proposal. Teams using this checkout can avoid scheduling concurrent edits to overlapping files or directories. This relies on declared paths and cooperating leads. Older assignments without paths, independent checkouts and edits after a worker finishes still need a conflict check before integration.

## Continue normally

Stay in the same thread. No repeated skill prefix is needed. Once a board exists, a new session can recover the role by matching the T3 thread and inspecting the board. A paused or halted team remains restricted. A new chat is separate. In a project with an active board, Codex hooks and the Antigravity rule can prompt a shell identity check even in a normal chat. The helper returns nothing for a different thread. A supervised provider may request permission to run it. Avoid launching nested provider CLIs in the lead's terminal because they may inherit its thread ID.

The read-only tool uses the T3 thread ID supplied by the provider and checks the nearest Git root. It supplies recovery instructions for a matching lead. Sessions started before the board exists also receive a conditional check. The tool re-reads the current board when called, so a cached instruction cannot give permission to schedule. The lead must verify the environment and project against T3 before acting. Keep the board in the primary checkout, under 8 MiB. A worktree, closed board, missing identity or different conversation cannot claim the lead through this tool.

Finish and reconcile running assignments before upgrading. Older evidence without the original provider driver remains visible, but cannot establish a cross-provider verdict. If work still needs review, use a newly approved assignment with the full catalog. Do not fabricate a failed check to reopen accepted work. Preflight reads repository-local Git exclusions. If a local skill or machine-specific files are showing as untracked, inspect each path before adding a personal exclusion to `.git/info/exclude`. Tracked or staged edits still block integration.

**Recovery limits.** Stock T3 gives providers the tool and its instructions. It does not enforce a pre-turn callback across providers. A provider can omit instructions, defer the tool or ask for approval. Native hooks and rules provide additional checks where available. There is no guarantee for a mid-turn compaction, an interrupted initialization, or a provider that ignores instructions. If the project state is unavailable, keep scheduling stopped and inspect the original lead.

Keep board data private. If you lose a reply, reopen the original lead to reconcile its task IDs. From a separate terminal, use `board --session ID` to inspect the matching board. The first team retains its original files in `.teamlead/v2/`. Additional teams have separate directories under `.teamlead/v2/sessions/`. Each team's `board.json` is authoritative. Restarting a closed team on the same thread archives the prior board in its own history. A dead local writer is detected by PID on the next write. A foreign-host or ambiguous lock requires manual inspection. Do not remove it while any writer may be active.

Memory stays in .teamlead/memory in the primary checkout. Use the memory commands in [the event guide](teamlead-v2/EVENTS.md). Existing layouts stay in place. For manual migration inspect a diff first, keep a complete copy and request explicit permission. Earlier versions of edited notes live in the Git common directory under teamlead-v2-backups by SHA-256. Compare against the current file before restoring through a revision-checked write. The lock serializes Core writers only. Do not use another editor concurrently. A nonparticipating writer can race the last check. Keep generated boards and evidence concise.

This is a cooperative protocol. Stock T3 owns actual tasks, permissions and delivery. The model chooses actions and must record them. A reservation is not a launch. Only a verified check and local integration decision mark the result accepted. No formal approval or publication is granted. Native T3 limits and provider availability still apply. One lead must account for all seats including remote work. Separate machines do not share the lock or memory. A disconnect leaves a reservation until reconciled. Do not retry an ambiguous dispatch. There is no background monitor, global slot service or automatic migration.

### Limit new launches

Ask the lead to include a deadline, a maximum number of launches, or both in the proposal. Check the UTC deadline and session total before approving. Each reservation holds a place. Cancelling before the launch claim releases it. After the claim, even a failed start counts. An amended proposal carries forward existing limits and usage.

A deadline stops new launches when the lead is active. Running work can continue. There is no background timer. Follow-up messages on existing attempts can start additional runs, so ask the lead to count those separately if you want a total run cap. Provider quota and cost remain separate from the launch count.

## Maintain or remove

    node install.mjs --global status
    node install.mjs --global update
    node install.mjs --global remove

Status verifies installed files and native hook registrations. It cannot check the T3 tool, runtime trust or sign-in. Before removing the files, remove just the matching TeamLead registration in Settings > Tools. If changing the Node path, re-register with the new installer output after removing the old entry. Use update after replacing Core or moving the Node executable, then recheck Codex hook trust if the command changed. The hook uses the absolute Node path chosen at install time. These commands target one provider home layout. Separate T3 instances with custom home paths may need their own setup. Use the same environment variables for updates and removal. Existing unrelated hook entries and subsequent settings are retained. The installer handles JSON configuration files and refuses incompatible or modified entries. Restart provider sessions after changes. Removal leaves memories and boards in place. Reconcile active work first.

## Project-only alternative

Use `node install.mjs /absolute/path/to/project` if you want a local skill without global hooks. Use `--claude` for the Claude Code path on installation and removal. This mode is also the fallback for Windows, where the global installer is unsupported. Use `$teamlead-v2` again after losing context in a project-only setup without global recovery. From this directory run `node install.mjs /absolute/path/to/project remove`. It only removes the matching skill. Modified or older copies must be inspected and moved aside manually. Restart the agent session. History, boards, memories, Git work and other skills remain. Removing the skill has no effect on active jobs. Stop them first.

## Pick up a session

Start with `tlv2 startup` in the lead thread. The command reports the checkout, session, approval state, limits and counts of unresolved runs. The recovery hook keeps private notes and task descriptions out of its prompt. The lead loads the operating procedure for the next step with `tlv2 guide TOPIC`. For example, `tlv2 guide plan` covers preparing a proposal. These examples use `tlv2` as shorthand for `node "$HOME/.agents/skills/teamlead-v2/tl.mjs"`.

To inspect one decision or assignment, use `tlv2 show proposal` or `tlv2 show task ID`. For outstanding work use `tlv2 controls` and reconcile the identities with T3 before scheduling. Read a short piece of a long note with `tlv2 memory excerpt PATH`. Pass the returned offset as the last argument for the next piece and check the revision before combining them. Full board history and whole notes remain available through `tlv2 show` and `tlv2 memory read PATH`.

Ask the lead for a handoff or a memory health check. You can also inspect both from the primary checkout without launching a worker.

    node "$HOME/.agents/skills/teamlead-v2/tl.mjs" handoff
    node "$HOME/.agents/skills/teamlead-v2/tl.mjs" memory health

The handoff compares the current Git commit, session and board revision with the latest matching session digest and summarizes the board, including unfinished work and decisions. It works before the first session, too. Local changes exclude TeamLead's own `.teamlead` folder. A commit recorded by a worker may still need integration. Reconcile outstanding attempts with T3 in the original lead conversation. Pauses and halts stay in effect.

Memory health flags project notes worth checking. Follow the file and line references to inspect the evidence. Findings never change notes or grant permission. The reports read local files only. They count historical notes and check links to them without treating old guidance as current. Keep the output private, since the board can contain project details.

The checker looks for broken note links, unindexed topics, index size limits and common obsolete commands or review policies. Prose checks are approximate. For explicit evidence and conflict checks, add an optional one-line comment beside a lesson in a topic or the index.

    <!-- tl:lesson {"key":"build/test-command","value":"node --test","evidence":"verified in CI on commit abc123"} -->

Two active entries with the same key and different values prompt a review. Use a scoped key when rules differ by project area. Set `"status":"superseded"` to retire a lesson. The checker verifies that evidence is present. The lead still needs to check the cited source. The active lesson count covers only these declarations.

To prepare a handoff, the lead runs `handoff digest` and adds verified decisions, proof, open questions and next steps before saving through [the memory commands](teamlead-v2/EVENTS.md#session-reports). The preview contains no free-form task descriptions or conversation text. Saving replaces the generated block only. Use a new dated file each day and keep prior sessions intact.

## Deliver changes independently

Each implementation can move through checks and delivery as soon as its dependencies allow. Ask for a shared `deliveryGroup` in the proposal when changes must land together. The lead can inspect `tlv2 increments` to see which results are ready and what is blocking the others. Approval to open a PR and permission to merge are separate decisions. A recorded PR request survives a restart.

The lead updates a private dated digest when work finishes or changes. Startup includes memory pointers only. The lead can retrieve relevant lessons, inspect unresolved incidents and add handoff notes separately. A failed capture leaves the board intact and blocks automatic cleanup until memory is verified.

Worktree cleanup is opt-in. For example, ask the lead to retire each eligible local worker after its changes land. The lead verifies delivery, memory, ownership, branch recovery and all paired checkouts. Local changes, ignored files or uncertain evidence keep the worktree in place. TeamLead can request native T3 settlement once. T3 controls removal according to its settings. A pending cleanup stays pending until both Git and the filesystem confirm removal. TeamLead never changes the cleanup setting or deletes branches.

## Optional custom web client

The bundled client is sufficient. The optional dashboard is a version-specific snapshot of the web client. It may need a rebuild after a T3 update. Core has no dependency on this snapshot. Choose **New TeamLead** beside **New thread** or in the command palette to open a chat draft. Check the project, choose a provider with the skill, and type your goal after `$teamlead-v2`. Nothing is sent until you send the message. A fresh draft leaves any active team in place.

Choose **TeamLead board** to the left of **New TeamLead** to select a team, open project memory or change preferences. Use **Open lead** to return to an existing team. The worker model and effort field guides worker selection on launch and retry. Compact view, the worker preference and the optional shortcut default are local to this browser and project. The board refreshes automatically. A queued request still needs confirmation from the lead. Use **Refresh** to check immediately.

Pause and Stop are requests to the lead. A busy provider may defer them. Check the lead and all running assignments before assuming work has stopped. On a failed steer, refresh and retry. On a lost reply, reconcile in the same lead before retrying. A cancelled assignment may have committed locally. Inspect the original worktree and SHA before requesting another implementation.

Use the current skill copy with this UI. If updating an older copy, stop and reconcile active work, preserve your edits and move the previous skill folder out of the discovery path before installing. UI memory edits use the stock file revision check and back up earlier text under .teamlead/v2/backups. Core command backups stay in the Git common directory. Neither location should be published. Switch back to the bundled frontend using the desktop View menu. This leaves project files intact.

## Grok Build through Cursor

Use a signed-in Cursor provider that advertises Grok Build in T3. Check the current model and effort in the proposed team. A catalog match is advisory. It does not confirm execution, quota or automatic lead recovery. For project skill discovery in a trusted Full access project use `node install.mjs /absolute/project --grok`. It shares the project .agents skill. A same-name Cursor project skill can take precedence. There is no Grok-only removal of the shared copy. Use project removal only when all its users are finished. If T3 does not supply the thread identity, verify the binding manually before continuing.

## Recover and verify work

Use `controls` for recorded phase and pending runs. Pause stops new scheduling. Halt also requests cancellation. Acknowledgment can arrive before the worker stops. Keep the seat occupied until the native evidence settles. A disconnected linked host must be reconciled at the original primary checkout. There is no independent offline scheduler.

Use the [event guide](teamlead-v2/EVENTS.md) for the one-use launch claim, host registration, and the separately approved local fast-forward. Verify the exact result against the approved workflow. Landing, installation and runtime reload have distinct evidence. Leave the checkout idle during landing. Git ref and index guards cannot prevent an unrelated program from writing a file concurrently.

Use a scoped memory brief to find prior failures and controls. A repeated defect, avoidable intervention or safety issue needs an executable regression and evidence of the fix. Keep exceptions open. See [behavioral checks](evals/behavior/README.md) for paired trials and [endurance checks](endurance/README.md) for recovery exercises. The optional session summary contains only identity, revision, capture time and counts. Private incident details remain in project memory. Review sensitive material before recording it. Filtering is best effort.
