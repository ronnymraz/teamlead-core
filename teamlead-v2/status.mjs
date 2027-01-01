import { protocol } from "./protocol.mjs";
import { deferralSummary } from "./deferral.mjs";
import { matchesModel } from "./model-identity.mjs";
// One status contract for lead chat, dashboard fixtures and the read-only observer.
//
//   statusSnapshot(board, { now, since, changeLimit, after, taskLimit })
//   formatStatus(snapshot)       text summary on demand
//   formatTransitions(snapshot)  meaningful changes only, or "" when there are none
//   formatReport(snapshot)       both together, with the current state stated once
//   parseStatusRequest(input)    strict check of the options a remote caller may set
//
// Everything here is pure. The caller reads the board and supplies the clock. A snapshot
// holds identifiers, enums, counts, commits and timestamps only. Titles, goals, reasons,
// questions, proofs, findings, branches, paths and native T3 IDs never enter it.
//
// "unknown" means the board cannot establish the value. null means it does not apply.
// "withheld" means a value exists but is not a safe identifier. An unsafe task, attempt
// or binding identifier becomes "ref-" plus 12 hex characters of its SHA-256, so equal
// identifiers still match. All values are recorded board state, never a live T3 check.
//
// A stop or cancellation counts as confirmed only when valid terminal outcomes and the
// recorded states agree. An attempt that is missing or contradicts itself is reported as
// attempt-uncertain and stays unresolved.
//
// A change item says what its event left behind when it was applied. Later events never
// alter it.
//   outcome   for observe and reconcile, the state of the whole attempt, as the board
//             recorded it. That can differ from what the event reported. A question can stay
//             open, for example, when later progress does not answer it.
//   question  for observe and reconcile, whether a question was pending afterwards. It does
//             not depend on the outcome. One run can wait for an answer while contact with
//             another is lost, and the attempt is then unknown with a question pending. An
//             attempt that only waits for its child runs is waiting with no question.
//   run       for reconcile, the one native run the evidence was about, as { number, total,
//             status }. A run can fail or finish while the attempt continues, or be the
//             last one to report after a newer run decided the result.
//   requires  "assessment" on the review that made a fresh assessment mandatory
// They are "unknown" when the history cannot be replayed to the recorded state.
//
// A task whose next step is a new reservation is checked against the approved proposal:
//   outside-proposal   the approved proposal does not include the task
//   proposal-mismatch  it does, but the task, assignment or last attempt differs from it
// Its next step is then "approval", because reserve would refuse it.
//
// The scheduler also refuses another attempt after repeated failures. Such a task is blocked
// by "retry-limit" and its next step is "propose": it needs a new assignment under a new task
// ID, which the owner has to approve. Approving the same assignment again does not help.
// A failed inspection that reviews no implementation also has "propose" as its next step. After
// an approved amendment replaces it, it is "recorded" and has no blockers. The same applies to
// one that ran on a different provider, driver, model or option than approved. It is blocked by
// "assignment-mismatch", also when an earlier version accepted it, and it satisfies no dependency.
//
// A task is blocked by "question" while any run of its live attempt waits for an answer, also
// when "attempt-uncertain" applies. Only the fact is reported, never the words. An event is
// announced as a question when the core took one from it. A late copy of an answered question
// is not. Neither is a wait for child runs, which is routine progress. Native evidence asks
// when hasPendingQuestion is true, or when it is waiting and does not rule a question out. A
// saved wait that the history does not explain counts as a question, so none is lost.
//
// Integration seams. Status runs the core's own rules on scratch copies, so changes to
// them carry over without an edit here:
//   policy.apply                    attempt states, run outcomes and mandatory assessments,
//                                   for observe, reconcile, review and dispute (replay)
//   controls.recoveryView           optional. The state and open questions of a live attempt,
//                                   as recovery and handoff read them from the history. A
//                                   core without it keeps a question only while waiting, and
//                                   takes evidence from the newest run only
//   integration.integrationStatus   the gate, and its optional disposition of structured
//                                   review evidence. Without one, reviews.evidence is null
//   proposal.authorizeReservation   the proposal check (proposalBlocker)
//   scheduling.readiness            the limit on repeated failures (retriesExhausted)
//   controls.preserveRecordedAnswer optional. Finds the undated reply that an earlier version
//                                   took as the answer to a question, before the core's next
//                                   write saves its event key as legacyAnswerKey
// The replay relies on three details: reconcile stores outcome.key as the event key, the
// newest open question becomes t.question, and only reserve, launch, observe and reconcile
// change an attempt's state. A board does not store the state that an event left behind, so a
// rule that changes later also changes how older events are read. A review from before
// structured evidence is the exception. The core now refuses it, so the rule of its time applies.
// An undated answer from an earlier version is another, but only while the core can name it. A
// core names the one that was current at its first write to a live attempt, and none before it.
//
// scheduling combines the phase with explicit owner approval and nothing else:
//   allowed            open, and the current proposal is approved
//   approval-required  open, but the proposal is missing, pending or rejected
//   suspended, closed  the phase, whatever the proposal says
//   unknown            open, but the recorded approval cannot be verified
// "allowed" does not mean that a task is ready or that work may start. Dependencies,
// seats and live capacity are checked when a task is reserved.
import * as core from "./controls.mjs";
import { deliveryReport } from "./delivery.mjs";
import { hash, requireThat as check } from "./files.mjs";
import { summary } from "./incidents.mjs";
import { workflowOf } from "./workflow.mjs";
import { integrationStatus, remainingCorrections } from "./integration.mjs";
import { continuationRetired, dependencyAccepted, inspectionMismatch, inspectionReplaced } from "./evaluation.mjs";
import { apply } from "./policy.mjs";
import { authorizeReservation } from "./proposal.mjs";
import { readiness } from "./scheduling.mjs";
import { bindingId } from "./sessions.mjs";

const { active, checkRevision, controlStatus } = core;

export const STATUS_SCHEMA = "teamlead.status";
export const STATUS_VERSION = 1;

const UNKNOWN = "unknown";
const PAGE = 50;
const LIST = 20;
const PER_TASK = 10;
const RESYNC_GAP = 500;

const phases = new Set(["open", "pause", "halt", "closed"]);
const taskStates = new Set([
  "planned",
  "reserved",
  "running",
  "waiting",
  "unknown",
  "stopping",
  "completed",
  "failed",
  "cancelled",
  "blocked",
  "stale",
  "accepted",
]);
const nativeStates = new Set([...taskStates, "queued", "starting", "interrupted"]);
const terminalStates = new Set(["cancelled", "interrupted", "completed", "failed"]);
const outcomeSources = new Set(["wake", "recovery", "reply"]);
const cancelStates = new Set([
  "needed",
  "unidentified",
  "requested",
  "acknowledged",
  "cancel_requested",
  "failed",
]);
// Next steps that need a new reservation, and with it an approved proposal.
const reservations = new Set(["dispatch", "retry", "revalidate"]);
// Operations worth a chat line regardless of outcome. Others depend on what they report.
const notable = new Set([
  "propose",
  "approve",
  "reject",
  "permission",
  "extend",
  "launch",
  "cancel",
  "change",
  "assess",
  "resolve",
  "accept",
  "answer",
  "dispute",
  "approve-landing",
  "delivery",
  "pause",
  "halt",
  "resume",
  "close",
]);
const schedulingOperations = new Set([
  "propose",
  "approve",
  "reject",
  "pause",
  "halt",
  "resume",
  "close",
]);
const operations = new Set([
  ...notable,
  "init",
  "plan",
  "budget",
  "reserve",
  "observe",
  "reconcile",
  "check",
  "review",
  "integration-result",
  "evaluation-unavailable",
  "retry-evaluation",
  "approve-start", "worker-check", "reassign-review", "queue-continuation", "continuation-unavailable",
  "retry-continuation", "resolve-continuation", "decide-deferral", "approve-delivery-policy",
  "approve-delivery-permission", "revoke-delivery-policy", "increment",
  "note",
]);

const count = (n) => Number.isSafeInteger(n) && n >= 0;
const limit = (n) => n === "unlimited" || count(n);
const smaller = (a, b) => (a === "unlimited" ? b : b === "unlimited" ? a : Math.min(a, b));
const sha = (s) => typeof s === "string" && /^[a-f0-9]{40}$/.test(s);
const list = (v) => (Array.isArray(v) ? v : []);
const words = (v) => typeof v === "string" && v.trim() !== "";
const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const oneOf = (set, v) => (set.has(v) ? v : UNKNOWN);
const known = (ok, v) => (ok ? v : UNKNOWN);
const timestamp = (s) =>
  typeof s === "string" &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s) &&
  Number.isFinite(Date.parse(s));

// Shape alone admits a pasted token, so reuse the credential checks of private memory.
function safe(value, pattern = /^\w[\w.:@+-]{0,127}$/) {
  if (typeof value !== "string" || !pattern.test(value) || value.includes("..")) return false;
  try {
    summary(value, 128);
    return true;
  } catch {
    return false;
  }
}
const ref = (value) =>
  value == null ? null : safe(value) ? value : "ref-" + hash(String(value)).slice(0, 12);

// Model names can hold slashes, such as org/model:tag, so paths and URIs need their own
// check. Every segment must start with a word character, which excludes empty, dot and
// trailing segments. A colon is allowed only in the last segment and never after a drive
// letter or URI scheme. A common system or home directory cannot be an earlier segment.
const routeShape = /^(?:\w[\w.@+[\]-]*\/)*\w[\w.:@+[\]-]*$/;
const pathShape =
  /(?:^|\/)(?:(?:[a-z]|data|file|mailto|urn):|(?:users|volumes|home|root|etc|private|var|tmp)\/)/i;
// A relative file path has the same shape as a route, so a known file extension at the end
// decides. Versions such as model-2.5 or model.v2 and dotted vendor names are not listed.
const fileShape = new RegExp(
  "/[^/]*\\.(?:" +
    [
      "json[5cl]?|ndjson|ya?ml|toml|ini|cfg|conf|config|env|properties|xml|plist|tf|tfvars|hcl",
      "csv|tsv|txt|mdx?|rst|log|pdf|docx?|xlsx?|pptx?|od[pst]|rtf|html?|css|scss|less",
      "[cm]?[jt]s|[jt]sx|vue|svelte|py|pyi|ipynb|rb|go|rs|java|kts?|swift|scala|php|pl|lua",
      "sh|bash|zsh|fish|ps1|bat|cmd|c|h|cc|cpp|cxx|hpp|cs|r|sql|proto|graphql|gradle|cmake|mk",
      "db|sqlite3?|parquet|lock|patch|diff|bak|orig|old|tmp|swp|zip|tar|t?gz|bz2|xz|7z|rar",
      "pem|key|crt|cer|p12|pfx|jks|gpg|asc|png|jpe?g|gif|svg|webp|ico|mp[34]|wav|mov",
      "dmg|exe|dll|so|dylib|jar|war|wasm|gguf|safetensors|onnx|ckpt|pth?|bin|pkl|npy",
    ].join("|") +
    ")(?:\\.\\w+)*(?:[:@[].*)?$",
  "i",
);
const label = (value) =>
  typeof value !== "string" || !value.trim()
    ? UNKNOWN
    : value.length <= 128 &&
        safe(value, routeShape) &&
        !pathShape.test(value) &&
        !fileShape.test(value)
      ? value
      : "withheld";

const mark = ({ key, at }) => hash(JSON.stringify([key, at])).slice(0, 16);

function bounded(items, size = LIST) {
  return {
    total: items.length,
    items: items.slice(0, size),
    omitted: Math.max(0, items.length - size),
  };
}

// A remote caller can choose a starting point and page sizes. It can never name a
// path, project or thread, and a rejected request does not echo what was sent.
export function parseStatusRequest(input = {}) {
  const fields = (value, allowed) =>
    check(
      object(value) && Object.keys(value).every((k) => allowed.includes(k)),
      "Invalid status request",
    );
  fields(input, ["since", "changeLimit", "after", "taskLimit"]);
  const { since, after, changeLimit = LIST, taskLimit = 25 } = input;
  if (since !== undefined) {
    fields(since, ["session", "revision", "mark"]);
    check(
      timestamp(since.session) &&
        count(since.revision) &&
        (since.mark === undefined ||
          (typeof since.mark === "string" && /^[a-f0-9]{16}$/.test(since.mark))),
      "Invalid status request",
    );
  }
  if (after !== undefined) {
    fields(after, ["session", "revision", "offset"]);
    check(
      timestamp(after.session) && count(after.revision) && count(after.offset),
      "Invalid status request",
    );
  }
  for (const size of [changeLimit, taskLimit])
    check(count(size) && size > 0 && size <= PAGE, "Invalid status request");
  return { since, after, changeLimit, taskLimit };
}

function settledRun({ outcome: o }) {
  return (
    object(o) &&
    terminalStates.has(o.status) &&
    (o.source === undefined || outcomeSources.has(o.source)) &&
    (o.key === undefined || (typeof o.key === "string" && o.key.trim() !== ""))
  );
}

const runs = (a) => [a, ...a.followups];

// Early boards settled an attempt without outcomes. Once a run has an outcome, a
// cancellation or a tracked launch, every run needs an outcome and the last one must match.
function settledAttempt(a) {
  if (!["completed", "failed", "cancelled"].includes(a.state)) return false;
  const all = runs(a);
  const tracked =
    (a.clientRequestId && a.taskId) ||
    all.some((run) => run.outcome != null || run.cancellation != null);
  if (!tracked) return true;
  if (!all.every(settledRun)) return false;
  const { status } = all.at(-1).outcome;
  return a.state === (status === "interrupted" ? "cancelled" : status);
}

// Says whether the attempts account for all work the task may have started.
// "partial" means that an attempt is missing or unreadable.
function activity(raw, t) {
  const entries = raw.attempts ?? [];
  const complete =
    Array.isArray(entries) &&
    entries.every(
      (a) =>
        object(a) &&
        (a.followups == null || (Array.isArray(a.followups) && a.followups.every(object))),
    ) &&
    t.attempts.slice(0, -1).every(settledAttempt);
  const last = t.attempts.at(-1);
  if (!last)
    return complete &&
      ["planned", "completed", "accepted", "failed", "cancelled", "blocked"].includes(t.state)
      ? "verified"
      : "partial";
  if (active(last)) {
    const settled = runs(last).filter(settledRun).length;
    const claimed = runs(last).filter((run) => run.outcome != null).length;
    // The outcome of the last open run would have settled the attempt as well.
    return complete && claimed === settled && settled < runs(last).length
      ? "verified"
      : "inconsistent";
  }
  if (!settledAttempt(last)) return "inconsistent";
  return complete && !active(t) ? "verified" : "partial";
}

// The control report trusts any outcome and any inactive attempt. Give it a copy in which
// only valid outcomes remain and work that cannot be ruled out stays outstanding.
function outstanding(t) {
  const attempts = t.attempts.map((a) => {
    const [first, ...followups] = runs(a).map((run) =>
      settledRun(run) ? run : { ...run, outcome: undefined },
    );
    return { ...first, followups };
  });
  const last = attempts.at(-1);
  if (t.activity === "inconsistent") {
    if (!active(last)) last.state = UNKNOWN;
    if (runs(last).every(settledRun)) (last.followups.at(-1) ?? last).outcome = undefined;
  } else if (t.activity === "partial")
    attempts.push({ state: UNKNOWN, followups: [], missing: true });
  return { ...t, attempts };
}

// Older boards can lack later fields. Fill what the shared reports need on a copy and
// remember which evidence was missing, so an absent list is not reported as empty.
function normalize(t) {
  check(object(t) && typeof t.id === "string" && t.id, "Cannot verify TeamLead board");
  const attempts = list(t.attempts)
    .filter(object)
    .map((a) => ({ ...a, followups: list(a.followups).filter(object) }));
  return {
    ...t,
    attempts,
    activity: activity(t, { ...t, attempts }),
    deps: list(t.deps),
    pins: object(t.pins) ? t.pins : {},
    checks: list(t.checks).filter(object),
    reviews: list(t.reviews).filter(object),
    decisions: list(t.decisions).filter(object),
    resolved: list(t.resolved),
  };
}

// A malformed or ambiguous list is unknown. An empty one means no options were set.
// optionsOmitted counts the options that a long list leaves out.
function options(value) {
  const pairs = Array.isArray(value)
    ? value.map((o) => [o?.id, o?.value])
    : object(value)
      ? Object.entries(value)
      : null;
  if (
    !pairs?.every(([k]) => typeof k === "string" && k.trim()) ||
    new Set(pairs.map(([k]) => k)).size !== pairs.length
  )
    return { options: UNKNOWN, optionsOmitted: UNKNOWN };
  const { items, omitted } = bounded(pairs, PER_TASK);
  return {
    options: Object.fromEntries(
      items.map(([k, v]) => [ref(k), typeof v === "boolean" ? v : label(v)]),
    ),
    optionsOmitted: omitted,
  };
}

function model(t, a) {
  const target = a?.target ?? t.assignment?.target;
  const ran = a?.executedModel;
  const comparable = [ran, target?.model].every((m) => typeof m === "string" && m.trim());
  return {
    requested: object(target)
      ? {
          provider: label(target.providerInstanceId),
          model: label(target.model),
          ...options(target.options),
        }
      : UNKNOWN,
    confirmed: a ? { model: label(ran), ...options(a.actualOptions) } : null,
    // Compares model IDs only. A missing report is never treated as a match.
    matches: a ? known(comparable, matchesModel(a)) : null,
  };
}

// The launch record is written before T3 is called. It proves a claim, not delivery.
function launch(a) {
  const sent = a.launch
    ? "recorded"
    : a.state === "reserved" && a.clientRequestId
      ? "not-sent"
      : UNKNOWN;
  return { sent, confirmed: Boolean(a.taskId) };
}

function cancellation(run, value) {
  const status = oneOf(cancelStates, value);
  const unsent = ["needed", "unidentified"].includes(status);
  // Without the attempt or a readable status, nothing shows what was sent.
  const unclear = run.missing || status === UNKNOWN;
  return {
    kind: "cancel",
    status,
    sent: unclear ? UNKNOWN : unsent ? "not-sent" : "recorded",
    receipt: unclear
      ? UNKNOWN
      : ({ acknowledged: "received", cancel_requested: "received", failed: "failed" }[status] ??
        (status === "requested" ? UNKNOWN : null)),
    // Only a reconciled terminal outcome proves the work stopped.
    confirmed: settledRun(run),
  };
}

function controls(board) {
  const items = [];
  // A missing attempt is listed in addition to the last one on record.
  for (const [t, a] of board.tasks.flatMap((t) =>
    t.attempts.slice(t.attempts.at(-1)?.missing ? -2 : -1).map((a) => [t, a]),
  )) {
    const id = { task: ref(t.id), attempt: ref(a.key) };
    if (a.launch && !a.taskId && active(a))
      items.push({
        ...id,
        run: 1,
        kind: "launch",
        status: "claimed",
        sent: "recorded",
        receipt: UNKNOWN,
        confirmed: false,
      });
    for (const [i, run] of runs(a).entries()) {
      const status =
        run.cancellation != null
          ? (run.cancellation.status ?? UNKNOWN)
          : board.phase === "halt" && active(a) && !run.outcome
            ? run.taskId
              ? "needed"
              : "unidentified"
            : undefined;
      if (status) items.push({ ...id, run: i + 1, ...cancellation(run, status) });
    }
  }
  return items.sort((x, y) => x.confirmed - y.confirmed);
}

// Reservations and launches require an approved proposal with unchanged tasks. A pending or
// rejected amendment replaces the earlier approval, so the earlier one no longer counts.
function approval(p) {
  if (p == null) return null;
  if (!["pending", "approved", "rejected"].includes(p.status)) return UNKNOWN;
  const intact =
    Array.isArray(p.tasks) &&
    (p.digest === undefined || p.digest === hash(JSON.stringify(p.tasks)));
  return known(p.status !== "approved" || intact, p.status);
}

function scheduling(phase, approved) {
  if (phase !== "open") return phase === "closed" ? "closed" : "suspended";
  return { approved: "allowed", [UNKNOWN]: UNKNOWN }[approved] ?? "approval-required";
}

// Asks the core whether the approved proposal still covers a new attempt at this task.
// Task state matters only for a dispatch or retry. A result can need revalidation before
// the board marks it stale.
function proposalBlocker(board, raw, action) {
  const { assignment } = raw;
  const state = action === "revalidate" ? "stale" : raw.state;
  try {
    authorizeReservation(
      { ...board, phase: "open", tasks: board.tasks.map((t) => t.id === raw.id ? { ...raw, state } : t) },
      {
        id: raw.id,
        // Approved limits are bound to the session.
        session: board.history[0].at,
        proposal: board.proposal.key,
        attempt: raw.attempts?.at(-1)?.key,
        base: assignment?.base,
        target: assignment?.target,
        host: assignment?.host,
      },
    );
    return null;
  } catch {
    return board.proposal.tasks.some((item) => item?.id === raw.id)
      ? "proposal-mismatch"
      : "outside-proposal";
  }
}

// Asks the scheduler whether earlier failures alone rule out another attempt. It judges the
// task twice, with its real history and as if only the last attempt had failed. Everything a
// snapshot cannot check, such as seats, capacity, hosts and write paths, is the same in both.
// A different answer can therefore only come from the failures.
function retriesExhausted(board, raw, action) {
  const { attempts, assignment } = raw;
  const state = action === "revalidate" ? "stale" : raw.state;
  const refusal = (earlier) => {
    const t = { ...raw, state, attempts: [...earlier, attempts.at(-1)] };
    const accepted = list(raw.deps).map((id) => ({ id, state: "accepted", attempts: [] }));
    const scratch = {
      ...board,
      phase: "open",
      external: 0,
      cap: 10,
      budget: undefined,
      proposal: { key: "same", status: "approved", tasks: [assignment] },
      tasks: [t, ...accepted],
    };
    return readiness(scratch, []).blocked.find(({ id }) => id === raw.id)?.reason;
  };
  const earlier = attempts?.slice(0, -1) ?? [];
  if (!earlier.length) return false;
  return refusal(earlier) !== refusal(earlier.map((a) => ({ ...a, state: "completed" })));
}

const proven = (v) => (v === true ? "verified" : v === false ? "mismatch" : UNKNOWN);

function delivery(board, t) {
  let report;
  try {
    [report] = deliveryReport({ ...board, tasks: [t] }).tasks;
  } catch {
    // A damaged snapshot proves nothing.
  }
  const snapshot = report?.snapshot;
  return {
    capturedAt: known(timestamp(snapshot?.capturedAt), snapshot?.capturedAt),
    integrationCommit: known(sha(snapshot?.integration?.commit), snapshot?.integration?.commit),
    integrated: proven(report?.integrated),
    transferred: proven(report?.transferred),
    pushed: proven(report?.pushed),
    installed: proven(report?.installed),
    running: proven(report?.running),
  };
}

// What has to happen first when reserve would refuse the attempt that this step needs.
function reservationStep(action, approved, uncovered, exhausted) {
  if (approved !== "approved") return "approval";
  if (exhausted) return "propose";
  return uncovered ? "approval" : action;
}

function describe(board, raw, t, approved, question) {
  const a = t.attempts.at(-1);
  let gate;
  // While suspended the gate reports only "stop". This is the step that waits behind it.
  let step;
  let replaced = false;
  let retired = false;
  try {
    gate = integrationStatus(board, t.id);
    step = integrationStatus({ ...board, phase: "open" }, t.id).action;
    replaced = inspectionReplaced(board, t);
    retired = continuationRetired(board, t);
  } catch {
    // Incomplete older evidence cannot establish a verdict.
  }
  const uncertain = t.activity !== "verified";
  const limits = [board.limit, t.allowance ?? board.limit, board.teamLimit ?? board.limit];
  const used = known(count(t.corrections), t.corrections);
  const remaining =
    used !== UNKNOWN && limits.every(limit) ? remainingCorrections(board, t) : UNKNOWN;
  const currentEvent = (e) =>
    e.attempt === a?.key &&
    e.commit === t.commit &&
    (a?.resultRev == null || e.rev > a.resultRev);
  const checkEvent = t.checks.findLast(currentEvent);
  // A core with structured review evidence reports it as counts and finding IDs. The IDs are
  // written by reviewers, so only the counts leave the board.
  const evidence = gate?.disposition;
  const checks = !Array.isArray(raw.checks)
    ? UNKNOWN
    : evidence?.check === "unavailable"
      ? "unavailable"
      : checkEvent
        ? typeof checkEvent.pass === "boolean"
          ? checkEvent.pass
            ? "passed"
            : "failed"
          : UNKNOWN
        : "none";
  const reviewed = Array.isArray(raw.reviews) && gate;
  // A review without a clear verdict cannot count as clean, advisory or rejected.
  const clear = reviewed && raw.reviews.every((r) => typeof r?.reject === "boolean");
  const rejected = t.reviews.some(
    (r) => r.reject === true && r.commit === t.commit && !t.resolved.includes(r.key),
  );
  const open = known(clear, gate?.objections.length);
  const verdict = !reviewed
    ? UNKNOWN
    : rejected
      ? "rejected"
      : !clear
        ? UNKNOWN
        : evidence?.status === "needs-evidence"
          ? "needs-evidence"
          : gate.review
            ? "verified"
            : t.reviews.some((r) => currentEvent(r) && !t.resolved.includes(r.key))
              ? "advisory"
              : "none";
  // A task stays blocked until acceptance, even after a passing recheck or a verified
  // withdrawal, so the integration gate decides. Unreadable evidence cannot show that the
  // block was resolved.
  let limited = t.state === "blocked" && remaining === 0;
  if (limited && clear && checks !== UNKNOWN) limited = step === "limit";
  const reserving = !uncertain && reservations.has(step);
  const uncovered =
    reserving && approved === "approved" ? proposalBlocker(board, raw, step) : null;
  const exhausted = !(board.evaluationPolicy && board.runProtocol === 3) && reserving && retriesExhausted(board, raw, step);
  const accepted = t.state === "accepted" && !t.stale;
  const dependencies = t.deps.map((id) => {
    const upstream = board.tasks.find((item) => item.id === id);
    return {
      task: ref(id),
      state: oneOf(taskStates, upstream?.state),
      satisfied: !upstream ? UNKNOWN : t.assignment?.role === "evaluation"
        ? (upstream.evaluation?.task === t.id && ["pending", "complete"].includes(upstream.evaluation.status)) ||
          board.tasks.some((item) => item.continuation?.task === t.id &&
            ["pending", "complete"].includes(item.continuation.status) &&
            (!item.continuation.evaluatorAttempt || item.continuation.evaluatorAttempt === a?.key))
        : dependencyAccepted(board, id) && !upstream.stale,
    };
  });
  const blockers = [];
  const block = (when, code) => when && blockers.push(code);
  block(t.stale || t.state === "stale", "upstream-changed");
  // The board marks accepted work stale only at its next event.
  const unsound = t.deps.some((id) =>
    board.tasks.find((item) => item.id === id)?.state === "accepted" && !dependencyAccepted(board, id));
  block((!accepted || unsound) && !active(a) && dependencies.some((d) => d.satisfied !== true), "dependency");
  block(question, "question");
  block(a?.state === "unknown" || uncertain, "attempt-uncertain");
  block(a?.state === "stopping", "attempt-stopping");
  block(a?.state === "failed", "attempt-failed");
  block(a?.state === "cancelled", "attempt-cancelled");
  block(a?.checkoutFailure, "checkout-verification");
  block(a?.interruption && !a.reassigned, "review-interrupted");
  block(t.hold, "assessment-required");
  block(t.assessment?.hold && t.assessment.commit === t.commit, "assessment-held");
  block(checks === "failed", "check-failed");
  block(checks === "unavailable", "check-unavailable");
  block(inspectionMismatch(board, t), "assignment-mismatch");
  block(verdict === "rejected", "review-rejected");
  block(step === "evaluate", "evaluation-required");
  block(step === "unavailable", "evaluation-unavailable");
  block(evidence?.disputed.length, "finding-disputed");
  block(evidence?.needsEvidence.length, "evidence-requested");
  block(limited, "correction-limit");
  block(uncovered, uncovered);
  block(exhausted, "retry-limit");
  return {
    id: ref(t.id),
    role: known(["implementation", "review", "evaluation"].includes(t.assignment?.role), t.assignment?.role),
    ...(t.continuation && !retired && { continuation: known(["pending", "complete", "unavailable"].includes(t.continuation.status),
      t.continuation.status) }),
    ...(t.evaluation && { evaluation: known(["pending", "complete", "unavailable"].includes(t.evaluation.status), t.evaluation.status) }),
    ...(t.assignment?.role === "implementation" && { reviewWorkflow: workflowOf(t.assignment) }),
    state: oneOf(taskStates, t.state),
    attempt: a
      ? {
          key: ref(a.key),
          number: t.attempts.length,
          state: oneOf(taskStates, a.state),
          host: ref(a.host) ?? UNKNOWN,
          launch: launch(a),
          followups: a.followups.length,
        }
      : null,
    model: model(t, a),
    corrections: {
      used,
      remaining,
      allowance: t.allowance === undefined ? null : known(limit(t.allowance), t.allowance),
      rejections: known(count(t.rejections), t.rejections),
    },
    dependencies: bounded(dependencies, PER_TASK),
    reviews: {
      verdict,
      total: known(Array.isArray(raw.reviews), t.reviews.length),
      openObjections: open,
      priorObjections: known(clear, gate?.priorObjections.length),
      withdrawn: known(reviewed, t.resolved.length),
      // null when this core records no structured review evidence.
      evidence: !gate
        ? UNKNOWN
        : evidence
          ? {
              requested: evidence.needsEvidence.length,
              disputed: evidence.disputed.length,
              observations: evidence.observations.length,
              checksNotRun: evidence.checksNotRun,
            }
          : null,
    },
    // The attempt keeps its outcome. Nothing waits for a replaced inspection any more.
    blockers: replaced && !uncertain && !question ? [] : blockers,
    evidence: {
      commit: t.commit == null ? null : known(sha(t.commit), t.commit),
      checks,
      accepted: known(gate, gate?.localAccepted),
    },
    delivery: delivery(board, t),
    next:
      uncertain && board.phase === "open"
        ? "reconcile"
        : reservations.has(gate?.action)
          ? reservationStep(gate.action, approved, uncovered, exhausted)
          : (gate?.action ?? UNKNOWN),
  };
}

function decisions(board, tasks, history) {
  if (board.phase === "closed") return [];
  const items = [];
  const add = (kind, task = null, attempt = null) => items.push({ kind, task, attempt });
  if (board.phase !== "open") add("resume");
  if (board.proposal?.status === "pending") add("proposal");
  // Landing approval lapses on any later event, so only the newest one still counts.
  const last = history.at(-1)?.event;
  for (const t of tasks) {
    const attempt = t.attempt?.key ?? null;
    if (t.blockers.includes("question")) add("question", t.id, attempt);
    if (t.blockers.includes("correction-limit")) add("correction-limit", t.id, attempt);
    if (
      t.next === "preflight" &&
      t.reviewWorkflow !== "pull-request" &&
      t.delivery.integrated !== "verified" &&
      t.delivery.transferred !== "verified" &&
      !(last?.op === "approve-landing" && ref(last.id) === t.id)
    )
      add("landing", t.id, attempt);
  }
  return items;
}

// Each record moves the board from its index to index + 1. An unreadable one is null.
function records(board) {
  const history = list(board.history);
  if (history.length !== board.revision) return [];
  return history.map((h) => {
    if (typeof h?.key !== "string" || !h.key || !timestamp(h.at)) return null;
    try {
      const event = JSON.parse(h.payload);
      const { key, at, payload } = h;
      return object(event) && event.key === key ? { key, at, payload, event } : null;
    } catch {
      return null;
    }
  });
}

const overtakes = ({ op, rev }, revision) =>
  ["pause", "halt"].includes(op) && count(rev) && rev < revision;

// Checks the records from a cursor onwards, including the one it points to. A key may occur
// only once on the whole board. Every event must carry this team's binding and the revision
// it was applied to. checkRevision accepts a pause or halt that overtook other progress.
// Outcomes are replayed from the start, so earlier records must be readable and in order.
function continuous(board, history, revision) {
  const keys = board.history.map((h) => h?.key).filter((key) => typeof key === "string");
  if (new Set(keys).size !== keys.length) return false;
  const stamps = ["rev", "environment", "project", "lead"];
  // A board without any stamps has only its keys. A partly stamped one is damaged.
  const stamped = history.some((h) => h && stamps.some((k) => Object.hasOwn(h.event, k)));
  const start = Math.max(0, revision - 1);
  const ordered = history
    .slice(0, start)
    .every((h, i) => h && ([undefined, i].includes(h.event.rev) || overtakes(h.event, i)));
  if (!ordered) return false;
  return history.slice(start).every((h, i) => {
    if (!h || !stamped) return Boolean(h);
    try {
      checkRevision({ history: board.history, revision: start + i }, h.event);
      return bindingId(h.event) === bindingId(board);
    } catch {
      return false;
    }
  });
}

// Evidence that asks something, with or without the words. A run can also wait only for its
// child runs, and native evidence then says that no question is pending.
const asks = ({ op, state, native: n }) =>
  op === "observe"
    ? state === "waiting"
    : op === "reconcile" &&
      (n?.hasPendingQuestion === true ||
        (n?.status === "waiting" && n.hasPendingQuestion !== false));

// Evidence of a wait for any reason.
const waits = (e) =>
  asks(e) ||
  (e.op === "reconcile" &&
    (e.native?.status === "waiting" || e.native?.hasPendingChildRuns === true));

const wordless = (h) => asks(h.event) && !words(h.event.question);

// How the core itself reads a live attempt from its history. Damaged evidence shows nothing.
function projection(board, t, history) {
  try {
    const view = core.recoveryView?.({ ...board, tasks: [t], history });
    return view?.attempts.get(t.attempts.at(-1).key);
  } catch {
    return undefined;
  }
}

// The run that native evidence is about. A repeated task ID needs the run ID as well.
function runOf(a, n) {
  const same = runs(a).filter((run) => run.taskId === n.taskId);
  return same.length === 1
    ? same[0]
    : same.find((run) => run.runId === (n.childRunId ?? n.remoteChild?.runId));
}

// Whether the history shows a wait that no question is part of, for a core that sets the state
// from the last observation or the last progress of the newest run. Such a core keeps a
// question through later waits, so everything since the last progress counts.
function waitsWithoutQuestion(a, own) {
  let shown = false;
  for (const { event: e } of own.toReversed()) {
    if (e.op === "reconcile") {
      const run = e.native && runOf(a, e.native);
      // Evidence without a clear run cannot rule anything out.
      if (!run) return false;
      if (run !== runs(a).at(-1) || terminalStates.has(e.native.status)) continue;
    } else if (e.op !== "observe") continue;
    if (asks(e)) return false;
    if (e.native?.status !== "waiting") return shown || waits(e);
    shown = true;
  }
  return shown;
}

// Whether the live attempt has a question that nobody has answered. The state cannot tell. An
// uncertain run hides the wait of another, and a wait can be for child runs only. The board
// saves only a question with words, so one without them gets its event key instead and the
// core decides if it is open.
function questionPending(board, t, history) {
  const a = t.attempts.at(-1);
  if (!active(a)) return false;
  // What the board shows by itself. Work that is being stopped needs no answer otherwise.
  const saved = words(t.question);
  if (a.state === "stopping") return saved;
  const shown = saved || a.state === "waiting";
  const own = history.slice(1).filter((h) => h?.key === a.key || h?.event.attempt === a.key);
  if (!core.recoveryView) return saved || (shown && !waitsWithoutQuestion(a, own));
  // The core has just read a scratch board this way, so only a question without words is left.
  if (board.current && !own.some(wordless)) return saved;
  const worded = own.map((h) =>
    wordless(h) ? { ...h, payload: JSON.stringify({ ...h.event, question: h.key }) } : h,
  );
  const view = projection(board, t, [history[0], ...worded]);
  if (view?.questions.length) return true;
  // The core found nothing open. That settles it only when the history shows a wait at all.
  return shown && !(view && own.some((h) => waits(h.event)));
}

const slot = (id, attempt) => JSON.stringify([id, attempt]);

const sameRun = (x, y) => x.taskId === y.taskId && x.runId === y.runId;

// The event key of an undated reply that an earlier version took as the answer to a question. A
// newer core keeps the question open after such a reply, unless the attempt has this key. The
// key is saved with the core's next write. Until then the core finds it on a copy.
function recordedAnswer({ at, ...binding }, t, a, history) {
  if (a.legacyAnswerKey || a !== t.attempts.at(-1)) return a.legacyAnswerKey;
  const copy = structuredClone(t);
  try {
    core.preserveRecordedAnswer?.({ ...binding, history, tasks: [copy] }, copy);
  } catch {
    // Damaged evidence shows no answer.
  }
  return copy.attempts.at(-1).legacyAnswerKey;
}

// A scratch board with one attempt, as it was before its first event. The attempt keeps its
// identity, which never changes once recorded. Facts without an event of their own, as on
// older boards, count as present from the start.
function traceAttempt({ at, ...binding }, t, a, logged, followed, asking, legacyAnswerKey) {
  const unlogged = [...a.followups];
  for (const run of followed) {
    const i = unlogged.findIndex((saved) => sameRun(saved, run));
    if (i >= 0) unlogged.splice(i, 1);
  }
  const before = ({ taskId, outcome }) => ({
    taskId,
    outcome: logged.has(outcome?.key) ? undefined : outcome,
  });
  const { key, clientRequestId, host, launch: claim, childThreadId, remoteChild } = a;
  const identity = { key, clientRequestId, host, launch: claim, childThreadId, remoteChild };
  if (legacyAnswerKey) identity.legacyAnswerKey = legacyAnswerKey;
  const first = { ...before(a), ...identity, state: "reserved", followups: unlogged.map(before) };
  const scratch = { id: t.id, deps: [], pins: {}, attempts: [first] };
  return {
    saved: a,
    asking,
    board: { ...binding, phase: "open", history: [{ at }], tasks: [scratch] },
    broken: runs(a).some((run) => run.outcome != null && !settledRun(run)),
    effects: [],
  };
}

// A replay counts only when it leads to the runs, state and question that the board recorded.
function agrees({ saved, asking, board, broken }) {
  const [t] = board.tasks;
  const [a] = t.attempts;
  const [all, recorded] = [runs(a), runs(saved)];
  return (
    !broken &&
    a.state === saved.state &&
    questionPending(board, t, board.history) === asking &&
    all.length === recorded.length &&
    all.every(
      (run, i) =>
        run.taskId === recorded[i].taskId &&
        run.outcome?.status === recorded[i].outcome?.status,
    )
  );
}

// Applies one recorded event with the core's own rules and returns the next scratch board. The
// history keeps every event as it was recorded, including the words of a question, because the
// core compares them with later evidence. They stay on the scratch board.
function advance(saved, prior, record, index, question = record.event.question) {
  const { key, event: e } = record;
  const board = { ...prior, tasks: structuredClone(prior.tasks), revision: index, external: 0 };
  board.history = [...prior.history];
  board.current = false;
  const received =
    question === e.question
      ? record
      : { ...record, payload: JSON.stringify({ ...e, question }) };
  const [t] = board.tasks;
  const [a] = t.attempts;
  if (e.op === "launch") t.state = a.state = UNKNOWN;
  else if (e.op === "observe" || e.op === "reconcile") {
    for (const [i, run] of runs(a).entries())
      if (runs(a).filter((other) => other.taskId === run.taskId).length > 1)
        run.runId ??= runs(saved)[i]?.runId;
    const { environment, project, lead, history } = board;
    const stamps = { environment, project, lead, session: history[0].at, rev: index };
    const before = structuredClone(t);
    try {
      apply(board, { ...e, ...stamps, question });
      board.history.pop();
    } catch (error) {
      if (e.op === "reconcile") throw error;
      // An earlier version accepted this observation, so what it recorded stands.
      before.state = before.attempts[0].state = e.state;
      before.question = e.state === "waiting" ? (question ?? before.question) : null;
      if (object(e.followup)) before.attempts[0].followups.push({ ...e.followup });
      board.tasks = [before];
      board.history.push(received);
      return board;
    }
    // A core can compare source dates with its clock when evidence arrives. The history has the
    // time it arrived, so the core's own reading of it does not depend on the time of this call.
    const view = projection(board, t, [...board.history, received]);
    board.current = Boolean(view);
    if (view?.state) {
      t.state = a.state = view.state;
      t.question = view.question;
    }
  }
  board.history.push(received);
  return board;
}

function replayAttempt(trace, record, index, wanted) {
  const { saved, board: prior } = trace;
  const { key, event: e } = record;
  const board = (trace.board = advance(saved, prior, record, index));
  if (!wanted || (e.op !== "observe" && e.op !== "reconcile")) return;
  const [t] = board.tasks;
  const question = questionPending(board, t, board.history);
  // The core can ignore late evidence while another question is open. Its key in place of the
  // words shows whether this evidence was taken, and the real words whether it was a copy.
  const asked =
    question &&
    asks(e) &&
    advance(saved, prior, record, index, key).tasks[0].question === key &&
    (!words(e.question) || t.question === e.question);
  return { question, ...attemptEffect(t, e, key, prior.tasks[0].state, question, asked) };
}

function attemptEffect(t, e, key, before, question, asked) {
  const [a] = t.attempts;
  // A wait without a question is routine progress, like running.
  const routine = a.state === "running" || (a.state === "waiting" && !question);
  if (e.op === "observe")
    // A core can keep an open question when a progress report does not answer it.
    return {
      outcome: a.state,
      notable: asked || (!routine && (a.state === e.state || a.state !== before)),
    };
  const all = runs(a);
  const n = e.native;
  const ended = all.find((run) => run.outcome?.key === key);
  const about = ended ?? runOf(a, n);
  return {
    outcome: a.state,
    run: {
      number: known(about, all.indexOf(about) + 1),
      total: all.length,
      status: oneOf(nativeStates, ended ? ended.outcome.status : n.status),
    },
    notable: Boolean(ended) || asked || (!routine && a.state === "waiting" && before !== a.state),
  };
}

// The scratch board keeps only what decides whether a review makes an assessment mandatory.
function traceReviews({ at, ...binding }, t, history, logged) {
  const own = history.map((h) => h.event).filter((e) => e.id === t.id);
  const rejected = own.filter((e) => e.op === "review" && e.reject === true).length;
  const assessed = own.filter((e) => e.op === "assess").map((e) => e.commit);
  const withdrawn = own.filter((e) => e.op === "resolve").map((e) => e.review);
  const task = {
    id: t.id,
    deps: [],
    pins: {},
    checks: [],
    reviews: t.reviews.filter((r) => !logged.has(r.key)),
    resolved: t.resolved.filter((key) => !withdrawn.includes(key)),
    rejections: count(t.rejections) ? Math.max(0, t.rejections - rejected) : 0,
    assessed: list(t.assessed).filter((commit) => !assessed.includes(commit)),
    hold: false,
  };
  return {
    task,
    board: { ...binding, phase: "open", external: 0, history: [{ at }] },
    held: Boolean(t.hold),
    recorded: new Set(t.reviews.map((r) => r.key)),
    effects: [],
  };
}

// Independence was checked when the review was recorded and does not affect the assessment
// rule. An accepted implementation and an independent reviewer that inspected the same commit
// stand in for the recorded attempts, which may have moved on since.
function reviewers(task, { attempt, commit, reviewer, reviewerAttempt }) {
  const finished = (name, role, state, resultRev, fields) => {
    const target = { providerInstanceId: name };
    return {
      state,
      commit,
      assignment: { role, target, driverKind: name },
      attempts: [
        {
          state: "completed",
          commit,
          target,
          driverKind: name,
          taskId: name,
          result: name,
          resultRev,
          ...fields,
        },
      ],
    };
  };
  const { id } = task;
  Object.assign(
    task,
    finished("codex", "implementation", "accepted", -2, {
      key: attempt,
      childThreadId: id + " worker",
    }),
  );
  const review = finished("claude", "review", "completed", -1, {
    key: reviewerAttempt,
    childThreadId: reviewer,
  });
  return [
    task,
    { ...review, id: id + " review", deps: [id], pins: { [id]: commit }, checks: [], reviews: [] },
  ];
}

// Every version that took reviews without structured evidence counted findings this way: all of
// them on one commit, whatever the verdict. A newer core still counts such a rejection.
function countUnstructured(task, e) {
  task.reviews.push(e);
  if (e.reject) task.rejections++;
  const findings = task.reviews.filter((r) => r.commit === e.commit).flatMap((r) => r.findings);
  if (
    (new Set(findings).size > 3 || (e.reject && task.rejections === 4)) &&
    !task.assessed.includes(e.commit)
  )
    task.hold = true;
}

function replayReview({ board, task, recorded }, { key, event: e }, index) {
  if (e.op === "assess") {
    task.assessed.push(e.commit);
    task.hold = false;
  } else if (e.op === "resolve") task.resolved.push(e.review);
  else if (e.op === "review" || e.op === "dispute") {
    const { hold } = task;
    const { environment, project, lead, history } = board;
    const stamps = { environment, project, lead, session: history[0].at, rev: index };
    const s = { ...board, history: [...history], revision: index, tasks: reviewers(task, e) };
    try {
      apply(s, { ...e, ...stamps });
    } catch (error) {
      // An earlier version accepted this verdict, so it stands and later reviews still count.
      if (e.op !== "review" || e.reviewEvidence !== undefined || !recorded.has(key)) throw error;
      countUnstructured(task, e);
    }
    if (e.op === "review") return { requires: !hold && task.hold ? "assessment" : null };
  }
}

// What each observation, reconcile and review left behind, by history index and for the changes
// from a cursor onwards. Every step sees only the events before it. A replay that does not
// end at the recorded state proves nothing.
function replay({ environment, project, lead, evaluationPolicy, runProtocol, activatedAt, history: [{ at }], tasks }, history, asking, from) {
  const binding = { environment, project, lead, at, replayProtocol: evaluationPolicy && runProtocol, activatedAt };
  const logged = new Set(history.map((h) => h.key));
  const followed = new Map();
  for (const { event: e } of history)
    if (e.op === "observe" && object(e.followup)) {
      const id = slot(e.id, e.attempt);
      followed.set(id, [...(followed.get(id) ?? []), e.followup]);
    }
  const attempts = new Map();
  const reviews = new Map();
  for (const t of tasks) {
    reviews.set(t.id, traceReviews(binding, t, history, logged));
    for (const a of t.attempts) {
      const id = slot(t.id, a.key);
      const added = followed.get(id) ?? [];
      const open = asking.has(t) && a === t.attempts.at(-1);
      const answer = recordedAnswer(binding, t, a, history);
      attempts.set(id, traceAttempt(binding, t, a, logged, added, open, answer));
    }
  }
  for (const [i, record] of history.entries()) {
    const { event: e } = record;
    const step = (trace, replayEvent) => {
      if (!trace || trace.broken) return;
      try {
        const effect = replayEvent(trace, record, i, i >= from);
        if (effect) trace.effects.push([i, effect]);
      } catch {
        trace.broken = true;
      }
    };
    step(attempts.get(slot(e.id, e.op === "reserve" ? record.key : e.attempt)), replayAttempt);
    step(reviews.get(e.id), replayReview);
  }
  const effects = new Map();
  for (const trace of attempts.values())
    if (agrees(trace)) for (const [i, effect] of trace.effects) effects.set(i, effect);
  for (const { task, held, broken, effects: found } of reviews.values())
    if (!broken && Boolean(task.hold) === held)
      for (const [i, effect] of found) effects.set(i, effect);
  return effects;
}

const identifier = (v) => (typeof v === "string" && v ? ref(v) : UNKNOWN);

function change(history, index, effect) {
  const { event: e, at } = history[index];
  const op = oneOf(operations, e.op);
  let outcome = null;
  let value = null;
  let targets = null;
  let run = null;
  let question = null;
  let requires = null;
  let show = notable.has(op);
  switch (op) {
    // An amendment waits for the owner. The other owner decisions here took effect.
    case "propose":
      outcome = "pending";
      break;
    case "approve":
      outcome = "approved";
      break;
    case "reject":
      outcome = "rejected";
      break;
    case "observe":
      outcome = effect ? oneOf(taskStates, effect.outcome) : UNKNOWN;
      question = effect ? effect.question : UNKNOWN;
      show = effect ? effect.notable : true;
      break;
    case "reconcile":
      outcome = effect ? oneOf(taskStates, effect.outcome) : UNKNOWN;
      run = effect ? effect.run : UNKNOWN;
      question = effect ? effect.question : UNKNOWN;
      show = effect ? effect.notable : true;
      break;
    case "check":
      outcome =
        typeof e.pass === "boolean"
          ? e.pass
            ? "passed"
            : "failed"
          : known(e.unavailable === true, "unavailable");
      show = outcome !== "passed";
      break;
    case "review":
      outcome =
        e.reject === true
          ? "rejected"
          : e.reject !== false
            ? UNKNOWN
            : // An evidence request is neither an approval nor a rejection.
              e.reviewEvidence?.verdict === "clarify"
              ? "needs-evidence"
              : e.reviewerAttempt === undefined
                ? "advisory"
                : known(typeof e.reviewerAttempt === "string" && e.reviewerAttempt, "verified");
      requires = effect ? effect.requires : UNKNOWN;
      show = outcome !== "advisory" || requires !== null;
      break;
    case "assess":
      outcome = typeof e.hold === "boolean" ? (e.hold ? "held" : "cleared") : UNKNOWN;
      break;
    case "cancel":
      outcome = oneOf(cancelStates, e.status);
      break;
    case "permission":
      value = e.limit === null ? null : known(limit(e.limit), e.limit);
      outcome = value === null ? "revoked" : known(value !== UNKNOWN, "granted");
      break;
    case "extend":
      // Rounds are what each target had left after this event. They replace an earlier
      // extension and are not added to it.
      outcome = "applied";
      value = known(limit(e.rounds), e.rounds);
      targets =
        Array.isArray(e.targets) && e.targets.length
          ? bounded(
              e.targets.map((t) => ({
                task: identifier(t?.id),
                attempt: identifier(t?.attempt),
              })),
              PER_TASK,
            )
          : UNKNOWN;
      break;
    case "budget":
      value = known(count(e.external), e.external);
      break;
    case UNKNOWN:
      show = true;
  }
  return {
    revision: index + 1,
    at,
    op,
    task: ref(e.id),
    attempt: ref(op === "reserve" ? e.key : e.attempt),
    outcome,
    value,
    targets,
    run,
    question,
    requires,
    notable: show,
  };
}

function changes(board, state, history, asking, cursor, since, size) {
  const { revision } = board;
  const resync = (reason) => ({
    status: "resync",
    reason,
    from: null,
    to: revision,
    items: [],
    more: false,
    next: cursor,
  });
  if (!cursor) return resync("history-unavailable");
  if (since.session !== cursor.session) return resync("session-changed");
  if (since.revision > revision) return resync("revision-ahead");
  if (revision - since.revision > RESYNC_GAP) return resync("too-far-behind");
  const start = history[since.revision - 1];
  if (since.revision && !start) return resync("history-unavailable");
  if (since.mark && (!start || mark(start) !== since.mark)) return resync("history-diverged");
  if (!continuous(board, history, since.revision)) return resync("history-unavailable");
  const to = Math.min(revision, since.revision + size);
  const effects = to > since.revision ? replay(state, history, asking, since.revision) : null;
  const items = [];
  for (let i = since.revision; i < to; i++) items.push(change(history, i, effects.get(i)));
  return {
    status: items.length ? "changes" : "current",
    reason: null,
    from: since.revision,
    to,
    items,
    more: to < revision,
    next: { session: cursor.session, revision: to, mark: mark(history[to - 1]) },
  };
}

function page(all, session, revision, after, size) {
  const reset = after && (after.session !== session || after.revision !== revision);
  const offset = after && !reset ? Math.min(after.offset, all.length) : 0;
  const end = offset + size;
  return {
    total: all.length,
    offset,
    // The board moved between pages. Discard earlier pages and start from this one.
    resync: Boolean(reset),
    items: all.slice(offset, end),
    next:
      end < all.length && session !== UNKNOWN ? { session, revision, offset: end } : null,
  };
}

export function statusSnapshot(board, { now, ...request } = {}) {
  check(
    object(board) &&
      board.version === 2 &&
      phases.has(board.phase) &&
      Number.isSafeInteger(board.revision) &&
      board.revision > 0 &&
      [board.environment, board.project, board.lead].every((v) => typeof v === "string" && v) &&
      Array.isArray(board.tasks),
    "Cannot verify TeamLead board",
  );
  check(now === undefined || timestamp(now), "Supply now as an ISO timestamp");
  const { since, after, changeLimit, taskLimit } = parseStatusRequest(request);
  const { phase, revision } = board;
  const session = known(timestamp(board.history?.[0]?.at), board.history?.[0]?.at);
  const state = {
    ...board,
    history: protocol(board) && session !== UNKNOWN ? board.history : [{ at: session }],
    tasks: board.tasks.map(normalize),
  };
  const history = records(board);
  const latest = history.at(-1);
  const cursor =
    latest && session !== UNKNOWN ? { session, revision, mark: mark(latest) } : null;
  const approved = approval(board.proposal);
  const schedule = scheduling(phase, approved);
  const asking = new Set(state.tasks.filter((t) => questionPending(board, t, history)));
  const tasks = state.tasks.map((t, i) =>
    describe(state, board.tasks[i], t, approved, asking.has(t)),
  );
  const work = { ...state, tasks: state.tasks.map(outstanding) };
  // Damaged attempts can lack a key or share one, and a core may look attempts up by it.
  const keyed = work.tasks.map((t) => ({
    ...t,
    attempts: t.attempts.map((a) => ({ ...a, key: Symbol() })),
  }));
  const { status, pending } = controlStatus({ ...work, tasks: keyed });
  const sent = controls(work);
  // An attempt that is missing or contradicts itself may still hold a seat.
  const seated = state.tasks.map(
    (t) => active(t.attempts.at(-1)) || (t.activity !== "verified" ? UNKNOWN : false),
  );
  const working = known(!seated.includes(UNKNOWN), seated.filter(Boolean).length);
  const external = known(count(board.external), board.external);
  const cap = board.cap === "unlimited" ? "unlimited" : known(count(board.cap) && board.cap > 0, board.cap);
  const occupied = [external, working].includes(UNKNOWN) ? UNKNOWN : 1 + external + working;
  const age = now && latest ? Math.floor((Date.parse(now) - Date.parse(latest.at)) / 1000) : -1;
  const states = {};
  for (const t of tasks) states[t.state] = (states[t.state] ?? 0) + 1;
  const ceiling = board.teamLimit ?? null;
  let pendingDeferrals = UNKNOWN;
  if (protocol(board)) {
    try { pendingDeferrals = deferralSummary(board).pending; }
    catch { /* Incomplete historical evidence cannot establish an owner decision. */ }
  }
  return {
    ...(protocol(board) && { protocol: 3, unattended: board.unattended === true, pendingDeferrals,
      mode: oneOf(new Set(["adaptive", "bounded", "supervised"]), board.policy?.mode ?? "adaptive"),
      deliveryMode: known(["local", "pr-only", "iterative-reviewed-pr-landing"].includes(board.deliveryPolicy?.mode),
        board.deliveryPolicy?.mode), pendingMerges: state.tasks.filter((t) => t.increment?.pr?.mergeClaim).length }),
    schema: STATUS_SCHEMA,
    version: STATUS_VERSION,
    session: {
      binding: bindingId(board),
      startedAt: session,
      environment: ref(board.environment),
      // Usually an absolute checkout path. The binding identifies it without exposing it.
      project: safe(board.project) ? board.project : "withheld",
      lead: ref(board.lead),
    },
    revision,
    cursor,
    freshness: {
      source: "board",
      changedAt: latest?.at ?? UNKNOWN,
      observedAt: now ?? UNKNOWN,
      ageSeconds: known(age >= 0, age),
      liveState: UNKNOWN,
    },
    phase,
    status,
    scheduling: schedule,
    proposal: board.proposal
      ? {
          key: ref(board.proposal.key),
          status: approved,
          tasks: known(Array.isArray(board.proposal.tasks), board.proposal.tasks?.length),
        }
      : null,
    budgets: {
      seats: {
        cap,
        occupied,
        working,
        external,
        free: occupied === UNKNOWN || cap === UNKNOWN || cap === "unlimited" ? UNKNOWN : Math.max(0, cap - occupied),
        // The shared project limit depends on other boards, which this one cannot see.
        projectFree: UNKNOWN,
      },
      corrections: {
        projectDefault: known(limit(board.limit), board.limit),
        teamCeiling: ceiling === null ? null : known(limit(ceiling), ceiling),
        // A ceiling above the default grants nothing until a blocked task is extended.
        perTask: known(
          [board.limit, ceiling ?? board.limit].every(limit),
          smaller(board.limit, ceiling ?? board.limit),
        ),
        extendableTo: known(limit(ceiling ?? board.limit), ceiling ?? board.limit),
      },
    },
    counts: {
      states,
      blocked: tasks.filter((t) => t.blockers.length).length,
      unresolved: pending.length,
    },
    decisions: bounded(decisions(board, tasks, history)),
    blockers: bounded(
      tasks.filter((t) => t.blockers.length).map((t) => ({ task: t.id, codes: t.blockers })),
    ),
    controls: {
      suspension: ["pause", "halt"].includes(phase)
        ? {
            kind: phase,
            // A pause stops scheduling only. A halt also has to stop outstanding work.
            stopped: phase === "halt" ? !pending.length : null,
          }
        : null,
      unconfirmed: sent.filter((i) => !i.confirmed).length,
      ...bounded(sent),
    },
    tasks: page(tasks, session, revision, after, taskLimit),
    changes: since ? changes(board, state, history, asking, cursor, since, changeLimit) : null,
  };
}

const plural = (n, noun) => n + " " + noun + (n === 1 ? "" : "s");
const more = (n) => (n ? " and " + n + " more" : "");

const decisionText = ({ items, omitted }) =>
  items.map((d) => d.kind + (d.task ? " " + d.task : "")).join(", ") + more(omitted);

function modelText({ requested, confirmed }) {
  const text = (m, prefix = "") => {
    const settings = Object.entries(m.options === UNKNOWN ? {} : m.options);
    const shown = settings.map((o) => " " + o.join("=")).join("");
    const rest = m.optionsOmitted;
    const omitted = rest > 0 ? more(rest) + (rest > 1 ? " options" : " option") : "";
    return prefix + m.model + shown + omitted;
  };
  return (
    "requested " +
    (requested === UNKNOWN ? UNKNOWN : text(requested, requested.provider + "/")) +
    (confirmed ? ", confirmed " + text(confirmed) : "")
  );
}

function taskText(t) {
  const { corrections: c, reviews: r, delivery: d, attempt: a } = t;
  const waiting = t.dependencies.items.filter((x) => x.satisfied !== true).map((x) => x.task);
  const delivered = ["integrated", "transferred", "pushed", "installed", "running"]
    .filter((k) => d[k] !== UNKNOWN)
    .map((k) => k + " " + d[k]);
  return [
    t.id + " [" + t.state + "]" + (a ? " attempt " + a.number + " (" + a.key + ")" : ""),
    modelText(t.model),
    "corrections " + c.used + " used, " + c.remaining + " remaining",
    ...(a
      ? [
          "checks " +
            t.evidence.checks +
            ", review " +
            r.verdict +
            (r.openObjections > 0 ? " (" + r.openObjections + " open)" : ""),
          "commit " + (t.evidence.commit?.slice(0, 12) ?? "none"),
          "delivery " + (delivered.join(", ") || UNKNOWN),
        ]
      : []),
    ...(waiting.length ? ["waits on " + waiting.join(", ")] : []),
    ...(t.blockers.length ? ["blocked by " + t.blockers.join(", ")] : []),
  ].join("; ");
}

const schedulingText = {
  allowed: "Scheduling allowed by phase and approval. Task readiness not checked.",
  "approval-required": "Scheduling blocked until the owner approves a proposal.",
  [UNKNOWN]: "Scheduling unknown. The recorded approval cannot be verified.",
};

export function formatStatus(s) {
  const { seats, corrections: c } = s.budgets;
  const { suspension } = s.controls;
  const unconfirmed = s.controls.items.filter((i) => !i.confirmed);
  const lines = [
    "TeamLead " + s.status + ", revision " + s.revision + ", session " + s.session.startedAt,
    "Recorded " +
      s.freshness.changedAt +
      (s.freshness.ageSeconds === UNKNOWN ? "" : " (" + s.freshness.ageSeconds + "s ago)") +
      ". Live T3 state not checked.",
    "Seats " + seats.occupied + "/" + seats.cap + ", " + seats.free + " free on this team.",
    "Corrections per task " +
      c.perTask +
      " (team ceiling " +
      (c.teamCeiling ?? "not set") +
      ", project default " +
      c.projectDefault +
      ").",
  ];
  if (s.proposal) lines.push("Proposal " + s.proposal.key + " " + s.proposal.status + ".");
  else if (s.phase !== "closed") lines.push("No proposal recorded.");
  if (schedulingText[s.scheduling]) lines.push(schedulingText[s.scheduling]);
  if (suspension)
    lines.push(
      "Scheduling suspended by " +
        suspension.kind +
        (suspension.stopped === false
          ? ". Stop not confirmed for " + plural(s.counts.unresolved, "run") + "."
          : suspension.stopped
            ? ". No outstanding work."
            : "."),
    );
  if (s.decisions.total)
    lines.push("Pending decisions: " + decisionText(s.decisions) + ".");
  if (unconfirmed.length)
    lines.push(
      "Unconfirmed controls: " +
        unconfirmed.map((i) => i.kind + " " + i.task + " " + i.status).join(", ") +
        more(s.controls.unconfirmed - unconfirmed.length) +
        ".",
    );
  for (const t of s.tasks.items) lines.push("- " + taskText(t));
  const { offset, total } = s.tasks;
  const shown = offset + s.tasks.items.length;
  if (s.tasks.next) lines.push("Tasks " + (offset + 1) + " to " + shown + " of " + total + ".");
  return lines.join("\n");
}

function transitionText(i) {
  switch (i.op) {
    case "propose":
      return "proposal pending owner approval";
    case "approve":
    case "reject":
      return "proposal " + i.outcome + " by owner";
    case "extend": {
      const { targets } = i;
      const scope =
        targets === UNKNOWN
          ? "unknown tasks"
          : targets.items.map((t) => t.task + " (" + t.attempt + ")").join(", ") +
            more(targets.omitted);
      const each = targets.total > 1 ? " each" : "";
      return "extend applied, remaining rounds set to " + i.value + each + " for " + scope;
    }
  }
  const parts = [[i.task, i.op, i.outcome, i.value].filter((v) => v !== null).join(" ")];
  // Say which run ended when that alone does not explain the state of the attempt.
  const { run } = i;
  if (terminalStates.has(run?.status) && (run.total > 1 || run.status !== i.outcome))
    parts.push("run " + run.number + " of " + run.total + " " + run.status);
  if (i.question === true && i.outcome !== "waiting") parts.push("question pending");
  if (i.question === false && i.outcome === "waiting") parts.push("no question pending");
  if (i.requires === "assessment") parts.push("assessment required");
  else if (i.requires === UNKNOWN) parts.push("assessment requirement unknown");
  return parts.join("; ");
}

// The status text already states what applies now, so a combined report leaves that out.
export function formatReport(s) {
  const changed = formatTransitions(s, { current: false });
  return formatStatus(s) + (changed && "\n\n" + changed);
}

export function formatTransitions(s, { current = true } = {}) {
  const c = s.changes;
  if (!c) return "";
  if (c.status === "resync")
    return "Changes unavailable (" + c.reason + "). Use the full status at revision " + c.to + ".";
  const shown = c.items.filter((i) => i.notable);
  const lines = shown.map((i) => "r" + i.revision + " " + transitionText(i));
  if (c.more) lines.push("More changes after revision " + c.to + ".");
  if (!current) return lines.join("\n");
  // An event alone does not say what applies now. An approval can precede a pause, and
  // extending one task leaves other decisions open.
  const now = [];
  if (shown.some((i) => schedulingOperations.has(i.op))) now.push("scheduling " + s.scheduling);
  if (shown.length && s.decisions.total)
    now.push("pending decisions: " + decisionText(s.decisions));
  if (now.length) lines.push("At revision " + s.revision + ": " + now.join("; ") + ".");
  return lines.join("\n");
}
