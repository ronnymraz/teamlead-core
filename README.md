# TeamLead Core for stock T3

Project-scoped lead skill with no service or package installation. Use a trusted primary Git checkout, Node 22 or newer, and a stock T3 provider that exposes project skills and orchestration. Tested on macOS with Codex on T3 Beta 0.1.18. Keep credentials and private transcripts out of the project.

## Start

From this directory run `node install.mjs /absolute/path/to/project`. This copies just the teamlead-v2 folder to .agents/skills/teamlead-v2. It refuses an existing destination, leaves other skills alone and never edits global settings. Inspect the files first. Git will see these local files unless the project already ignores them. Keep .teamlead/ and the local skill out of commits unless deliberately sharing them.

Open the same project in stock T3, choose Codex, start a new thread in the primary checkout and select **$teamlead-v2**. After adding a skill to an open project use **Restart agent session** if necessary. Avoid the old **$teamlead**. A first message can be:

    $teamlead-v2 Add a CSV export for the current report. Include tests and an independent review. Local changes only.

Ask a question or request just a plan to avoid starting workers. Review the proposed settings, scope and limits. Specify provider, effort or exclusions in normal language. To stop say “Halt this work and summarize where we left off.” Pause suspends new assignments. A halt also requests cancellation. Check the board for unresolved work. Only the owner can resume. To leave a final handoff ask to close the session explicitly.

## Recovery

Reopen the original lead thread. After a restart, compaction or model switch explicitly send **$teamlead-v2 Pick up where we left off. Reconcile first.** There is no guaranteed automatic hook. Do not start a duplicate lead. From the project, run `node .agents/skills/teamlead-v2/tl.mjs board` to recover its thread and task IDs or read .teamlead/v2/BOARD.md. The JSON file is authoritative. A closed session is archived under .teamlead/v2/history when a different lead initializes. If an interrupted write left a lock, check the PID in the Git common directory's teamlead-v2.lock and verify no writer is active before manually removing that lock.

Memory stays in .teamlead/memory in the primary checkout. Use the memory commands in [the event guide](teamlead-v2/EVENTS.md). Existing layouts stay in place. For manual migration inspect a diff first, keep a complete copy and request explicit permission. Earlier versions of edited notes live in the Git common directory under teamlead-v2-backups by SHA-256. Compare against the current file before restoring through a revision-checked write. The lock serializes Core writers only. Do not use another editor concurrently. A nonparticipating writer can race the last check. Keep generated boards and evidence concise.

This is a cooperative protocol. Stock T3 owns actual tasks, permissions and delivery. The model chooses actions and must record them. A reservation is not a launch. Only a verified check and local integration decision mark the result accepted. No formal approval or publication is granted. Native T3 limits and provider availability still apply. One lead must account for all seats including remote work. Separate machines do not share the lock or memory. A disconnect leaves a reservation until reconciled. Do not retry an ambiguous dispatch. There is no background monitor, global slot service or automatic migration.

## Remove

From this directory run `node install.mjs /absolute/path/to/project remove`. It only removes the matching skill. Modified or older copies must be inspected and moved aside manually. Restart the agent session. History, boards, memories, Git work and other skills remain. Removing the skill has no effect on active jobs. Stop them first.
