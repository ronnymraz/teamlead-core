import { retainedBoard } from "./retention.mjs";
import fs from "node:fs";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { active, cancel, checkRevision, reconcile, requestId } from "./controls.mjs";
import { atomic, hash, read, requireThat as check, safe } from "./files.mjs";
import { apply } from "./policy.mjs";

const base = ".teamlead/v2";
const legacy = "legacy";
const size = 1024 * 1024;
const indexLimit = 256 * 1024;
const isId = (id) => typeof id === "string" && /^[a-f0-9]{64}$/.test(id);
export const bindingId = ({ environment, project, lead }) =>
  hash(JSON.stringify([environment, project, lead]));

export function sessionFile(root, id, name) {
  check(id === legacy || isId(id), "Invalid session ID");
  return safe(root, base + (id === legacy ? "" : "/sessions/" + id) + "/" + name);
}

function binding({ environment, project, lead }) {
  check(
    [environment, project, lead].every(
      (value) => typeof value === "string" && value.trim() && !/[\x00-\x1f\x7f]/.test(value),
    ),
    "Invalid environment/project/lead",
  );
  return { environment, project, lead };
}

// In a hook, skip unrelated large boards only when the binding hashes back
// to the directory name. Missing or damaged hints fall back to the files.
function otherLeads(root, thread) {
  const skip = new Set();
  if (!thread) return skip;
  const file = safe(root, base + "/sessions.json");
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > indexLimit) return skip;
  try {
    const index = JSON.parse(read(file));
    if (index?.version === 2 && Array.isArray(index.sessions))
      for (const row of index.sessions)
        if (
          row?.lead &&
          row.lead !== thread &&
          (row.id === legacy || (isId(row.id) && bindingId(row) === row.id))
        )
          skip.add(row.id);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return skip;
}

function local(root, project) {
  if (!isAbsolute(project)) return true;
  try {
    return fs.realpathSync(project) === root;
  } catch {
    return false;
  }
}

function storageIds(root) {
  const path = safe(root, base + "/sessions");
  const names = fs.existsSync(path) ? fs.readdirSync(path).sort() : [];
  return [legacy, ...names.filter(isId)];
}

// Only board.json commits state. A crash can leave an empty directory or stale
// dashboard metadata. Discover the files directly, including pre-index boards.
export function* sessions(root, thread, onError) {
  const skip = otherLeads(root, thread);
  const seen = new Set();
  for (const id of storageIds(root)) {
    if (id !== legacy && skip.has(id)) continue;
    const file = sessionFile(root, id, "board.json");
    let entry;
    try {
      entry = parseEntry(file, id);
    } catch (error) {
      // A readable legacy board always outranks the index. Only thread-scoped
      // recovery can bypass a broken one identified as a different lead.
      if (id === legacy && skip.has(id)) continue;
      if (!onError) throw error;
      onError(id, error);
      continue;
    }
    if (!entry) continue;
    const key = bindingId(entry.state);
    check(!seen.has(key), "Duplicate board binding");
    seen.add(key);
    yield entry;
  }
}

function readEntry(root, id) {
  return parseEntry(sessionFile(root, id, "board.json"), id);
}

function parseEntry(file, id) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  check(stat.isFile() && stat.size <= 8 * size, "Invalid board file");
  const text = fs.readFileSync(file, "utf8");
  let state;
  try {
    state = JSON.parse(text);
  } catch {
    throw Error("Cannot parse board: " + file);
  }
  check(state && typeof state === "object", "Cannot verify board: " + file);
  const key = bindingId(binding(state));
  check(id === legacy || id === key, "Board binding does not match session directory");

  check(
    state.version === 2 &&
      ["open", "pause", "halt", "closed"].includes(state.phase) &&
      Number.isSafeInteger(state.revision) &&
      state.revision > 0 &&
      Array.isArray(state.tasks) &&
      Array.isArray(state.history) &&
      state.history.length === state.revision &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(state.history[0]?.at),
    "Cannot verify board: " + file,
  );
  return { id, state, text };
}

// Starting a new session keeps the closed board that it replaces.
const archiveName = (session) => "history/" + session.replaceAll(":", "-") + ".json";

export function archivedBoard(root, id, session) {
  return parseEntry(sessionFile(root, id, archiveName(session)), id)?.state;
}

// Every archived session of every lead, whichever version saved it.
export function* archives(root) {
  for (const id of storageIds(root)) {
    const dir = sessionFile(root, id, "history");
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir).sort())
      if (/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z\.json$/.test(name)) {
        const file = sessionFile(root, id, "history/" + name);
        yield { file, read: () => parseEntry(file, id)?.state };
      }
  }
}

const runs = (a) => [a, ...(a.followups ?? [])];

// Versions before launch claims recorded results with observe, and could repeat a task
// ID for a follow-up. The current rules refuse those events, so apply what they recorded.
function replayEarlier(a, e) {
  if (e.op === "observe") {
    for (const name of ["taskId", "runId", "childThreadId", "remoteChild"]) a[name] ??= e[name];
    if (e.followup) {
      const { taskId, runId } = e.followup;
      (a.followups ??= []).push({ taskId, runId });
    }
    a.state = e.state;
    return;
  }
  const n = e.native;
  const id = n.remoteChild
    ? (n.childRunId ?? n.remoteChild.runId ?? e.remoteStop?.runId)
    : (n.latestTerminalRunId ?? n.childRunId);
  const run = runs(a).find((item) => item.taskId === n.taskId && item.runId === id);
  if (!run || run.outcome || !["cancelled", "interrupted", "completed", "failed"].includes(n.status))
    return;
  run.outcome = { status: n.status, source: e.source, key: e.key };
  if (!runs(a).every((item) => item.outcome)) return;
  const { status } = runs(a).at(-1).outcome;
  a.state = status === "interrupted" ? "cancelled" : status;
}

// Replay native work one attempt at a time. A terminal run is independent of
// board-wide decisions such as whether to rotate a reviewer or queue an evaluation.
export function recordedAttempts(board) {
  const { version, environment, project, lead } = board;
  const proposals = new Map();
  const rows = new Map();
  const seen = new Set();
  let phase = "open";
  for (const [revision, entry] of board.history.entries()) {
    const { key } = entry;
    const e = JSON.parse(entry.payload);
    check(typeof key === "string" && key.trim() && !seen.has(key), "Invalid or duplicate event key");
    seen.add(key);
    if (e.op === "halt" || (e.op === "pause" && phase !== "halt")) phase = e.op;
    if (e.op === "resume") phase = "open";
    if (e.op === "propose") proposals.set(key, e.tasks);
    if (e.op === "reassign-review" && proposals.has(e.proposal))
      proposals.get(e.proposal).push(...e.assignments);
    if (e.op === "reserve") {
      const approved = proposals.get(e.proposal)?.find((item) => item.id === e.id);
      const host = approved?.host ?? e.host ?? environment;
      const attempt = { key, proposal: e.proposal, base: e.base, host, state: "reserved" };
      const tasks = [{ id: e.id, deps: [], pins: {}, state: "reserved", attempts: [attempt] }];
      const history = [board.history[0], entry];
      const state = { version, environment, project, lead, phase: "open", tasks, history };
      rows.set(key, { id: e.id, proposal: e.proposal, approved, state });
      continue;
    }
    if (!["launch", "observe", "cancel", "reconcile"].includes(e.op)) continue;
    const row = rows.get(e.attempt);
    check(
      row && row.id === e.id && e.key === key && e.lead === lead &&
        e.project === project && e.environment === environment,
      "Attempt history mismatch",
    );
    const { state } = row;
    const [task] = state.tasks;
    const [attempt] = task.attempts;
    state.phase = phase;
    state.revision = revision;
    checkRevision(state, e);
    if (e.op === "launch") {
      check(phase === "open" && !attempt.launch && attempt.state === "reserved", "Invalid launch history");
      attempt.launch = key;
      // Older writers derived request IDs differently. Bind once to the recorded
      // claim, never to each incoming observation or result.
      const saved = board.tasks.find((t) => t.id === e.id)?.attempts.find((a) => a.key === e.attempt);
      attempt.clientRequestId = e.clientRequestId ?? saved?.clientRequestId ?? requestId(state, attempt.key);
      attempt.state = "unknown";
    } else if (e.op === "cancel") {
      cancel(state, attempt, e);
    } else {
      // A claimed launch must always pass the current native checks.
      const before = !attempt.launch && structuredClone(task);
      try {
        if (e.op === "reconcile") {
          reconcile(state, task, attempt, e);
        } else {
          apply(state, e);
          state.history.pop(); // Keep the original time of the event.
        }
      } catch (error) {
        if (!before) throw error;
        state.tasks = [before];
        replayEarlier(before.attempts[0], e);
      }
      row.native = e.op === "reconcile";
    }
    state.history.push(entry);
  }
  return Array.from(rows.values(), ({ id, proposal, approved, native, state }) => ({
    id,
    proposal,
    approved,
    native,
    attempt: state.tasks[0].attempts[0],
  }));
}

const facts = (a) => [
  [a.key, a.launch ?? null, a.remoteChild?.threadId ?? a.childThreadId ?? null],
  ...runs(a).map((run) => [run.taskId ?? null, run.runId ?? null, run.outcome?.status ?? null]),
];

// Whether a native snapshot counted as progress can depend on the clock when it arrived.
// Such an attempt is live either way. Every other state has to be the recorded one.
const live = ["running", "waiting", "unknown"];
const agrees = ({ attempt, native }, saved) =>
  same(facts(saved), facts(attempt)) &&
  (saved.state === attempt.state ||
    (native && live.includes(saved.state) && live.includes(attempt.state)));

// Whether a saved task still has the assignment that was approved for this attempt.
// Attempts from boards older than proposals have no approved assignment to compare.
function keepsAssignment(board, task, { proposal, approved }) {
  if (proposal === undefined) return true;
  const expected = { ...approved, host: approved.host ?? board.environment };
  return ["host", "repository", "branch", "base", "role", "writePaths"].every((name) =>
    same(task.assignment[name], expected[name]),
  );
}

// Reviews and evaluations only read. A role that is not known here counts as a writer.
export const isReader = (assignment) => ["review", "evaluation"].includes(assignment?.role);

// The saved tasks summarize the history. If only a part of a board was restored or edited,
// work that either of them leaves open can lose its claim, or be claimed a second time.
// Settled work, reviews and evaluations hold no write claim.
export function accounted(board) {
  try {
    const tasks = new Map(board.tasks.map((t) => [t.id, t]));
    const open = recordedAttempts(board).filter(
      (row) => active(row.attempt) && !isReader(row.approved),
    );
    const keys = new Set(open.map((row) => row.attempt.key));
    return (
      tasks.size === board.tasks.length &&
      open.every((row) => {
        const task = tasks.get(row.id);
        return agrees(row, task.attempts.at(-1)) && keepsAssignment(board, task, row);
      }) &&
      board.tasks.every(
        (t) => isReader(t.assignment) || t.attempts.every((a) => !active(a) || keys.has(a.key)),
      )
    );
  } catch {
    return false;
  }
}

// Returns a test for whether a saved task agrees with the history of its own board.
// Without it, a restored reservation could be launched twice or released as unused.
function consistentTasks(board) {
  try {
    const recorded = recordedAttempts(board);
    const valid = new Set();
    for (const t of board.tasks) {
      const own = recorded.filter((row) => row.id === t.id);
      if (
        t.attempts.length === own.length &&
        own.every((row, i) => agrees(row, t.attempts[i])) &&
        (!own.length || keepsAssignment(board, t, own.at(-1)))
      )
        valid.add(t.id);
    }
    return (id) => valid.has(id);
  } catch {
    return () => false;
  }
}

function settled(board) {
  try {
    const claims = new Map();
    for (const row of recordedAttempts(board)) {
      if (active(row.attempt)) return false;
      if (row.attempt.launch) claims.set(row.attempt.key, row);
    }
    for (const t of board.tasks)
      for (const a of t.attempts) {
        if (active(a)) return false;
        if (!a.launch) continue;
        const row = claims.get(a.key);
        if (row?.id !== t.id || !agrees(row, a)) return false;
        claims.delete(a.key);
      }
    return !claims.size;
  } catch {
    return false;
  }
}

// Closing is the last event of a session and requires every attempt to be settled.
// The phase alone does not show that either happened.
export const closed = (board) =>
  board.phase === "closed" &&
  JSON.parse(board.history.at(-1).payload).op === "close" &&
  settled(board);

// Schedulers skip closed boards. One with unsettled work keeps its seats and claims, as
// after a halt. Commands that show a board still report the phase that was saved.
const scheduled = (state) =>
  state.phase === "closed" && !settled(state) ? { ...state, phase: "halt" } : state;

export function projectBoards(root) {
  return Array.from(sessions(root), ({ state }) => scheduled(state));
}

export function selectBoard(root, thread, id, strict = true) {
  const live = [],
    closed = [];
  let moved = false;
  if (id !== undefined) check(id === legacy || isId(id), "No matching session ID");
  const entries = id === undefined ? sessions(root, thread) : [readEntry(root, id)];
  for (const entry of entries) {
    if (!entry) continue;
    const { state } = entry;
    if (thread && state.lead !== thread) continue;
    if (!local(root, state.project)) {
      moved = true;
      continue;
    }
    (state.phase === "closed" ? closed : live).push(state);
  }
  if (!strict && !live.length && closed.length > 1) return;
  const matches = live.length ? live : closed;
  check(
    !strict || !moved || matches.length,
    "Board belongs to a different checkout. Verify the project path.",
  );
  check(matches.length < 2, "Ambiguous board. Run sessions and specify --session ID.");
  check(id === undefined || matches.length, "No matching board for this session and thread");
  return matches[0];
}

function location(id, state) {
  return { id, ...binding(state), phase: state.phase };
}

export function listSessions(root) {
  const rows = [];
  const unavailable = (id, error) => rows.push({ id, error: error.message });
  for (const { id, state } of sessions(root, undefined, unavailable))
    rows.push({ ...location(id, state), session: state.history[0].at, revision: state.revision });
  return rows;
}

// Called under the project writer lock. Keep the first binding in place
// even when it closes. A different lead always gets a distinct location.
export function writer(root, event, { includePeers, targetOnly }) {
  const key = bindingId(binding(event));
  check(local(root, event.project), "Different project checkout");
  const rows = [];
  const peers = [];
  let existing;
  // Stopping and reconciling work must not depend on reading or repairing a damaged peer.
  if (targetOnly) {
    existing = readEntry(root, key) ?? readEntry(root, legacy);
    check(existing && bindingId(existing.state) === key, "No matching board for this update");
  } else {
    for (const entry of sessions(root)) {
      if (bindingId(entry.state) === key) existing = entry;
      else if (includePeers) {
        const peer = scheduled(entry.state);
        if (peer.phase !== "closed") peers.push(peer);
      }
      rows.push(location(entry.id, entry.state));
    }
  }
  // The caller changes state in place, so compare the saved tasks before it does.
  const revision = existing?.state.revision ?? 0;
  const consistent = existing && consistentTasks(existing.state);
  const id = existing?.id ?? (rows.length ? key : legacy);
  if (!existing) rows.push(location(id, event));
  rows.sort((a, b) => (a.id === legacy ? -1 : b.id === legacy ? 1 : a.id.localeCompare(b.id)));
  return {
    id,
    state: existing?.state,
    // The revision that is on disk.
    revision,
    peers,
    // publish records ownership elsewhere. It runs after every check that can reject
    // this state and immediately before the commit, whose outcome can be uncertain.
    save(state, markdown, publish) {
      check(bindingId(state) === key, "Different lead or project");
      const file = (name) => sessionFile(root, id, name);
      const output = retainedBoard(state, existing) ?? serializeBoard(state);
      const old = existing?.text ?? null;
      if (existing?.state === state)
        for (const { payload } of state.history.slice(revision)) {
          const e = JSON.parse(payload);
          check(
            !["reserve", "launch", "observe", "reconcile"].includes(e.op) || consistent(e.id),
            "Task " +
              e.id +
              " does not match the history of its own board. A part of the board may have been restored or edited. Restore the latest complete board, or verify its attempts in T3 before correcting it.",
          );
          check(
            e.op !== "close" || settled(state),
            "The history of this board has unresolved work that its tasks do not show. Restore the latest complete board before closing.",
          );
        }
      if (existing && existing.state !== state) {
        check(
          closed(existing.state),
          "The previous session is marked closed, but its history does not show that its work was settled. Restore the latest board before starting a new session.",
        );
        check(existing.state.history[0].at !== state.history[0].at, "Duplicate session timestamp");
        const archive = file(archiveName(existing.state.history[0].at));
        if (read(archive) !== old) atomic(archive, null, old);
      }
      // Publish the location and invalidate the old marker before the commit.
      // An interrupted write can never leave a new board behind an old stamp.
      if (!targetOnly) {
        rows.find((row) => row.id === id).phase = state.phase;
        const index = JSON.stringify({ version: 2, sessions: rows }) + "\n";
        check(Buffer.byteLength(index) <= indexLimit, "Session index exceeds 256 KiB");
        update(safe(root, base + "/sessions.json"), index);
      }
      update(file("revision.txt"), state.history[0].at + "/" + state.revision);
      writePages(file, output);
      const target = file("board.json");
      if (publish) {
        check(read(target) === old, "Conflict: re-read and merge " + target);
        publish();
      }
      if (output !== old) atomic(target, old, output);
      if (targetOnly) updatePhaseHint(root, id, state);
      update(file("BOARD.md"), markdown);
    },
  };
}

// A phase hint is for display only. A damaged index must never block a stop.
function updatePhaseHint(root, id, state) {
  try {
    const file = safe(root, base + "/sessions.json");
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > indexLimit) return;
    const old = read(file);
    const index = JSON.parse(old);
    if (index?.version !== 2 || !Array.isArray(index.sessions)) return;
    const row = index.sessions.find((item) => item?.id === id);
    if (!row || bindingId(row) !== bindingId(state)) return;
    if (row.phase === state.phase) return;
    row.phase = state.phase;
    const next = JSON.stringify(index) + "\n";
    if (Buffer.byteLength(next) <= indexLimit) atomic(file, old, next);
  } catch {
    // The next full board write rebuilds the index.
  }
}

function update(file, content) {
  const old = read(file);
  if (old !== content) atomic(file, old, content);
}

function serializeBoard(state) {
  delete state.pageHash;
  const body = JSON.stringify(state, null, 2) + "\n";
  if (Buffer.byteLength(body) <= size) return body;
  const text = '{"pageHash":"' + hash(body) + '",' + body.slice(1);
  check(Buffer.byteLength(text) <= 8 * size, "Board exceeds recovery limit of 8 MiB");
  return text;
}

// Stock T3 returns only the first MiB. Never split a UTF-8 code point.
function writePages(file, text) {
  if (Buffer.byteLength(text) <= size) return;
  const bytes = Buffer.from(text);
  for (let start = 0, page = 0; start < bytes.length; page++) {
    let end = Math.min(start + size, bytes.length);
    while ((bytes[end] & 0xc0) === 0x80) end--;
    if (page) update(file("board-" + page + ".txt"), bytes.toString("utf8", start, end));
    start = end;
  }
}
