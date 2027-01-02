// Everything agents are told. Each brief is printed by the command that starts that role, so nobody has to
// paste instructions between agents.
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import fs from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentName, delegateTarget } from "./config.mjs";
import { short, tryGit } from "./git.mjs";
import { judgeOf, nextReviewer } from "./plan.mjs";
import { age, planCode, unapproved } from "./status.mjs";
import { argument, tl, tlConfig } from "./store.mjs";

export { tl, tlConfig };
export const skill = fileURLToPath(new URL("SKILL.md", import.meta.url));

const ref = (run, change) => `${run.id}/${change.id}`;
/** A command for a reader who may stand in another repository than the one that holds the run. */
export const tlFrom = (run, away, rest) => tl(`${away ? `-C ${argument(run.root)} ` : ""}${rest}`);
/** A command for someone who works on one change, so maybe in its repository. */
export const tlFor = (run, change, command, rest = "", away = false) =>
  tlFrom(run, away || change.repo !== run.root, `${command} ${ref(run, change)}${rest}`);

export const REMOVED =
  "This folder was removed, because the change that it was made for has landed. If you lead the run, run this again in the folder of the project. Otherwise there is nothing left to do here, so end your turn.";

/** Whether T3 can deliver a message to this agent. See thread() in worker.mjs. */
export const reachable = (thread) => Boolean(thread) && !thread.startsWith("cursor:");

/** A T3 tool call, ready to send. */
export const call = (tool, input) => `${tool} ${JSON.stringify(input)}`;
const list = (items, mark = "- ") => items.map((item) => mark + item).join("\n");
const section = (title, body) => (body ? `\n${title}\n${body}\n` : "");

// Launches. The task text is short because the child's first command prints its whole brief.
// T3 starts one child per request id, so sending the same call twice does no harm.

const requestId = (run, change, ...rest) => [run.id, change.id, ...rest].join(".");
const risk = (reviewer) => (reviewer.slot === "risk" ? " risk" : "");

export const launchWorker = (run, change) =>
  call("delegate_task", {
    title: `Build: ${change.title}`,
    role: "implementation",
    isolation: "worktree",
    target: delegateTarget(change.builder),
    clientRequestId: requestId(run, change, "build", change.attempt),
    task: `You build one change for a TeamLead run: ${change.title}. First run ${tlFor(run, change, "start", ` ${change.attempt}`)} and follow what it prints until it says the change is done. Launch a reviewer or judge with delegate_task only when it gives you the call. Launch no other agents.`,
  });

const launchReviewer = (run, change, reviewer) =>
  call("delegate_task", {
    title: `Review: ${change.title}${reviewer.slot === "risk" ? " (risk)" : ""}`,
    role: "review",
    // A second reviewer works at the same time, so it needs its own checkout.
    ...(reviewer.slot === "risk" ? { isolation: "worktree" } : {}),
    target: delegateTarget(reviewer.agent),
    clientRequestId: requestId(run, change, reviewer.slot, change.attempt, change.submitted, reviewer.tries),
    task: `You independently review one change that another agent built: ${change.title}. First run ${tlFor(run, change, "review", risk(reviewer))} and follow what it prints. Do the review yourself. Launch no agents.`,
  });

const messageReviewer = (run, change, reviewer) =>
  call("t3_thread_send", {
    threadId: reviewer.thread,
    clientRequestId: requestId(run, change, reviewer.slot, "again", change.attempt, change.submitted),
    message: `Please look at this change again. Run ${tlFor(run, change, "review", risk(reviewer))} and follow what it prints. It shows what to check now.`,
  });

const launchJudge = (run, change) =>
  call("delegate_task", {
    title: `Judge findings: ${change.title}`,
    role: "review",
    target: delegateTarget(change.judge.agent),
    clientRequestId: requestId(run, change, "judge", change.attempt, change.submitted, change.judge.tries),
    task: `You decide which review findings on one change are worth fixing: ${change.title}. First run ${tlFor(run, change, "judge")} and follow what it prints. Do it yourself. Launch no agents.`,
  });

export const messageWorker = (run, change) =>
  call("t3_thread_send", {
    threadId: change.thread,
    clientRequestId: requestId(run, change, "message", change.attempt, change.message.number),
    message: `${change.message.text} Run ${tlFor(run, change, "start")} and continue from there.`,
  });

export const cancelWorker = (change) =>
  reachable(change.thread)
    ? call("task_cancel", { taskId: change.thread.replace(/^thread:/, "node:") })
    : `task_cancel for the task titled "Build: ${change.title}"`;

// Worker

/** Where the code of the changes this one builds on is, when it is not simply on the base branch. */
const buildsOn = (run, change) =>
  change.after
    .map((id) => run.changes.find((other) => other.id === id))
    .filter((other) => other.head && other.state !== "dropped")
    .map((other) => {
      const here = change.onto ? "comes in with the Git command at the end" : "included in your checkout";
      const place = other.repo === change.repo ? here : `in ${other.repo}, commit ${other.head}`;
      return `- ${other.title} (${other.id}): ${place}`;
    })
    .join("\n");

/** What the project expects of every change. Each agent's tool loads only some of these files by itself. */
const projectRules = ({ repo }) => {
  const own = join(repo, ".teamlead/rules.md");
  const more = fs.existsSync(own) ? `, and ${own}` : "";
  return `the repository's own instructions for agents (AGENTS.md, CLAUDE.md), if it has any${more}`;
};

export function workerBrief(run, change, settings) {
  const { dir, branch, base } = change;
  return `You build one change in the TeamLead run "${run.goal}".

CHANGE  ${change.title}  (${ref(run, change)})

${change.do}

DONE WHEN
${list(change.accept)}
${section("WHERE TO LOOK", change.files.join(", "))}${section("BUILDS ON", buildsOn(run, change))}${section("DIRECTION FROM THE LEAD (newest last)", list(change.directions.map((entry) => entry.text)))}
WHERE YOU WORK
  ${dir}
  Branch ${branch}, started from ${short(base)}. Work only in this folder. The owner's own checkout is ${change.repo}; do not change it.${change.resume ? `\n  An earlier attempt left commits here: git log ${short(base)}..HEAD. Keep what is useful. "git reset --hard ${short(base)}" starts over.` : ""}
${section("PROJECT RULES", `Read and follow ${projectRules(change)}.`)}
HOW TO BUILD IT
- Read the code you will change and everything that calls it before editing. Reuse what is there.
- Solve the whole problem with the smallest clear change. Add no extra features, settings or rewrites.
- For a bug, reproduce it the way a user meets it, then write a test that fails without the fix.
- Test behavior through real entry points and with values the real system produces.
- While you work, run only the tests near your change. Leave the full checks to the last step.
- Commit on this branch. Do not push, open a pull request or touch other branches.
- Before the last step read "git diff ${short(base)}" as a strict reviewer would: every caller and reader of what you changed, sibling places that need the same rule, failure and retry paths, data written by the previous version, leftovers.

WHEN IT IS COMPLETE AND COMMITTED
  ${tlFor(run, change, "finish")}
It inspects the committed diff. TeamLead skips full checks and its own review for ordinary documentation alone. Code, agent instructions and high-risk changes follow the usual process.
${settings.check ? `The usual checks are ${settings.check}.` : "This project has no checks configured."} Follow the instructions it prints. After a launch, end your turn. T3 wakes you with the result. Run the same command after every wake until it says the change is done.

If the brief is wrong, or a decision belongs to the owner, commit what you have and run
  ${tlFor(run, change, "ask", ' "your question"')}`;
}

const findingText = (finding) =>
  [
    `${finding.id}  ${finding.title}`,
    `  where: ${finding.where}`,
    `  impact: ${finding.impact}`,
    `  steps: ${finding.steps}`,
    `  expected: ${finding.expected}`,
    `  observed: ${finding.observed}`,
    `  broken rule: ${finding.rule}`,
    finding.outcome && `  required outcome: ${finding.outcome}`,
    finding.still && `  still open after the last fix: ${finding.still}`,
  ]
    .filter(Boolean)
    .join("\n");

const FIX_RULES = `- Reproduce each one first. If you cannot, change nothing for it and use "ask".
- Fix the broken rule everywhere it applies, not only the reported example.
- Add a regression test for each that fails without the fix.
- Check that what worked before still works.`;

export function fixBrief(run, change, findings) {
  const details = (items) => items.map(findingText).join("\n\n");
  const confirmed = findings.filter((finding) => finding.decision === "fix");
  const undecided = findings.filter((finding) => !finding.decision);
  const notes = change.notes.length
    ? `The reviewer also noted the following. Handle what is clearly right and takes a line or two. Skip the rest.\n${list(change.notes)}`
    : "";
  return [
    ...(change.task ? [`FIX  ${change.task}`] : []),
    ...(confirmed.length ? [`FIX THESE FINDINGS\n\n${details(confirmed)}`, FIX_RULES, ...(notes ? [notes] : [])] : []),
    ...(undecided.length
      ? [
          `REPORTED, NOT DECIDED\nDo not work on these. If they still apply to what you submit, a judge decides whether they are worth fixing.\n\n${details(undecided)}`,
        ]
      : []),
    `Add this as new commits, then run\n  ${tlFor(run, change, "finish")}`,
  ].join("\n\n");
}

/** A reviewer that has begun to look at the current version. */
export const reviewing = (reviewer) => Boolean(reviewer.pending && reviewer.startedAt);

const WAIT = "Then end your turn without changing any file. T3 wakes you when that agent ends. Then run";

export function waitForReview(run, change) {
  const pending = change.reviewers.filter((reviewer) => reviewer.pending);
  const calls = pending
    .filter((reviewer) => !reviewing(reviewer))
    .map((reviewer) => (reachable(reviewer.thread) ? messageReviewer : launchReviewer)(run, change, reviewer));
  const busy = pending
    .filter(reviewing)
    .map((reviewer) => `The${risk(reviewer)} review began ${age(reviewer.startedAt)}.`);
  const replace = pending.map(
    (reviewer) => `  ${tlFor(run, change, "finish", pending.length > 1 ? ` ${reviewer.slot}` : "")} --new-reviewer`,
  );
  return [
    `${short(change.head)} is ready for review.${change.checked ? " The checks passed." : ""}`,
    ...(calls.length ? [`Make ${calls.length > 1 ? "these calls" : "this call"} now:\n\n${calls.join("\n\n")}`] : []),
    ...(busy.length ? [busy.join("\n")] : []),
    `${WAIT}\n  ${tlFor(run, change, "finish")}`,
    `If T3 says ${pending.length > 1 ? "a reviewer" : "the reviewer"} has ended and this text still appears, it gave no verdict. Replace it:\n${[...new Set(replace)].join("\n")}`,
  ].join("\n\n");
}

export const waitForJudge = (run, change) =>
  [
    "A reviewer found something that may block. Do not fix anything yet. An independent judge first decides what is worth fixing.",
    change.judge.startedAt
      ? `The judge began ${age(change.judge.startedAt)}.`
      : `Make this call now:\n\n${launchJudge(run, change)}`,
    `${WAIT}\n  ${tlFor(run, change, "finish")}`,
    `If T3 says the judge has ended and this text still appears, it gave no ruling. Replace it:\n  ${tlFor(run, change, "finish")} --new-reviewer`,
  ].join("\n\n");

// Reviewer

function submission(command, form) {
  if (process.platform !== "win32") return `${command} <<'JSON'\n${form}\nJSON`;
  const file = join(tmpdir(), `teamlead-${randomUUID()}.json`);
  return `Fill in this form and save it as UTF-8 JSON in ${file}. Remove it after submission.
${form}
Run this command:
  ${command} ${argument(file)}`;
}

const VERDICT = `{
  "verdict": "approve or block",
  "summary": "one or two sentences",
  "tried": ["one entry per line of DONE WHEN: what you ran and what happened", "another path you chose and what happened"],
  "findings": [
    {
      "title": "short name of the defect",
      "where": "path:line",
      "impact": "who reaches this, how, and what it costs them",
      "steps": "exact steps or commands",
      "expected": "...",
      "observed": "...",
      "rule": "the general rule this breaks, stated once for every case it covers"
    }
  ],
  "notes": ["worth knowing, does not block"],
  "unchecked": ["what you could not verify"]
}`;

const submit = (run, change, reviewer) => `SUBMIT ONCE
  ${submission(tlFor(run, change, "verdict", risk(reviewer)), VERDICT)}
An approval has an empty findings list. Afterwards reply with the single line that command gives you.`;

const RISK_FOCUS = `YOUR FOCUS
Another reviewer covers general correctness. You cover what makes this change risky. Check the ones that apply:
- Access: is every entry point authorized, including the ones this change did not touch but now affects?
- Money and entitlements: duplicates, replays, retries, refunds, rounding, events that arrive late or out of order.
- Stored data: does existing data survive? What happens when it stops halfway, runs twice, or is rolled back?
- Secrets and personal data: in logs, errors, URLs, responses or commits.
- Concurrency: two requests at once, and a crash between two writes.
`;

const HOW_TO_REVIEW = `HOW TO REVIEW
Nobody reads this whole change again after you. Later rounds look only at the fixes, so what you miss is shipped. Do not stop at the first defects you find.

1. Before you read the code, list from the request alone the situations in which this has to work and the ways it could go wrong. Check all of them.
2. Use it the way a user would, through its real entry points and with realistic values. Go through every "done when" line.
3. Follow every caller and every reader of what changed, also in files the diff does not touch. Do they all agree with the new behavior?
4. Try what really happens here: empty, duplicate, failed, retried, interrupted, concurrent, stopped and continued. Can each one finish?
5. Compare with the base where behavior could have shifted, including files and data that the previous version wrote.
6. Would the new tests fail without the change? Do they use values the real system produces?
7. Go through the diff once more, hunk by hunk, and ask what input or state breaks it. Where you found a defect, look for the same mistake in its siblings.
`;

const BLOCKS = `WHAT BLOCKS
Block only for a defect you reproduced on this commit, that ordinary use or a realistic failure reaches, and that matters: wrong results, lost or damaged data, something that used to work, a security hole, or a "done when" line that is not met.`;

const MAY_EDIT =
  "You may edit, add probes and break things in this checkout. It is put back to this commit when you submit. Do not commit or push.";

/** What a version had to achieve. Direction that its worker has not seen yet is for the next one. */
const asked = (change) => `${change.do}

DONE WHEN
${list(change.accept)}
${section("DIRECTION THE LEAD GAVE LATER", list(change.directions.slice(0, change.told).map((entry) => entry.text)))}`;

const checks = ({ checked }) =>
  checked
    ? `The project checks passed on exactly this commit: ${checked.command}\nTheir log: ${checked.log}\nDo not run the whole suite again. Run what proves or disproves a specific doubt.`
    : "This project has no automatic checks, so try the change by hand.";

/** Without this a reviewer that still sees a dismissed finding reports it again, and it is judged again. */
const decided = (change) =>
  section(
    "ALREADY DECIDED, do not report these again",
    list(
      change.findings
        .filter((finding) => ["deferred", "dismissed", "waived"].includes(finding.status))
        .map(({ id, title, where, status, reason }) => `${id}  ${title} (${where}): ${status}. ${reason}`),
    ),
  );

export function reviewBrief(run, change, reviewer, { dir }, findings) {
  const details = (items) => items.map(findingText).join("\n\n");
  const older = findings.filter((finding) => finding.commit !== change.head);
  const same = findings.filter((finding) => finding.commit === change.head);
  return `You independently review one change in the TeamLead run "${run.goal}". You did not write it. Judge the code, not its author's account of it.

CHANGE  ${change.title}

${asked(change)}${section("PROJECT RULES", `The change has to follow ${projectRules(change)}. A broken rule is a note, or a finding when it does harm.`)}
WHAT TO REVIEW
  ${dir}   commit ${change.head}
  git diff ${change.reviewBase} ${change.head}   (${change.size})
${checks(change)}
${MAY_EDIT}
${section(
  "STILL OPEN FROM AN EARLIER REVIEW",
  older.length &&
    `${details(older)}\nRun their steps again. To keep one open, list it with its "id" and say in "observed" what still happens. One you leave out counts as fixed.`,
)}${section(
    "ALREADY REPORTED ON THIS COMMIT",
    same.length && `${details(same)}\nThese stay open whatever you answer, so leave them out.`,
  )}${decided(change)}
${reviewer.slot === "risk" ? RISK_FOCUS : HOW_TO_REVIEW}
${BLOCKS} Name who reaches it. State the broken rule once for its whole class instead of one finding per example.
Everything else is a note: style, unlikely combinations, code nothing calls, ideas. Notes do not block. If nothing blocks, approve.

${submit(run, change, reviewer)}`;
}

const newCommits = ({ head, foreign = [] }, from) => `${short(from)}..${short(head)}
  git log -p --remerge-diff ${[`${from}..${head}`, ...foreign.map((commit) => "^" + commit)].join(" ")}
This shows the new commits, and for merges only how conflicts were resolved. Commits of others that came in with a merge are left out.`;

export const recheckBrief = (run, change, reviewer, { dir, from }, findings) =>
  `The change "${change.title}" comes back to you. Check only what is new.

WHAT WAS ASKED
${asked(change)}
WHAT IS NEW
  ${dir}   ${from === change.head ? `${short(from)}, no new commit` : newCommits(change, from)}${change.task ? `\nWhy it comes back: ${change.task}` : ""}
${checks(change)}
${MAY_EDIT}
${section("FINDINGS TO CONFIRM", findings.map(findingText).join("\n\n"))}${decided(change)}
CHECK
1. For each finding, run its steps again and some other cases of the same rule. Is it closed for the whole class?
2. What worked before this fix that no longer does? Run the neighboring cases against ${short(from)} where you are unsure.
3. Does it do what the lead asked for since the last review?

${BLOCKS} That also goes for what a fix left of a finding. If only rarer cases than the reported one remain, the finding is closed and they are a note.
Everything else you notice is a note. Findings list only what still blocks. Use "id" for one from the list above and say in "observed" what still happens. Leave "id" out for a new one, and fill in every field.

${submit(run, change, reviewer)}`;

// Judge

export const judgeBrief = (run, change, findings) =>
  `A reviewer blocked the change "${change.title}". You decide which findings are worth fixing before it ships. You work independently of its author and its reviewer.

WHAT WAS ASKED
${asked(change)}
THE CHANGE
  ${change.dir}   commit ${change.head}
  git diff ${change.reviewBase} ${change.head}   (${change.size})
${MAY_EDIT}

FINDINGS

${findings.map(findingText).join("\n\n")}

FOR EACH FINDING
Run its steps on this commit. Look at who reaches it and what it costs them, then decide.
- fix: it happens, and ordinary use or a realistic failure reaches it, and it matters for this change.
- defer: real, but rare, minor, or older than this change. The owner sees it as follow-up work.
- dismiss: it does not happen, or it is not a defect.
When two findings have one cause, rule fix on one and dismiss the other, naming the first. For fix, state the outcome the fix must reach. Leave the design to the worker.
A finding that is "still open after the last fix" was confirmed before and has been worked on. Judge only what is left of it: is that worth another round of fixing and review?

SUBMIT ONCE
  ${submission(tlFor(run, change, "ruling"), '{ "rulings": [ { "id": "F1", "decision": "fix, defer or dismiss", "reason": "what you ran and saw", "outcome": "required for fix" } ] }')}
Afterwards reply with the single line that command gives you.`;

// Lead

/** What to do about a base branch whose checks fail without any change from this run. */
export const repairBase = ({ repo, check }, { log }, end) => `The command is: ${check}

${end}

Full log: ${log}
Correct the command (${tlConfig(repo, 'check "..."')}) or the preparation (${tlConfig(repo, 'setup "..."')}), repair this machine, or plan a change that repairs the branch. Then run ${tl("go")} to check again.`;

/** What is the lead's to do on a pull request that TeamLead does not merge, and what is not. */
export const pullRules = ({ base }) =>
  `What the project's rules ask for on a pull request, such as another review or a label, is yours to do. Its commits are not. Send what a review finds to the change's worker: ${tl('retry ID "what it found"')}. When that is done, go adds the fix to this pull request. It also merges ${base} into it when GitHub requires that.`;

// First use

export const THIS_MACHINE = "THIS MACHINE";

export const MACHINE_FORM = `{
  "providers": [
    {
      "providerInstanceId": "codex",
      "displayName": "Codex",
      "canRunChildTask": true,
      "canRunCrossProviderChildTask": true,
      "constraints": [],
      "models": [{ "id": "gpt-6.3-astra", "options": [{ "id": "reasoningEffort", "values": ["medium", "high"], "default": "medium" }] }]
    }
  ],
  "servers": { "teamlead": { "enabled": true, "command": "...", "args": ["..."] } },
  "links": [{ "environmentId": "...", "label": "...", "status": "reachable", "access": "full-access", "lastError": null, "servers": {}, "providers": [] }]
}`;

export const discover = () => `NEXT
Call orchestrator_capabilities, t3_mcp_servers_read and t3_environment_links. For each linked machine that is reachable, call the first two again with its environmentId. Do not wait for one that is not.
Send what they return in this form. "providers", "servers" and "links" are the fields with these names in the results, and a linked machine gets its own "providers" and "servers". List every provider, also those that cannot run agents, and keep the order. You can leave out fields that are not shown, and models that nobody would choose. Write "..." for every value of env and headers, because these can be secrets.
${submission(tl("setup"), MACHINE_FORM)}`;

export const recommendation = (lists) => `RECOMMENDED for every project on this machine, not saved yet
${lists.map(([role, list]) => `  ${tl(`config --global ${role} "${list}"`)}`).join("\n")}
The first builder is the default and the plan can name another one. Reviewers and judges are taken from other makers than the builder where the lists allow it.`;

export function afterSetup({ lists, links, inProject }) {
  const names = links.map((link) => link.label ?? link.environmentId).join(", ");
  return `NEXT
Show the owner each line with MISSING or UNKNOWN that matters for their request, with its remedy${lists.length ? ", and the recommended agents. Change the lists first where you know more about these models or about what the owner wants" : ""}. Ask about this together with your questions about the request.
Run only what they agree to. Install, register and sign in to nothing without their OK, and never copy a credential.${
    names
      ? `\nThe owner can have the saved lists copied to a linked machine (${names}). That is optional. After they name the machine, send this JSON again with: ${tl('sync "MACHINE" "their words"')}`
      : ""
  }
Then ${inProject ? `continue with: ${tl("status")}` : `run ${tl("status")} in the project.`}`;
}

export const syncCall = ({ link, lists, words, agent, id }) => {
  const rows = Object.entries(lists).map(([role, list]) => `git config --global teamlead.${role} "${list}"`);
  const message = `The owner of this machine agreed to save these TeamLead agent lists on it. They said: "${words}"

${rows.join("\n")}

Before each command run git config --get with the same name. If that prints a value, skip the command, because what was chosen on this machine stays. Change nothing else, install nothing and sign in to nothing. Then reply with what was saved and what stayed.`;
  const launch = call("t3_thread_launch", {
    environmentId: link.environmentId,
    scratch: true,
    title: "Save TeamLead's agent lists",
    clientRequestId: `teamlead-sync-${id.slice(0, 16)}`,
    ...(agent ? { modelSelection: { instanceId: agent.provider, model: agent.model, options: agent.options } } : {}),
    notifyOnCompletion: true,
    message,
  });
  return `Make this call now:\n\n${launch}\n\nIt saves only these lists. T3 wakes you when it ends. Tell the owner what it reports.`;
};

export const newMachine = (roles) =>
  `FIRST USE ON THIS MACHINE. ${roles.length ? `No agents are chosen yet for: ${roles.join(", ")}.` : "The agents are chosen, and nobody has checked yet whether the rest is complete."} Before you plan, run ${tl("setup")}. It checks what TeamLead needs here${roles.length ? " and recommends agents" : ""}.`;

const some = (items, limit = 12) =>
  items.slice(0, limit).join(", ") + (items.length > limit ? ` and ${items.length - limit} more` : "");

/** For the lead, before the first plan in a project. */
export const newProject = ({ github, base }, { read, ci, review, open }) =>
  [
    "FIRST USE IN THIS PROJECT. Learn how it works before you plan. The first plan shows the owner what was found.",
    `Read: ${some(read) || "no instructions or docs were found, so look at how the code is laid out"}.`,
    `CI: ${some(ci) || "none found"}.${ci.length ? " Compare its commands with the setup and checks below." : ""}`,
    `Review rules: ${some(review) || "no file about them was found"}.${github ? ` Branch rules on GitHub are not read here. To see them: gh api ${argument(`repos/${github}/rules/branches/${encodeURIComponent(base)}`)}` : ""}`,
    ...open.map(([question, command]) => `For the owner to decide: ${question} Set it with: ${command}`),
    "When these sources disagree with what TeamLead detected, or leave something open, ask the owner. Save what they decide with config, and do not guess.",
  ].join("\n");

export const notesPlace = (status) =>
  ({
    shared: "This project keeps .teamlead/memory in Git. TeamLead reads the notes there and writes none.",
    private: "Notes for later runs stay on this machine in .teamlead/memory, which Git ignores here.",
    visible: "No page for notes was made, because Git does not ignore .teamlead/memory here.",
  })[status];

/** For the owner, below the first plan in a project. */
export const firstPlan = (surveys) =>
  [
    "**First TeamLead plan in this project**",
    "",
    ...surveys.flatMap(({ name, notes, ci, review, open }) => [
      `- ${name}CI: ${some(ci) || "none found"}. Review rules in the project: ${some(review) || "none found"}.`,
      ...(notes ? [`- ${notes}`] : []),
      ...open.map(([question]) => `- ${name}Open question: ${question}`),
    ]),
  ].join("\n");

/** What the lead does about the questions in the first plan. */
export const openQuestions = (surveys) => {
  const open = surveys.flatMap((survey) => survey.open);
  if (!open.length) return [];
  return [
    `Get an answer to each open question before you approve. Save each answer with its setting, also one that confirms what the plan says, so it is not asked again. When an answer changes the plan, send the plan again:\n${list(open.map(([question, command]) => `${question} ${command}`))}`,
  ];
};

export const HELD =
  "This project approves plans automatically. That does not answer the open questions, so this plan waits. Once the answers are saved, send the plan again, and it is approved.";

export const NO_NOTES =
  "Write no project notes, because Git would offer them for a commit in this project. Tell the owner what the next lead should know.";

export const NOTES = `# Project notes

What the next TeamLead lead has to know and cannot find in Git: decisions, preferences and traps. No secrets.
`;

const PLAN_FORM = `{
  "goal": "one sentence the owner will recognize",
  "changes": [
    {
      "id": "short-name",
      "title": "what will be different, in plain words",
      "do": "Everything the worker needs: why, what, where in the code, constraints, traps. The worker sees only this.",
      "accept": ["an observable result", "another"],
      "files": ["src/area"],
      "after": []
    }
  ]
}`;

const PLAN_HELP = `Optional per change: "build": "provider model effort", the builder that suits this work best (otherwise the first one), or "lead" when you build a small one yourself, "risk": "high" or "normal" (otherwise judged from the text and the files), "repo": "${process.platform === "win32" ? "C:/Projects/App" : "/path"}" for another repository. Optional for the run: "land": "ask", "pr", "push" or "local".`;

export const planExample = () => `${submission(tl("plan"), PLAN_FORM)}\n${PLAN_HELP}`;

const cell = (text) => text.replaceAll("|", "/").replaceAll("\n", " ");
const or = (names) => [...names].join(" or ");

export function planTable(run, settingsOf) {
  const rows = run.changes.map((change) => {
    const builder = change.build === "lead" ? "the lead" : agentName(change.builder);
    const reviewers = change.reviewers
      .map((reviewer) => agentName(reviewer.agent) + (reviewer.same ? " (same maker as the builder)" : ""))
      .join(" + ");
    return `| ${change.id} | ${cell(change.title)} | ${cell(change.accept.join("; "))} | ${builder} | ${reviewers || "on the pull request"} | ${change.after.length ? "after " + change.after.join(", ") : "now"} |`;
  });
  const risky = run.changes.filter((change) => change.risk === "high").map((change) => change.id);
  const seconds = new Set(); // Who reviews a change as well when its files turn out to be risky.
  const judges = new Set();
  for (const change of run.changes.filter((entry) => entry.reviewers.length)) {
    const settings = settingsOf(change.repo);
    const agents = change.reviewers.map((reviewer) => reviewer.agent);
    // The settings can have changed since the plan was made, so there can be nobody.
    const second = change.risk !== "high" && nextReviewer(change, settings);
    if (second) seconds.add(agentName(second));
    for (const agent of second ? [...agents, second] : agents) {
      const judge = judgeOf(change, settings, [{ agent }]);
      if (judge) judges.add(agentName(judge));
    }
  }
  const repos = [...new Set(run.changes.map((change) => change.repo))];
  const places = repos.map((repo) => {
    const { check, setup, base, land, remote, to } = settingsOf(repo);
    const where = repos.length > 1 ? `${repo}: ` : "";
    const how = {
      pr: `opens a pull request into ${remote}/${base} (${to}) and merges it once everything passes`,
      ask: `opens a pull request into ${remote}/${base} (${to}) and waits for your OK to merge`,
      push: `pushes to ${remote}/${base} (${to}) once everything passes`,
      local: `merges into the local branch ${base}. Nothing is pushed`,
    }[land];
    const prepare = setup ? `Setup of a fresh checkout: \`${setup}\`. ` : "";
    return `${where}${prepare}Checks: ${check ? `\`${check}\`` : "none configured"}. Landing ${how}.`;
  });
  return [
    `**${run.goal}**${unapproved(run).length ? ` (plan ${planCode(run)})` : ""}`,
    "",
    "| Change | What | Done when | Built by | Reviewers if needed | Starts |",
    "|---|---|---|---|---|---|",
    ...rows,
    "",
    ...(risky.length ? [`Higher risk, so a second reviewer also checks: ${risky.join(", ")}.`] : []),
    ...(seconds.size
      ? [`A change whose files turn out to guard access, money or stored data is also reviewed by ${or(seconds)}.`]
      : []),
    ...(judges.size ? [`Blocking findings are judged by ${or(judges)} before anyone fixes them.`] : []),
    "TeamLead skips full checks and its own review for ordinary documentation alone. High-risk changes always follow the usual process.",
    ...places,
  ].join("\n");
}

// A reviewer assigned in the plan might never have seen this version.
export const reviewedBy = (change) => change.reviewers.filter((entry) => entry.verdict && entry.head === change.head);

/** Text for the pull request. Public, so it names changes and models and nothing else. */
export function pullRequestText(run, changes, settings, sha, skipChecks) {
  const title = (changes.length === 1 ? changes[0].title : run.goal).replace(/\s+/g, " ");
  const lines = changes.map((change) => {
    const fixed = change.findings.filter((finding) => finding.status === "fixed").length;
    const reviewers = reviewedBy(change);
    return `- **${change.title}.** Built by ${change.builder.model}${reviewers.length ? `, reviewed by ${reviewers.map((reviewer) => reviewer.agent.model).join(" and ")}` : ""}.${fixed ? ` ${fixed} review finding${fixed === 1 ? " was" : "s were"} fixed.` : ""}`;
  });
  return {
    title: title.length > 120 ? title.slice(0, 117) + "..." : title,
    body:
      [
        ...lines,
        "",
        skipChecks
          ? "Documentation only. TeamLead skipped the full project checks."
          : settings.check
            ? `\`${settings.check}\` passed on ${sha}.`
            : "This project has no automatic checks configured.",
      ].join("\n") + "\n",
  };
}

export const mergeMessage = (run, change) =>
  `${change.title}\n\nTeamLead-Change: ${ref(run, change)}\nBuilt-By: ${change.builder.model}\n${reviewedBy(change)
    .map((reviewer) => `Reviewed-By: ${reviewer.agent.model}\n`)
    .join("")}`;

export const diffSize = (dir, base, head) =>
  tryGit(dir, "diff", "--shortstat", base, head).out.trim() || "no difference";
