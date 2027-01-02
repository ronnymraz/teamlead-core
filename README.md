# TeamLead

TeamLead is a skill for [T3 Code](https://github.com/pingdotgg/t3code). You tell one agent what you want. It plans the work as separate changes, other agents build them in parallel, an agent from another provider reviews each one, and the finished changes are merged.

This is an independent, unofficial project. It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

TeamLead Core is available under the [MIT License](LICENSE).

## How a run works

1. Write `$teamlead-v2` and your request in a T3 Code chat. The agent in that chat is the lead.
2. The lead shows a table of changes: what each one does, when it counts as done, which model builds it and which one reviews it. It chooses the builder of each change by what the work needs, and you can name another one. Nothing starts before your OK.
3. Each change gets its own agent and its own Git worktree. Independent changes run at the same time.
4. When a change is complete, the project's checks run on it. Then one reviewer from another provider reads the final diff and tries it out. Only a reproduced defect that matters blocks a change.
5. A third provider judges each blocking finding before anyone fixes it. The same agent fixes what was confirmed, and the same reviewer checks the fix. What a fix leaves open is judged again. A clean review skips this step.
6. Finished changes are combined, checked together in a clean checkout and merged. The worktrees of a change are removed when it has landed. The lead tells you what landed and what was left for later.

Changes that touch sign-in, payments, migrations or stored data get a second reviewer. When one of them is added to a run in progress, it waits for your OK while the rest goes on. Every reviewer of a change checks each new version of it.

After two rounds of fixes that did not close a finding, the change goes back to the lead, which chooses another approach or asks you.

You can also start and follow a run from an MCP client outside T3 Code, such as Grok Bot. [GROK-BOT.md](GROK-BOT.md) has the setup and the instructions to give it. It passes your OK on, and it decides itself only on a plan for which you say so.

## Install

You need Windows, macOS or Linux, Node.js 22 or later, Git 2.40 or later, T3 Code and, for pull requests, the [GitHub CLI](https://cli.github.com).

On Windows install native Windows Node.js and [Git for Windows](https://gitforwindows.org/) with Git Bash and its Unix tools. Put `node.exe` and `git.exe` on the PATH that T3 Code inherits. Keep Windows PowerShell 5.1 available for supervising checks. You can use PowerShell or Git Bash for the commands below. No WSL is needed.

Keep a run, its repositories and all its agents on one machine. TeamLead records local paths and coordinates local processes. To work on a different machine, finish the run first and start another there.

```sh
git clone https://github.com/ronnymraz/teamlead-core.git
cd teamlead-core
node install.mjs
```

The installer adds the skill for Codex, Claude Code, Gemini and Grok, and a hook that gives agents their role back after a restart. It prints one request to paste into T3 Code, which registers the same check as a tool. Restart open sessions. Review the installed hooks in [Codex](https://developers.openai.com/codex/hooks/) with `/hooks` and trust them before use. On Windows use the native PowerShell session shell for Codex and Git Bash for [Claude Code hooks](https://code.claude.com/docs/en/hooks).

Then choose your agents once for all projects. Each entry is a T3 provider, a model and an effort.

```sh
git config --global teamlead.builder  "codex gpt-6.3-astra high, claudeAgent claude-opus-5-6 high"
git config --global teamlead.reviewer "claudeAgent claude-opus-5-6 high, codex gpt-6.3-astra high, antigravity gemini-4-neon high"
git config --global teamlead.judge    "antigravity gemini-4-neon high, codex gpt-6.3-astra high, claudeAgent claude-opus-5-6 high"
```

The lead chooses a builder for each change from the first list, and the first entry is the default. Reviewers and judges are listed best first. TeamLead takes the first reviewer from another company than the builder, and the first judge from a third one. With fewer providers it uses what there is and says so in the plan.

| Command | What it does |
|---|---|
| `git pull`, then `node install.mjs` if the pull succeeded | updates |
| `node install.mjs rollback` | returns to the version before the last update |
| `node install.mjs status` | tells whether the installed version is this one and its hooks can start |
| `node install.mjs remove` | uninstalls |

Run these commands in the installer checkout. If Node moves, run the installer again and paste the new recovery tool request when prompted. Keep the same `CODEX_HOME` and `CLAUDE_CONFIG_DIR` across installs, updates and removal.

### Windows examples

In a T3 agent session use the installed command shown in the skill. In PowerShell you can also write it this way.

```powershell
$tl = Join-Path $env:USERPROFILE '.agents/skills/teamlead-v2/tl.mjs'
node $tl -C 'C:/Projects/My App' status
node $tl -C 'C:/Projects/My App' plan 'C:/Temp/my plan.json'
```

In Git Bash use the same Windows Node installation.

```bash
tl="$HOME/.agents/skills/teamlead-v2/tl.mjs"
node "$tl" -C 'C:/Projects/My App' status
node "$tl" -C 'C:/Projects/My App' plan 'C:/Temp/my plan.json'
```

`plan FILE`, `verdict RUN/ID FILE`, `verdict RUN/ID risk FILE` and `ruling RUN/ID FILE` take UTF-8 JSON with or without a BOM and with LF or CRLF line endings. Use `Set-Content -Encoding utf8` when writing JSON in Windows PowerShell. Keep submissions outside the checkout. Relative paths start in the folder named by `-C`. Use forward slashes in JSON paths, for example `"repo": "C:/Projects/My App"`. Omit the file to read standard input, including a shell here-document on Unix.

Setup and checks always use POSIX `sh` syntax. On Windows TeamLead runs them with Git for Windows, even from PowerShell. For example, `git config teamlead.check 'npm run lint && npm test'` stores a single shell script in either shell. Paste suggestions marked **in Git Bash** there to preserve nested quotes.

Keep project and checkout paths short. Git, build tools and some Windows APIs can hit the traditional 260-character path limit in deeply nested worktrees. You can put TeamLead's cache and its own worktrees under a short, absolute `TEAMLEAD_CACHE` path before starting T3 Code. T3 also creates worktrees of its own. Windows can keep a checkout open while a terminal is inside it. Close that terminal before removing a leftover checkout.

## Settings

TeamLead works out how to install and check a project, where changes land and whether merging deploys something. It shows all of this in the plan. To change it, tell the lead or use `git config teamlead.NAME VALUE` in the project. Add `--global` for every project.

| Name | Meaning |
|---|---|
| `check` | the command that must pass before review and before merging |
| `setup` | the command that prepares a fresh checkout, such as `npm ci` |
| `land` | `pr` opens and merges pull requests, `ask` opens them and leaves merging to you or the project's own rules, `push` pushes to the base branch, `local` merges into your local branch |
| `base`, `remote` | the branch and the Git remote that changes land on |
| `approve` | `plan` waits for your OK to each plan, `auto` does not |
| `builder` | the agents that can build in this project, the default first |
| `reviewer` | `none` turns TeamLead's review off, for projects that review pull requests some other way |
| `parallel` | how many changes may be in progress at once (8) |
| `slots` | how many checks may run at once on this computer (2) |
| `minutes` | when to stop a check that hangs (45) |

The default for `land` is `pr` on GitHub, `ask` when merging looks like it deploys, and `local` without a GitHub remote.

With `ask`, a pull request keeps the changes that it was opened with. Fixes for what a review of it finds are added to it. Changes that finish later go into the next one.

A run lands where and how its plan said when you approved it. If `land`, `base`, `remote` or the address of that remote change later, the open run follows only after the lead shows you a new plan for it and you agree.

Changes are combined and checked in a separate checkout. Each of these checks gets a new one, in which `setup` runs first. A pre-push hook of the project runs there as well, before anything is pushed. To keep a build cache from one check to the next, put it outside the checkout, for example with `CARGO_TARGET_DIR`.

Workers and reviewers are told to follow the repository's own `AGENTS.md` and `CLAUDE.md`. A project can add rules for TeamLead's agents in `.teamlead/rules.md`.

## Where things are kept

- `.teamlead/runs/` in the project holds one JSON file per run. It is never committed.
- `.teamlead/memory/MEMORY.md` holds what the next lead needs to know. It stays out of Git unless the project already tracks it.
- The worktrees of a change are removed when it has landed, together with the files in them that Git ignores. A worktree in which the change was built stays when it has files that were not committed, commits that are on no branch, or another repository in it, such as a submodule. The final report names it with the reason. The worktree of a second reviewer is removed with everything in it. The worktrees of a dropped change and of an agent that did not get to work stay.
- Branches and chats stay. If you write to the agent that built a change, T3 Code makes its worktree again with its commits, unless the repository is not part of the T3 project. Until then its chat shows no diff. When the lead built the change, its worktree is not made again, and the commits are on the branch.
- `~/.cache/teamlead` holds check results, their logs and, for each repository, the checkout in which changes are combined and checked. Results, logs and checkouts that were not used for 14 days are removed. Its `work` folder holds the worktrees that TeamLead makes itself. Everything else in the cache can be deleted when no run is active.

Boards from earlier versions in `.teamlead/v2` stay on disk and are no longer used.

The optional [TeamLead dashboard](https://github.com/ronnymraz/t3code_teamlead/tree/teamlead/v2) shows runs inside T3 Code's web client.

## Development

For every pull request to `main`, [GitHub Actions](.github/workflows/core.yml) tests the proposed merge on macOS and Windows in parallel. Require both **Core (macOS)** and **Core (Windows)** to pass before merging. The Windows check waits for all 16 shards to pass. A failure leaves the other jobs running. Pushing another commit cancels the previous run for that pull request.

Run `npm test` from the repository root with Node.js 24 and Git 2.40 or later for the full suite. On Windows use native Node.js, Git for Windows with its Unix tools, and Windows PowerShell 5.1. No dependency install, accounts or network access are needed.

Open **Core (macOS)** or the failed **Windows shard** in Actions for the test output. To reproduce Windows shard 3, for example, run `node .github/windows-tests.mjs 3 16`. Each runner executes its cases one at a time to limit the number of Git and PowerShell processes. New `test/*.test.mjs` files run whole on one shard by default.

The suite uses temporary homes, real Git repositories and stand-ins for T3 and GitHub. It tests installation, updates, rollback, removal, hooks and the command line from planning through review and landing. Manually verify hook prompts in real provider sessions, delegation and recovery in T3 Code, and GitHub check enforcement on a live pull request.

The command line is in `teamlead-v2/`. `tl.mjs` lists the commands, `lead.mjs`, `worker.mjs` and `land.mjs` carry them out, and `text.mjs` holds everything agents are told.
