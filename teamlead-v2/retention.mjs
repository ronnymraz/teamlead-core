import { isDeepStrictEqual as same } from "node:util";
import { gzipSync, gunzipSync } from "node:zlib";
import { atomic, hash, locked, privateText, read, requireThat as check, safe } from "./files.mjs";
import { checkRevision } from "./controls.mjs";
import { bindingId, selectBoard } from "./sessions.mjs";

const page = 1024 * 1024;
const limit = 8 * page;
const timestamp = (s) =>
  typeof s === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s);
const fingerprint = (s) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);

function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw Error("Invalid retention data");
  }
}

function verify(text, binding, session, revision) {
  const state = parse(text);
  check(
    state?.version === 2 &&
      bindingId(state) === binding &&
      state.history?.[0]?.at === session &&
      state.revision === revision &&
      Array.isArray(state.history) &&
      state.history.length === revision &&
      Array.isArray(state.tasks),
    "Archive binding or revision mismatch",
  );
  const seen = new Set();
  for (const [i, event] of state.history.entries()) {
    const e = parse(event.payload);
    // Same-session pause and halt can overtake intervening progress.
    checkRevision({ history: state.history, revision: i }, e);
    check(
      typeof event.key === "string" &&
        event.key &&
        !seen.has(event.key) &&
        e?.key === event.key &&
        bindingId(e) === binding &&
        timestamp(event.at),
      "Cannot verify event history",
    );
    seen.add(event.key);
  }
  const { pageHash, ...body } = state;
  if (pageHash !== undefined)
    check(pageHash === hash(JSON.stringify(body, null, 2) + "\n"), "Damaged board pages");
  return body;
}

// Keep every field and payload inline for unmodified V2 readers. The page digest
// covers the canonical pretty-printed state, independent of storage encoding.
export function compactBoard(state) {
  const { pageHash, ...body } = state;
  const text = JSON.stringify(body) + "\n";
  if (Buffer.byteLength(text) <= page) return text;
  const digest = hash(JSON.stringify(body, null, 2) + "\n");
  const output = '{"pageHash":"' + digest + '",' + text.slice(1);
  check(Buffer.byteLength(output) <= limit, "Board exceeds recovery limit of 8 MiB");
  return output;
}

// Session writers can preserve explicit compaction on later events without
// inheriting it on a new session or implicitly migrating pretty-printed boards.
export function retainedBoard(state, existing) {
  if (existing?.state === state && !existing.text.trimEnd().includes("\n"))
    return compactBoard(state);
}

function original(text, binding, session, revision) {
  const data = parse(text);
  check(
    data?.format === 1 &&
      data.binding === binding &&
      data.session === session &&
      data.revision === revision &&
      typeof data.gzip === "string",
    "Different archive",
  );
  const raw = gunzipSync(Buffer.from(data.gzip, "base64"), { maxOutputLength: limit }).toString(
    "utf8",
  );
  check(data.sha256 === hash(raw), "Damaged archive");
  return raw;
}

// The commit point is always board.json. Interrupted page writes can be replayed
// even after a lost reply. No marker, permission, task or decision is advanced.
function replace(file, before, next) {
  const bytes = Buffer.from(next);
  for (let start = 0, i = 0; start < bytes.length; i++) {
    let end = Math.min(start + page, bytes.length);
    while ((bytes[end] & 0xc0) === 0x80) end--;
    if (i) {
      const path = file("board-" + i + ".txt");
      const old = read(path);
      const chunk = bytes.toString("utf8", start, end);
      if (old !== chunk) atomic(path, old, chunk);
    }
    start = end;
  }
  if (before !== next) atomic(file("board.json"), before, next);
}

export function retention(p, action, { id, session, revision }, thread) {
  check(
    (id === "legacy" || fingerprint(id)) &&
      timestamp(session) &&
      Number.isSafeInteger(revision) &&
      revision > 0,
    "Supply storage ID, session and revision",
  );
  check(typeof thread === "string" && thread, "Only the owning thread can manage retention");
  return locked(p, () => {
    const board = selectBoard(p.root, thread, id);
    const binding = bindingId(board);
    const dir = ".teamlead/v2/" + (id === "legacy" ? "" : "sessions/" + id + "/");
    const file = (name) => safe(p.root, dir + name);
    const stamp = session.replaceAll(":", "-");
    const history = file("history/" + stamp + ".json");
    if (action === "inspect") {
      const raw = privateText(history, limit);
      const state = verify(raw, binding, session, revision);
      check(state.phase === "closed", "Expected a closed archive");
      return { historical: true, state, sha256: hash(raw) };
    }
    check(board.history[0].at === session && board.revision === revision, "Board changed");
    const current = read(file("board.json"));
    check(same(parse(current), board), "Board changed during retention");
    const state = verify(current, binding, session, revision);
    const info = { id, session, revision, bytes: Buffer.byteLength(current) };
    if (action === "archive") {
      check(state.phase === "closed", "Archive only a closed session");
      const old = privateText(history, limit);
      if (old === null) atomic(history, null, current);
      check(privateText(history, limit) === current, "Different historical session");
      return { ...info, sha256: hash(current) };
    }
    check(
      ["compact", "restore"].includes(action) && state.phase !== "closed",
      "Use compact or restore on the current session",
    );
    const snapshot = file("retention/" + stamp + "-" + revision + ".json");
    if (action === "compact" && privateText(snapshot, limit * 2) === null) {
      const data = {
        format: 1,
        binding,
        session,
        revision,
        sha256: hash(current),
        gzip: gzipSync(current).toString("base64"),
      };
      atomic(snapshot, null, JSON.stringify(data) + "\n");
    }
    const source = original(privateText(snapshot, limit * 2), binding, session, revision);
    check(same(verify(source, binding, session, revision), state), "Different archive state");
    const compact = compactBoard(state);
    check(current === source || current === compact, "Conflict: unexpected board encoding");
    const next = action === "restore" ? source : compact;
    check(same(verify(next, binding, session, revision), state), "Lossy compaction");
    replace(file, current, next);
    check(read(file("board.json")) === next, "Retention write failed");
    return { ...info, outputBytes: Buffer.byteLength(next), sha256: hash(next) };
  });
}
