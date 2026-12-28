# TeamLead V2 for T3 Code

## Install once on this Mac

Use Node 22 or later, a trusted primary Git checkout and a signed-in T3 provider with stock orchestration tools. From this Core folder run the following once per user on the host that runs your providers.

    node install.mjs --global

Review the changes before use. This installs a shared helper under `~/.agents/skills/teamlead-v2`, registers the skill with Claude Code and Antigravity, and sets up recovery for the three providers below. It requires no per-project skill copies. The installer records file hashes and its hook registrations in `~/.agents/teamlead-v2-install.json`. Existing or edited skills are protected. No account, app bundle, sign-in or project changes are part of installation.

| Lead provider | Global setup and recovery |
|---|---|
| Codex | Discovers the shared skill. The installer merges SessionStart and UserPromptSubmit into `$CODEX_HOME/hooks.json` (default `~/.codex`). Open the Codex CLI in a trusted folder, run `/hooks`, review and trust the two TeamLead commands once. Codex skips untrusted hooks. |
| Claude Code | Registers the skill under `$CLAUDE_CONFIG_DIR/skills` and merges the two hooks into `settings.json` there (default `~/.claude`). The hook compares the supplied T3 thread ID with the board. |
| Antigravity, including Gemini | Registers the skill in `~/.gemini/config/skills` and a rule in `~/.gemini/config/rules/teamlead-v2.md`. Stock T3 isolates Antigravity hooks, so the global rule asks the agent to run the identity check. For automatic delivery by T3 itself use the local server option below. |

Restart provider sessions after installation. In T3 open any project at its Git root and choose a lead provider with the skill. Select **$teamlead-v2** once at the start of a new conversation. Use a normal thread for unrelated work. A project copy of an older skill can shadow the shared version. Preserve it separately before upgrading. Leave the legacy **$teamlead** alone.

    $teamlead-v2 Add a CSV export for the current report. Include tests and an independent review. Local changes only.

Ask a question or request just a plan to avoid starting workers. Review the proposed settings, scope and limits. Specify provider, effort or exclusions in normal language. To stop say “Halt this work and summarize where we left off.” Pause suspends new assignments. A halt also requests cancellation. Check the board for unresolved work. Only the owner can resume. To leave a final handoff ask to close the session explicitly.

## Continue normally

Stay in the same thread. No repeated skill prefix is needed. Once a board exists, a new session can recover the role by matching the T3 thread and inspecting the board. A paused or halted team remains restricted. A new chat is separate. In a project with an active board, Codex hooks and the Antigravity rule can prompt a shell identity check even in a normal chat. The helper returns nothing for a different thread. A supervised provider may request permission to run it. Avoid launching nested provider CLIs in the lead's terminal because they may inherit its thread ID.

**For reliable cross-provider delivery** use the separate TeamLead build of the T3 server with `TEAMLEAD_V2_DIR="$HOME/.agents/skills/teamlead-v2"` in the server environment. The absolute directory must be trusted. This option belongs to the local server build. Selecting a custom frontend alone cannot activate it on the stock server. On normal turn starts, including worker completion messages and the first message after a restart or compaction, the server looks up the board at the nearest Git root and checks the exact project, environment and lead. It supplies the current phase, revision and recovery instructions directly to the provider. It skips delegated threads, worktrees and native slash commands. Fresh context can convert a native resume into a prompted continuation. Mid-turn model behavior and a provider's own internal compaction cannot be controlled by the server.

Stock T3 works without the separate server. Its recovery depends on provider hook delivery and the agent following the identity check. Codex hook processes lack the per-thread ID, so the check runs in the agent shell. The global Antigravity rule is best effort. A disabled hook, unavailable provider, missing or unreadable board, or uninitialized plan cannot restore a role reliably. The server accepts boards up to 8 MiB. Treat the board as private operational state. If recovery is interrupted, reopen the original lead rather than creating a second team. From the project, run `node "$HOME/.agents/skills/teamlead-v2/tl.mjs" board` to recover its thread and task IDs or read .teamlead/v2/BOARD.md. The JSON file is authoritative. A closed session is archived under .teamlead/v2/history when a new session initializes with a distinct key. A dead local writer is detected by PID on the next write. A foreign-host or ambiguous lock requires manual inspection. Do not remove it while any writer may be active.

Memory stays in .teamlead/memory in the primary checkout. Use the memory commands in [the event guide](teamlead-v2/EVENTS.md). Existing layouts stay in place. For manual migration inspect a diff first, keep a complete copy and request explicit permission. Earlier versions of edited notes live in the Git common directory under teamlead-v2-backups by SHA-256. Compare against the current file before restoring through a revision-checked write. The lock serializes Core writers only. Do not use another editor concurrently. A nonparticipating writer can race the last check. Keep generated boards and evidence concise.

This is a cooperative protocol. Stock T3 owns actual tasks, permissions and delivery. The model chooses actions and must record them. A reservation is not a launch. Only a verified check and local integration decision mark the result accepted. No formal approval or publication is granted. Native T3 limits and provider availability still apply. One lead must account for all seats including remote work. Separate machines do not share the lock or memory. A disconnect leaves a reservation until reconciled. Do not retry an ambiguous dispatch. There is no background monitor, global slot service or automatic migration.

## Maintain or remove

    node install.mjs --global status
    node install.mjs --global update
    node install.mjs --global remove

Status verifies installed files and registrations. It cannot verify runtime trust or sign-in. Use update after replacing Core or moving the Node executable, then recheck Codex hook trust if the command changed. The hook uses the absolute Node path chosen at install time. These commands target one provider home layout. Separate T3 instances with custom home paths may need their own setup. Use the same environment variables for updates and removal. Existing unrelated hook entries and subsequent settings are retained. The installer handles JSON configuration files and refuses incompatible or modified entries. Restart provider sessions after changes. Removal leaves memories and boards in place. Reconcile active work first.

## Project-only alternative

Use `node install.mjs /absolute/path/to/project` if you want a local skill without global hooks. Use `--claude` for the Claude Code path on installation and removal. This mode is also the fallback for Windows, where the global installer is unsupported. Use `$teamlead-v2` again after losing context in a project-only setup without the server option. From this directory run `node install.mjs /absolute/path/to/project remove`. It only removes the matching skill. Modified or older copies must be inspected and moved aside manually. Restart the agent session. History, boards, memories, Git work and other skills remain. Removing the skill has no effect on active jobs. Stop them first.

## Optional custom web client

The stock client is sufficient. With the matching custom frontend, use New TeamLead beside New thread and select the project. Add your goal to the prepared draft. Choose an enabled provider that lists the skill. The launcher checks the project and available provider catalogs. Seeing it enabled means at least one provider offers the skill. It does not check every custom provider home. The model field is an instruction for worker routing on launch and retry. Compact view, that instruction and the optional shortcut default are local to this browser and project. Use Open lead to return to the existing team. Refresh the board after a request to check its actual effect.

Pause and Stop are requests to the lead. A busy provider may defer them. Check the lead and all running assignments before assuming work has stopped. On a failed steer, refresh and retry. On a lost reply, reconcile in the same lead before retrying. A cancelled assignment may have committed locally. Inspect the original worktree and SHA before requesting another implementation.

Use the current skill copy with this UI. If updating an older copy, stop and reconcile active work, preserve your edits and move the previous skill folder out of the discovery path before installing. UI memory edits use the stock file revision check and back up earlier text under .teamlead/v2/backups. Core command backups stay in the Git common directory. Neither location should be published. Switch back to the bundled frontend using the desktop View menu. This leaves project files intact.
