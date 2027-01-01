// The steps of one change, run by its worker, its reviewers and its judge. Each command says what comes next.
import fs from "node:fs";
import { join } from "node:path";
import { family, settings } from "./config.mjs";
import { contains, dirty, fetchBase, git, head, merge, resetTo, short, tryGit } from "./git.mjs";
import { checkTree, duration, prepare, tail } from "./jobs.mjs";
import { addReviewer, nextAgent, riskyPaths } from "./plan.mjs";
import { CACHE, fail, loadRun, mainCheckout, now, openRuns, update } from "./store.mjs";
import { INACTIVE, openFindings } from "./status.mjs";
import * as text from "./text.mjs";

const MAX_ROUNDS = 2; // Then the lead looks at the approach. `retry` continues the change.

/** This agent's T3 thread. Cursor's shell does not carry it, so its own conversation id stands in. */
export const thread = () => {
  const { T3CODE_THREAD_ID, CURSOR_CONVERSATION_ID } = process.env;
  if (T3CODE_THREAD_ID) return T3CODE_THREAD_ID;
  return CURSOR_CONVERSATION_ID
    ? `cursor:${CURSOR_CONVERSATION_ID}`
    : fail("T3CODE_THREAD_ID is not set. Run this from an agent's own shell in T3 Code.");
};

/** Which provider runs this session, when its shell tells. */
function host() {
  const { CLAUDECODE, CODEX_THREAD_ID, ANTIGRAVITY_AGENT } = process.env;
  return ANTIGRAVITY_AGENT ? "google" : CODEX_THREAD_ID ? "openai" : CLAUDECODE ? "anthropic" : null;
}

export function to(change, state, event = state) {
  change.state = state;
  change.log.push([now(), event]);
}

/** Finds a change from RUN/CHANGE, or from the thread that already works on it. */
export function find(ref) {
  const root = mainCheckout(process.cwd()) ?? fail("This is not a Git repository.");
  if (ref) {
    const [id, name] = ref.split("/");
    const run = loadRun(root, id);
    const change = run.changes.find((entry) => entry.id === name) ?? fail(`Run ${id} has no change "${name}".`);
    return { root, run, change };
  }
  const me = thread();
  const mine = openRuns(root).flatMap((run) =>
    run.changes
      .filter((change) => change.thread === me && !INACTIVE.includes(change.state))
      .map((change) => ({ root, run, change })),
  );
  return mine.length === 1 ? mine[0] : fail("Say which change, as RUN/CHANGE.");
}

function working(run) {
  if (run.phase === "stopped") fail("The owner stopped this run. Leave your work as it is and end your turn now.");
  if (run.phase !== "active")
    fail(`This run is ${run.label.toLowerCase()}. There is nothing to do here. End your turn.`);
}

/** Loads the change again under the lock, so a decision never rests on old state. */
const edit = ({ root, run, change }, fn) =>
  update(root, run.id, (fresh) => {
    working(fresh);
    return fn(
      fresh.changes.find((entry) => entry.id === change.id),
      fresh,
    );
  });

const mine = (change) => {
  if (change.thread !== thread())
    fail(`Another worker has ${change.id}. Stop here, change nothing and reply "duplicate".`);
};

// Worker

export async function start(ref) {
  let found = find(ref);
  working(found.run);
  const me = thread();
  await edit(found, (change) => {
    if (!change.thread && change.state === "launched") {
      Object.assign(change, { thread: me, host: host() });
      to(change, "building", "started");
    }
    mine(change);
    change.seenAt = now();
  });
  found = find(ref);
  const config = settings(found.change.repo, found.run.land);
  if (!found.change.dir) {
    const place = checkout(found.run, found.change);
    await edit(found, (change) => Object.assign(change, place));
    found = find(ref);
  }
  const { run, change } = found;
  if (["building", "fix"].includes(change.state)) {
    const job = await prepare(change.dir, config, change.repo);
    if (job?.status === "running")
      return `Preparing the checkout: ${job.command}\nStill running. Run the same command again.`;
    if (job?.status === "failed")
      return fail(
        `Preparing the checkout failed (${job.command}). Log: ${job.log}\n\n${tail(job.log)}\n\nFix it if the cause is in the repository, then run this again. Otherwise: ${text.tlFor(run, change, "ask", ' "what is missing"')}`,
      );
  }
  const rules = join(change.repo, ".teamlead/rules.md");
  const brief = text.workerBrief(run, change, config, fs.existsSync(rules) ? rules : null);
  return change.state === "building" ? brief : `${brief}\n\nWHERE IT STANDS\n${await next(found, config)}`;
}

/** Uses the checkout T3 made for this worker, or makes one when the worker sits in someone else's. */
function checkout(run, change) {
  const { repo } = change;
  const here = tryGit(process.cwd(), "rev-parse", "--show-toplevel").out;
  const own = here && here !== repo && here !== run.leadDir && mainCheckout(here) === repo;
  const suffix = change.attempt > 1 ? `-${change.attempt}` : "";
  const branch = `teamlead/${run.id}-${change.id}${suffix}`;
  const dir = own ? here : join(CACHE, "work", `${run.id}-${change.id}${suffix}`);
  const exists = tryGit(repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).code === 0;
  const from = change.resume ?? change.base;
  if (!own && !fs.existsSync(dir))
    git(repo, "worktree", "add", "--quiet", ...(exists ? [dir, branch] : ["-b", branch, dir, from]));
  else if (git(dir, "branch", "--show-current") !== branch) {
    const edits = dirty(dir);
    if (edits.length) fail(`This checkout already has uncommitted files, so it cannot be used:\n${edits.join("\n")}`);
    git(dir, "switch", "--quiet", ...(exists ? [branch] : ["-c", branch, from]));
  }
  return { dir, branch };
}

export async function finish(ref, { newReviewer } = {}) {
  const found = find(ref);
  const { run, change } = found;
  working(run);
  mine(change);
  await edit(found, (fresh) => void (fresh.seenAt = now()));
  const config = settings(change.repo, run.land);
  if (newReviewer) return replaceReviewer(found, config);
  const moved = change.dir && head(change.dir) !== change.head;
  const reviewing = change.reviewers.some((reviewer) => reviewer.pending && reviewer.thread);
  if (
    change.state === "building" ||
    change.state === "fix" ||
    (moved && (change.state === "passed" || (change.state === "review" && !reviewing)))
  )
    return submit(found, config);
  return next(found, config);
}

/** The commit a reviewer compares with: where the change started, plus any newer base the worker merged in. */
function reviewBase(change, config) {
  const { dir, base } = change;
  const upstream = tryGit(
    dir,
    "merge-base",
    "HEAD",
    config.remote ? `refs/remotes/${config.remote}/${config.base}` : `refs/heads/${config.base}`,
  ).out;
  return upstream ? (merge(dir, base, upstream, "TeamLead review base").commit ?? base) : base;
}

async function submit(found, config) {
  const { run, change } = found;
  const { dir } = change;
  const edits = dirty(dir);
  if (edits.length) fail(`Commit or remove these files first, then run this again:\n${edits.join("\n")}`);
  if (git(dir, "branch", "--show-current") !== change.branch)
    fail(`The checkout is not on ${change.branch}. Put your commits on that branch, then run this again.`);
  const commit = head(dir);
  if (change.state === "fix" && commit === change.head) return text.fixBrief(run, change, openFindings(change));
  const base = reviewBase(change, config);
  const files = git(dir, "diff", "--name-only", base, commit).split("\n").filter(Boolean);
  if (!files.length)
    fail(
      `This branch has no changes yet. If nothing needs to change, run ${text.tlFor(run, change, "ask", ' "why no change is needed"')}`,
    );
  let log = null;
  if (config.check) {
    const ready = await prepare(dir, config, change.repo);
    if (ready?.status === "running") return "The checkout is still being prepared. Run the same command again.";
    if (ready?.status === "failed")
      fail(`Preparing the checkout failed (${ready.command}). Log: ${ready.log}\n\n${tail(ready.log)}`);
    const job = await checkTree(dir, commit, config, change.repo);
    if (job.status === "running")
      return `The checks are still running${job.usual ? ` (usually about ${duration(job.usual)})` : ""}. Run the same command again.`;
    if (job.status === "failed")
      fail(
        `The checks failed (exit ${job.exit ?? "none, the process was stopped"}): ${config.check}\nFull log: ${job.log}\n\n${tail(job.log)}\n\nFix this, commit and run the same command again. Running it again without a change repeats the checks.`,
      );
    const left = dirty(dir);
    if (left.length)
      fail(
        `The checks changed or created these files:\n${left.join("\n")}\nCommit them if they belong to the change, or ignore or remove them. Then run this again.`,
      );
    log = job.log;
    if (job.flaky)
      await edit(found, (_, fresh) => void (fresh.flaky ??= []).push({ change: change.id, log: job.failedLog }));
  }
  await edit(found, (fresh) => {
    const first = !fresh.head;
    Object.assign(fresh, {
      head: commit,
      reviewBase: base,
      checkLog: log,
      submitted: fresh.submitted + 1,
      size: text.diffSize(dir, base, commit),
    });
    if (first && fresh.risk === null && fresh.reviewers.length) {
      const paths = riskyPaths(files);
      fresh.risk = paths.length ? "high" : "normal";
      if (paths.length) addReviewer(fresh, config, "risk");
    }
    if (!fresh.reviewers.length) return to(fresh, "passed");
    if (!first) {
      // Only the reviewers who reported something open look again. With nothing open the first one checks what is new.
      const reporters = new Set(openFindings(fresh).map((finding) => finding.by));
      for (const [index, reviewer] of fresh.reviewers.entries()) {
        if (reviewer.pending) continue;
        reviewer.pending = reporters.size ? reporters.has(reviewer.slot) : index === 0;
        if (reviewer.pending && !text.reachable(reviewer.thread))
          Object.assign(reviewer, { thread: null, tries: reviewer.tries + 1 });
      }
    }
    to(fresh, "review");
  });
  return next(find(`${run.id}/${change.id}`), config);
}

/** What the worker does now. Shared by start and finish. */
async function next({ run, change }, config) {
  const again = text.tlFor(run, change, "finish");
  switch (change.state) {
    case "review": {
      const pending = change.reviewers.filter((reviewer) => reviewer.pending);
      const calls = pending.map((reviewer) =>
        text.reachable(reviewer.thread)
          ? text.messageReviewer(run, change, reviewer)
          : text.launchReviewer(run, change, reviewer),
      );
      return `The checks passed${config.check ? "" : " (none are configured)"} and ${short(change.head)} is ready for review. Make ${calls.length > 1 ? "these calls" : "this call"} once:

${calls.join("\n\n")}

Then end your turn without changing any file. T3 wakes you when a reviewer ends. After that run
  ${again}

If you already made ${calls.length > 1 ? "these calls" : "this call"}, do not repeat ${calls.length > 1 ? "them" : "it"}. If a reviewer has ended and this text still appears, it gave no verdict. Then run
  ${again} --new-reviewer`;
    }
    case "judge":
      return `A reviewer found something that may block. Do not fix anything yet. An independent judge first decides what is worth fixing. Make this call once:

${text.launchJudge(run, change)}

Then end your turn. T3 wakes you when the judge ends. After that run
  ${again}

If you already made this call, do not repeat it. If the judge has ended and this text still appears, it gave no ruling. Then run
  ${again} --new-reviewer`;
    case "fix":
      return text.fixBrief(run, change, openFindings(change));
    case "passed":
    case "landed":
      return `${change.id} is done. Reply with one line that says what the change does, then end your turn. The lead lands it.`;
    default:
      return `The lead has ${change.id} now (${change.why ?? change.label}). Reply with one line that says so and end your turn.`;
  }
}

async function replaceReviewer(found, config) {
  const { run, change } = found;
  await edit(found, (fresh) => {
    if (fresh.state === "judge") {
      fresh.judge = { agent: nextAgent(fresh.judge.agent, config.judge, fresh.builder), tries: fresh.judge.tries + 1 };
      return;
    }
    if (fresh.state !== "review") fail("No review is waiting.");
    for (const reviewer of fresh.reviewers.filter((entry) => entry.pending)) {
      reviewer.agent = nextAgent(reviewer.agent, config.reviewer, fresh.builder);
      Object.assign(reviewer, {
        thread: null,
        tries: reviewer.tries + 1,
        same: family(reviewer.agent) === family(fresh.builder),
      });
    }
  });
  return next(find(`${run.id}/${change.id}`), config);
}

export async function ask(ref, question) {
  if (!question?.trim()) fail("Say what you need to know.");
  const found = find(ref);
  mine(found.change);
  await edit(found, (change) => {
    change.why = question.trim();
    to(change, "stuck");
  });
  return "The lead has your question. Reply with one line that repeats it and end your turn.";
}

// Reviewer and judge

const here = () => tryGit(process.cwd(), "rev-parse", "--show-toplevel").out;

/** Gets a reviewer's own checkout to the commit under review. The worker's checkout is already there. */
async function stand(change, config) {
  const dir = here();
  if (!dir || dir === change.dir || dir === change.repo || mainCheckout(dir) !== change.repo) return change.dir;
  resetTo(dir, head(dir));
  git(dir, "checkout", "--quiet", "--detach", change.head);
  const job = await prepare(dir, config, change.repo);
  if (job?.status === "running") fail("Your checkout is still being prepared. Run the same command again.");
  if (job?.status === "failed")
    fail(
      `Preparing your checkout failed (${job.command}):\n${tail(job.log)}\nContinue in ${change.dir} instead, without editing files there.`,
    );
  return dir;
}

/** Puts the worker's checkout back to the reviewed commit. It was clean when the review began. */
function restore(change) {
  if (here() !== change.dir) return;
  const tip = tryGit(change.dir, "rev-parse", `refs/heads/${change.branch}`).out;
  if (tip !== change.head)
    fail(
      `${change.branch} has moved from ${short(change.head)} to ${short(tip)}. Reviewers do not commit. Run: git update-ref refs/heads/${change.branch} ${change.head} ${tip}  and submit again.`,
    );
  git(change.dir, "checkout", "--quiet", "--force", change.branch);
  resetTo(change.dir, change.head);
}

function outsider(change, agent) {
  const me = thread();
  if (me === change.thread)
    fail("The worker of a change cannot review or judge it. Launch the reviewer with the call that finish printed.");
  if (host() && host() === change.host && family(agent) !== family(change.builder))
    fail(
      `This session runs on the same provider as the worker, so its opinion would not be independent. It should have been ${agent.model} on ${agent.provider}. End your turn and reply "wrong model".`,
    );
  return me;
}

export async function review(ref, slot = "reviewer") {
  const found = find(ref);
  working(found.run);
  await edit(found, (change) => {
    if (change.state !== "review")
      fail(`${change.id} is not waiting for a review (${change.label.toLowerCase()}). End your turn.`);
    const reviewer =
      change.reviewers.find((entry) => entry.slot === slot && entry.pending) ??
      fail("This review is already in. End your turn.");
    const me = outsider(change, reviewer.agent);
    if (reviewer.thread && reviewer.thread !== me)
      fail('Another reviewer has this review. End your turn and reply "duplicate".');
    Object.assign(reviewer, { thread: me, startedAt: now() });
  });
  const { run, change } = find(ref);
  const config = settings(change.repo, run.land);
  const reviewer = change.reviewers.find((entry) => entry.slot === slot);
  const facts = { dir: await stand(change, config), base: change.reviewBase, from: reviewer.head, size: change.size };
  const open = openFindings(change).filter((finding) => finding.by === slot);
  return (facts.from ? text.recheckBrief : text.reviewBrief)(run, change, reviewer, config, facts, open);
}

function parse(input) {
  const body = input.trim().replace(/^```\w*\n|\n```$/g, "");
  try {
    return JSON.parse(body);
  } catch (error) {
    return fail(`That is not valid JSON: ${error.message}. Correct it and submit again.`);
  }
}
const filled = (value) => typeof value === "string" && value.trim().length > 0;
const notes = (value) => (Array.isArray(value) ? value.filter(filled) : []);

export async function verdict(ref, slot = "reviewer", input) {
  const found = find(ref);
  working(found.run);
  const answer = parse(input);
  const findings = Array.isArray(answer.findings) ? answer.findings : [];
  const problems = [];
  if (!["approve", "block"].includes(answer.verdict)) problems.push('verdict must be "approve" or "block".');
  if (answer.verdict === "approve" && findings.length)
    problems.push("An approval has no findings. Move them to notes, or block.");
  if (answer.verdict === "block" && !findings.length) problems.push("A block needs at least one finding.");
  if (!filled(answer.summary)) problems.push("summary is missing.");
  if (notes(answer.tried).length < 2)
    problems.push("tried needs at least two entries: the main path, and one adjacent or failing path you chose.");
  const open = openFindings(found.change).filter((finding) => finding.by === slot);
  for (const [index, finding] of findings.entries()) {
    const known = finding.id && open.find((entry) => entry.id === finding.id);
    if (finding.id && !known)
      problems.push(
        `Finding ${index + 1} uses id ${finding.id}, which is not one of: ${open.map((entry) => entry.id).join(", ") || "none"}. Leave id out for a new finding.`,
      );
    const missing = (
      known ? ["observed"] : ["title", "where", "impact", "steps", "expected", "observed", "rule"]
    ).filter((key) => !filled(finding[key]));
    if (missing.length) problems.push(`Finding ${index + 1} needs: ${missing.join(", ")}.`);
  }
  if (problems.length) fail(problems.join("\n"));
  const me = thread();
  await edit(found, (change) => {
    const reviewer = change.reviewers.find((entry) => entry.slot === slot && entry.pending && entry.thread === me);
    if (change.state !== "review" || !reviewer)
      fail("This review is not yours, or its verdict is already in. End your turn.");
    restore(change);
    for (const finding of openFindings(change).filter((entry) => entry.by === slot)) {
      const still = findings.find((entry) => entry.id === finding.id);
      if (still) finding.still = still.observed;
      else Object.assign(finding, { status: "fixed", fixedIn: change.head });
    }
    for (const finding of findings.filter((entry) => !entry.id)) {
      const { title, where, impact, steps, expected, observed, rule } = finding;
      change.findings.push({
        id: `F${change.findings.length + 1}`,
        by: slot,
        title,
        where,
        impact,
        steps,
        expected,
        observed,
        rule,
        status: "open",
        commit: change.head,
      });
    }
    Object.assign(reviewer, {
      pending: false,
      head: change.head,
      verdict: answer.verdict,
      summary: answer.summary,
      tried: notes(answer.tried),
      unchecked: notes(answer.unchecked),
      at: now(),
    });
    change.notes = [...new Set([...change.notes, ...notes(answer.notes)])];
    change.log.push([now(), `${slot} ${answer.verdict}`]);
    if (!change.reviewers.some((entry) => entry.pending)) settle(change);
  });
  return 'Recorded. Reply with exactly "Review submitted. Run finish." and end your turn. Leave the findings out, because a judge looks at them before the worker does.';
}

export async function judge(ref) {
  const found = find(ref);
  working(found.run);
  await edit(found, (change) => {
    if (change.state !== "judge")
      fail(`${change.id} is not waiting for a judge (${change.label.toLowerCase()}). End your turn.`);
    const me = outsider(change, change.judge.agent);
    if (change.reviewers.some((reviewer) => reviewer.thread === me))
      fail("A reviewer cannot judge its own findings. End your turn.");
    if (change.judge.thread && change.judge.thread !== me)
      fail('Another judge has this. End your turn and reply "duplicate".');
    change.judge.thread = me;
  });
  const { run, change } = find(ref);
  const config = settings(change.repo, run.land);
  const facts = { dir: change.dir, base: change.reviewBase, size: change.size };
  return text.judgeBrief(
    run,
    change,
    config,
    facts,
    openFindings(change).filter((finding) => !finding.decision),
  );
}

export async function ruling(ref, input) {
  const found = find(ref);
  working(found.run);
  const rulings = parse(input).rulings;
  if (!Array.isArray(rulings)) fail("rulings must be a list.");
  const me = thread();
  await edit(found, (change) => {
    if (change.state !== "judge" || change.judge.thread !== me)
      fail("This judgment is not yours, or it is already in. End your turn.");
    const waiting = openFindings(change).filter((finding) => !finding.decision);
    const problems = [];
    for (const finding of waiting) {
      const answer = rulings.find((entry) => entry.id === finding.id);
      if (!answer) problems.push(`${finding.id} has no ruling.`);
      else if (!["fix", "defer", "dismiss"].includes(answer.decision))
        problems.push(`${finding.id}: decision must be fix, defer or dismiss.`);
      else if (!filled(answer.reason)) problems.push(`${finding.id}: reason is missing.`);
      else if (answer.decision === "fix" && !filled(answer.outcome))
        problems.push(`${finding.id}: fix needs the outcome it must reach.`);
    }
    if (problems.length) fail(problems.join("\n"));
    restore(change);
    for (const finding of waiting) {
      const { decision, reason, outcome } = rulings.find((entry) => entry.id === finding.id);
      Object.assign(finding, { decision, reason, outcome });
      if (decision !== "fix") finding.status = decision === "defer" ? "deferred" : "dismissed";
    }
    change.judge = { agent: change.judge.agent, tries: 1, previous: me };
    settle(change);
  });
  return 'Recorded. Reply with exactly "Judgment submitted. Run finish." and end your turn.';
}

/** Moves a change on once every pending verdict or ruling is in. */
function settle(change) {
  const open = openFindings(change);
  change.task = null;
  if (!open.length) return to(change, "passed");
  if (change.judge && open.some((finding) => !finding.decision)) return to(change, "judge");
  for (const finding of open) finding.decision ??= "fix";
  if (change.round >= MAX_ROUNDS) {
    change.why = `${change.round} rounds of fixes did not close ${open.map((finding) => `${finding.id} (${finding.title})`).join(", ")}. The approach may be wrong or too large.`;
    return to(change, "stuck");
  }
  change.round += 1;
  return to(change, "fix");
}
