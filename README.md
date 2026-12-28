# TeamLead Core for stock T3

Project-scoped lead skill with no service or package installation. Use a trusted primary Git checkout, Node 22 or newer, and a stock T3 provider that exposes project skills and orchestration. Tested on macOS with Codex on T3 Beta 0.1.18. Keep credentials and private transcripts out of the project.

## Start

From this directory run `node install.mjs /absolute/path/to/project`. This copies just the teamlead-v2 folder to .agents/skills/teamlead-v2. It refuses an existing destination, leaves other skills alone and never edits global settings. Inspect the files first. Git will see these local files unless the project already ignores them. Keep .teamlead/ and the local skill out of commits unless deliberately sharing them.

Open the same project in stock T3, choose Codex, start a new thread in the primary checkout and select **$teamlead-v2**. After adding a skill to an open project use **Restart agent session** if necessary. Avoid the old **$teamlead**. For Claude Code use the optional --claude flag on both installation and removal. This places a separate copy in .claude/skills. Claude discovery is unverified. A first message can be:

    $teamlead-v2 Add a CSV export for the current report. Include tests and an independent review. Local changes only.

Ask a question or request just a plan to avoid starting workers. Review the proposed settings, scope and limits. Specify provider, effort or exclusions in normal language. To stop say “Halt this work and summarize where we left off.” Pause suspends new assignments. A halt also requests cancellation. Check the board for unresolved work. Only the owner can resume. To leave a final handoff ask to close the session explicitly.

## Recovery

Reopen the original lead thread. After a restart, compaction or model switch explicitly send **$teamlead-v2 Pick up where we left off. Reconcile first.** There is no guaranteed automatic hook. Do not start a duplicate lead. From the project, run `node .agents/skills/teamlead-v2/tl.mjs board` to recover its thread and task IDs or read .teamlead/v2/BOARD.md. The JSON file is authoritative. A closed session is archived under .teamlead/v2/history when a new session initializes with a distinct key. A dead local writer is detected by PID on the next write. A foreign-host or ambiguous lock requires manual inspection. Do not remove it while any writer may be active.

Memory stays in .teamlead/memory in the primary checkout. Use the memory commands in [the event guide](teamlead-v2/EVENTS.md). Existing layouts stay in place. For manual migration inspect a diff first, keep a complete copy and request explicit permission. Earlier versions of edited notes live in the Git common directory under teamlead-v2-backups by SHA-256. Compare against the current file before restoring through a revision-checked write. The lock serializes Core writers only. Do not use another editor concurrently. A nonparticipating writer can race the last check. Keep generated boards and evidence concise.

This is a cooperative protocol. Stock T3 owns actual tasks, permissions and delivery. The model chooses actions and must record them. A reservation is not a launch. Only a verified check and local integration decision mark the result accepted. No formal approval or publication is granted. Native T3 limits and provider availability still apply. One lead must account for all seats including remote work. Separate machines do not share the lock or memory. A disconnect leaves a reservation until reconciled. Do not retry an ambiguous dispatch. There is no background monitor, global slot service or automatic migration.

## Remove

From this directory run `node install.mjs /absolute/path/to/project remove`. It only removes the matching skill. Modified or older copies must be inspected and moved aside manually. Restart the agent session. History, boards, memories, Git work and other skills remain. Removing the skill has no effect on active jobs. Stop them first.

## Optional custom web client

The stock client is sufficient. With the matching custom frontend, use New TeamLead beside New thread and select the project. Add your goal to the prepared draft. Choose Codex for the lead. The model field is an instruction for worker routing on launch and retry. Compact view, that instruction and the optional shortcut default are local to this browser and project. Use Open lead to return to the existing team. Refresh the board after a request to check its actual effect.

Pause and Stop are requests to the lead. A busy provider may defer them. Check the lead and all running assignments before assuming work has stopped. On a failed steer, refresh and retry. On a lost reply, reconcile in the same lead before retrying. A cancelled assignment may have committed locally. Inspect the original worktree and SHA before requesting another implementation.

Use the current skill copy with this UI. If updating an older copy, stop and reconcile active work, preserve your edits and move the previous skill folder out of the discovery path before installing. UI memory edits use the stock file revision check and back up earlier text under .teamlead/v2/backups. Core command backups stay in the Git common directory. Neither location should be published. Switch back to the bundled frontend using the desktop View menu. This leaves project files intact.
