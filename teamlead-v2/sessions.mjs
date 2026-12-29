import { retainedBoard } from "./retention.mjs";
import fs from "node:fs";
import { isAbsolute } from "node:path";
import { atomic, hash, read, requireThat as check, safe } from "./files.mjs";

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

// Only board.json commits state. A crash can leave an empty directory or stale
// dashboard metadata. Discover the files directly, including pre-index boards.
export function* sessions(root, thread, onError) {
  const skip = otherLeads(root, thread);
  const path = safe(root, base + "/sessions");
  const names = fs.existsSync(path) ? fs.readdirSync(path).sort() : [];
  const seen = new Set();
  for (const id of [legacy, ...names.filter(isId)]) {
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

export function projectBoards(root) {
  return Array.from(sessions(root), ({ state }) => state);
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
      else if (includePeers && entry.state.phase !== "closed") peers.push(entry.state);
      rows.push(location(entry.id, entry.state));
    }
  }
  const id = existing?.id ?? (rows.length ? key : legacy);
  if (!existing) rows.push(location(id, event));
  rows.sort((a, b) => (a.id === legacy ? -1 : b.id === legacy ? 1 : a.id.localeCompare(b.id)));
  return {
    id,
    state: existing?.state,
    peers,
    save(state, markdown) {
      check(bindingId(state) === key, "Different lead or project");
      const file = (name) => sessionFile(root, id, name);
      const output = retainedBoard(state, existing) ?? serializeBoard(state);
      const old = existing?.text ?? null;
      if (existing && existing.state !== state) {
        check(existing.state.history[0].at !== state.history[0].at, "Duplicate session timestamp");
        const stamp = existing.state.history[0].at.replaceAll(":", "-");
        const archive = file("history/" + stamp + ".json");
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
      if (output !== old) atomic(file("board.json"), old, output);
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
