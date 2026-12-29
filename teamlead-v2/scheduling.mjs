import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { requireThat as check } from "./files.mjs";
import { remainingCorrections } from "./integration.mjs";
import { active, current, occupancy, reservationRoute } from "./policy.mjs";
import { authorizeReservation, validateWritePaths } from "./proposal.mjs";

const PROJECT_LIMIT = 10;
const FAILURE_RETRIES = 2;

// A new file can still be below an existing symlink.
function localPath(name) {
  try {
    return realpathSync.native(name);
  } catch (error) {
    const parent = path.dirname(name);
    if (error.code !== "ENOENT" || parent === name) throw error;
    check(!lstatSync(name, { throwIfNoEntry: false }), "Unresolved write path alias");
    return path.join(localPath(parent), path.basename(name));
  }
}

function claim(board, assignment) {
  if (assignment?.role !== "implementation" || assignment.writePaths === undefined) return;
  const { host, repository, writePaths } = assignment;
  const local = host === board.environment;
  const paths = local ? path : /^[a-z]:[\\/]|^\\\\/i.test(repository) ? path.win32 : path.posix;
  const canonical = (name) => {
    const value = local ? localPath(path.resolve(name)) : paths.join(name, ".");
    return paths === path.win32 ? value.toLowerCase() : value;
  };
  const root = canonical(repository);
  const files = validateWritePaths(writePaths).map((name) => {
    const relative = paths.relative(root, canonical(paths.join(root, name)));
    check(
      relative !== ".." && !relative.startsWith(".." + paths.sep) && !paths.isAbsolute(relative),
      "Write path outside repository",
    );
    // Two new names on a default macOS volume can alias before realpath can see them.
    const key = relative.split(paths.sep).join("/");
    return local && process.platform === "darwin" ? key.normalize("NFD").toLowerCase() : key;
  });
  return { host, root, files };
}

function overlaps(a, b) {
  if (a.root !== b.root) return false;
  return a.files.some((x) =>
    b.files.some((y) => !x || !y || x === y || x.startsWith(y + "/") || y.startsWith(x + "/")),
  );
}

// boards is the full set from this project lock. Replace the on-disk copy of the
// acting board with its in-batch state. Each untracked seat is budgeted by one lead.
function projectState(s, boards) {
  const teams = new Map();
  for (const board of [...boards, s]) {
    teams.set(JSON.stringify([board.environment, board.project, board.lead]), board);
  }
  let occupied = 0;
  const writers = [];
  for (const board of teams.values()) {
    if (board.phase === "closed") continue;
    check(Number.isSafeInteger(board.external) && board.external >= 0, "Invalid external count");
    const live = board.tasks.filter((t) => active(current(t)));
    // Dormant sessions have no lead seat until they schedule again.
    if (board !== s && !live.length && !board.external) continue;
    occupied += 1 + board.external + live.length;
    for (const { assignment } of live) {
      if (assignment?.role === "implementation" && assignment.writePaths !== undefined)
        writers.push({ board, assignment });
    }
  }
  const local = s.phase === "closed" ? 0 : occupancy(s);
  const free =
    s.phase === "open" ? Math.max(0, Math.min(PROJECT_LIMIT - occupied, s.cap - local)) : 0;
  return { seats: { occupied, limit: PROJECT_LIMIT, local, cap: s.cap, free }, writers };
}

function checkCapacity(capacity, provider) {
  if (capacity == null) return;
  const { freeSlots, providers } = capacity;
  check(
    typeof capacity === "object" &&
      !Array.isArray(capacity) &&
      (freeSlots == null || (Number.isSafeInteger(freeSlots) && freeSlots >= 0)) &&
      (providers == null || (typeof providers === "object" && !Array.isArray(providers))),
    "Invalid capacity",
  );
  check(freeSlots !== 0, "No free provider slots");
  if (!providers || !Object.hasOwn(providers, provider)) return;
  const limit = providers[provider];
  check(
    limit &&
      typeof limit === "object" &&
      !Array.isArray(limit) &&
      (limit.available == null || typeof limit.available === "boolean") &&
      (limit.remaining == null ||
        (Number.isFinite(limit.remaining) && limit.remaining >= 0 && limit.remaining <= 1)),
    "Invalid capacity for " + provider,
  );
  check(limit.available !== false && limit.remaining !== 0, "Provider unavailable: " + provider);
}

function eligible(s, t, event, project, { catalog, capacity }) {
  check(s.phase === "open", "Cannot dispatch while suspended or closed");
  const last = current(t);
  check(!active(last), "Unresolved attempt: " + last?.state);
  check(!t.hold, "Fresh Gemini assessment required");
  check(!["accepted", "completed"].includes(t.state), "Already " + t.state);
  authorizeReservation(s, event);
  for (const id of t.deps) {
    check(
      s.tasks.find((other) => other.id === id)?.state === "accepted",
      "Dependency pending: " + id,
    );
  }
  if (t.state === "blocked") check(remainingCorrections(s, t) !== 0, "Correction limit reached");
  const recent = t.attempts.slice(-1 - FAILURE_RETRIES);
  check(
    recent.length <= FAILURE_RETRIES ||
      !recent.every((a) => a.state === "failed" || a.state === "cancelled"),
    "Failure retry limit reached. Propose a new assignment.",
  );
  if (catalog !== undefined) reservationRoute(catalog, t.assignment.target);
  checkCapacity(capacity, t.assignment.target.providerInstanceId);
  check(project.seats.local < s.cap, "Queue until a slot frees on this team");
  check(project.seats.occupied < PROJECT_LIMIT, "Queue until a project slot frees");
  const write = claim(s, t.assignment);
  if (write) {
    for (const { board, assignment } of project.writers) {
      if (assignment.host !== write.host) continue;
      check(!overlaps(write, claim(board, assignment)), "Overlapping write paths");
    }
  }
}

// Each candidate is evaluated independently. Recheck under the writer lock after each reserve.
export function readiness(s, boards, { catalog, capacity, byHost = {} } = {}, verifyBase) {
  const project = projectState(s, boards);
  const ready = [],
    blocked = [];
  for (const t of s.tasks) {
    const assignment = t.assignment;
    const host = assignment?.host;
    const resources = Object.hasOwn(byHost, host)
      ? byHost[host]
      : host === s.environment
        ? { catalog, capacity }
        : {};
    const event = {
      id: t.id,
      proposal: s.proposal?.key,
      base: assignment?.base,
      target: assignment?.target,
      host,
      attempt: current(t)?.key,
    };
    try {
      eligible(s, t, event, project, resources);
      verifyBase?.(assignment);
      ready.push(t.id);
    } catch (error) {
      blocked.push({ id: t.id, reason: error.message });
    }
  }
  return { seats: project.seats, ready, blocked };
}

// Call immediately before policy.apply in the same locked transaction. Always
// pass replays through apply so it can check exact payload equality.
export function assertReservation(s, event, boards, { catalog, capacity } = {}) {
  check(event.op === "reserve", "Expected reserve event");
  if (s.history.some((h) => h.key === event.key)) return;
  const t = s.tasks.find((t) => t.id === event.id);
  check(t, "Need an approved assignment for task " + event.id);
  check(catalog !== undefined, "Include the live provider catalog");
  eligible(s, t, event, projectState(s, boards), { catalog, capacity });
}

// Only increases need admission. A project already above its limit must be able to drain.
export function assertBudget(s, event, boards) {
  check(event.op === "budget", "Expected budget event");
  if (event.external <= s.external || s.history.some((h) => h.key === event.key)) return;
  const { seats } = projectState({ ...s, external: event.external }, boards);
  check(seats.occupied <= PROJECT_LIMIT, "External budget exceeds project limit");
}
