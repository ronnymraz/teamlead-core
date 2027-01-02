// Turns the lead's JSON into changes and picks who builds, reviews and judges each one.
import fs from "node:fs";
import { sep } from "node:path";
import { family, host, parseAgent } from "./config.mjs";
import { fail, mainCheckout, nativePath, now, samePath, tl, within } from "./store.mjs";

const FIELDS = ["id", "title", "do", "accept", "files", "after", "risk", "build", "repo"];
const strings = (value) => Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim());

export function parsePlan(text, run, root) {
  let input;
  try {
    input = JSON.parse(text) ?? {};
  } catch (error) {
    fail(`The plan is not valid JSON: ${error.message}`);
  }
  const problems = [];
  if (run && input.land && !input.changes) input.changes = []; // Only another way of landing for a run in progress.
  const unknown = Object.keys(input).filter((key) => !["goal", "changes", "land"].includes(key));
  if (unknown.length) problems.push(`Unknown fields: ${unknown.join(", ")}.`);
  const goal = input.goal?.trim?.();
  if (!run && !goal) problems.push("goal is missing.");
  if (run && goal && goal !== run.goal)
    problems.push(
      `Leave goal out to add to this run. The owner approved "${run.goal}". For another goal, end this run and start a new one.`,
    );
  if (input.land && !["pr", "ask", "push", "local"].includes(input.land))
    problems.push("land must be pr, ask, push or local.");
  if (!Array.isArray(input.changes) || !(input.changes.length || (run && input.land)))
    fail([...problems, "changes must list at least one change."].join("\n"));
  const ids = input.changes.map((change) => change.id);
  const known = new Set([...ids, ...(run?.changes.map((change) => change.id) ?? [])]);
  for (const change of input.changes) {
    const say = (text) => problems.push(`${change.id ?? "A change"}: ${text}`);
    const extra = Object.keys(change).filter((key) => !FIELDS.includes(key));
    if (extra.length) say(`unknown fields ${extra.join(", ")}.`);
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(change.id ?? ""))
      say("id needs lowercase letters, digits and dashes, for example rss-feed.");
    if (ids.filter((id) => id === change.id).length > 1) say("id is used twice.");
    if (!change.title?.trim?.() || change.title.length > 100) say("title needs 1 to 100 characters.");
    if (!(change.do?.trim?.().length >= 20) || change.do.length > 12_000)
      say("do needs 20 to 12,000 characters. It is all the worker gets, so include what, why, where and the traps.");
    if (!strings(change.accept) || !change.accept.length) say("accept needs at least one observable result.");
    if (change.files !== undefined && !strings(change.files)) say("files must be a list of paths.");
    if (change.after !== undefined && !strings(change.after)) say("after must be a list of change ids.");
    for (const id of change.after ?? [])
      if (!known.has(id) || id === change.id) say(`after names "${id}", which is not another change in this run.`);
    if (change.risk !== undefined && !["high", "normal"].includes(change.risk)) say("risk must be high or normal.");
    if (change.repo !== undefined) {
      const repo = typeof change.repo === "string" && mainCheckout(change.repo);
      if (!repo || !samePath(repo, fs.realpathSync.native(nativePath(change.repo))))
        say(`repo ${change.repo} is not the main checkout of a Git repository.`);
      else change.repo = repo;
    }
  }
  if (problems.length) fail(problems.join("\n"));
  const changes = input.changes.map((change) => ({
    id: change.id,
    title: change.title.trim(),
    do: change.do.trim(),
    accept: change.accept,
    files: change.files ?? [],
    after: [...new Set(change.after ?? [])],
    risk: change.risk ?? (RISKY_TEXT.test([change.title, ...(change.files ?? [])].join(" ")) ? "high" : null),
    build: change.build ?? null,
    repo: change.repo ?? root,
    state: "planned",
    attempt: 1,
    round: 0,
    submitted: 0,
    reviewers: [],
    findings: [],
    notes: [],
    directions: [],
    told: 0, // How many of them its worker has been given to do.
    log: [[now(), "planned"]],
  }));
  return { goal, land: input.land, changes };
}

/** Changes ordered so that each one comes after everything it builds on. */
export function inOrder(changes) {
  const done = [];
  const left = [...changes];
  while (left.length) {
    const next = left.findIndex((change) => change.after.every((id) => !left.some((other) => other.id === id)));
    if (next < 0)
      fail(`These changes wait for each other: ${left.map((change) => change.id).join(", ")}. Remove one "after".`);
    done.push(...left.splice(next, 1));
  }
  return done;
}

/** Pairs of changes that list the same file and could run at the same time. */
export function overlaps(changes) {
  const before = (a, b) =>
    b.after.some((id) => id === a.id || before(a, changes.find((change) => change.id === id) ?? { after: [] }));
  const found = [];
  for (const [index, a] of changes.entries())
    for (const b of changes.slice(index + 1)) {
      const shared =
        samePath(a.repo, b.repo) &&
        a.files.filter((file) => b.files.some((other) => inside(file, other) || inside(other, file)));
      if (shared?.length && !before(a, b) && !before(b, a))
        found.push(`${a.id} and ${b.id} both list ${shared.join(", ")}`);
    }
  return found;
}
const inside = (path, folder) => within(folder, path);

const AUTH = "auth(?:n|z|entic\\w*|ori[sz]\\w*)?";
const RISKY_TEXT = new RegExp(
  `\\b(${AUTH}|log-?in|password|credential|secret|encrypt|permission|billing|payments?|stripe|refund|invoic\\w*|migrat\\w*|delete (all|user|account|data))\\b`,
  "i",
);
const RISKY_PATH = new RegExp(
  `(^|[/_.-])(${AUTH}|login|oauth|password|credentials?|secrets?|crypto|permissions?|billing|payments?|stripe|refunds?|invoices?|migrations?)([/_.-]|$)|\\.sql$`,
  "i",
);
/** Check the original spelling too. Splitting useAuth helps, but splitting CMakeLists can hide a match. */
export const matchesPath = (pattern, path) =>
  pattern.test(path) || pattern.test(path.replace(/([a-z])([A-Z])/g, "$1-$2"));

/** Files whose names say that they guard access, money or stored data. useAuth.ts counts like use-auth.ts. */
export const riskyPaths = (files) => files.filter((file) => matchesPath(RISKY_PATH, file.split(sep).join("/")));

/**
 * Whether the files that a change touches call for a second reviewer. A plan that says normal has decided about the
 * files and folders that it names, and about no others.
 */
export const turnsRisky = ({ risk, files }, touched) =>
  risk !== "high" && riskyPaths(touched).some((file) => risk === null || !files.some((area) => inside(file, area)));

/**
 * Picks agents for a change. A reviewer comes from another maker than the builder, and a judge from a third one,
 * when the lists offer that. Otherwise the best remaining choice is used and marked, so the plan shows it.
 */
export function assign(change, settings) {
  if (!settings.builder.length || !settings.saved.reviewer || !settings.saved.judge)
    fail(`No agents are configured yet. Call orchestrator_capabilities once, choose models, and save them for all projects:
  ${tl('config --global builder "codex gpt-6.3-astra high, claudeAgent claude-opus-5-6 high"')}
  ${tl('config --global reviewer "claudeAgent claude-opus-5-6 high, codex gpt-6.3-astra high, antigravity gemini-4-neon high"')}
  ${tl('config --global judge "antigravity gemini-4-neon high, codex gpt-6.3-astra high, claudeAgent claude-opus-5-6 high"')}
You choose one of the builders for each change, and the first is the default. Reviewers and judges are listed best first. TeamLead takes them from other makers than the builder.`);
  if (change.build === "lead") change.builder = { provider: "lead", model: "the lead", family: host(), options: {} };
  else change.builder = change.build ? parseAgent(change.build) : settings.builder[0];
  change.reviewers = [];
  if (settings.reviewer.length) {
    addReviewer(change, settings, "reviewer");
    if (change.risk === "high") addReviewer(change, settings, "risk");
    change.judge = settings.judge.length ? { agent: judgeOf(change, settings, [change.reviewers[0]]), tries: 1 } : null;
  }
  if (change.stage === "judge") change.stage = "review"; // New reviewers read the whole change.
}

/** Who would review a change besides those who already do, if anyone. */
export const nextReviewer = (change, settings) =>
  prefer(settings.reviewer, [change.builder, ...change.reviewers.map((reviewer) => reviewer.agent)]);

export function addReviewer(change, settings, slot) {
  const agent = nextReviewer(change, settings);
  if (!agent) return; // The project's own review was turned off since this change was planned.
  change.reviewers.push({ slot, agent, tries: 1, same: family(agent) === family(change.builder), pending: true });
}

/** Who decides about findings: nobody from the maker of the author or, as far as the list allows, of who reported them. */
export const judgeOf = (change, settings, reporters) =>
  prefer(settings.judge, [change.builder, ...reporters.map((reviewer) => reviewer.agent)]);

/** The first candidate from a maker that is not in use, dropping the least important conflict first, if there is any. */
function prefer(candidates, used) {
  for (let keep = used.length; keep > 0; keep--) {
    const taken = used.slice(0, keep).map(family);
    const match = candidates.find((agent) => !taken.includes(family(agent)));
    if (match) return match;
  }
  return candidates[0];
}

/** The next reviewer or judge to try after one ended without an answer. Others who take part are avoided if possible. */
export function nextAgent(current, candidates, builder, others) {
  const key = (agent) => `${agent.provider} ${agent.model}`;
  const index = candidates.findIndex((agent) => key(agent) === key(current));
  const rest = [...candidates.slice(index + 1), ...candidates.slice(0, Math.max(index, 0))];
  const outside = rest.filter((agent) => family(agent) !== family(builder));
  return outside.length ? prefer(outside, others) : current;
}
