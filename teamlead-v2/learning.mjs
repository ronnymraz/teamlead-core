import fs from "node:fs";
import { isDeepStrictEqual as same } from "node:util";
import { hash, memory, privateText, requireThat as check, safe } from "./files.mjs";
import { bindingId, writer } from "./sessions.mjs";
import { attemptIndex, incidents, summary } from "./incidents.mjs";
import { promoteReviewed } from "./memory.mjs";
import { checkout } from "./reports.mjs";
import { deliveryReport } from "./delivery.mjs";
import { checkStatus } from "./integration.mjs";
import { incidentSession } from "./supervision.mjs";

// Same-day handoff sorting leaves a manually prepared digest ahead of this one.
const suffix = (board) => "-000000-tl-" + hash(incidentSession(board)) + ".md";
const noteFile = (p, path) => safe(p.root, ".teamlead/memory/" + path);

function today() {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

// Read only metadata. Safe outside the lock, including before init. No note names
// supplied by users, excerpts, incident contents or unbounded arrays enter startup.
// Use memory read PATH, memory brief or the incident commands for details.
export function startupMemory(p, board) {
  const view = {
    advisoryOnly: true,
    index: "MEMORY.md",
    digest: null,
    detail: [
      "memory excerpt PATH",
      "memory brief",
      "memory incident status",
      "memory incident outcomes",
    ],
  };
  try {
    const index = fs.lstatSync(noteFile(p, view.index), { throwIfNoEntry: false });
    if (index && !index.isFile()) throw Error("Invalid index");
    view.indexBytes = index?.size ?? null;
    if (index?.size > 6144) view.overBudget = true;
    const directory = noteFile(p, "sessions");
    if (board && fs.existsSync(directory)) {
      const end = suffix(board);
      const dir = fs.opendirSync(directory);
      try {
        for (let entry; (entry = dir.readSync()); ) {
          if (!entry.isFile() || !entry.name.endsWith(end)) continue;
          const date = entry.name.slice(0, -end.length);
          if (!/^\d{4}-\d\d-\d\d$/.test(date)) continue;
          const path = "sessions/" + entry.name;
          if (!view.digest || path > view.digest) view.digest = path;
        }
      } finally {
        dir.closeSync();
      }
    }
  } catch {
    view.unavailable = true;
  }
  return view;
}

function identifier(value) {
  if (typeof value !== "string" || !/^[\w][\w./:-]{0,99}$/.test(value) || value.includes(".."))
    return false;
  try {
    return !!summary(value, 100);
  } catch {
    return false;
  }
}

// Attribute the finding to the result that needed correction, never its replacement.
// A failed launch can copy a remedy onto another reservation. Only the original
// charge has a correction event. Link to the private board instead of copying prose.
function linkCorrections(p, board, rows) {
  const session = incidentSession(board);
  const tasks = new Map(board.tasks.map((t) => [t.id, t]));
  const index = attemptIndex(board.tasks);
  const links = [];
  for (const [i, entry] of board.history.entries()) {
    const e = JSON.parse(entry.payload);
    if (!e.correction || !["change", "reserve"].includes(e.op)) continue;
    const t = tasks.get(e.id);
    if (t?.assignment?.role !== "implementation") continue;
    const key = e.op === "reserve" ? e.key : e.attempt;
    const { baseline, control, reproduction, cause } = e.correction;
    if (
      !t.remedies?.some(
        (r) =>
          r.attempt === key &&
          r.baseline === baseline &&
          r.control === control &&
          r.reproduction === reproduction &&
          r.cause === cause,
      )
    )
      continue;
    const at = t.attempts.findIndex((a) => a.key === key);
    const attempt = t.attempts[e.op === "reserve" ? at - 1 : at]?.key;
    check(index.get(attempt)?.task === t && identifier(attempt), "Verify correction identity");
    const sourceEvent = identifier(e.key) ? e.key : "correction-" + hash(e.key);
    const evidence = "board/" + session + "#history-" + i + ".correction";
    const prior = rows.filter(
      (row) =>
        row.session === session &&
        index.get(row.attempt)?.attempt === attempt &&
        row.sourceEvent === sourceEvent,
    );
    if (prior.length) {
      // A manual classification or review takes precedence over inference.
      for (const row of prior) links.push({ id: row.id, baseline, evidence });
      continue;
    }
    const result = incidents(p, "record", {
      session,
      attempt,
      sourceEvent,
      baseline,
      evidence,
      control: evidence + ".control",
      reproduction: evidence + ".reproduction",
      classification: "unknown",
      taskType: "implementation",
      version: baseline,
      paths: t.assignment.writePaths ?? ["."],
      component: "assignment-" + hash(t.id).slice(0, 16),
      behavior: "blocked-result",
      cause: evidence + ".cause",
      expected: "Meet the approved checks",
      observed: "Reproduced on the blocked commit",
      intervention: evidence + ".remedy",
    });
    links.push({ id: result.id, baseline, evidence });
  }
  return links;
}

const states = new Set([
  "accepted",
  "completed",
  "blocked",
  "cancelled",
  "failed",
  "planned",
  "stale",
  "reserved",
  "unknown",
  "running",
  "waiting",
  "stopping",
]);

function digestBody(board, git, rows, links) {
  const session = incidentSession(board);
  const local = rows.filter((row) => row.session === session && row.status !== "excluded");
  const tasks = deliveryReport(board).tasks.map((row, i) => {
    const t = board.tasks[i];
    const state = t.stale ? "stale" : t.hold ? "held" : states.has(t.state) ? t.state : "unknown";
    const fields = ["- Task " + (i + 1), state];
    if (row.worker.commit) fields.push("worker " + row.worker.commit);
    const status = checkStatus(t);
    if (!t.stale && status !== "missing") fields.push("check " + status);
    if (row.snapshot) {
      fields.push("checkout " + row.snapshot.integration.commit);
      for (const flag of ["integrated", "transferred", "pushed", "installed", "running"])
        if (row[flag] === true) fields.push(flag);
    }
    return fields.join(" / ");
  });
  return [
    "Git HEAD: " + (git.head ?? "unborn"),
    "Checkout: " + (git.dirty ? "local changes" : "clean"),
    "Binding: " + bindingId(board),
    "Session: " + board.history[0].at,
    "Board: " + board.phase + " at revision " + board.revision,
    "Tasks in board order. Verify decisions and checks on the board before acting.",
    ...tasks,
    "Incidents: " +
      local.length +
      " / unresolved " +
      local.filter((r) => r.status !== "resolved").length,
    ...links.map(
      ({ id, baseline, evidence }) =>
        "- Correction " + id + " / baseline " + baseline + " / control " + evidence + ".control",
    ),
    "Details: memory incident read, memory incident outcomes and memory brief.",
  ].join("\n");
}

// The generated region is replaceable only if intact. Keep custom additions,
// observations and a link to the exact prior evidence in the Markdown backups.
function refreshDigest(p, board, body) {
  const path = "sessions/" + today() + suffix(board);
  const file = noteFile(p, path);
  const before = privateText(file, 8 * 1024 * 1024);
  const note = memory(p, "read", path);
  check(note.content === before, "Digest changed");
  let extra = "";
  if (before !== null) {
    const match = before.match(
      /<!-- tl:digest -->\n([\s\S]*?)\n<!-- tl:capture ([a-f0-9]{64}) -->([\s\S]*?)\n<!-- \/tl:digest -->/,
    );
    check(match && hash(match[1]) === match[2], "Review changed digest");
    extra = match[3];
    const prior = match[1].replace(
      /\nEarlier evidence: teamlead-v2-backups\/[a-f0-9]{64}\.md$/,
      "",
    );
    if (prior === body) body = match[1];
    else {
      const backup = "teamlead-v2-backups/" + note.revision + ".md";
      const existing = privateText(safe(p.common, backup), 8 * 1024 * 1024);
      check(existing === null || existing === before, "Damaged backup");
      body += "\nEarlier evidence: " + backup;
    }
  }
  const block = body + "\n<!-- tl:capture " + hash(body) + " -->" + extra;
  const saved = memory(p, "digest", path, note.revision, block);
  const after = privateText(file, 8 * 1024 * 1024);
  check(
    after && hash(after) === saved.revision && after.includes(block.trimEnd()),
    "Digest changed",
  );
  return { path, revision: saved.revision };
}

// Caller MUST hold locked(p, ...) across board save, capture, and any retirement
// decision. Pass the committed board and actual T3 thread. Retry from the latest
// persisted board after interruption, including on recovery. Only a fresh verified
// receipt for this exact revision gates retirement. A failure never undoes an event,
// grants permission, or includes a private exception. Keep the board and retry.
export function captureLearning(p, board, thread) {
  let stage = "owner";
  try {
    check(thread && thread === board?.lead, "Owner required");
    stage = "board";
    const { state } = writer(p.root, board, { targetOnly: true });
    // The serializer adds pageHash on disk only, and can refresh an old page hash.
    const { pageHash, ...saved } = state;
    const expected = JSON.parse(JSON.stringify(board));
    delete expected.pageHash;
    check(same(saved, expected), "Board changed");
    if (pageHash !== undefined)
      check(pageHash === hash(JSON.stringify(saved, null, 2) + "\n"), "Damaged pages");
    stage = "incidents";
    let rows = incidents(p, "list");
    const links = linkCorrections(p, state, rows);
    if (links.length) {
      rows = incidents(p, "list");
      check(
        links.every(({ id }) => rows.some((r) => r.id === id)),
        "Missing incident",
      );
    }
    stage = "digest";
    const digest = refreshDigest(p, state, digestBody(state, checkout(p.root), rows, links));
    stage = "lessons";
    promoteReviewed(p, state, rows);
    return {
      verified: true,
      binding: bindingId(state),
      session: state.history[0].at,
      revision: state.revision,
      digest,
      corrections: links.length,
    };
  } catch {
    return { verified: false, stage };
  }
}

// Preview only. A real claim always captures the current board under the lock.
export function previewLearning(p, board, input) {
  const path = startupMemory(p, board).digest;
  if (!path || path !== input.memory?.path) return false;
  const text = privateText(noteFile(p, path), 8 * 1024 * 1024);
  if (!text || hash(text) !== input.memory.revision) return false;
  const parts = text.split(/<!-- \/?tl:digest -->/);
  const block = parts[1]?.match(/^\n([\s\S]*?)\n<!-- tl:capture ([a-f0-9]{64}) -->/);
  if (parts.length !== 3 || !block || hash(block[1]) !== block[2]) return false;
  const tasks = digestBody(board, checkout(p.root), [], []).split("\nIncidents:")[0];
  return block[1].startsWith(tasks + "\nIncidents:");
}
