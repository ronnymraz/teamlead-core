// What each change is doing and what happens next, in plain words. Pure functions over a run.
import { isDeepStrictEqual } from "node:util";

/** Moves a change to a state and remembers when. */
export function to(change, state, event = state) {
  change.state = state;
  change.log.push([new Date().toISOString(), event]);
}

export const INACTIVE = ["landed", "dropped"];
/** Whether the owner agreed to where and how the changes of a repository land. */
export const agreed = (run, repo) => isDeepStrictEqual(run.places[repo], run.agreed[repo]);
/** Why a change has to wait for the owner's OK, or null. Everything else goes on meanwhile. */
export const question = (run, change) => {
  if (change.asks) return "high risk that was not in the approved plan";
  return agreed(run, change.repo) ? null : "the way or place of landing was not in the approved plan";
};
/** The changes that the owner has not agreed to yet. In a draft that is all of them. */
export const unapproved = (run) =>
  run.changes.filter((change) => !INACTIVE.includes(change.state) && question(run, change));
/** Names the plan that waits for an OK. Its number never comes back, so an answer to an earlier plan is recognized. */
export const planCode = (run) => `${run.id.slice(-4)}-${run.revision ?? 1}`;
/**
 * Everything that an OK would agree to now, with all that it builds on. A change that is planned again is another one,
 * whatever it says, and so is one with new direction from the lead. Building, reviewing and landing change nothing here.
 */
export const proposal = (run) => {
  const work = (change) => [
    change.id,
    change.log[0][0],
    change.state === "dropped",
    change.risk,
    change.directions.length,
    change.after.map((id) => work(run.changes.find((other) => other.id === id))),
  ];
  return unapproved(run).map((change) => [
    ...work(change),
    question(run, change),
    change.builder,
    change.reviewers.length,
    run.places[change.repo],
  ]);
};
/** Makes every answer that was given so far, and the leave to decide, one for an earlier plan. */
export function renew(run) {
  run.revision = (run.revision ?? 1) + 1;
  delete run.allowed;
}
export const inProgress = (change) => ["launched", "building", "review", "judge", "fix"].includes(change.state);
export const finished = (run) => run.changes.every((change) => INACTIVE.includes(change.state));
export const openFindings = (change) => change.findings.filter((finding) => finding.status === "open");
/** Whether the lead wants something that the worker has not been given to do yet. */
export const undelivered = (change) => change.told < change.directions.length;
export const waitingOn = (run, change) =>
  change.after.filter((id) => !["passed", ...INACTIVE].includes(run.changes.find((other) => other.id === id).state));
export const landingOf = (run, change) =>
  run.landings.find((landing) => landing.state === "open" && landing.members.some((member) => member.id === change.id));

/** The landings of a repository whose content is on the base branch, but not their commits. */
export const squashes = (run, repo) => run.landings.filter((landing) => landing.repo === repo && landing.squashed);

export const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
const LANDING = {
  checking: ["Landing", "Checking it together with the current base branch"],
  sent: ["Landing", "On its way to the base branch"],
  ci: ["Landing", "The pull request's checks are running"],
  ask: ["Waiting for you", "Merge the pull request or tell the lead to"],
  blocked: ["Needs the lead", "The pull request cannot merge yet"],
  closing: ["Landing", "A new pull request takes the place of the open one"],
  waiting: ["Landing", "Its pull request waits for a new version of another change in it"],
};

function view(run, change) {
  const open = openFindings(change).length;
  switch (change.state) {
    case "planned": {
      const waiting = waitingOn(run, change);
      if (run.phase === "draft") return ["Planned", "Starts after the plan is approved"];
      if (question(run, change)) return ["Waiting for you", `Starts after your OK: ${question(run, change)}`];
      return waiting.length
        ? ["Waiting", `Starts after ${waiting.join(", ")}`]
        : ["Waiting", change.held ?? "Starts when there is room"];
    }
    case "launched":
      return ["Starting", "The lead launches its worker"];
    case "building":
      return ["Building", "Then TeamLead checks the diff to decide what needs testing and review"];
    case "review":
      return change.round
        ? ["In review", "The reviewer checks the fix"]
        : ["In review", "An independent reviewer reads the final diff"];
    case "judge": {
      const undecided = openFindings(change).filter((finding) => !finding.decision).length;
      return ["In review", `A judge decides whether ${plural(undecided, "finding")} must be fixed`];
    }
    case "fix":
      return ["Fixing", change.task ? brief(change.task) : plural(open, "finding") + " to fix"];
    case "passed": {
      if (question(run, change)) return ["Waiting for you", `Lands after your OK: ${question(run, change)}`];
      const { status, pr } = landingOf(run, change) ?? {};
      if (status === "blocked" && !pr) return ["Needs the lead", "It cannot land yet"];
      const waiting = waitingOn(run, change);
      const open = run.landings.find((landing) => landing.state === "open" && landing.repo === change.repo)?.pr;
      if (!waiting.length && open && run.places[change.repo].land === "ask") waiting.push(open); // Nothing joins it.
      return LANDING[status] ?? ["Ready", waiting.length ? `Lands after ${waiting.join(", ")}` : "Lands next"];
    }
    case "landed":
      return ["Landed", change.pr ?? ""];
    case "stuck":
      return ["Needs the lead", change.why];
    default:
      return ["Dropped", change.why ?? ""];
  }
}

/** The beginning of a longer text. Direction from the lead can fill a page. */
const brief = (text) => (text.length > 160 || text.includes("\n") ? text.split("\n")[0].slice(0, 157) + "..." : text);

const phases = { draft: "Waiting for your approval", active: "Working", stopped: "Stopped", done: "Finished" };

/** Stores what follows from the rest with the run, so the dashboard shows exactly what the lead sees. */
export function describe(run) {
  run.label = phases[run.phase];
  run.asks = run.phase !== "draft" && unapproved(run).length > 0;
  for (const change of run.changes) [change.label, change.next] = view(run, change);
}

const minutes = (from, to) => Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 60_000));
export const age = (at) => {
  const value = minutes(at, new Date().toISOString());
  return value < 1 ? "just now" : value < 120 ? `${value} min ago` : `${Math.round(value / 60)} h ago`;
};

/** When a change first reached an event. */
export const reached = (change, event) => change.log.find(([, name]) => name === event)?.[0];

/** Remembers a check that failed and then passed on the same code. Everyone who uses its result reports it. */
export const flaked = (run, change, log) => {
  if (!run.flaky?.some((entry) => entry.log === log)) (run.flaky ??= []).push({ change, log });
};

/** The last time anyone working on a change ran a command. */
export const lastSign = (change) =>
  [change.seenAt, change.judge?.startedAt, ...change.reviewers.map((entry) => entry.startedAt), change.log.at(-1)[0]]
    .filter(Boolean)
    .sort()
    .at(-1);

/** Minutes a change spent in each kind of work, from its event log. */
export function timing(change) {
  const spent = { build: 0, review: 0, judge: 0, fix: 0, landing: 0 };
  const phase = { started: "build", review: "review", judge: "judge", fix: "fix", passed: "landing" };
  for (const [index, [at, event]] of change.log.entries()) {
    const next = change.log
      .slice(index + 1)
      .find(([, name]) => phase[name] || ["landed", "stuck", "dropped", "launched"].includes(name));
    if (phase[event] && next) spent[phase[event]] += (Date.parse(next[0]) - Date.parse(at)) / 60_000;
  }
  return spent;
}

export function summary(run) {
  const rows = run.changes.map((change) => {
    const active = inProgress(change) && change.thread ? ` (last active ${age(lastSign(change))})` : "";
    return `- ${change.id}: ${change.label}. ${change.next}${active}`.replace(/[. ]+$/, "");
  });
  return [`${run.goal} (${run.id}): ${run.label.toLowerCase()}`, ...rows].join("\n");
}
