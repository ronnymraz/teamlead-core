# TeamLead

Use TeamLead in [T3 Code](https://github.com/pingdotgg/t3code) to split a job across agents and review the result in a pull request. After [installing the skill](#install), open your project in T3 Code and start a chat like this.

> $teamlead-v2 Add CSV export to the orders page and fix the date filter. Open a PR and let me decide when to merge.

The agent in that chat leads the run. It might ask whether the CSV should include every order or just the ones that match the filter. If both features use the same query, the lead can have one agent fix the query first and another build the export on top of it. Independent changes run in parallel, each in its own Git worktree.

The first time you use TeamLead on a computer, the lead also checks the setup and [recommends agents](#your-first-session). After that, by default, you get a plan to approve before anyone starts editing. Check what counts as done, which models will build and review each change, and where the code will go. Look for **waits for your OK to merge**. You can ask for a revision or reply in the same chat.

> Looks good. Go ahead with both changes. The CSV should match the filtered list.

TeamLead combines the changes that have passed review, checks them in a clean checkout, opens a PR on GitHub and links it to the T3 chat. If the filter fix is ready first, the export can follow in a second PR. When you try the export, filter to a single day and compare the rows on screen with the CSV.

Tell the lead when to merge or merge on GitHub yourself. The lead reports what landed and what still needs work.

## Install

Use Windows, macOS or Linux with Node.js 22 or later, Git 2.40 or later and T3 Code. For the example above, use a project with a GitHub remote you can push to. Install the [GitHub CLI](https://cli.github.com) and sign in with `gh auth login`.

Keep all repositories and agents on one machine for the whole run. TeamLead uses local paths and processes. Finish the run before switching computers.

On Windows, install native Node.js and [Git for Windows](https://gitforwindows.org/) with Git Bash and its Unix tools. Make sure T3 Code inherits a `PATH` with `node.exe` and `git.exe`. Keep Windows PowerShell 5.1 available to supervise checks. You can install from PowerShell or Git Bash without WSL.

```sh
git clone https://github.com/ronnymraz/teamlead-core.git
cd teamlead-core
node install.mjs
```

The installer adds the skill for Codex, Claude Code, Gemini and Grok. Paste the request it prints into a T3 Code chat with full access to register the recovery tool, or let the lead offer it in your first session. Restart open agent sessions. In Codex, review and trust the installed [hooks](https://developers.openai.com/codex/hooks/) with `/hooks`. On Windows use PowerShell for the Codex session and Git Bash for [Claude Code hooks](https://code.claude.com/docs/en/hooks).

### Your first session

Open your project in T3 Code and send the prompt at the top of this page with a task of your own. In the first session after you install TeamLead, and whenever a list of agents is missing, the lead runs `tl setup` before it plans. It asks T3 Code for your providers, models and effort levels, and reports what is `OK`, `MISSING` or `UNKNOWN` with a remedy for each.

- Node.js, Git and the GitHub CLI, including whether `gh` is signed in. On Windows also Git's `sh` and PowerShell.
- TeamLead's installed files, its hooks and the recovery tool.
- Machines you have linked in T3 Code. One that is offline is listed as unknown and holds nothing up.
- Recommended lists of builders, reviewers and judges, from different companies where your providers allow it.

> Use those lists for all my projects, and register the recovery tool.

The lead saves only what you agree to and keeps lists you have already set. It doesn't install anything, sign in or register a tool without your OK. If you want the same lists on a linked machine, name it.

> Copy the agent lists to my desktop.

The lead checks that the desktop offers those models, then starts a chat there that saves the lists. Lists already saved on the desktop stay as they are, and sign-ins are never copied. Install TeamLead itself on each machine where you want to lead runs. The first session there checks that machine too.

The first plan in each project has an extra section. It names the CI files and review rules found there, says where notes are kept and asks about anything TeamLead can't settle from the files, such as which of two remotes to use, whether the checks should run the build or who merges when the project has a `CODEOWNERS` file. Answer those with your OK. The lead saves your answers as [settings](#settings).

> Yes, run the build too, and leave merging to me. Otherwise go ahead.

An answer that changes the plan gets you a revised one to approve. If you've set plans to be approved automatically, the first one still waits while it has open questions. Once a plan is approved, later sessions in that project start with the plan. Your other projects reuse the saved agents. To repeat the machine check, ask the lead to run `tl setup`.

### A second session

The optional [TeamLead dashboard](https://github.com/ronnymraz/t3code_teamlead/tree/teamlead/v2) adds two buttons to T3 Code's sidebar. **New TeamLead** opens a draft with `$teamlead-v2` filled in. **TeamLead board** lists the project's runs and shows each change's status, builder, reviews and findings, with links to its chats and pull request. You can approve, stop or continue a run there, which sends the lead a message. Everything also works in chat without it. Read [what it can access](#dashboard-and-external-assistants) before you install it.

Say the orders project is an npm project with a `format:check` script. TeamLead detects scripts named `lint` and `test` but doesn't add that one. Ask the lead to include it.

> For this project only, run the format check before lint and tests. Keep my defaults for other projects, and show me what you saved.

The lead saves the full command as `teamlead.check` in this repository's Git config, which its worktrees share. Other clones and your global settings don't change. To verify it yourself, run both commands in the project.

```sh
git config --show-origin --get teamlead.check
git config --global --get teamlead.check
```

The first prints the new command and a path ending in `.git/config`. The second prints your global default, or nothing if you have none.

Now suppose Codex led the orders run and you pick Claude for the next chat.

> $teamlead-v2 Add a weekly sales report to the orders page.

- **Notes.** `tl` gives Claude the path to the same [project notes](#project-memory). If the Codex lead wrote down that reports use the shop's time zone, Claude can plan for that. It doesn't get the Codex chat. The notes file stays on this machine unless the project tracks it in Git, but each lead sends what it reads to its own provider.
- **Instructions.** The worker and the reviewer are told to follow `AGENTS.md`, `CLAUDE.md` and `.teamlead/rules.md`. Put rules such as "run the formatter before you commit" there.
- **Checks and hooks.** The format check, lint and tests run on the report before review and on the combined result before landing. An installed pre-commit hook runs when the worker commits, and TeamLead runs the pre-push hook before it pushes.
- **Reviews and merging.** TeamLead's [own review](#review) comes first. Required checks and approvals on GitHub still apply to the PR. With `land` set to `ask`, the lead also follows the project's other PR rules, such as a label or a review by another tool, and sends what that review finds to the worker. With `pr`, TeamLead can merge before a review that GitHub doesn't require. Use `ask` if you want to wait for it.

### Choose your agents

You can set the lists yourself instead, before the first session or at any time. They apply to your Git user on this machine. Use provider IDs, models and effort levels available in your T3 Code setup. Here's a configuration for three providers.

```sh
git config --global teamlead.builder  "codex gpt-6.3-astra high, claudeAgent claude-opus-5-6 high"
git config --global teamlead.reviewer "claudeAgent claude-opus-5-6 high, codex gpt-6.3-astra high, antigravity gemini-4-neon high"
git config --global teamlead.judge    "antigravity gemini-4-neon high, codex gpt-6.3-astra high, claudeAgent claude-opus-5-6 high"
```

The lead picks a builder for each change, defaulting to the first entry. It can handle small edits itself. List reviewers and judges in order of preference. With these lists, a Codex build gets a Claude review and Gemini judges any blocking findings. TeamLead prefers models from different companies for those roles. If you have fewer providers, the plan flags when the builder and reviewer use models from the same company.

Switch to the project you want to change. To override a default in that repository, omit `--global`. To keep the [orders example](#teamlead) merge policy as this project's default, run the following command.

```sh
git config teamlead.land ask
```

## Project memory

Say you add this in chat during the orders run.

> Support reconciles orders by local day. Remember to use the shop's time zone for future reports.

At the end of the run, the `tl` command prompts the lead to save anything the next lead will need. The lead might write one line in `.teamlead/memory/MEMORY.md`.

```md
- Use the shop's time zone for order reports. Support reconciles by local day.
```

When you [ask for a weekly sales report](#a-second-session), `tl` points the lead to the notes before planning, whichever provider it uses. The lead can then include an order near local midnight in the test cases.

The lead corrects stale advice and keeps only useful decisions, preferences, traps and occasional lessons about which model handled a task well. Leave out secrets, chat transcripts and anything Git or the run report already covers. You can read and edit the Markdown yourself or ask the lead to correct it. Notes never grant approval.

Linked worktrees share the files in the project's main checkout. A separate clone has its own files.

```text
.teamlead/
  memory/MEMORY.md    notes for the next lead, an empty page after the first plan
  rules.md            optional instructions you write for agents
  runs/
    <id>.json         one record per run
    index.json        list of runs
    active            IDs of open runs, removed when the last one ends
```

`tl` writes `runs/` automatically and puts a `.gitignore` there. With a project's first plan it starts `memory/MEMORY.md` if there is none. It excludes `memory/` through Git's local `info/exclude`. If the project tracks files there, or its own rules make Git show the folder, no notes are written and the lead tells you what the next one should know. Check before sharing either folder. Run records can include local paths, tasks and quoted approvals. Settings live in local or global Git config. Check logs and results live in the [cache](#worktrees-and-cache).

## Review

Fixing a typo in the README? TeamLead checks the Git diff and skips the full suite and its own review for ordinary documentation alone. Add code, edit agent instructions like `SKILL.md` or make a high-risk change and the usual checks and review apply. Your approval settings, Git hooks and PR rules still apply either way. If a pre-push hook fails on a docs change, TeamLead runs the project checks and tries the hook again in case it needs something they build.

Once the project's checks pass, a reviewer reads the diff and tests each item in the plan's **Done when** column. Only reproducible defects that matter should block the change. Changes marked high risk, such as sign-in, payments, migrations or changes to stored data, get a second reviewer. By default, adding a high-risk change mid-run requires your approval while other work continues.

A clean review skips the judge. Otherwise the judge decides which blocking findings to fix, defer or dismiss. The worker fixes confirmed problems, every reviewer checks the new version and the judge looks again at anything still blocking. After two unsuccessful rounds of fixes, the lead can change direction, split the work or ask you. Only you can accept an open finding.

## Settings

Ask the lead to show the settings or run `git config --get-regexp '^teamlead\.'` in your project to see saved values. TeamLead detects setup and checks from the project files and shows the commands in the plan. If it can't find a check, the lead needs one from you before planning. For an npm project with a lockfile and lint and test scripts, you could use these settings.

```sh
git config teamlead.setup 'npm ci'
git config teamlead.check 'npm run lint && npm test'
```

Setup and checks use POSIX `sh` syntax on every platform. On Windows, Git for Windows runs them even when you start in PowerShell. Workers and reviewers follow the project's `AGENTS.md`, `CLAUDE.md` and optional `.teamlead/rules.md`.

| Git key under `teamlead.` | What it controls |
| --- | --- |
| `approve` | `plan` waits for your approval by default. `auto` approves plans automatically, except a project's first plan while it has [open questions](#your-first-session). |
| `land` | `pr` opens and merges a GitHub PR once checks pass and GitHub allows it. `ask` opens a PR and waits for you or the project's merge rules. `push` pushes directly to the base branch. `local` merges locally without pushing. |
| `base`, `remote` | Target branch and Git remote. |
| `builder`, `reviewer`, `judge` | [Agent lists](#choose-your-agents). Set `reviewer` to `none` for projects that review on the PR instead. With `judge` set to `none`, the worker gets every blocking finding to fix. |
| `setup`, `check` | Prepare a fresh checkout and check each change before review and the combined result before landing. Set either to `none` to skip it. |
| `parallel` | Maximum changes in progress at once, default 8. |
| `slots` | Concurrent checks on this computer, default 2. |
| `minutes` | Check timeout, default 45 minutes. |

On GitHub, TeamLead defaults to `pr` unless merging appears to deploy the project, in which case it chooses `ask`. Without a GitHub remote it defaults to `local`. To change an approved run's landing mode, base, remote or remote URL, have the lead show you a revised plan for approval.

With `ask`, fixes to changes already in the PR go into that PR. Changes that finish later go into the next one. Keep private details out of change titles, the run goal and check commands. They can appear on the PR along with the model names.

## Reference

### Recovery

After a restart, return to the lead's chat and ask where the run stands. The hooks and recovery tool help agents find their roles. The lead can use `tl progress` to check status without advancing the run, or `tl take` if you've moved the run to a new chat.

Tell the lead to stop or continue in chat. Stopping preserves files and commits. A push or merge already in progress may still finish. Open PRs stay open, so check GitHub for queued or automatic merges.

### Windows examples

`tl` is shorthand for running the installed script with Node. The skill gives agents the full command. You can check status from PowerShell. Run the `plan` command from the lead's T3 session with your own project and JSON paths.

```powershell
$tl = Join-Path $env:USERPROFILE '.agents/skills/teamlead-v2/tl.mjs'
node $tl -C 'C:/Projects/My App' status
node $tl -C 'C:/Projects/My App' plan 'C:/Temp/my plan.json'
```

In Git Bash, use the same Windows Node installation.

```bash
tl="$HOME/.agents/skills/teamlead-v2/tl.mjs"
node "$tl" -C 'C:/Projects/My App' status
node "$tl" -C 'C:/Projects/My App' plan 'C:/Temp/my plan.json'
```

`setup FILE`, `sync "MACHINE" "their words" FILE`, `plan FILE`, `verdict RUN/ID FILE`, `verdict RUN/ID risk FILE` and `ruling RUN/ID FILE` accept UTF-8 JSON with or without a BOM and with LF or CRLF endings. In Windows PowerShell use `Set-Content -Encoding utf8`. Keep submissions outside the checkout. Relative paths start in the folder given to `-C`. Use forward slashes in JSON, as in `"repo": "C:/Projects/My App"`. Omit the file to read standard input, including a Unix here-document. Paste suggestions marked **in Git Bash** there to preserve nested quotes.

### Worktrees and cache

TeamLead runs setup in a fresh checkout for each combined check and runs the project's pre-push hook there before pushing. Keep reusable build caches outside the checkout, for example with `CARGO_TARGET_DIR`.

Once a change lands, TeamLead removes its worktrees, including ignored files. Treat the second reviewer's entire checkout as disposable. TeamLead keeps a builder's worktree if it finds uncommitted files, commits unreachable from any branch, tag or remote, or a submodule with local data. The final report says what stayed and why. Dropped changes and agents that never started work keep their worktrees.

After removing the worktrees, TeamLead deletes the local branch for the final attempt if the branch is unused, still points to the submitted commit and has merged into the destination branch. TeamLead keeps the branch if another project needs it or Git's reflog no longer shows that TeamLead created it. A squash merge normally leaves the local branch in place. Remote branches and T3's own branches remain.

A worker's chat shows no diff until you write to it again. T3 can then recreate the worktree with its commits if the repository belongs to the T3 project. For changes the lead built itself, look on the destination branch.

`~/.cache/teamlead` holds check results, logs and landing checkouts. TeamLead prunes these after 14 days of inactivity. Its `work/` folder holds worktrees TeamLead creates itself. When no run is active, you can clear the rest of the cache. Old boards under `.teamlead/v2` are unused.

On Windows, keep checkout paths short to avoid the 260-character limit in some tools. Set `TEAMLEAD_CACHE` to a short absolute path before starting T3 Code. T3 creates its own worktrees separately. Close terminals in a leftover checkout before trying to remove it.

### Update or remove

Run these commands in the installer checkout. Keep `CODEX_HOME` and `CLAUDE_CONFIG_DIR` consistent. If Node moves, rerun the installer and paste the updated recovery request when prompted.

| Command | Effect |
| --- | --- |
| `node install.mjs status` | Compare installed files with this checkout and check the hooks' Node paths. |
| `git pull`, then `node install.mjs` if the pull succeeds | Update the skill and hooks. |
| `node install.mjs rollback` | Restore the version from before the last update. |
| `node install.mjs remove` | Uninstall, then remove `teamlead` in T3 Code under Settings → Tools. |

## Dashboard and external assistants

The optional [TeamLead dashboard](https://github.com/ronnymraz/t3code_teamlead/tree/teamlead/v2) is an unofficial build of T3 Code's web client that you build and load as a custom frontend. It can read your conversations and run commands with your desktop permissions. Follow its README to install it, and check that it is compatible with your T3 Code version.

[Grok Bot or another MCP assistant](GROK-BOT.md) can start a run and relay messages to the lead in T3 Code without the dashboard. Only connect a bot you trust with the whole T3 environment. It can pass on your approval or decide on a specific plan if you explicitly delegate that decision. TeamLead records the attribution but can't verify a quote.

## Development

Run `npm test` from the repository root for the full suite. Use Node.js 24 and Git 2.40 or later. On Windows use native Node.js, Git for Windows with its Unix tools and Windows PowerShell 5.1. The suite needs no dependency install, accounts or network access.

[GitHub Actions](.github/workflows/core.yml) checks the diff on every PR. Require both **Core (macOS)** and **Core (Windows)** to pass before merging. For ordinary documentation alone, both checks finish without running the suite. Otherwise macOS and all 16 Windows shards test the proposed merge in parallel. All 16 shards must pass for the Windows check to pass. If a job fails, the others keep running. Pushing another commit cancels the previous run for that PR.

For test output, open **Core (macOS)** or the failed **Windows shard** in Actions. To rerun **Windows shard 3** locally, use `node .github/windows-tests.mjs 3 16`. Each Windows runner executes one test at a time to limit the number of Git and PowerShell processes. New `test/*.test.mjs` files run whole on one shard by default.

Tests use temporary homes, real Git repositories and stand-ins for T3 and GitHub. They cover installation, updates, rollback, removal, hooks and runs from planning through landing. Verify hook prompts in real provider sessions, delegation and recovery in T3 Code, and GitHub check enforcement on a live PR separately.

Start with [tl.mjs](teamlead-v2/tl.mjs) for the commands. [setup.mjs](teamlead-v2/setup.mjs) checks a machine and recommends agents, and shares [installation.mjs](teamlead-v2/installation.mjs) with the installer. [lead.mjs](teamlead-v2/lead.mjs), [worker.mjs](teamlead-v2/worker.mjs) and [land.mjs](teamlead-v2/land.mjs) implement the run. [text.mjs](teamlead-v2/text.mjs) and [SKILL.md](teamlead-v2/SKILL.md) contain the agent instructions.

## License

TeamLead Core is an independent, unofficial project under the [MIT License](LICENSE). It isn't affiliated with, endorsed by or maintained by T3 Tools, Inc.
