// Everything agents are told. Each brief is printed by the command that starts that role, so nobody has to
// paste instructions between agents.
import { fileURLToPath } from "node:url";
import { agentName, delegateTarget } from "./config.mjs";
import { short, tryGit } from "./git.mjs";

const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;
const cli = "node " + quote(fileURLToPath(new URL("tl.mjs", import.meta.url)));
export const skill = fileURLToPath(new URL("SKILL.md", import.meta.url));

/** A TeamLead command as the reader should type it. */
export const tl = (rest) => `${cli} ${rest}`;
const ref = (run, change) => `${run.id}/${change.id}`;
/** The same for one change. A change in another repository has to name the project that holds the run. */
export const tlFor = (run, change, command, rest = "") =>
  tl(`${change.repo === run.root ? "" : `-C ${quote(run.root)} `}${command} ${ref(run, change)}${rest}`);

/** Whether T3 can deliver a message to this agent. See thread() in worker.mjs. */
export const reachable = (thread) => Boolean(thread) && !thread.startsWith("cursor:");

/** A T3 tool call, ready to send. */
export const call = (tool, input) => `${tool} ${JSON.stringify(input)}`;
const list = (items, mark = "- ") => items.map((item) => mark + item).join("\n");
const section = (title, body) => (body ? `\n${title}\n${body}\n` : "");

// Launches. The task text is short because the child's first command prints its whole brief.

export const launchWorker = (run, change) =>
  call("delegate_task", {
    title: `Build: ${change.title}`,
    role: "implementation",
    isolation: "worktree",
    target: delegateTarget(change.builder),
    clientRequestId: `${ref(run, change)}/build-${change.attempt}`,
    task: `You build one change for a TeamLead run: ${change.title}. First run ${tlFor(run, change, "start")} and follow what it prints until it says the change is done. That includes launching a reviewer, and sometimes a judge, with delegate_task when it gives you the call. Launching those is part of this task. Launch no other agents.`,
  });

export const launchReviewer = (run, change, reviewer) =>
  call("delegate_task", {
    title: `Review: ${change.title}${reviewer.slot === "risk" ? " (risk)" : ""}`,
    role: "review",
    // A second reviewer works at the same time, so it needs its own checkout.
    ...(reviewer.slot === "risk" ? { isolation: "worktree" } : {}),
    target: delegateTarget(reviewer.agent),
    clientRequestId: `${ref(run, change)}/${reviewer.slot}-${change.attempt}-${reviewer.tries}`,
    task: `You independently review one change that another agent built: ${change.title}. First run ${tlFor(run, change, "review", reviewer.slot === "risk" ? " risk" : "")} and follow what it prints. Do the review yourself. Launch no agents.`,
  });

export const launchJudge = (run, change) =>
  call("delegate_task", {
    title: `Judge findings: ${change.title}`,
    role: "review",
    target: delegateTarget(change.judge.agent),
    clientRequestId: `${ref(run, change)}/judge-${change.attempt}-${change.round}-${change.judge.tries}`,
    task: `You decide which review findings on one change are worth fixing: ${change.title}. First run ${tlFor(run, change, "judge")} and follow what it prints. Do it yourself. Launch no agents.`,
  });

export const messageReviewer = (run, change, reviewer) =>
  call("t3_thread_send", {
    threadId: reviewer.thread,
    clientRequestId: `${ref(run, change)}/recheck-${change.attempt}-${change.submitted}`,
    message: `There is a new version of the change you reviewed. Run ${tlFor(run, change, "review", reviewer.slot === "risk" ? " risk" : "")} again. It shows only what to check now.`,
  });

export const messageWorker = (run, change) =>
  call("t3_thread_send", {
    threadId: change.thread,
    clientRequestId: `${ref(run, change)}/message-${change.message.number}`,
    message: `${change.message.text} Run ${tlFor(run, change, "start")} and continue from there.`,
  });

export const cancelWorker = (change) =>
  reachable(change.thread)
    ? call("task_cancel", { taskId: change.thread.replace(/^thread:/, "node:") })
    : `task_cancel for the task titled "Build: ${change.title}"`;

// Worker

export function workerBrief(run, change, settings, rules) {
  const { dir, branch, base } = change;
  return `You build one change in the TeamLead run "${run.goal}".

CHANGE  ${change.title}  (${ref(run, change)})

${change.do}

DONE WHEN
${list(change.accept)}
${section("WHERE TO LOOK", change.files.length ? change.files.join(", ") : "")}${section("DIRECTION FROM THE LEAD (newest last)", list(change.directions.map((entry) => entry.text)))}
WHERE YOU WORK
  ${dir}
  Branch ${branch}, started from ${short(base)}. Work only in this folder. The owner's own checkout is ${change.repo}; do not change it.${change.resume ? `\n  An earlier attempt left commits here: git log ${short(base)}..HEAD. Keep what is useful. "git reset --hard ${short(base)}" starts over.` : ""}
${section("PROJECT RULES", rules ? `Read ${rules} as well as the repository's own agent instructions.` : "")}
HOW TO BUILD IT
- Read the code you will change and everything that calls it before editing. Reuse what is there.
- Solve the whole problem with the smallest clear change. Add no extra features, settings or rewrites.
- For a bug, reproduce it the way a user meets it, then write a test that fails without the fix.
- Test behavior through real entry points and with values the real system produces.
- While you work, run only the tests near your change. The full checks run once, in the last step.
- Commit on this branch. Do not push, open a pull request or touch other branches.
- Before the last step read "git diff ${short(base)}" as a strict reviewer would: every caller and reader of what you changed, sibling places that need the same rule, failure and retry paths, data written by the previous version, leftovers.

WHEN IT IS COMPLETE AND COMMITTED
  ${tlFor(run, change, "finish")}
It runs ${settings.check ? `the project checks (${settings.check})` : "no checks, because this project has none configured"} and then tells you what to do next, including how to launch the reviewer. After a launch, end your turn. T3 wakes you with the result. Run the same command after every wake until it says the change is done.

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

export const fixBrief = (run, change, findings) => `${change.task ? `FIX  ${change.task}\n\n` : ""}${
  findings.length
    ? `FIX THESE FINDINGS

${findings.map(findingText).join("\n\n")}

- Reproduce each one first. If you cannot, change nothing for it and use "ask".
- Fix the broken rule everywhere it applies, not only the reported example.
- Add a regression test for each that fails without the fix.
- Check that what worked before still works.
${change.notes.length ? `\nThe reviewer also noted the following. Handle what is clearly right and cheap, skip the rest.\n${list(change.notes)}\n` : ""}`
    : ""
}
Commit, then run
  ${tlFor(run, change, "finish")}`;

// Reviewer

const VERDICT = `{
  "verdict": "approve or block",
  "summary": "one or two sentences",
  "tried": ["what you ran on the main path and what happened", "an adjacent or failing path you chose and what happened"],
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

const submit = (run, change, slot, form) => `SUBMIT ONCE
  ${tlFor(run, change, "verdict", slot === "risk" ? " risk" : "")} <<'JSON'
${form}
JSON
An approval has an empty findings list. Afterwards reply with the single line that command gives you.`;

const RISK_FOCUS = `YOUR FOCUS
Another reviewer covers general correctness. You cover what makes this change risky. Check the ones that apply:
- Access: is every entry point authorized, including the ones this change did not touch but now affects?
- Money and entitlements: duplicates, replays, retries, refunds, rounding, events that arrive late or out of order.
- Stored data: does existing data survive? What happens when it stops halfway, runs twice, or is rolled back?
- Secrets and personal data: in logs, errors, URLs, responses or commits.
- Concurrency: two requests at once, and a crash between two writes.
`;

export function reviewBrief(run, change, reviewer, settings, facts, findings) {
  return `You independently review one change in the TeamLead run "${run.goal}". You did not write it. Judge the code, not its author's account of it.

CHANGE  ${change.title}

${change.do}

DONE WHEN
${list(change.accept)}
${section("DIRECTION THE LEAD GAVE LATER", list(change.directions.map((entry) => entry.text)))}
WHAT TO REVIEW
  ${facts.dir}   commit ${change.head}
  git diff ${facts.base} ${change.head}   (${facts.size})
${settings.check ? `The project checks passed on exactly this commit: ${settings.check}\n  Log: ${change.checkLog}. Do not run the whole suite again. Run what proves or disproves a specific doubt.` : "This project has no automatic checks, so try the change by hand."}
You may edit, add probes and break things in this checkout. It is put back to this commit when you submit. Do not commit or push.
${section("STILL OPEN FROM AN EARLIER REVIEW", findings.length ? `${findings.map(findingText).join("\n\n")}\nRun their steps again. To keep one open, list it with its "id" and say in "observed" what still happens. One you leave out counts as fixed.` : "")}
${
  reviewer.slot === "risk"
    ? RISK_FOCUS
    : `LOOK FOR
1. Does it do what was asked? Use it the way a user would, then go through every "done when" line.
2. Follow every caller and every reader of what changed. Do they all agree with the new behavior?
3. Cases that really happen here: empty, duplicate, failed, retried, interrupted, concurrent. Can each one finish?
4. What worked before. Compare with the base where behavior could have shifted, including files and data written by the previous version.
5. Where the same rule belongs in several places, is it in all of them?
6. Would the new tests fail without the change, and do they use values the real system produces?
`
}
WHAT BLOCKS
Block only for a defect you reproduced on this commit, that ordinary use or a realistic failure reaches, and that matters: wrong results, lost or damaged data, something that used to work, a security hole, or a "done when" line that is not met. Name who reaches it. State the broken rule once for its whole class instead of one finding per example.
Everything else is a note: style, unlikely combinations, code nothing calls, ideas. Notes do not block. If nothing blocks, approve.

${submit(run, change, reviewer.slot, VERDICT)}`;
}

export function recheckBrief(run, change, reviewer, settings, facts, findings) {
  return `The change "${change.title}" has a new version. Check only what is new.

WHAT IS NEW
  ${facts.dir}   ${short(facts.from)}..${short(change.head)}
  git log --first-parent -p --remerge-diff ${facts.from}..${change.head}
This shows the fix commits, and for merges only how conflicts were resolved.${change.task ? `\nReason: ${change.task}` : ""}
${settings.check ? `The project checks passed on exactly this commit (log: ${change.checkLog}). Do not run the whole suite again.` : ""}
You may edit, add probes and break things in this checkout. It is put back to this commit when you submit. Do not commit or push.
${section("FINDINGS TO CONFIRM", findings.map(findingText).join("\n\n"))}
CHECK
1. For each finding, run its steps again and some other cases of the same rule. Is it closed for the whole class?
2. What worked before this fix that no longer does? Run the neighboring cases against ${short(facts.from)} where you are unsure.
Anything else you notice about the original change is a note, unless it is a serious defect that ordinary use reaches.

Findings: list only what is still wrong. Use "id" for one from the list above and say in "observed" what still happens. Leave "id" out for a problem the fix introduced, and fill in every field.

${submit(run, change, reviewer.slot, VERDICT)}`;
}

// Judge

export const judgeBrief = (
  run,
  change,
  settings,
  facts,
  findings,
) => `A reviewer blocked the change "${change.title}". You decide which findings are worth fixing before it ships. You work independently of its author and its reviewer.

WHAT WAS ASKED
${change.do}

DONE WHEN
${list(change.accept)}

THE CHANGE
  ${facts.dir}   commit ${change.head}
  git diff ${facts.base} ${change.head}   (${facts.size})
You may edit and add probes here. It is put back when you submit. Do not commit or push.

FINDINGS

${findings.map(findingText).join("\n\n")}

FOR EACH FINDING
Run its steps on this commit. Look at who reaches it and what it costs them, then decide.
- fix: it happens, and ordinary use or a realistic failure reaches it, and it matters for this change.
- defer: real, but rare, minor, or older than this change. The owner sees it as follow-up work.
- dismiss: it does not happen, or it is not a defect.
When two findings have one cause, rule fix on one and dismiss the other, naming the first. For fix, state the outcome the fix must reach. Leave the design to the worker.

SUBMIT ONCE
  ${tlFor(run, change, "ruling")} <<'JSON'
{ "rulings": [ { "id": "F1", "decision": "fix, defer or dismiss", "reason": "what you ran and saw", "outcome": "required for fix" } ] }
JSON
Afterwards reply with the single line that command gives you.`;

// Lead

export const PLAN_FORM = `{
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

export const PLAN_HELP = `Optional per change: "risk": "high" or "normal" (otherwise judged from the text and the files), "build": "provider model effort" or "lead" when you build a small one yourself, "repo": "/path" for another repository. Optional for the run: "land": "ask", "pr", "push" or "local".`;

const cell = (text) => text.replaceAll("|", "/").replaceAll("\n", " ");

export function planTable(run, settingsOf) {
  const rows = run.changes.map((change) => {
    const builder = change.build === "lead" ? "the lead" : agentName(change.builder);
    const reviewers = change.reviewers
      .map((reviewer) => agentName(reviewer.agent) + (reviewer.same ? " (same maker as the builder)" : ""))
      .join(" + ");
    return `| ${change.id} | ${cell(change.title)} | ${cell(change.accept.join("; "))} | ${builder} | ${reviewers || "on the pull request"} | ${change.after.length ? "after " + change.after.join(", ") : "now"} |`;
  });
  const judges = [
    ...new Set(run.changes.filter((change) => change.judge).map((change) => agentName(change.judge.agent))),
  ];
  const risky = run.changes.filter((change) => change.risk === "high").map((change) => change.id);
  const repos = [...new Set(run.changes.map((change) => change.repo))];
  const places = repos.map((repo) => {
    const { check, base, land, remote } = settingsOf(repo);
    const where = repos.length > 1 ? `${repo}: ` : "";
    const how = {
      pr: `opens a pull request into ${remote}/${base} and merges it once everything passes`,
      ask: `opens a pull request into ${remote}/${base} and waits for your OK to merge`,
      push: `pushes to ${remote}/${base} once everything passes`,
      local: `merges into the local branch ${base}. Nothing is pushed`,
    }[run.land ?? land];
    return `${where}Checks: ${check ? "`" + check + "`" : "none configured"}. Landing ${how}.`;
  });
  return [
    `**${run.goal}**`,
    "",
    "| Change | What | Done when | Built by | Reviewed by | Starts |",
    "|---|---|---|---|---|---|",
    ...rows,
    "",
    ...(judges.length ? [`Blocking findings are judged by ${judges.join(" or ")} before anyone fixes them.`] : []),
    ...(risky.length ? [`Higher risk, so a second reviewer also checks: ${risky.join(", ")}.`] : []),
    ...places,
  ].join("\n");
}

/** Text for the pull request. Public, so it names changes and models and nothing else. */
export function pullRequestText(run, changes, settings, sha) {
  const title = changes.length === 1 ? changes[0].title : run.goal;
  const lines = changes.map((change) => {
    const fixed = change.findings.filter((finding) => finding.status === "fixed").length;
    return `- **${change.title}.** Built by ${change.builder.model}${change.reviewers.length ? `, reviewed by ${change.reviewers.map((reviewer) => reviewer.agent.model).join(" and ")}` : ""}.${fixed ? ` ${fixed} review finding${fixed === 1 ? " was" : "s were"} fixed.` : ""}`;
  });
  return {
    title: title.length > 120 ? title.slice(0, 117) + "..." : title,
    body:
      [
        ...lines,
        "",
        settings.check ? `\`${settings.check}\` passed on ${sha}.` : "This project has no automatic checks configured.",
      ].join("\n") + "\n",
  };
}

export const mergeMessage = (run, change) =>
  `${change.title}\n\nTeamLead-Change: ${ref(run, change)}\nBuilt-By: ${change.builder.model}\n${change.reviewers.map((reviewer) => `Reviewed-By: ${reviewer.agent.model}\n`).join("")}`;

export const diffSize = (dir, base, head) =>
  tryGit(dir, "diff", "--shortstat", base, head).out.trim() || "no difference";
