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

You need macOS or Linux, Node.js 22 or later, Git 2.40 or later, T3 Code and, for pull requests, the [GitHub CLI](https://cli.github.com).

```sh
git clone https://github.com/ronnymraz/teamlead-core.git
cd teamlead-core
node install.mjs
```

The installer adds the skill for Codex, Claude Code, Gemini and Grok, and a hook that gives agents their role back after a restart. It prints one request to paste into T3 Code, which registers the same check as a tool.

Then choose your agents once for all projects. Each entry is a T3 provider, a model and an effort.

```sh
git config --global teamlead.builder  "codex gpt-6.3-astra high, claudeAgent claude-opus-5-6 high"
git config --global teamlead.reviewer "claudeAgent claude-opus-5-6 high, codex gpt-6.3-astra high, antigravity gemini-4-neon high"
git config --global teamlead.judge    "antigravity gemini-4-neon high, codex gpt-6.3-astra high, claudeAgent claude-opus-5-6 high"
```

The lead chooses a builder for each change from the first list, and the first entry is the default. Reviewers and judges are listed best first. TeamLead takes the first reviewer from another company than the builder, and the first judge from a third one. With fewer providers it uses what there is and says so in the plan.

| Command | What it does |
|---|---|
| `git pull && node install.mjs` | updates |
| `node install.mjs rollback` | returns to the version before the last update |
| `node install.mjs status` | tells whether the installed version is this one and its hooks can start |
| `node install.mjs remove` | uninstalls |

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

`npm test` runs every command against real Git repositories with stand-ins for T3 and GitHub. It needs no accounts and no network.

The command line is in `teamlead-v2/`. `tl.mjs` lists the commands, `lead.mjs`, `worker.mjs` and `land.mjs` carry them out, and `text.mjs` holds everything agents are told.
