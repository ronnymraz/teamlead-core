// What the lead does: plan, get the owner's OK, then run `go` on every wake. `go` lands, launches and says what needs a decision.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  agentName,
  parseAgent,
  checkSetting,
  ROLES,
  savedSettings,
  SETTINGS,
  settings,
  sharedSettings,
  survey,
  unchosen,
} from "./config.mjs";
import { plannedDocs } from "./docs.mjs";
import { vacate } from "./folders.mjs";
import { cleanEnv, contains, exclude, git, MOVE_RUN, tryGit } from "./git.mjs";
import { landingFolder, stopJobs } from "./jobs.mjs";
import { combine, land, landingNow, startingPoint, verify } from "./land.mjs";
import { assign, inOrder, overlaps, parsePlan } from "./plan.mjs";
import {
  age,
  finished,
  INACTIVE,
  inProgress,
  lastSign,
  openFindings,
  planCode,
  plural,
  question,
  reached,
  renew,
  summary,
  timing,
  to,
  unapproved,
  undelivered,
  waitingOn,
} from "./status.mjs";
import * as store from "./store.mjs";
import {
  argument,
  fail,
  listRuns,
  loadRun,
  mainCheckout,
  now,
  openRuns,
  Problem,
  projectsOf,
  read,
  thisThread,
  update,
  workingFolder,
} from "./store.mjs";
import * as text from "./text.mjs";
import { thread } from "./worker.mjs";

const QUIET = 30 * 60_000; // After this long the lead is told that nothing was heard from a worker.
const MEMORY_LIMIT = 6144;

export const project = () =>
  mainCheckout(workingFolder()) ??
  fail("Run this inside a Git repository with a normal checkout. A bare repository is not supported.");
const get = (run, id) =>
  run.changes.find((change) => change.id === id) ??
  fail(`This run has no change "${id}". It has: ${run.changes.map((change) => change.id).join(", ")}.`);
const repos = (run) => [...new Set(run.changes.map((change) => change.repo))];
/** The same run with only the changes that can still land. */
const left = (run) => ({ ...run, changes: run.changes.filter((change) => !INACTIVE.includes(change.state)) });
const since = (at) => (at ? Date.now() - Date.parse(at) : Infinity);
/** Whether this thread may still start and change things in a run. Work of several minutes ends before this is asked. */
const leads = (run) => run.phase === "active" && run.lead === thisThread();
const APPROVE = () => text.tl('approve "their words"');
const CONTINUE = () => text.tl('continue "their words"');
const STOPPED = (run) => {
  const open = unapproved(run).map((change) => change.id);
  const rest = open.length ? `\nThat does not answer what still waits for their OK: ${open.join(", ")}.` : "";
  return `The run is stopped. When the owner wants it to continue: ${CONTINUE()}${rest}`;
};
/** What moves a run on. Ending one in which everything landed or was dropped needs no OK. */
const onward = (run) => {
  if (run.phase === "active" || finished(run)) return text.tl("go");
  return run.phase === "draft"
    ? `show the owner the plan, then ${APPROVE()}`
    : `when the owner wants it to continue, ${CONTINUE()}`;
};
/** Names the changes that wait for the owner, and says why. */
const questions = (run, changes) => {
  const reasons = new Set(changes.map((change) => question(run, change)));
  const names = changes.map((change) => `${change.id} (${change.title})`).join(", ");
  return `${names} ${changes.length > 1 ? "need" : "needs"} the owner's OK: ${[...reasons].join("; ")}.`;
};

/** Stops an agent that builds, reviews or judges a change from leading the run as well. */
function leadOnly(run) {
  const agents = run.changes.flatMap((change) => [change, ...change.reviewers, change.judge]);
  if (run.lead !== thread() && agents.some((agent) => agent?.thread === thread()))
    fail(`You work on one change of ${run.id}. Only its lead runs this command. Continue with your own brief.`);
}

/** The commands that move each of these runs to this thread. */
const offers = (runs) => runs.map((run) => `  ${text.tl(`take ${run.id}`)}   ${run.goal}`).join("\n");

/** The run this thread leads. */
function current(root) {
  const open = openRuns(root);
  const mine = open.filter((run) => run.lead === thread());
  if (mine.length) return mine[0];
  open.forEach(leadOnly);
  if (open.length)
    fail(`This project's work is led from another T3 thread. Work there, or if the owner moved here:\n${offers(open)}`);
  const last = listRuns(root).find((row) => row.lead === thread());
  const done = last ? ` Your last one, ${last.id}, is finished. What it did: ${text.tl(`report ${last.id}`)}\n` : "";
  return fail(`There is no open run here.${done} Start a new one with: ${text.tl("plan")}`);
}

// Status and planning

const notesOf = (root) => join(root, ".teamlead/memory/MEMORY.md");

export function overview() {
  const root = project();
  const open = openRuns(root);
  const me = thisThread();
  const mine = open.filter((run) => run.lead === me);
  const shown = mine.length ? mine : open;
  const lines = shown.map((run) => {
    // What the owner has not agreed to is shown as a plan, because a lead that lost it has to put it before them again.
    const changes = run.lead === me ? unapproved(run) : [];
    const plan = changes.length
      ? [
          text.planTable({ ...run, changes }, (repo) => settings(repo, run)),
          ...(isNew(root)
            ? firstPlan(
                root,
                repos(run).map((repo) => survey(settings(repo, { land: run.land }))),
              )
            : []),
        ]
      : [];
    return [...plan, ...(plan.length && run.phase === "draft" ? [] : [summary(run)])].join("\n\n");
  });
  if (mine.length) return [...lines, `\nNext: ${onward(mine[0])}`].join("\n");
  const roles = unchosen(savedSettings(root));
  const memory = read(notesOf(root));
  const rules = join(root, ".teamlead/rules.md");
  return [
    ...(lines.length ? [...lines, "These runs belong to other T3 threads.\n"] : [`No open run in ${root}.`]),
    ...(roles.length || fs.existsSync(store.UNCHECKED) ? [text.newMachine(roles)] : []),
    ...(memory === null || memory === text.NOTES
      ? []
      : [`Project notes: ${notesOf(root)} (${Buffer.byteLength(memory)} bytes). Read them before planning.`]),
    ...(fs.existsSync(rules) ? [`Project rules: ${rules}. Read them before planning.`] : []),
    ...projectSetup(root),
    `\nPlan with: ${text.planExample()}`,
  ].join("\n");
}

/** How a project is set up. A new machine can lack a program for it, and then the lead still has to learn what to do. */
function projectSetup(root) {
  const config = described(root);
  if (config.trouble) return [`Before planning, this has to be settled: ${config.trouble}`];
  const agents = (key) => config[key].map(agentName).join(", then ") || config.saved[key] || "not set";
  return [
    ...(isNew(root) ? [text.newProject(config, survey(config))] : []),
    `Checks: ${config.check ?? "none found"}${config.saved.check ? "" : " (detected)"}`,
    `Setup: ${config.setup ?? "none"}${config.saved.setup ? "" : " (detected)"}`,
    `Changes land on ${config.remote ? config.remote + "/" : "the local branch "}${config.base} (${config.land})`,
    `Builders: ${config.saved.builder ?? "not set"}${config.builder.length > 1 ? " (choose one for each change)" : ""}`,
    `Reviews: ${agents("reviewer")}. Judges: ${agents("judge")}.`,
    ...config.hints.map((hint) => `Note: ${hint}`),
  ];
}

/** Whether no plan was ever approved in a project. A run that cannot be read was made by someone who set it up. */
const isNew = (root) =>
  listRuns(root).every((row) => {
    try {
      return loadRun(root, row.id).approvals.length === 0;
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      return false;
    }
  });

/** What the owner sees about the project with its first plan, and never again once they agreed to one. */
function firstPlan(root, surveys) {
  const rows = surveys.map((found) => ({
    ...found,
    name: surveys.length > 1 ? `${found.repo}: ` : "",
    notes: found.repo === root && text.notesPlace(notesStatus(root)),
  }));
  return [text.firstPlan(rows), ...text.openQuestions(surveys).map((entry) => `For you: ${entry}`)];
}

const today = () => {
  const date = new Date();
  return `${date.getMonth() + 1}`.padStart(2, "0") + `${date.getDate()}`.padStart(2, "0");
};
const slug = (goal) => {
  const words = goal
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter((word) => !/^(a|an|the|and|or|of|to|for|in|on|with|add|make)$/.test(word));
  let name = "";
  for (const word of words) if ((name + "-" + word).length <= 28) name += (name ? "-" : "") + word;
  return name || "run";
};

export async function plan(input) {
  const root = project();
  const me = thread();
  if (!input?.trim()) return `Send the plan as JSON:\n${text.planExample()}`;
  const open = openRuns(root).find((run) => run.lead === me);
  const started = open && open.phase !== "draft";
  const parsed = parsePlan(input, started ? open : null, root);
  const configs = new Map();
  const places = {};
  /** Where changes of a repository land: as it was approved, unless this plan says how. Then it follows the settings. */
  const configOf = (repo) => {
    if (configs.has(repo)) return configs.get(repo);
    const approved = started && open.places[repo];
    const saved = savedSettings(repo);
    const moved = { remote: saved.remote || approved?.remote, base: saved.base || approved?.base, land: parsed.land };
    const config = approved
      ? settings(repo, { places: { [repo]: parsed.land ? moved : approved } })
      : settings(repo, { land: parsed.land ?? (started ? open.land : undefined) });
    const { remote, base, land, to } = config;
    places[repo] = approved && !parsed.land ? approved : { remote, base, land, to };
    configs.set(repo, config);
    return config;
  };
  if (started && parsed.land) repos(left(open)).forEach(configOf); // It is for everything that has not landed yet.
  for (const change of parsed.changes) {
    const { check, saved } = configOf(change.repo);
    if (check === null && !saved.check) {
      const { ci } = survey(configOf(change.repo));
      fail(
        `No check command was found in ${change.repo}.${ci.length ? ` Its CI can show what the project runs: ${ci.join(", ")}.` : ""} Set the one that proves the project works: ${text.tlConfig(change.repo, 'check "npm test"')}\nIf there really is none, use: ${text.tlConfig(change.repo, "check none")}`,
      );
    }
    assign(change, configOf(change.repo));
  }
  const first = isNew(root);
  const surveys = first ? [...configs.values()].map(survey) : [];
  // The owner agreed to plans in advance, and not to what TeamLead would have to guess about a new project.
  const held = savedSettings(root).approve === "auto" && surveys.some((found) => found.open.length);
  const auto = savedSettings(root).approve === "auto" && !held;
  let id = open?.id;
  if (open) {
    await update(root, id, (run) => {
      const draft = run.phase === "draft";
      if (draft) Object.assign(run, { goal: parsed.goal, land: parsed.land, places, changes: parsed.changes });
      else Object.assign(run, { land: parsed.land ?? run.land, places: { ...run.places, ...places } });
      for (const change of draft ? [] : parsed.changes) {
        const index = run.changes.findIndex((entry) => entry.id === change.id);
        const before = run.changes[index];
        // The owner agrees to work on access, money or stored data by name.
        const known = before?.risk === "high" && before.state !== "dropped" && !before.asks;
        if (change.risk === "high" && !known) change.asks = true;
        if (!before) run.changes.push(change);
        // Counting on keeps its branch and its agents apart from those of a version that was given up.
        else if (["planned", "dropped"].includes(before.state))
          run.changes[index] = { ...change, attempt: before.attempt + (before.state === "dropped" ? 1 : 0) };
        else
          fail(
            `${change.id} has already started. Give its worker new direction with: ${text.tl(`retry ${change.id} "..."`)}`,
          );
      }
      inOrder(run.changes);
      if (parsed.land) renew(run); // Also when it is the same way again: that is how the owner takes a leave back.
      if (auto) accept(run, AUTO);
    });
  } else {
    inOrder(parsed.changes);
    // The random end keeps branches, folders and request ids of different projects apart.
    const taken = new Set(listRuns(root).map((row) => row.id));
    do id = `${today()}-${slug(parsed.goal)}-${randomBytes(2).toString("hex")}`;
    while (taken.has(id));
    const run = {
      version: store.VERSION,
      id,
      goal: parsed.goal,
      land: parsed.land,
      places,
      agreed: {},
      lead: me,
      leadDir: store.startedIn,
      root,
      phase: "draft",
      createdAt: now(),
      approvals: [],
      changes: parsed.changes,
      landings: [],
    };
    if (auto) accept(run, AUTO);
    await store.createRun(root, run);
    keepNotesPrivate(root);
  }
  if (first) startNotes(root);
  const run = loadRun(root, id);
  for (const repo of new Set(parsed.changes.filter((change) => !plannedDocs(change)).map((change) => change.repo))) {
    // That would run the setup, which waits for an answer when it was guessed.
    if (surveys.some((found) => found.repo === repo && found.guessedSetup)) continue;
    checkInBackground(root, id, repo, String(run.approvals.length));
  }
  const hints = [
    ...new Set([...configs.values()].flatMap((config) => config.hints)),
    ...overlaps(left(run).changes).map(
      (pair) =>
        `${pair}. They run at the same time, so expect a merge conflict. Order them with "after" or move the shared part into one change.`,
    ),
  ];
  // The owner's answer counts for everything that waits for it, so an earlier addition is shown again.
  const waits = unapproved(run);
  const added = (change) => parsed.changes.some((entry) => entry.id === change.id);
  const changes = run.changes.filter((change) => waits.includes(change) || added(change));
  const table = text.planTable(changes.length ? { ...run, changes } : left(run), configOf);
  const then = [...(held ? [text.HELD] : []), afterPlan(run, waits, auto)].join("\n");
  return [
    table,
    "",
    ...(first ? firstPlan(root, surveys).flatMap((part) => [part, ""]) : []),
    ...hints.map((hint) => `For you: ${hint}`),
    ...(hints.length ? [""] : []),
    then,
  ].join("\n");
}

/** What the lead does with a plan that was just saved. `waits` are the changes that the owner has to agree to. */
function afterPlan(run, waits, auto) {
  const code = planCode(run);
  const show = `Show the owner this plan as it is and wait for their answer. After their OK: ${APPROVE()}
If another agent passes their OK on: ${text.tl(`approve --plan ${code} --via "its name" "their words"`)}`;
  if (run.phase === "draft") return `${show}\nTo change it, send the whole plan again.`;
  const go = text.tl("go");
  const lines = waits.length ? [questions(run, waits)] : [];
  if (waits.length > 1) lines.push("The OK counts for all of them, so first drop any that the owner does not want.");
  if (run.phase === "stopped") lines.push(STOPPED(run));
  else if (waits.length) lines.push(show, `Everything else goes on: ${go}`);
  else if (auto) lines.push(`This project approves plans automatically. Show the owner the plan, then: ${go}`);
  else
    lines.push(
      `Added to the run. Continue with: ${go}\nIf it goes beyond the goal, cost or risk that the owner approved, drop it now, ask them, and plan it again after their yes.`,
    );
  return lines.join("\n");
}

const MEMORY = ".teamlead/memory";
/** Whether the project shares its notes through Git, and if not, whether Git leaves them alone. */
function notesStatus(root) {
  if (tryGit(root, "ls-files", "--", MEMORY).out) return "shared";
  return tryGit(root, "check-ignore", "-q", `${MEMORY}/MEMORY.md`).code ? "visible" : "private";
}

/** Notes can hold private remarks. Keep them out of commits unless the project already tracks them. */
function keepNotesPrivate(root) {
  if (notesStatus(root) === "visible") exclude(root, `/${MEMORY}/`);
}

/** Gives a new project an empty page for notes, unless it has one or Git would offer it for a commit. */
function startNotes(root) {
  keepNotesPrivate(root);
  if (notesStatus(root) !== "private") return;
  const file = notesOf(root);
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(file, text.NOTES, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
}

/** Finds out while the owner reads the plan whether the base branch itself passes the checks. */
function checkInBackground(...place) {
  spawn(process.execPath, [fileURLToPath(new URL("tl.mjs", import.meta.url)), "check-base", ...place], {
    detached: true,
    windowsHide: true,
    stdio: "ignore",
    env: cleanEnv({ TEAMLEAD_WAIT: "1" }),
  }).unref();
}

export const AUTO = "approved by project setting";
/** Records the OK to everything that waits for it. `who` is empty when the owner gave it to the lead. */
function accept(run, words, who) {
  run.approvals.push({ at: now(), words, phase: run.phase, plan: planCode(run), ...who });
  delete run.allowed; // It was for this plan only.
  for (const change of unapproved(run)) {
    delete change.asks;
    run.agreed[change.repo] = run.places[change.repo];
  }
  if (run.phase === "draft") run.phase = "active";
}

/** What the owner said, as the lead has to quote it. */
const said = (words) => words?.trim() || fail("Quote what the owner said. Do this only after they said it.");

/** Refuses an answer to a plan that is not the one that waits now. It can be late, or be delivered twice. */
function answers(run, plan) {
  const code = planCode(run);
  if (plan && run.approvals.some((entry) => entry.plan === plan))
    fail(`Plan ${plan} was approved already, so this changes nothing. Continue with: ${text.tl("go")}`);
  if (!unapproved(run).length) fail(`No plan waits for an OK, so this changes nothing. Next: ${onward(run)}`);
  if (plan !== code)
    fail(
      `${plan ? `This is about plan ${plan}` : "Name the plan that this is about with --plan"}, and plan ${code} waits now. Show that one, which ${text.tl("status")} prints, and wait for an answer to it.`,
    );
}

const sameName = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Whose decision an OK is: the owner's own, one that another agent passes on, or one that they left to that agent. */
function decision(run, { plan, via, by }) {
  if ([plan, via, by].every((value) => value === undefined)) return {};
  if (via !== undefined && by !== undefined)
    fail("Use --via when the agent passes on the owner's decision, or --by when the owner let it decide.");
  for (const name of [via, by]) if (name !== undefined && !name.trim()) fail("Name the agent after --via or --by.");
  answers(run, plan);
  if (via !== undefined) return { via: via.trim() };
  if (by === undefined) return {};
  const { allowed } = run;
  if (allowed?.plan !== plan || !sameName(allowed.to, by))
    fail(
      `The owner did not let ${by.trim()} decide on plan ${plan}, so its own yes does not count. Show the owner the plan and wait for their answer.`,
    );
  return { by: allowed.to, allowed: { at: allowed.at, words: allowed.words, via: allowed.via } };
}

export async function approve(words, answer = {}) {
  const quoted = said(words);
  const root = project();
  await update(root, current(root).id, (run) => {
    if (run.phase === "stopped") fail(STOPPED(run));
    accept(run, quoted, decision(run, answer));
  });
  return go();
}

/** Records that the owner lets another agent decide on the plan that waits now, and on no other. */
export async function allow(name, words, { plan, via } = {}) {
  const to = name?.trim() || fail('Name the agent: allow "its name" --plan CODE "their words"');
  const quoted = said(words);
  if (via !== undefined && !via.trim()) fail("Name the agent that passed this on after --via.");
  const root = project();
  await update(root, current(root).id, (run) => {
    if (run.phase === "stopped") fail(STOPPED(run));
    answers(run, plan);
    run.allowed = { at: now(), plan, to, words: quoted, via: via?.trim() };
  });
  return `${to} may decide on plan ${plan}. Nothing is approved yet. When it has agreed to this plan: ${text.tl(`approve --plan ${plan} --by ${argument(to)} "its words"`)}\nThis ends when the plan changes or the run is stopped. If the owner takes it back, send the plan again.`;
}

/** Ends a stop and nothing else, also when it is sent twice. What waits for the owner's OK is another question. */
export async function resume(words) {
  const quoted = said(words);
  const root = project();
  await update(root, current(root).id, (fresh) => {
    if (fresh.phase !== "stopped") return;
    fresh.approvals.push({ at: now(), words: quoted, phase: fresh.phase });
    fresh.phase = "active";
    for (const change of fresh.changes.filter(inProgress)) {
      // Stopping ended everyone. T3 answers a request id it knows with the agent that ended, so each gets a new one.
      for (const entry of [...change.reviewers.filter((reviewer) => reviewer.pending), change.judge].filter(Boolean))
        Object.assign(entry, { thread: null, startedAt: null, tries: entry.tries + 1 });
      if (change.thread) tell(change, "The run continues.");
      else if (change.offeredAt) restart(change);
    }
  });
  return go();
}

/** Leaves a message for a change's worker. `go` hands the lead the call that delivers it. */
const tell = (change, message) => {
  change.message = { number: (change.message?.number ?? 0) + 1, text: message, at: null };
};

// The loop

export async function go({ anyway } = {}) {
  const root = project();
  process.chdir(root); // The lead can stand in the checkout of a change that it built, and that is removed here.
  let run = current(root);
  const { id } = run;
  const halted = (now) => now.phase === "stopped" && !finished(now);
  // What became of a landing that the owner's stop came too late for is still recorded.
  if (halted(run) && !run.landings.some((landing) => landing.state === "open")) fail(STOPPED(run));
  if (run.phase === "draft" && !finished(run))
    fail(`The plan is waiting for the owner's OK. After they give it: ${APPROVE()}`);
  if (anyway) await update(root, id, (fresh) => void (fresh.anyway = true));
  const out = { calls: [], decisions: [], notes: [], landed: [], pulls: [], again: null };
  /** One repository's trouble is reported and does not hold up the others. Nothing else may come that wakes the lead. */
  const attempt = async (step) => {
    try {
      return await step();
    } catch (error) {
      if (!(error instanceof store.Problem)) throw error;
      out.failed = true;
      if (!out.decisions.includes(error.message)) out.decisions.push(error.message); // Several steps can meet it.
      return null;
    }
  };
  for (const queue = repos(run); queue.length;) {
    const before = out.landed.length;
    await attempt(() => land(root, id, queue.shift(), out));
    // What landed here may have been the last thing that a change in another repository waited for.
    const landed = out.landed.slice(before);
    const next = repos({ changes: run.changes.filter((change) => change.after.some((id) => landed.includes(id))) });
    queue.push(...next.filter((repo) => !queue.includes(repo)));
  }
  await attempt(() => tidy(root, id));
  if (!halted(loadRun(root, id))) await attempt(() => verify(root, id, out));
  if (leads(loadRun(root, id))) {
    await attempt(() => launch(root, id, out, attempt));
    await deliver(root, id, out);
  }
  run = loadRun(root, id);
  if (leads(run)) {
    for (const change of run.changes.filter((entry) => entry.state === "stuck")) out.decisions.push(stuck(change));
    const waits = unapproved(run);
    if (waits.length)
      out.decisions.push(
        `${questions(run, waits)} Everything else goes on. Show them the plan that ${text.tl("status")} prints. After their OK: ${APPROVE()}`,
      );
  }
  const over = finished(run) && !run.verify?.length && !run.landings.some((landing) => landing.state === "open");
  return over ? finish(root, id, out) : say(run, out);
}

function say(run, out) {
  const parts = [];
  if (out.landed.length)
    parts.push(`LANDED  ${out.landed.join(", ")}${out.pulls.length ? ` (${[...new Set(out.pulls)].join(", ")})` : ""}`);
  if (out.calls.length) parts.push(`MAKE THESE CALLS NOW, all in one message\n\n${out.calls.join("\n\n")}`);
  if (out.decisions.length) parts.push(`NEEDS YOU\n${out.decisions.map((entry) => `- ${entry}`).join("\n")}`);
  if (out.notes.length) parts.push(out.notes.join("\n"));
  if (!leads(run)) {
    const then =
      run.lead !== thisThread()
        ? "Another thread leads this run now. End your turn."
        : out.again
          ? `${out.again} Run ${text.tl("go")} again to see how it ends.`
          : finished(run)
            ? `Everything in it is settled. To end it: ${text.tl("go")}`
            : STOPPED(run);
    return [...parts, `STATUS  ${summary(run)}`, then].join("\n\n");
  }
  for (const change of run.changes.filter((entry) => inProgress(entry) && entry.thread === run.lead))
    parts.push(`You build ${change.id} yourself. Continue it: ${text.tlFor(run, change, "start")}`);
  parts.push(`STATUS  ${summary(run)}`);
  const working = run.changes.filter((change) => inProgress(change) && change.thread && change.thread !== run.lead);
  const quiet = working.filter((change) => since(lastSign(change)) > QUIET);
  if (quiet.length) parts.push(`Nothing was heard from ${quiet.map((change) => change.id).join(", ")} for a while.`);
  if (working.length)
    parts.push(
      `If T3 says that a worker ended while its change is still in progress here, wake it: ${text.tl(`retry ${working.length > 1 ? "ID" : working[0].id}`)}${working.length > 1 ? ", with the id of that change" : ""}`,
    );
  if (out.again)
    parts.push(
      `${out.again} ${out.calls.length ? "After the calls above, run" : "Run"} ${text.tl("go")} again to continue.`,
    );
  else if (out.failed)
    parts.push(
      `Then run ${text.tl("go")} again, because nothing else may wake you for what could not be done. After a network or GitHub failure, try it again in a minute. If only the owner can settle it, tell them and end your turn.`,
    );
  else if (working.length || out.calls.length)
    parts.push("Then end your turn. T3 wakes you when a worker finishes. Run go again on every wake.");
  else if (run.landings.some((landing) => landing.state === "open" && landing.pr))
    parts.push(
      "Then end your turn. T3 wakes you when something happens on the pull request. Run go again on every wake.",
    );
  else if (out.decisions.length) parts.push(`When that is settled, run ${text.tl("go")} again.`);
  return parts.join("\n\n");
}

/** Removes the worktrees of what has landed, once. T3 makes one again when somebody writes to its agent. */
async function tidy(root, id) {
  // Two go commands must not clean the same checkout. Leave the state lock free while agents release files.
  await store.projectLock(
    root,
    id + ".tidy",
    async () => {
      const run = loadRun(root, id);
      for (const change of run.changes.filter((entry) => entry.state === "landed" && !entry.stays)) {
        const stays = await vacate(run, change);
        await update(root, id, (fresh) => void (get(fresh, change.id).stays = stays));
      }
    },
    { wait: 120_000 },
  );
}

/** Starts planned changes whose turn it is, and repeats launches until their worker starts: a restart can lose the call. */
async function launch(root, id, out, attempt) {
  const run = loadRun(root, id);
  const room = settings(root, run).parallel - run.changes.filter(inProgress).length;
  const ready = inOrder(run.changes)
    .filter((change) => change.state === "planned" && !question(run, change) && !waitingOn(run, change).length)
    .slice(0, Math.max(0, room));
  const bases = new Map();
  const held = {}; // Why a change whose turn it is cannot start.
  // Also for work in progress, because the first check of a base branch can end after the launch.
  for (const repo of new Set([...ready, ...run.changes.filter(inProgress)].map((change) => change.repo)))
    bases.set(repo, await attempt(() => startingPoint(root, id, repo, out)));
  for (const change of ready) {
    let base = bases.get(change.repo);
    if (!base) {
      held[change.id] = "Starts when the problem with the base branch is solved";
      continue;
    }
    const built = {};
    let clash = false;
    for (const other of change.after.map((name) => get(run, name))) {
      if (other.repo !== change.repo || other.state !== "passed") continue;
      const joined = combine(run, base, other);
      clash ||= Boolean(joined.conflicts);
      base = joined.commit ?? base;
      built[other.id] = other.head;
    }
    if (clash) {
      held[change.id] = "Starts when what it builds on has landed";
      continue;
    }
    await update(root, id, (fresh) => {
      const entry = get(fresh, change.id);
      if (!leads(fresh) || entry.state !== "planned" || question(fresh, entry)) return;
      // The newest commit of the base branch in it. The owner can take commits off that branch later.
      Object.assign(entry, { base, built, from: bases.get(change.repo) });
      to(entry, "launched");
    });
  }
  await update(root, id, (fresh) => {
    if (!leads(fresh)) return;
    for (const change of fresh.changes) change.held = held[change.id];
    for (const change of fresh.changes.filter((entry) => entry.state === "launched" && !entry.thread)) {
      if (change.offeredAt && change.build !== "lead")
        out.notes.push(
          `${change.id} was launched ${age(change.offeredAt)} and no worker has started. Its call is repeated in case it was never made. T3 starts it only once, so if T3 says that its task ended, launch another: ${text.tl(`retry ${change.id}`)}`,
        );
      offer(out, fresh, change);
    }
  });
}

/** Puts into out what starts the worker of a change. */
function offer(out, run, change) {
  if (change.build === "lead")
    out.notes.push(`Build ${change.id} yourself: ${text.tlFor(run, change, "start", ` ${change.attempt}`)}`);
  else out.calls.push(text.launchWorker(run, change));
  change.offeredAt ??= now();
}

/** Hands over the messages for workers whose change came back or got new direction. */
const deliver = (root, id, out) =>
  update(root, id, (run) => {
    if (!leads(run)) return;
    for (const change of run.changes.filter((entry) => entry.message && inProgress(entry))) {
      const { message } = change;
      if (message.at && change.seenAt > message.at) message.text = null; // It ran a command since, so it was told.
      if (!message.text || change.thread === run.lead) continue;
      if (!text.reachable(change.thread)) {
        restart(change);
        offer(out, run, change);
        continue;
      }
      out.calls.push(text.messageWorker(run, change));
      if (message.at)
        out.notes.push(
          `${change.id} has not answered the message from ${age(message.at)}. It is repeated in case it was never sent. If T3 says that its task ended since, send another: ${text.tl(`retry ${change.id}`)}`,
        );
      message.at ??= now();
    }
  });

/** Hands a change to a new worker, which continues from the commits that exist. */
function restart(change) {
  const { repo, branch, head } = change;
  const tip = branch ? tryGit(repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).out : change.resume;
  // A reviewer can have set the branch back. What was submitted counts all the same.
  const last = head && (!tip || contains(repo, head, tip)) ? head : tip;
  if (last && last !== change.base) change.resume = last;
  // What waited for a review or a judgment still does, unless there is something to do first.
  const stage = change.state === "launched" ? change.stage : change.state;
  const kept = ["review", "judge"].includes(stage) && last === head && !undelivered(change);
  change.stage = kept ? stage : change.head ? "fix" : "building";
  Object.assign(change, { attempt: change.attempt + 1, thread: null, host: null, dir: null, branch: null });
  Object.assign(change, { message: null, offeredAt: null });
  // Reviewers belong to the old worker's thread, so their answers would wake the wrong agent.
  for (const reviewer of change.reviewers) Object.assign(reviewer, { thread: null, startedAt: null });
  if (change.judge) Object.assign(change.judge, { thread: null, startedAt: null });
  to(change, "launched");
}

/** Whether everyone who reviews a change has answered on its current version. */
const reviewed = (change) => change.head && !change.reviewers.some((reviewer) => reviewer.pending);

function stuck(change) {
  const open = openFindings(change);
  const options = [
    `answer or redirect its worker: ${text.tl(`retry ${change.id} "..."`)} (add --fresh for a new worker)`,
  ];
  if (open.length && reviewed(change))
    options.push(`ship with the open findings if the owner agrees: ${text.tl(`waive ${change.id} "their words"`)}`);
  options.push(`give it up: ${text.tl(`drop ${change.id} "why"`)}, or split it with plan`);
  return `${change.id}: ${change.why}\n  You can ${options.join(";\n  ")}`;
}

// Decisions

export async function retry(name, direction, { fresh, agent } = {}) {
  const root = project();
  const run = current(root);
  const words = direction?.trim();
  const replacement = agent && parseAgent(agent);
  const later = await update(root, run.id, async (next) => {
    if (next.phase === "stopped") fail(STOPPED(next));
    const change = get(next, name);
    if (["planned", "landed", "dropped"].includes(change.state))
      fail(
        `${name} is ${change.label.toLowerCase()}. ${change.state === "landed" ? "Plan a new change instead." : "Change it with plan."}`,
      );
    if (!words && !inProgress(change)) fail("Say what its worker should do now.");
    if (words) {
      change.directions.push({ at: now(), text: words });
      // What a landing returned it for is still to do, until a version that does it is submitted.
      const returned = change.onto ? [change.task] : [];
      change.task = [...returned, `Direction from the lead: ${words}`].join("\n\n");
    }
    if (fresh || replacement || !change.thread) {
      Object.assign(change, { why: null, round: 0 });
      await stopWork(change);
      restart(change);
      if (!replacement) return;
      change.build = agent;
      return assign(change, settings(change.repo, next));
    }
    if (!words) return tell(change, "Your change is not done yet.");
    Object.assign(change, { why: null, round: 0 });
    // Two agents in one checkout undo each other's edits, and what this one finds counts for the next version too.
    const busy =
      change.state === "judge"
        ? change.judge.startedAt
        : change.state === "review" && change.reviewers.some(text.reviewing);
    if (busy) return true;
    tell(change, "The lead has new direction for you.");
    return to(change, change.head ? "fix" : "building", "redirected");
  });
  const out = await go();
  const pull = openPulls(loadRun(root, run.id)).find(({ published }) =>
    published.members.some(({ id }) => id === name),
  );
  return [
    ...(later ? [`The worker of ${name} gets this when the review that is under way has ended.`] : []),
    ...(pull ? [staysOpen(pull, " until the new version is in it")] : []),
    out,
  ].join("\n\n");
}

export async function drop(name, why) {
  const root = project();
  const run = current(root);
  const calls = [];
  const freed = [];
  const { repo, state, earlier } = get(run, name);
  const then = await update(root, run.id, async (next) => {
    const change = get(next, name);
    if (change.state === "landed") fail(`${name} has already landed.`);
    if (inProgress(change) && change.thread && change.thread !== next.lead) calls.push(text.cancelWorker(change));
    await stopWork(change);
    change.why = why?.trim() || null;
    to(change, "dropped");
    for (const other of next.changes.filter((entry) => !INACTIVE.includes(entry.state) && entry.after.includes(name))) {
      freed.push(other.id);
      // What the dropped change was to build on, this one builds on as well. One that has begun already does.
      if (other.state === "planned")
        other.after = [...new Set(other.after.flatMap((id) => (id === name ? change.after : id)))];
    }
    return onward(next);
  });
  return [
    `Dropped ${name}.`,
    ...(state === "passed" && (await landingNow(root, run.id, repo)) ? [underWay([repo])] : []),
    ...(earlier
      ? [`An earlier version of it has landed (${earlier}) and stays. To take that back, plan a change that does it.`]
      : []),
    ...(calls.length ? [`Make this call now:\n\n${calls[0]}\n`] : []),
    ...(freed.length
      ? [
          `${freed.join(", ")} ${freed.length > 1 ? "were" : "was"} planned after it and will go on without it. If that is wrong, drop ${freed.length > 1 ? "them" : "it"} too.`,
        ]
      : []),
    `Then: ${then}`,
  ].join("\n");
}

export async function waive(name, words) {
  const root = project();
  const run = current(root);
  if (!words?.trim()) fail("Quote the owner. Only they can accept an open finding.");
  const waits = await update(root, run.id, (next) => {
    if (next.phase === "stopped") fail(STOPPED(next));
    const change = get(next, name);
    const open = openFindings(change);
    if (INACTIVE.includes(change.state)) fail(`${name} is ${change.label.toLowerCase()}.`);
    if (!open.length || !change.head) fail(`${name} has no reviewed version with open findings.`);
    if (!reviewed(change))
      fail(
        `The newest version of ${name} has not been reviewed yet, so there is more than these findings to accept. Wait for its reviewer. If that one has ended: ${text.tl(`retry ${name}${inProgress(change) ? "" : ' "Get the review that is missing."'}`)}`,
      );
    for (const finding of open) Object.assign(finding, { status: "waived", reason: words.trim() });
    change.why = null;
    if (!change.task) return to(change, "passed", "waived");
    // What the lead asked for besides is still to do. A worker that is launched or at work does it anyway.
    if (!["launched", "fix"].includes(change.state)) {
      tell(change, "The owner accepts the open findings. What the lead asked for is still to do.");
      to(change, "fix", "waived");
    }
    return true;
  });
  const out = await go();
  return waits
    ? `The open findings of ${name} are accepted. It lands after its worker has done what you asked for last and that was reviewed. To land the reviewed version without that: ${text.tl(`retry ${name} "Leave it as it was reviewed and run finish."`)}\n\n${out}`
    : out;
}

/** Ends what runs in the checkouts of a change. */
async function stopWork(change) {
  for (const { dir } of [change, ...change.reviewers]) if (dir) await stopJobs(dir);
}

/** What the owner has to know when a command that lands things could not be held back any more. */
const underWay = (places) =>
  `A landing was already under way in ${places.join(" and ")} and may still land what it had or open its pull request. Its go tells how it ended, or the next go if that one was cut off.`;

const openPulls = (run) => run.landings.filter((landing) => landing.state === "open" && landing.pr);
const staysOpen = ({ pr }, until = "") =>
  `${pr} stays open. GitHub still merges it if it is in a merge queue or set to merge automatically. To prevent that, take it out of the queue or turn automatic merging off${until}.`;

export async function stop(why) {
  const root = project();
  const run = current(root);
  const calls = [];
  const stopped = await update(root, run.id, (next) => {
    renew(next); // An answer from before the stop can still be on its way.
    if (next.phase === "draft") return null;
    next.phase = "stopped";
    next.stopped = why?.trim() || null;
    for (const change of next.changes)
      if (inProgress(change) && change.thread && change.thread !== next.lead) calls.push(text.cancelWorker(change));
    return next;
  });
  if (!stopped)
    return `Nothing has started yet. The plan still waits for the owner's OK, and a new plan replaces it: ${text.tl("plan")}\nIt has a new code, so an OK from before this stop does not start it. To show it again: ${text.tl("status")}`;
  for (const change of stopped.changes) await stopWork(change);
  const late = [];
  for (const repo of repos(stopped)) {
    await stopJobs(landingFolder(repo));
    if (await landingNow(root, run.id, repo)) late.push(repo);
  }
  return [
    "Nothing starts or lands until the owner continues it.",
    ...(late.length ? [underWay(late)] : []),
    ...openPulls(loadRun(root, run.id)).map((pull) => staysOpen(pull)),
    ...(calls.length
      ? [
          `Make these calls now to end the work in progress. Commits and files stay where they are.\n\n${calls.join("\n\n")}`,
        ]
      : []),
    STOPPED(stopped),
  ].join("\n\n");
}

/** Moves a run to this thread. T3 wakes whoever launched an agent, so agents of the old lead are replaced. */
export async function take(id) {
  const root = project();
  const me = thread();
  const open = openRuns(root);
  open.forEach(leadOnly);
  const own = open.find((run) => run.lead === me);
  if (own && [undefined, own.id].includes(id)) return `You already lead ${own.id}. Continue with: ${text.tl("go")}`;
  if (own) fail(`You already lead ${own.id}, and a thread leads one run. Take ${id} from another T3 thread.`);
  if (!id && open.length > 1) fail(`Several runs are open here. Take the one that the owner means:\n${offers(open)}`);
  const run = loadRun(root, id ?? open[0]?.id ?? fail("There is no open run here."));
  if (run.phase === "done") fail(`${run.id} is finished.`);
  await update(root, run.id, async (next) => {
    next.lead = me;
    next.leadDir = store.startedIn;
    for (const change of next.changes) {
      if (!inProgress(change) || !(change.thread || change.offeredAt)) {
        change.thread = null; // Should it come back, it goes to a new worker.
        continue;
      }
      await stopWork(change);
      restart(change);
    }
    for (const landing of next.landings) landing.watched = false;
  });
  return `You lead ${run.id} now. Workers of the previous lead stop at their next command, and their commits are kept. New workers continue from them.\n\n${run.phase === "active" ? await go() : overview()}`;
}

// Settings and results

export function config(name, value, { global } = {}) {
  // What applies to every project, and who does the work, can be set before there is a project or it is complete.
  const root = mainCheckout(workingFolder());
  if (!root && !global && !(ROLES.includes(name) && value === undefined)) project();
  const dir = root ?? workingFolder();
  if (name && !(name in SETTINGS))
    fail(`There is no setting "${name}". Settings: ${Object.keys(SETTINGS).join(", ")}.`);
  if (value === undefined) {
    const saved = global ? sharedSettings(dir) : savedSettings(dir);
    return name ? (saved[name] ?? "not set") : listSettings(global ? { saved } : described(root, saved));
  }
  const agents = ROLES.includes(name);
  if (value !== "default") checkSetting(name, value);
  // A setting for every project only has to suit this one when this one is complete without it.
  const strict = root && !agents && (!global || !described(root).trouble);
  const key = `teamlead.${name}`;
  const scope = global ? "--global" : "--local";
  const before = tryGit(dir, "config", scope, "--get", key);
  const write = (text) => git(dir, "config", scope, "--replace-all", key, text);
  const remove = () => tryGit(dir, "config", scope, "--unset-all", key);
  if (value === "default") remove();
  else write(value);
  try {
    if (strict) settings(root);
  } catch (error) {
    if (before.code) remove();
    else write(before.out);
    throw error;
  }
  const said = `${key} is ${value === "default" ? "back to its default" : value}${global ? " for every project" : ""}.`;
  return [said, ...(root ? unmoved(root, name) : [])].join("\n");
}

/** The settings of a project, or what was saved and why the rest cannot be told. */
function described(root, saved) {
  try {
    return settings(root);
  } catch (error) {
    if (!(error instanceof Problem)) throw error;
    return { saved, trouble: error.message };
  }
}

function listSettings(current) {
  const show = (key) => current.saved[key] ?? (Array.isArray(current[key]) ? null : current[key]) ?? "not set";
  const rows = Object.entries(SETTINGS).map(
    ([key, help]) => `${key.padEnd(9)} ${show(key)}${current.saved[key] ? "" : " (default)"}\n          ${help}`,
  );
  return [
    rows.join("\n"),
    ...(current.trouble ? [`What is detected cannot be shown: ${current.trouble}`] : []),
    `Change one: ${text.tl("config NAME VALUE")} (--global for every project, VALUE default to remove it)`,
  ].join("\n\n");
}

/** Says that a run of this thread does not follow a setting that was changed after its plan was shown. */
function unmoved(root, name) {
  const runs = projectsOf(root)
    .flatMap((project) => openRuns(project))
    .filter((run) => run.lead === thisThread() && run.places[root]);
  if (["builder", "reviewer"].includes(name))
    return runs.map((run) =>
      run.phase === "draft"
        ? "The plan you showed keeps the agents in its table. Send it again to change them."
        : `What is already planned keeps its agents. To change them for a change that has not started, send it again: ${text.tl("plan")}`,
    );
  if (!["remote", "base", "land"].includes(name)) return [];
  const saved = savedSettings(root);
  return runs
    .filter((run) => saved[name] && saved[name] !== run.places[root][name])
    .map((run) => {
      const { remote, base, land } = run.places[root];
      const where = `still lands on ${remote ? `${remote}/` : ""}${base} (${land})`;
      return run.phase === "draft"
        ? `The plan you showed ${where}. Send it again to change that.`
        : `The open run ${where}. ${MOVE_RUN}`;
    });
}

const minutes = (from, until) => Math.round((Date.parse(until) - Date.parse(from)) / 60_000);

export function report(id) {
  const root = project();
  const run = loadRun(root, id ?? openRuns(root)[0]?.id ?? listRuns(root)[0]?.id ?? fail("There are no runs here."));
  const landed = run.changes.filter((change) => change.state === "landed");
  const findings = (status) =>
    run.changes.flatMap((change) =>
      change.findings
        .filter((finding) => finding.status === status)
        .map(
          ({ id, title, where, reason, impact }) => `- ${change.id} ${id}: ${title} (${where}). ${reason ?? impact}`,
        ),
    );
  const notes = (key) => run.changes.flatMap((change) => key(change).map((note) => `- ${change.id}: ${note}`));
  const block = (title, rows) => (rows.length ? [`\n${title}`, ...rows] : []);
  const end = landed
    .map((change) => reached(change, "landed"))
    .sort()
    .at(-1);
  const took = end
    ? `, ${minutes(run.approvals[0]?.at ?? run.createdAt, end)} min from approval to the last landing`
    : "";
  const rows = run.changes.map((change) => {
    const spent = timing(change);
    const fixed = change.findings.filter((finding) => finding.status === "fixed").length;
    const why = change.state === "dropped" && change.why ? ` (${change.why})` : "";
    const before = change.state !== "landed" && change.earlier ? ` An earlier version landed: ${change.earlier}.` : "";
    const first = reached(change, "started");
    const last = reached(change, "landed");
    const reviewers = text.reviewedBy(change).map((entry) => entry.agent.model);
    const review = reviewers.length ? `, reviewed by ${reviewers.join(" and ")}` : "";
    const who = change.head ? ` Built by ${change.builder.model}${review}.` : "";
    return `- ${change.title}: ${change.label.toLowerCase()}${change.pr ? ` ${change.pr}` : ""}${why}.${before}${who} Build ${Math.round(spent.build)} min, review ${Math.round(spent.review)}, judge ${Math.round(spent.judge)}, fixes ${Math.round(spent.fix)}${fixed ? ` (${fixed} fixed)` : ""}${first && last ? `, start to landed ${minutes(first, last)} min` : ""}.`;
  });
  return [
    `${run.goal} (${run.id}): ${landed.length} of ${run.changes.length} changes landed${took}.`,
    ...rows,
    ...block("Left for later by the judge", findings("deferred")),
    ...block("Shipped with the owner's OK", findings("waived")),
    ...block(
      "Reviewers also noted",
      notes((change) => change.notes),
    ),
    ...block(
      "Could not be checked in review",
      notes((change) => change.reviewers.flatMap((reviewer) => reviewer.unchecked ?? [])),
    ),
    ...block(
      "Agents that did not answer",
      notes((change) => change.replaced ?? []),
    ),
    ...block(
      "Worktrees that were not removed",
      notes((change) => change.stays ?? []),
    ),
    ...block(
      "Checks that failed once and then passed on the same code",
      (run.flaky ?? []).map((entry) => `- while checking ${entry.change}: ${entry.log}`),
    ),
  ].join("\n");
}

async function finish(root, id, out) {
  await update(root, id, (run) => {
    run.phase = "done";
    run.finishedAt = now();
  });
  const run = loadRun(root, id);
  const behind = repos(run).flatMap((repo) => {
    const { remote, base } = run.places[repo];
    if (!remote || tryGit(repo, "branch", "--show-current").out !== base) return [];
    const count = Number(tryGit(repo, "rev-list", "--count", `HEAD..refs/remotes/${remote}/${base}`).out);
    return count
      ? [
          `The checkout ${repo} is ${plural(count, "commit")} behind ${remote}/${base}. To update it: git -C ${argument(repo)} merge --ff-only --no-overwrite-ignore ${argument(`${remote}/${base}`)}`,
        ]
      : [];
  });
  keepNotesPrivate(root);
  const size = Buffer.byteLength(read(notesOf(root)) ?? "");
  const shorten = size > MEMORY_LIMIT ? `. It is ${size} bytes, so shorten it below ${MEMORY_LIMIT} first` : "";
  return [
    "FINISHED. Tell the owner what landed, in plain words, with the links, and anything below that needs their attention.",
    ...(out.calls.length ? [`First make these calls:\n${out.calls.join("\n")}`] : []),
    ...(out.decisions.length ? [`NEEDS YOU\n${out.decisions.map((entry) => `- ${entry}`).join("\n")}`] : []),
    ...(out.notes.length ? [out.notes.join("\n")] : []),
    report(id),
    ...behind,
    notesStatus(root) !== "private"
      ? text.NO_NOTES
      : `If this run taught something the next lead must know, for example which model suits which work here, add it to ${notesOf(root)}${shorten}. Skip anything Git or this report already records.`,
  ].join("\n\n");
}
