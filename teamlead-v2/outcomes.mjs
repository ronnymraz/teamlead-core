import { EFFORT_KEYS, matchesModel } from "./model-identity.mjs";
import { isDeepStrictEqual as same } from "node:util";
import { hash } from "./files.mjs";
import { attemptIndex, cluster, pathLike, runsOf, summary as sanitized } from "./incidents.mjs";
import { integrationStatus, lastCheck } from "./integration.mjs";

// One verified row per comparable assignment, identified across sessions by id.
// model, providerInstanceId and options describe actual execution. A repeated
// delivery cannot vote twice, and conflicting deliveries need human resolution.
// costUsd is optional. An unreported cost is unknown and is never counted as zero.
export const MIN_SAMPLES = 3;
export { EFFORT_KEYS };
const text = (v) => typeof v === "string" && v.trim() !== "";
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const price = (v) => (Number.isFinite(v) && v >= 0 ? v : null);

function optionsFor(value, defaults) {
  if (!value || typeof value !== "object") return null;
  const pairs = Array.isArray(value) ? value.map((o) => [o?.id, o?.value]) : Object.entries(value);
  if (
    new Set(pairs.map(([id]) => id)).size !== pairs.length ||
    !pairs.every(([id, v]) => text(id) && id === id.trim() && (typeof v === "boolean" || text(v)))
  )
    return null;
  return { ...defaults, ...Object.fromEntries(pairs) };
}

export function outcomeIndex(history, { role, complexity, taskType, providers = [] }) {
  const key = (provider, model) => JSON.stringify([provider, model]);
  const defaults = new Map();
  for (const provider of providers)
    for (const model of provider.models) {
      defaults.set(
        key(provider.id, model.id),
        Object.fromEntries(
          model.options
            .filter((o) => o.values.includes(o.default) && o.default !== undefined)
            .map((o) => [o.id, o.default]),
        ),
      );
    }
  const records = new Map();
  let missing = 0;
  for (const row of history ?? []) {
    if (!text(row?.id)) {
      missing++;
      continue;
    }
    const old = records.get(row.id);
    if (old === null) continue;
    const costUsd = old?.costUsd ?? price(row.costUsd);
    const canonical = {
      ...row,
      options: optionsFor(row.options, defaults.get(key(row.providerInstanceId, row.model))),
      costUsd,
    };
    // A redelivery may add or omit the cost. It cannot change a reported one.
    const agrees =
      old === undefined ||
      (same({ ...old, costUsd }, canonical) && [null, costUsd].includes(price(row.costUsd)));
    records.set(row.id, agrees ? canonical : null);
  }

  const groups = new Map();
  for (const row of records.values()) {
    if (
      row?.verified !== true ||
      !text(row.providerInstanceId) ||
      !text(row.model) ||
      !text(row.role) ||
      !text(row.complexity) ||
      (taskType != null && !text(row.taskType))
    ) {
      missing++;
      continue;
    }
    if (row.role !== role || row.complexity !== complexity || row.taskType !== taskType) continue;
    const id = key(row.providerInstanceId, row.model);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(row);
  }

  function summary(provider, model, options) {
    const requested = optionsFor(options, defaults.get(key(provider, model)));
    const stats = {
      sampleSize: 0,
      accepted: 0,
      firstPass: 0,
      correctionRounds: 0,
      avoidableInterventions: 0,
      outages: 0,
      missing: 0,
      unpriced: 0,
    };
    let costUsd = 0;
    for (const row of groups.get(key(provider, model)) ?? []) {
      if (row.outcome === "outage" || row.outage === true) {
        stats.outages++;
        continue;
      }
      if (
        !row.options ||
        typeof row.options !== "object" ||
        Array.isArray(row.options) ||
        !["accepted", "rejected"].includes(row.outcome) ||
        !count(row.corrections) ||
        !count(row.avoidableInterventions)
      ) {
        stats.missing++;
        continue;
      }
      if (!same(row.options, requested)) continue;
      stats.sampleSize++;
      stats.correctionRounds += row.corrections;
      stats.avoidableInterventions += row.avoidableInterventions;
      if (row.costUsd === null) stats.unpriced++;
      else costUsd += row.costUsd;
      if (row.outcome === "accepted") {
        stats.accepted++;
        if (!row.corrections && !row.avoidableInterventions) stats.firstPass++;
      }
    }
    return {
      ...stats,
      costUsd: stats.sampleSize && !stats.unpriced ? costUsd : null,
      interventionsPerTask: stats.sampleSize
        ? stats.avoidableInterventions / stats.sampleSize
        : null,
      sufficient: stats.sampleSize >= MIN_SAMPLES,
    };
  }
  return { summary, missing };
}

// Use a neutral baseline for sparse samples. Among equally reliable candidates
// prefer fewer interventions and correction rounds per assignment.
export function outcomeRank(stats) {
  if (!stats.sufficient) return [0.5, 0, 0];
  return [
    (stats.firstPass + stats.accepted) / (2 * stats.sampleSize),
    -stats.interventionsPerTask,
    -stats.correctionRounds / stats.sampleSize,
  ];
}

function check(ok, reason = "Invalid record") {
  if (!ok) throw Error(reason);
}

const levels = ["low", "medium", "high"];
const key = (...parts) => JSON.stringify(parts);

// Recorded session names are typed or copied, so one can lose its Z, gain an offset, drop
// digits or drift. The start time is read as a range as wide as its missing digits.
const drift = 5 * 60 * 1000;
function startRange(text) {
  const [, date, hour, , minute, second, fraction, zone = "Z"] =
    text.match(
      /(\d{4}-\d\d-\d\d)[T ](\d\d)([:-])(\d\d)(?:\3(\d\d)(?:[.,](\d+))?)?\s*(Z|[+-]\d\d:?\d\d)?/i,
    ) ?? [];
  if (!date) return null;
  const digits = (fraction ?? "").slice(0, 3);
  const from = Date.parse(
    `${date}T${hour}:${minute}:${second ?? "00"}.${digits.padEnd(3, "0")}` +
      zone.toUpperCase().replace(/^([+-]\d\d):?/, "$1:"),
  );
  if (Number.isNaN(from)) return null;
  const width = second === undefined ? 60000 : 10 ** (3 - digits.length);
  return { from, to: from + width };
}

// List the known sessions a recorded name could mean. An exact name means only itself. A
// partial binding means every session of that lead unless the start time settles it.
function sessionReader(names) {
  const known = names.map((session) => {
    const [, binding, start] = session.match(/^([a-f0-9]{64})(?:\/(.+))?$/) ?? [];
    return { session, binding, start: Date.parse(start) };
  });
  return (text) => {
    if (names.includes(text)) return [text];
    const tokens = text.toLowerCase().match(/[a-f0-9]{8,}/g) ?? [];
    const lead = known.filter(
      ({ binding }) =>
        binding && tokens.some((token) => binding.includes(token) || token.includes(binding)),
    );
    const range = startRange(text);
    const starting = (list, slack = 0) =>
      list.filter(({ start }) => range && start >= range.from - slack && start < range.to + slack);
    let found = starting(lead.length ? lead : known);
    if (!found.length) found = lead;
    // A complete binding of another lead names a different session, not a drifted one.
    if (!found.length && !fullBinding.test(text)) found = starting(known, drift);
    return found.map(({ session }) => session);
  };
}
const fullBinding = /[a-f0-9]{64}/i;

// Everything exported is an identifier. Prose, paths and credentials never qualify.
function identifier(value, pattern, limit) {
  try {
    return pattern.test(value) && !!sanitized(value, limit);
  } catch {
    return false;
  }
}
const isTask = (v) => text(v) && identifier(v, /^[\w-]+$/, 128);
const isRoute = (v) => text(v) && identifier(v, /^\w[\w.:/@+[\]-]*$/, 128) && !pathLike(v);
// A task type is a short category such as api or mobile/ios, not a description.
const isTaskType = (v) =>
  text(v) && identifier(v, /^[a-z0-9]+(?:[-_./][a-z0-9]+){0,3}$/i, 48) && !pathLike(v);

const settings = new Set([
  ...EFFORT_KEYS,
  "contextWindow",
  "context_window",
  "fastMode",
  "fast_mode",
  "tier",
  "serviceTier",
  "service_tier",
  "verbosity",
]);
const setting =
  /^(?:none|off|on|auto|default|adaptive|minimal|low|medium|normal|standard|high|xhigh|max|ultra|fast|priority|flex|\d{1,4}(?:\.\d)?[km])$/i;
const sensitive =
  /key|token|secret|pass|pwd|credential|auth|cookie|bearer|private|cert|signature|session|account|user|mail|header|prompt|note|comment|url|path/;

// An option is exported only when it was approved for this attempt from the live
// catalog, or when both its name and its value are known execution settings.
function safeOption([id, value], approved) {
  if (!identifier(id, /^[a-z][\w.-]*$/i, 48)) return false;
  if (sensitive.test(id.toLowerCase().replace(/[^a-z]/g, ""))) return false;
  if (typeof value !== "boolean" && !identifier(value, /^\w[\w.+-]*$/, 40)) return false;
  if (Object.hasOwn(approved, id) && approved[id] === value) return true;
  return settings.has(id) && (typeof value === "boolean" || setting.test(value));
}

// The evidence belongs to the result now on the task. The same commit recorded again
// in this attempt is a new result.
function bound(task, event) {
  const { key, resultRev } = task.attempts.at(-1);
  return (
    event.id === task.id &&
    event.attempt === key &&
    event.commit === task.commit &&
    (resultRev == null || event.rev > resultRev)
  );
}

// An upstream change can clear a blocked state before the retry, which then costs no
// recorded correction. Count every replaced result that still had a failure.
function correctionRounds(task) {
  check(count(task.corrections));
  const failed = new Map();
  const result = (e) => key(e.attempt, e.commit);
  for (const e of task.checks) if (!bound(task, e)) failed.set(result(e), !e.pass);
  for (const e of task.reviews)
    if (!bound(task, e) && e.reject && !task.resolved?.includes(e.key)) failed.set(result(e), true);
  return Math.max(task.corrections, [...failed.values()].filter(Boolean).length);
}

// Core records a cancellation without native IDs only after confirming no launch.
const contributed = (a) =>
  a.state !== "cancelled" ||
  runsOf(a).some((run) => run.taskId || run.runId) ||
  !!(a.childThreadId || a.remoteChild || a.executedModel || a.metrics);

// Every run that worked on the assignment shares its cost and corrections, so each one
// must report the same settings. The attempt keeps only its last report. Events keep
// the settings of every run. Returns null when a run has no confirmed settings.
function executions(task, events) {
  const found = new Map();
  for (const a of task.attempts.filter(contributed)) {
    const runs = runsOf(a);
    const reports = new Map(runs.map((run) => [run, { models: [], options: [] }]));
    const add = (run, { executedModel, actualOptions }) => {
      if (executedModel == null && actualOptions == null) return;
      const report = reports.get(run);
      check(report);
      if (executedModel != null) report.models.push(executedModel);
      if (actualOptions != null) report.options.push(optionsFor(actualOptions));
    };
    let latest = a;
    for (const e of events) {
      if (e.id !== task.id || e.attempt !== a.key) continue;
      const native = e.op === "reconcile" ? e.native : e.followup;
      let run = e.taskId ? a : latest;
      if (native) {
        const runId = e.legacyRun?.runId ?? native.childRunId ?? native.runId;
        const matching = runs.filter((item) => item.taskId === native.taskId);
        run = matching.length > 1 ? matching.find((item) => item.runId === runId) : matching[0];
      }
      if (e.followup) latest = run;
      add(run, e);
    }
    if (runs.length === 1) add(a, a);
    for (const { models, options } of reports.values()) {
      if (!models.length || !options.length || !models.every(text) || options.includes(null))
        return null;
      for (const model of models)
        for (const option of options) {
          const catalogModel = matchesModel(a, model, option) ? a.target.model : model;
          const entry = [a.target.providerInstanceId, catalogModel, option];
          found.set(key(...entry.slice(0, 2), Object.entries(option).sort()), entry);
        }
    }
  }
  return [...found.values()];
}

// Reasons an assignment is not evidence about the model that ran it.
function unusable(board, task, linked, corrections) {
  const latest = task.attempts.at(-1);
  if (linked.some(({ row }) => row.classification === "unknown")) return "unknown cause";
  if (["failed", "cancelled"].includes(latest.state))
    return linked.some((e) => e.attempt === latest.key && e.row.classification === "infrastructure")
      ? "infrastructure"
      : "no result";
  // An outage or flaky check can cause a correction. Its share cannot be separated.
  if (
    (corrections || task.state !== "accepted") &&
    linked.some(
      ({ row, attempt }) =>
        ["infrastructure", "flaky-check"].includes(row.classification) &&
        task.attempts.some((a) => a.key === attempt && a.state === "completed"),
    )
  )
    return "infrastructure";
  if (latest.state !== "completed" || task.stale || task.hold) return "not settled";
  // Core verifies a review of an implementation. Nothing verifies the review itself.
  if (task.assignment.role !== "implementation") return "no independent check of this role";
  const tested = lastCheck(task);
  // A board that is not open reports only that work stopped. Closing it answers no evidence
  // request and runs no check, so read the state that these left behind.
  const { localAccepted, objections, review, ready, action } = integrationStatus(
    { ...board, phase: "open" },
    task.id,
  );
  if (task.state === "accepted") {
    if (
      !localAccepted ||
      tested?.pass !== true ||
      !text(tested.proof) ||
      !task.decisions.some((e) => e.op === "accept" && bound(task, e) && text(e.reason))
    )
      return "acceptance not verified";
    if (objections.length || !review) return "no current independent review";
    // Core decides which required checks and evidence requests still block this result.
    return ready ? null : "unresolved evidence or required check";
  }
  const upstream = (id) => board.tasks.find((t) => t.id === id);
  if (
    task.state !== "blocked" ||
    board.phase !== "closed" ||
    // Every remaining objection waits for its reviewer, so the rejection is not settled.
    action === "clarify" ||
    !task.deps.every(
      (id) =>
        upstream(id)?.state === "accepted" &&
        !upstream(id).stale &&
        task.pins[id] === upstream(id).commit,
    ) ||
    !(
      (tested?.pass === false && text(tested.proof)) ||
      task.reviews.some((e) => e.reject && bound(task, e) && !task.resolved?.includes(e.key))
    )
  )
    return "not settled";
  return null;
}

// One source event is one intervention, and so are repeated reminders about one cause in
// one attempt, whichever identifier or wording each delivery used.
function interventions(linked) {
  return cluster(
    linked
      .filter(({ row }) => row.classification === "avoidable-correction")
      .map(({ row, attempt }) => [
        key("source", attempt, row.sourceEvent ?? row.id),
        key("cause", attempt, row.group),
      ]),
  ).length;
}

function readLabels(labels) {
  check(Array.isArray(labels), "Supply labels as a list");
  const named = new Map();
  for (const label of labels) {
    const { session, task, complexity, taskType, ...unknown } = label ?? {};
    check(
      text(session) &&
        text(task) &&
        levels.includes(complexity) &&
        (taskType === undefined || isTaskType(taskType)) &&
        !Object.keys(unknown).length &&
        !named.has(key(session, task)),
      "Supply one label with session, task, complexity and an optional short taskType identifier per assignment",
    );
    named.set(key(session, task), { complexity, taskType });
  }
  return named;
}

// Build selection history from settled assignments, their correction counts, linked
// incidents and reported execution settings. sessions is [{session, state}] with the
// incidentSession identity. Boards do not record task complexity, so each assignment
// needs a label {session, task, complexity, taskType?} before it becomes a row. others
// lists archived and unavailable sessions, by identity or by binding alone.
export function deriveOutcomes(sessions, incidents, labels = [], others = []) {
  const named = readLabels(labels);
  const relevant = incidents.filter((row) => row.status !== "excluded");
  const read = sessionReader([...sessions.map(({ session }) => session), ...others]);
  const meant = new Map(relevant.map((row) => [row, read(row.session)]));
  const resolved = new Set();
  const history = [];
  const unlabeled = [];
  const excluded = [];
  for (const { session, state } of sessions) {
    const index = attemptIndex(state.tasks);
    const links = new Map();
    for (const row of incidents.filter((item) => item.session === session)) {
      const link = index.get(row.attempt);
      if (!link) continue;
      resolved.add(row);
      if (!links.has(link.task)) links.set(link.task, []);
      links.get(link.task).push({ row, attempt: link.attempt });
    }
    // An unresolved incident can belong to any assignment here. So can one whose session
    // name is incomplete or altered but could still mean this session.
    const unresolved = relevant.some(
      (row) => !resolved.has(row) && meant.get(row).includes(session),
    );
    const loose = relevant.filter(
      (row) => !meant.get(row).length && !fullBinding.test(row.session),
    );
    // An unknown session name with a matching attempt could mean this assignment.
    const unclear = (task) => loose.some((row) => index.get(row.attempt)?.task === task);
    let events;
    try {
      events = (state.history ?? [])
        .map((item) => JSON.parse(item.payload))
        .filter((e) => e.op === "observe" || e.op === "reconcile");
    } catch {
      // Without the events no execution can be confirmed.
      events = null;
    }
    for (const task of state.tasks) {
      const label = named.get(key(session, task?.id));
      named.delete(key(session, task?.id));
      if (!Array.isArray(task?.attempts) || !task.attempts.length) continue;
      const linked = links.get(task) ?? [];
      const exclude = (reason) =>
        excluded.push({
          session,
          task: isTask(task.id) ? task.id : "unsafe-" + hash(String(task.id)).slice(0, 16),
          reason,
        });
      let corrections;
      let runs;
      let reason;
      try {
        check(events);
        corrections = correctionRounds(task);
        reason = unusable(state, task, linked, corrections);
        if (!reason) {
          runs = executions(task, events);
          if (!runs) reason = "execution settings not confirmed";
          else if (runs.length !== 1) reason = "more than one execution setting";
          else if (unresolved || unclear(task)) reason = "unresolved incident link";
        }
      } catch {
        reason = "unreadable record";
      }
      if (reason) {
        exclude(reason);
        continue;
      }
      const [[providerInstanceId, model, options]] = runs;
      const approved = optionsFor(task.attempts.at(-1).target.options) ?? {};
      if (
        !isRoute(providerInstanceId) ||
        !isRoute(model) ||
        !Object.entries(options).every((option) => safeOption(option, approved))
      ) {
        exclude("unsafe execution settings");
        continue;
      }
      const { role } = task.assignment;
      const complexity = task.assignment.complexity ?? label?.complexity;
      const taskType = task.assignment.taskType ?? label?.taskType;
      if (
        !isTask(task.id) ||
        ![undefined, ...levels].includes(complexity) ||
        (taskType !== undefined && !isTaskType(taskType))
      ) {
        exclude("unsafe label");
        continue;
      }
      check(
        !label ||
          (label.complexity === complexity && [undefined, taskType].includes(label.taskType)),
        "Label differs from the approved assignment",
      );
      if (!complexity) {
        unlabeled.push({ session, task: task.id });
        continue;
      }
      // An attempt keeps the metrics of its last run, so a follow-up hides earlier cost.
      const costs = task.attempts
        .filter(contributed)
        .map((a) => (a.followups?.length ? null : price(a.metrics?.costUsd)));
      history.push({
        id: hash(key(session, task.id)),
        verified: true,
        role,
        complexity,
        ...(taskType !== undefined && { taskType }),
        providerInstanceId,
        model,
        options,
        outcome: task.state === "accepted" ? "accepted" : "rejected",
        corrections,
        avoidableInterventions: interventions(linked),
        costUsd: costs.includes(null) ? null : costs.reduce((sum, cost) => sum + cost, 0),
      });
    }
  }
  check(!named.size, "Label names an unknown assignment");
  // An unlinked incident cannot be charged to a model. Report it so the link can be fixed.
  return {
    history,
    unlabeled,
    excluded,
    unlinkedIncidents: relevant.filter((row) => !resolved.has(row)).map((row) => row.id),
  };
}
