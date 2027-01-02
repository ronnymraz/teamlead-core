// Gives an agent its TeamLead role back after a restart or compaction. Reads state only, never runs Git,
// and answers with fixed text and names, never with text written in a project.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { listRuns, mainCheckout, openRuns, projectsOf } from "./store.mjs";
import { inProgress } from "./status.mjs";
import { skill, tlFor, tlFrom } from "./text.mjs";

// A provider's own subagent shares its thread's environment and tools, so only the text can tell them apart.
const MAIN_ONLY =
  "This is only for the thread's main agent. If another agent in this session started you as a subagent, skip it and do only the task you were given.";

const here = dirname(fileURLToPath(import.meta.url));
const check = (when, dir) =>
  `TeamLead check, ${when}: before answering a new message, and after a restart or compaction, call the teamlead_recover tool once, or run node '${join(dir, "tl.mjs")}' recover. ${MAIN_ONLY} If it gives this thread a role, follow it. Otherwise continue normally without mentioning the check. Never start a run because of it.`;
/** What an agent is told by a hook that has found an open run, but cannot see which thread is asking. */
export const openGuard = () => check("because a TeamLead run is open in this project", here);
/** What agents are told all the time, by a rule file or the tool. Their checkout can be another one than the run's. */
export const guard = (dir = here) =>
  check(
    'only if .teamlead/runs/active exists in the main checkout of this repository ("git worktree list" names it first) or you were launched by a TeamLead run',
    dir,
  );

const NAME = /^[a-z0-9][a-z0-9-]{0,60}$/;
const open = (root) => listRuns(root).filter((row) => row.phase !== "done" && NAME.test(row.id));

export const hasOpenRun = (cwd) => {
  const repo = mainCheckout(cwd);
  return repo !== null && projectsOf(repo).some((root) => open(root).length > 0);
};

/** The role of a thread in the runs that work in this repository. Another project can hold such a run. */
export function recover(cwd, thread) {
  const repo = thread && mainCheckout(cwd);
  if (!repo) return "";
  const runs = projectsOf(repo).flatMap((root) => openRuns(root).filter((entry) => NAME.test(entry.id)));
  for (const run of runs) {
    const away = run.root !== repo;
    if (run.lead === thread) {
      const state = {
        draft: `Its plan is waiting for the owner's OK. Launch nothing before that. If the message says to stop, run ${tlFrom(run, away, 'stop "their words"')}. Show the plan again if they have not seen it: ${tlFrom(run, away, "status")}`,
        active: `First do what the message asks. If it says to stop the run, run ${tlFrom(run, away, 'stop "their words"')} and not go. If it asks how the run stands, answer with what ${tlFrom(run, away, "progress")} prints. If it is only about a draft or a text, leave the run alone. In every other case, also when T3 woke you, run ${tlFrom(run, away, "go")} now and follow it. It knows what was launched, reviewed and landed, so do not launch anything from memory.`,
        stopped: `The owner stopped it. Start and land nothing until they say to continue. Then run ${tlFrom(run, away, 'continue "their words"')}.`,
      }[run.phase];
      return `You lead the TeamLead run ${run.id} in this thread. ${state} The rules are in ${skill}. Read them if they are not in your context. ${MAIN_ONLY}`;
    }
    for (const change of run.changes.filter((entry) => inProgress(entry) && NAME.test(entry.id))) {
      const name = `${run.id}/${change.id}`;
      const command = (word, rest) => tlFor(run, change, word, rest, away);
      if (change.thread === thread)
        return `You are the worker of ${name} in a TeamLead run. Run ${command("start")} to see your brief and the next step. ${MAIN_ONLY}`;
      const reviewer = change.reviewers.find((entry) => entry.thread === thread && entry.pending);
      if (reviewer)
        return `You review ${name} in a TeamLead run. Run ${command("review", reviewer.slot === "risk" ? " risk" : "")} to see what to check. ${MAIN_ONLY}`;
      if (change.judge?.thread === thread)
        return `You judge the findings on ${name} in a TeamLead run. Run ${command("judge")} to see them. ${MAIN_ONLY}`;
    }
  }
  return "";
}
