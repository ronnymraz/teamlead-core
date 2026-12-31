import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, realpathSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { checkoutClaim, isElsewhere, overlaps, sameFolder, writeClaim } from "./claims.mjs";
import { atomic, hash, locked, read, requireThat as check, safe } from "./files.mjs";
import { git, inspect, root as checkoutRoot } from "./integration.mjs";
import { active, current } from "./policy.mjs";
import { checkout } from "./reports.mjs";
import {
  accounted,
  archivedBoard,
  archives,
  bindingId,
  closed,
  isReader,
  projectBoards,
  sessions,
} from "./sessions.mjs";

// An approved assignment already pins its repository, branch and base. This file
// decides whether that pin may be dispatched from the primary board. Git facts are
// checked here. T3 routing can only be reported by the lead, so a successful guard
// never proves where a child will run. Check that with verifyWorkerCheckout.

const text = (v) => typeof v === "string" && !!v.trim();
const repropose = "Propose the new base for approval. Replace started tasks using new IDs.";

function real(name) {
  try {
    return realpathSync.native(name);
  } catch {
    return null;
  }
}

const canonical = (name) => text(name) && path.isAbsolute(name) && real(name) === name;

function primaryRepository(p) {
  const repo = { root: real(p.root), common: real(p.common) };
  check(repo.root && repo.common, "Primary checkout not found: " + p.root);
  return repo;
}

function pinned(state, assignment) {
  return assignment.host === state.environment && !isReader(assignment);
}

const inPrimary = (p, assignment) => real(assignment.repository) === real(p.root);

// A primary checkout takes its boards along when it moves, but its reservations keep the
// path from before. Only the attempt then shows which repository it was made for.
function heldInPrimary(p, { assignment, attempts }) {
  const attempt = attempts.at(-1);
  if (!isReader(assignment)) {
    if (isElsewhere(attempt)) return false;
    if (active(attempt)) return true;
  }
  return inPrimary(p, assignment);
}

const isSibling = (p, state, t) =>
  !!t.assignment && pinned(state, t.assignment) && !heldInPrimary(p, t);

// Claims compare canonical roots, so a pin must name the one primary checkout
// by its exact path. Aliases, subfolders and linked worktrees are refused.
function repository(name) {
  check(text(name) && path.isAbsolute(name), "Pin an absolute local repository path");
  const target = real(name);
  check(target, "Pinned repository not found: " + name);
  check(target === name, "Pin the canonical repository path " + target + " instead of " + name);
  let common;
  try {
    check(checkoutRoot(name) === name && lstatSync(path.join(name, ".git")).isDirectory());
    common = real(git(name, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
    check(common === real(path.join(name, ".git")));
  } catch {
    throw Error(
      "Pin the root of a primary Git checkout, not a subfolder, linked worktree or submodule: " +
        name,
    );
  }
  return { root: name, common };
}

function siblingRepository(p, assignment) {
  const repo = repository(assignment.repository);
  check(!sameFolder(repo.common, p.common), "Pin the primary checkout of this repository");
  return repo;
}

function parse(file, content, valid, reason) {
  let record;
  try {
    record = JSON.parse(content);
  } catch {
    // Reported below with the recovery step.
  }
  check(valid(record), reason + " Verify that no attempt is active, then remove " + file);
  return record;
}

// A path can be reused by an unrelated checkout. The random ID tells a new
// repository apart, even one that reuses the inode. The inode tells a copy apart.
// Device numbers are left out because they can change when a computer restarts.
const identityFile = (common) => safe(common, "teamlead-v2-scheduler.json");

function identity(common) {
  const file = identityFile(common);
  const before = read(file);
  const ino = String(statSync(common, { bigint: true }).ino);
  if (before === null) return { ino };
  const { id } = parse(
    file,
    before,
    (r) => r?.version === 1 && /^[0-9a-f-]{36}$/.test(r.id),
    "Invalid scheduler identity.",
  );
  return { id, ino };
}

const sameCheckout = (saved, now) =>
  now.id !== undefined && saved?.id === now.id && saved.ino === now.ino;

// The record in a sibling is copied, moved or removed together with its files. The attempt
// therefore keeps the identity of the checkout that it was reserved for on the board.
const isBound = (attempt, repo) => sameCheckout(attempt.checkout, identity(repo.common));

const validRows = (rows) =>
  Array.isArray(rows) &&
  rows.length > 0 &&
  rows.every(
    (row) =>
      text(row?.binding) &&
      text(row.session) &&
      Number.isSafeInteger(row.revision) &&
      row.revision > 0 &&
      text(row.history),
  );

// Names the checkout that last scheduled work here, and the boards that held it.
// Those boards remain the claim ledger. The record only makes their loss visible.
function recordedOwner(repo) {
  const file = safe(repo.common, "teamlead-v2-primary.json");
  const before = read(file);
  if (before === null) return { file, before };
  const record = parse(
    file,
    before,
    (r) =>
      r?.version === 2 &&
      [r.owner?.root, r.repository].every((name) => text(name) && path.isAbsolute(name)) &&
      text(r.owner.id) &&
      text(r.owner.ino) &&
      validRows(r.boards),
    "Invalid repository scheduler record.",
  );
  return { file, before, ...record };
}

// Kept in the primary's Git directory, because a restored board can be older than the
// proposal that names a sibling. The rows repeat the registration for the case that the
// sibling is no longer at its path.
function recordedSiblings({ common }) {
  const file = safe(common, "teamlead-v2-siblings.json");
  const before = read(file);
  if (before === null) return { file, before, siblings: [] };
  const { siblings } = parse(
    file,
    before,
    (r) =>
      r?.version === 1 &&
      Array.isArray(r.siblings) &&
      r.siblings.every(
        (row) =>
          [row?.root, row?.id, row?.ino].every(text) &&
          path.isAbsolute(row.root) &&
          validRows(row.boards),
      ),
    "Invalid list of scheduled repositories.",
  );
  return { file, before, siblings };
}

const ended = ["cancelled", "interrupted", "completed", "failed"];

const isWriter = (t) => active(current(t)) && !isReader(t.assignment);

const writing = (board, matches = () => true) =>
  board.tasks.some((t) => isWriter(t) && matches(t));

const locatedAt = (board, roots) => ({ assignment: a }) =>
  a?.host === board.environment &&
  (roots.includes(a.repository) || roots.includes(real(a.repository)));

const writingAt = (board, roots) => writing(board, locatedAt(board, roots));

// Board history is only ever appended to. Its digest up to a revision identifies the
// events saved by then, including each reservation and launch. A revision number does
// not: a restored board reaches the same number again with other events.
function historyDigest(board, revision) {
  const events = board.history.slice(0, revision);
  return hash(JSON.stringify(events.map(({ key, at, payload }) => [key, at, payload])));
}

const ledgerEntry = (board) => ({
  binding: bindingId(board),
  session: board.history[0].at,
  revision: board.revision,
  history: historyDigest(board, board.revision),
});

const continues = (board, { binding, session, revision, history }) =>
  bindingId(board) === binding &&
  board.history[0].at === session &&
  board.revision >= revision &&
  historyDigest(board, revision) === history;

// A missing, older, restored or incomplete board could have held a claim that is no
// longer visible. A later session counts only if the recorded one was closed.
function recordedBoards(root, entries, recorded) {
  return recorded.map((row) => {
    const entry = entries.find(({ state }) => bindingId(state) === row.binding);
    const live = entry.state.history[0].at === row.session;
    const board = live ? entry.state : archivedBoard(root, entry.id, row.session);
    check((live || closed(board)) && continues(board, row));
    return board;
  });
}

// Whether the record was written with this reservation or after it.
const registered = ({ boards = [] }, state, attempt) =>
  boards.some(
    (row) =>
      continues(state, row) &&
      state.history.slice(0, row.revision).some((event) => event.key === attempt.key),
  );

// Schedulers leave closed sessions out, so an archive must show that it was settled.
function assertArchives(root) {
  for (const { file, read: archived } of archives(root)) {
    let released = false;
    try {
      released = closed(archived());
    } catch {
      // Reported below with the recovery step.
    }
    check(
      released,
      "The archived session does not show that its work was settled. Verify in T3 that no attempt is active, then move this file out of the project: " +
        file,
    );
  }
}

const unavailable = (root, name, file) =>
  "Cannot read the boards in " +
  root +
  " that last scheduled " +
  name +
  ". They or the checkout may have been moved, replaced, damaged or restored, or saving a reservation or launch was interrupted. Put them back, or verify that no attempt is active there and remove " +
  file;

// Only a primary checkout can hold a registration. A proposed path can be anything.
function gitFolder(name) {
  const folder = path.join(name, ".git");
  try {
    return lstatSync(folder).isDirectory() ? real(folder) : null;
  } catch {
    return null;
  }
}

// Every other repository that these boards proposed local work for.
function proposedSiblings({ root }, entries) {
  const local = ({ state: { environment, history } }) =>
    history
      .map(({ payload }) => JSON.parse(payload))
      .flatMap((e) => (e.op === "propose" ? e.tasks : []))
      .filter(({ host }) => (host ?? environment) === environment);
  return entries
    .flatMap(local)
    .map((task) => task.repository)
    .filter((name) => text(name) && path.isAbsolute(name))
    .map((name) => real(name) ?? name)
    .filter((name) => name !== root);
}

// A project folder can be restored from a complete older copy. Its boards agree with
// themselves, but a later reservation is only known to the registrations in the Git
// directories. Compare all of them, because the lost work could reach any repository.
// Returns whether this project also schedules other repositories.
function assertRegistrations(p) {
  const primary = primaryRepository(p);
  const now = identity(primary.common);
  const { file, siblings } = recordedSiblings(primary);
  const entries = [...sessions(primary.root)];
  const compare = (name, rows, source) => {
    try {
      recordedBoards(primary.root, entries, rows);
    } catch {
      throw Error(unavailable(primary.root, name, source));
    }
  };
  const names = [...siblings.map((row) => row.root), ...proposedSiblings(primary, entries)];
  for (const name of new Set([primary.root, ...names])) {
    const common = gitFolder(name);
    // The registration in the listed checkout decides, also when it was removed.
    const listed = siblings.find((row) => row.root === name);
    if (listed && !(common && sameCheckout(listed, identity(common))))
      compare(name, listed.boards, "its entry from " + file);
    if (!common) continue;
    const { file: source, owner, boards } = recordedOwner({ common });
    // The path covers a primary that was itself replaced by a restored copy.
    if (owner && (sameCheckout(owner, now) || owner.root === primary.root))
      compare(name, boards, source);
  }
  return names.length > 0;
}

// Any writer on this primary can reach any repository through a link, and linked hosts
// share its paths. Lost work on one board, whichever repository it was in, could therefore
// be written twice. This covers the acting board as well as its peers.
function assertBoards(p) {
  const { root } = p;
  for (const { state } of sessions(root))
    check(
      accounted(state),
      "The board of lead " +
        state.lead +
        " lost work that its history leaves open, or has a task that does not match the history of its own board. Restore its latest complete board, or verify its attempts in T3 before correcting it.",
    );
  assertArchives(root);
  assertRegistrations(p);
}

// A linked host prepares its own checkout of this project. T3 cannot route it to another
// repository, and its files cannot be inspected from here. Only local evidence is used: a
// path that names another checkout on this computer, and a base that this project does
// not contain. A sibling that shares the base and has no checkout at the same path here
// cannot be told apart. The lead must confirm the linked checkout after launch.
function assertLinkedPrimary(p, state, { host, repository: name, base }, routing) {
  const primary = primaryRepository(p);
  const refuse = (reason) =>
    reason +
    " Linked host " +
    host +
    " can only work on this project. Lead work on another repository from its own primary checkout.";
  check(
    text(name) && /^(\/|[a-z]:[\\/]|\\\\)/i.test(name) && !/[\\/]\.{1,2}([\\/]|$)/.test(name),
    refuse("Pin the absolute path of this project on the linked host instead of " + name + "."),
  );
  const target = path.isAbsolute(name) ? real(name) : null;
  if (target && statSync(target).isDirectory())
    check(isProjectRoot(primary, target), refuse(name + " is not a checkout of this project."));
  if (routing?.environment === state.environment && Array.isArray(routing.folders))
    check(
      target === primary.root || !routing.folders.includes(name),
      refuse(name + " is another folder of the local T3 project."),
    );
  let known;
  try {
    known = git(primary.root, ["cat-file", "-t", base]) === "commit";
  } catch {
    known = false;
  }
  check(known, refuse("The approved base " + base + " is not a commit in this project."));
}

// A local folder that holds no Git data says nothing about the same path on another host.
function isProjectRoot({ root, common }, target) {
  if (target === root) return true;
  const ask = (option) => real(git(target, ["rev-parse", "--path-format=absolute", option]));
  let shared;
  try {
    shared = ask("--git-common-dir");
  } catch {
    return !readdirSync(target).includes(".git");
  }
  try {
    return shared === common && ask("--show-toplevel") === target;
  } catch {
    return false;
  }
}

// Boards in separate repositories cannot see each other's claims. Allow one
// scheduling checkout at a time while any implementation attempt is unresolved,
// whether its worker is on this computer or on a linked host.
// Returns the current record and whether this primary owns it.
function assertSoleScheduler(p, repo) {
  const primary = primaryRepository(p);
  if (repo.root !== primary.root) {
    check(
      !projectBoards(repo.root).some((board) => !accounted(board) || writing(board)),
      "A board in " + repo.root + " has unresolved work. Reconcile it before scheduling from here.",
    );
    assertArchives(repo.root);
  }
  const record = recordedOwner(repo);
  if (record.before === null) return { record, owned: false };
  const { owner } = record;
  const owned = sameCheckout(owner, identity(primary.common));
  const root = owned ? primary.root : owner.root;
  // The registration of the primary itself was compared together with its boards.
  if (owned && repo.root === root) return { record, owned };
  const lost = unavailable(root, repo.root, record.file);
  // Pins name the location at reservation time, which a later move leaves behind.
  const roots = owned ? [] : [repo.root];
  if (!owned || record.repository !== repo.root) roots.push(record.repository);
  let ledger, unresolved;
  try {
    if (!owned) check(sameCheckout(owner, identity(repository(root).common)));
    const entries = [...sessions(root)];
    ledger = recordedBoards(root, entries, record.boards);
    unresolved = entries.some(({ state }) => writingAt(state, roots));
  } catch {
    throw Error(lost);
  }
  check(
    !unresolved,
    "The board in " + root + " has unresolved work in " + repo.root + ". Reconcile it first.",
  );
  // Work that is no longer visible, including work that reaches this repository by a link.
  check(ledger.every(accounted), lost);
  return { record, owned };
}

function worktrees(repo) {
  return git(repo.root, ["worktree", "list", "--porcelain"])
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => real(line.slice(9)))
    .filter((name) => name && name !== repo.root);
}

const firstLine = (content) => content?.replace(/\n$/, "");

// A registered path proves nothing about what is there now. Git run in a folder
// without its own .git answers for an enclosing repository, and Git run in a linked
// checkout can rewrite its registration. Compare the files before running Git there.
function linkedWorktree(repo, name) {
  try {
    check(canonical(name) && worktrees(repo).includes(name));
    const link = path.join(name, ".git");
    check(lstatSync(link).isFile());
    const target = firstLine(read(link)).match(/^gitdir: (.+)$/)?.[1];
    const gitdir = real(path.resolve(name, target));
    check(gitdir && path.dirname(gitdir) === path.join(repo.common, "worktrees"));
    const registered = firstLine(read(path.join(gitdir, "gitdir")));
    check(real(path.resolve(gitdir, registered)) === link);
    const ask = (option) => real(git(name, ["rev-parse", "--path-format=absolute", option]));
    check(
      checkoutRoot(name) === name &&
        ask("--git-dir") === gitdir &&
        ask("--git-common-dir") === repo.common,
    );
    return git(name, ["rev-parse", "--verify", "HEAD^{commit}"]);
  } catch {
    throw Error(
      "The reported folder is no longer an intact linked worktree of " + repo.root + ": " + name,
    );
  }
}

const contains = (repo, base, head) =>
  git(repo.root, ["merge-base", "--is-ancestor", base, head], { allowOne: true }) !== null;

function verifyPin(repo, { branch, base }) {
  const head = git(repo.root, ["rev-parse", "--verify", "HEAD^{commit}"]);
  const ref = git(repo.root, ["symbolic-ref", "-q", "--no-recurse", "HEAD"], { allowOne: true });
  check(
    head === base && ref === "refs/heads/" + branch,
    "Pinned checkout changed in " +
      repo.root +
      ". Expected " +
      branch +
      " @ " +
      base +
      ", found " +
      (ref?.replace(/^refs\/heads\//, "") ?? "detached") +
      " @ " +
      head +
      ". " +
      repropose,
  );
  try {
    inspect(repo.root, base, branch);
  } catch (error) {
    throw Error("Pinned repository " + repo.root + " is not ready. " + error.message);
  }
}

// Return the first reported folder that is an intact worktree with this history.
function observedWorktree(repo, reported, related, reason) {
  const names = worktrees(repo).filter((name) => reported.includes(name));
  check(
    names.length,
    "The observed child did not report a separate worktree of " +
      repo.root +
      " by its canonical absolute path. This route is unsupported.",
  );
  let failure;
  for (const name of names)
    try {
      check(related(linkedWorktree(repo, name)), reason + ": " + name);
      return name;
    } catch (error) {
      failure = error;
    }
  throw failure;
}

function verifyRoute(p, state, repo, { base }, routing) {
  check(
    !path.isAbsolute(state.project),
    "Dispatch to another repository needs a board bound to the T3 project ID, not a path",
  );
  check(
    routing,
    "No T3 routing evidence for " +
      repo.root +
      ". Stock delegation has no repository argument. Supply routing, or lead this work from that repository's own primary checkout.",
  );
  check(
    routing.environment === state.environment && routing.project === state.project,
    "Routing evidence is for a different T3 environment or project",
  );
  const primary = primaryRepository(p);
  for (const { root } of [primary, repo])
    check(
      Array.isArray(routing.folders) && routing.folders.includes(root),
      "The T3 project folders do not include the exact repository root " + root,
    );
  const { threadId, folders: reported } = routing.observed ?? {};
  check(
    text(threadId) && Array.isArray(reported),
    "Folder membership does not show that T3 prepares " +
      repo.root +
      " for a child. Launch an approved read-only assignment with worktree isolation and supply its reported folders as routing.observed.",
  );
  check(
    threadId !== state.lead &&
      state.tasks.some((t) =>
        t.attempts.some(
          (a) => a.host === state.environment && a.taskId && a.childThreadId === threadId,
        ),
      ),
    "The observed thread is not a recorded local child of this board",
  );
  // The primary may have advanced since the observation. Its folder only has to
  // share history. The pinned repository must already have been prepared at the base.
  const tip = git(primary.root, ["rev-parse", "--verify", "HEAD^{commit}"]);
  observedWorktree(
    primary,
    reported,
    (head) => git(primary.root, ["merge-base", tip, head], { allowOne: true }) !== null,
    "The observed worktree has unrelated history",
  );
  observedWorktree(
    repo,
    reported,
    (head) => contains(repo, base, head),
    "The observed worktree does not contain the approved base " + base,
  );
}

// Every check before a write in the primary checkout, in a sibling or on a linked host.
// Nothing here is cached. The same guard can be reused after a checkout changes.
function verifyWriter(p, state, assignment, routing) {
  if (assignment.host !== state.environment) {
    assertLinkedPrimary(p, state, assignment, routing);
    assertBoards(p);
    assertSoleScheduler(p, primaryRepository(p));
    return;
  }
  if (inPrimary(p, assignment)) {
    const repo = primaryRepository(p);
    const name = assignment.repository;
    // Approved boards can name the primary through a system alias above it, such as
    // /var on macOS. Claims and this guard resolve that again on every call. The root
    // itself must not be a link or another spelling.
    check(
      path.resolve(name) === name &&
        path.basename(name) === path.basename(repo.root) &&
        !lstatSync(name).isSymbolicLink(),
      "Pin the canonical repository path " + repo.root + " instead of " + name,
    );
    const { branch, head } = checkout(p.root);
    check(
      branch === assignment.branch && head === assignment.base,
      "Dispatch checkout changed. " + repropose,
    );
    assertBoards(p);
    assertSoleScheduler(p, repo);
    return;
  }
  const repo = siblingRepository(p, assignment);
  check(
    assignment.writePaths !== undefined,
    "Declare writePaths for work in another repository: " + repo.root,
  );
  verifyRoute(p, state, repo, assignment, routing);
  return verifySibling(p, state, repo, assignment);
}

function verifySibling(p, state, repo, assignment) {
  assertBoards(p);
  const { record, owned } = assertSoleScheduler(p, repo);
  assertUnchanged(p, state, repo);
  verifyPin(repo, assignment);
  return { repo, record, owned };
}

// Another checkout at the same path can carry a copy of the registration, or receive a new
// one with a later reservation. Neither covers work that was reserved for the original.
// Reservations of this batch are not saved yet and are bound when they are registered.
function assertUnchanged(p, state, repo) {
  const own = bindingId(state);
  const released = new Set(
    state.tasks.flatMap((t) => t.attempts.filter((a) => !active(a)).map((a) => a.key)),
  );
  for (const board of projectBoards(p.root))
    for (const t of board.tasks) {
      if (!isWriter(t) || !locatedAt(board, [repo.root])(t)) continue;
      const a = current(t);
      if (bindingId(board) === own && released.has(a.key)) continue;
      check(
        isBound(a, repo),
        "The reservation of " +
          t.id +
          " by lead " +
          board.lead +
          " is not registered for the checkout that is now in " +
          repo.root +
          ". Put the original checkout back, or cancel or reconcile that attempt first.",
      );
    }
}

function assertRegistered({ repo, record, owned }, state, attempt) {
  check(
    owned && registered(record, state, attempt) && isBound(attempt, repo),
    "This reservation is not registered in " + repo.root + ". Cancel it and reserve again.",
  );
}

// Pass the result as verifyBase to readiness, reserve, assertDispatch and apply.
// The primary checkout keeps its strict guard and needs no routing evidence. Linked hosts
// are limited to this project for every role. Local reviews and evaluations hold no pin or
// write claim.
export function multiRoot(p, state) {
  return state.tasks.some(({ assignment }) => assignment && pinned(state, assignment) &&
    !inPrimary(p, assignment));
}

export function repositoryGuard(p, state, { routing } = {}) {
  return (assignment) => {
    if (isReader(assignment)) {
      if (assignment.host !== state.environment) assertLinkedPrimary(p, state, assignment, routing);
      return;
    }
    if (pinned(state, assignment) && multiRoot(p, state))
      check(assignment.writePaths?.length, "Declare writePaths for every multi-root writer, including the primary.");
    const sibling = verifyWriter(p, state, assignment, routing);
    if (!sibling) return;
    // Covers a reservation saved without saveReservations, or a removed record.
    const t = state.tasks.find((item) => item.id === assignment.id);
    const a = t && current(t);
    if (active(a)) assertRegistered(sibling, state, a);
    return { repository: sibling.repo.root, localGit: "verified", nativeRouting: "reported" };
  };
}

// Runs with every lock held, immediately before the board commit. The board has
// not changed yet, so a failure here can safely restore what was already written.
function publish(p, state, repos, identities) {
  const primary = primaryRepository(p);
  const boards = projectBoards(p.root);
  const own = bindingId(state);
  check(
    boards.some((board) => bindingId(board) === own),
    "Save the approved proposal before reserving in another repository",
  );
  const { file: list, before: listed, siblings } = recordedSiblings(primary);
  const written = [];
  const put = (file, before, record) => {
    const after = JSON.stringify(record) + "\n";
    if (before === after) return;
    atomic(file, before, after);
    written.push({ file, before, after });
  };
  try {
    let { id, ino } = identity(primary.common);
    if (id === undefined) {
      id = randomUUID();
      put(identityFile(primary.common), null, { version: 1, id });
    }
    const rows = new Map();
    for (const { repo } of repos) {
      const matches = (board) =>
        repo.root === primary.root
          ? (t) => !isSibling(p, board, t)
          : locatedAt(board, [repo.root]);
      // This board is recorded as it is about to be saved, with its reservations.
      // If that save is lost, the boards on disk no longer match and stay blocked.
      rows.set(
        repo.root,
        boards
          .map((board) => (bindingId(board) === own ? state : board))
          .filter((board) => board === state || writing(board, matches(board)))
          .map(ledgerEntry),
      );
    }
    const added = repos
      .filter(({ repo }) => repo.root !== primary.root)
      .map(({ repo: { root } }) => ({ root, ...identities.get(root), boards: rows.get(root) }));
    const replaced = (row) => added.some((item) => item.root === row.root || item.id === row.id);
    if (added.length)
      put(list, listed, {
        version: 1,
        siblings: [...siblings.filter((row) => !replaced(row)), ...added],
      });
    for (const { repo, record } of repos) {
      if (identity(repo.common).id === undefined)
        put(identityFile(repo.common), null, { version: 1, id: identities.get(repo.root).id });
      put(record.file, record.before, {
        version: 2,
        owner: { root: primary.root, id, ino },
        repository: repo.root,
        boards: rows.get(repo.root),
      });
    }
  } catch (error) {
    for (const { file, before, after } of written.reverse())
      try {
        if (before !== null) atomic(file, after, before);
        else if (read(file) === after) unlinkSync(file);
      } catch {
        // A remaining record names a reservation that was not saved, so it only blocks.
      }
    throw error;
  }
}

// An attempt can be released as never launched without a native result. A board that
// was restored from before a launch or its native IDs would allow that by mistake.
function assertUnused(p, state, { repository: name }) {
  let repo;
  try {
    repo = siblingRepository(p, { repository: name });
  } catch {
    return; // The checkout is unavailable. Its record still blocks it if it returns.
  }
  const { boards = [], owner } = recordedOwner(repo);
  if (!owner || !sameCheckout(owner, identity(primaryRepository(p).common))) return;
  const session = state.history[0].at;
  check(
    !boards.some(
      (row) =>
        row.binding === bindingId(state) && row.session >= session && !continues(state, row),
    ),
    "This board is older than the work recorded in " +
      name +
      ". Restore the latest board, or reconcile the attempt with T3 before removing that record.",
  );
}

// Bring the record of this board up to its saved revision.
function advance(p, state, repo) {
  const { file, before, ...record } = recordedOwner(repo);
  check(record.owner && sameCheckout(record.owner, identity(primaryRepository(p).common)));
  assertUnchanged(p, state, repo);
  const index = record.boards.findIndex((row) => row.binding === bindingId(state));
  check(index !== -1 && continues(state, record.boards[index]));
  record.boards[index] = ledgerEntry(state);
  atomic(file, before, JSON.stringify(record) + "\n");
}

// Save the board under the primary writer lock, for every event. routes maps the event
// key of each fresh reservation to its routing evidence, or undefined for the primary
// checkout. Reservations cancelled in the same batch need no registration. The nested
// locks fail instead of waiting, so two leads cannot deadlock.
//
// A reservation and its launch are registered before the board is saved. Once that
// write has started its outcome is uncertain, so the registration is kept. If the board
// does not contain the event afterward, that looks the same as a restored board, and
// the sibling stays blocked until its record is verified and removed.
//
// Later observations are recorded after the board is saved, so an unavailable sibling
// can never prevent a lead from recording or stopping its work. Returns the pinned
// repositories whose record could not be brought up to date. Their claims stay in place.
export function saveReservations(p, store, state, markdown, routes = new Map()) {
  const events = state.history
    .slice(state === store.state ? store.revision : 0)
    .map(({ payload }) => JSON.parse(payload));
  const attempts = (...ops) =>
    new Set(events.filter((e) => ops.includes(e.op)).map((e) => e.attempt));
  const changed = (keys) => state.tasks.filter((t) => keys.has(current(t)?.key));
  const inSibling = (t) => isSibling(p, state, t);
  const isActive = (t) => active(current(t));

  const fresh = changed(routes).filter(isWriter);
  const launched = changed(attempts("launch")).filter(
    (t) => isWriter(t) && !routes.has(current(t).key),
  );
  const observed = changed(attempts("observe", "reconcile", "cancel")).filter(inSibling);
  const released = events.filter((e) => e.op === "observe" && ended.includes(e.state));
  for (const t of observed)
    if (released.some((e) => e.attempt === current(t).key)) assertUnused(p, state, t.assignment);

  const siblings = new Map();
  for (const t of [...fresh, ...launched].filter(inSibling)) {
    const repo = siblingRepository(p, t.assignment);
    siblings.set(repo.root, repo);
  }
  const enter = ([repo, ...rest]) => {
    if (repo) return locked(repo, () => enter(rest));
    // Other schedulers are excluded now. Repeat every check that they could affect.
    for (const t of fresh) {
      verifyWriter(p, state, t.assignment, routes.get(current(t).key));
      // The claim decides which repository is locked and registered below.
      check(
        !pinned(state, t.assignment) || inSibling(t) !== inPrimary(p, t.assignment),
        "The write claim of " + t.id + " is for a different repository. Recheck readiness.",
      );
    }
    for (const t of launched) {
      const sibling = inSibling(t) && siblings.get(t.assignment.repository);
      if (!sibling) verifyWriter(p, state, t.assignment);
      else assertRegistered(verifySibling(p, state, sibling, t.assignment), state, current(t));
    }
    for (const t of [...fresh, ...launched])
      check(
        same(writeClaim(state, t.assignment, p), current(t).claim),
        "Write path changed. Recheck readiness.",
      );
    // Work in the primary can hold the files that a sibling reaches. Register it too when
    // this project schedules other repositories, so that a restored board cannot hide it.
    const registering = [...siblings.values()];
    if ([...fresh, ...launched].some((t) => !inSibling(t)) && assertRegistrations(p))
      registering.push(primaryRepository(p));
    if (!registering.length) return store.save(state, markdown);
    const repos = registering.map((item) => ({
      repo: item,
      record: assertSoleScheduler(p, item).record,
    }));
    const identities = new Map(
      repos.map(({ repo }) => [repo.root, { id: randomUUID(), ...identity(repo.common) }]),
    );
    for (const t of fresh.filter(inSibling))
      current(t).checkout = identities.get(t.assignment.repository);
    return store.save(state, markdown, () => publish(p, state, repos, identities));
  };
  enter([...siblings.values()].sort((a, b) => (a.root < b.root ? -1 : 1)));

  const behind = [];
  const later = observed.filter(isActive).map((t) => t.assignment.repository);
  for (const name of new Set(later)) {
    if (siblings.has(name)) continue;
    try {
      const repo = siblingRepository(p, { repository: name });
      locked(repo, () => advance(p, state, repo));
    } catch {
      behind.push(name);
    }
  }
  return behind;
}

// The declared paths as they are in the worker checkout now. Links of a whole repository can
// lead out of it, so compare where they lead with every other writer again.
function assertWorkerPaths(p, state, t, checkout, head) {
  const { assignment } = t;
  if (assignment.writePaths === undefined) return;
  const claim = current(t).claim ?? writeClaim(state, assignment, p);
  const reached = checkoutClaim(claim, checkout, assignment.writePaths, head);
  if (!reached) return;
  const own = bindingId(state);
  for (const saved of projectBoards(p.root)) {
    const board = bindingId(saved) === own ? state : saved;
    for (const peer of board.tasks) {
      if (peer === t || !isWriter(peer) || peer.assignment?.writePaths === undefined) continue;
      const claims = [writeClaim(board, peer.assignment, p), current(peer).claim];
      check(
        !claims.some((held) => held && overlaps(reached, held)),
        "A link in the child checkout leads to files that " +
          peer.id +
          " by lead " +
          board.lead +
          " can write. Stop the child before it edits files, then reconcile one of them.",
      );
    }
  }
}

// After launch, check the folder that the recorded child reported. This proves the checkout's
// Git identity and ancestry, and that its declared paths lead only to approved files at this
// moment. Links that are added later are not seen. The report itself still comes from T3.
export function verifyWorkerCheckout(p, state, { id, attempt, threadId, checkout: reported }) {
  const t = state.tasks.find((item) => item.id === id);
  const a = t && current(t);
  check(a?.key === attempt && t.assignment, "Stale attempt");
  check(
    a.host === state.environment && a.taskId && text(threadId) && a.childThreadId === threadId,
    "Record the native task and local child thread before checking its checkout",
  );
  const { base, repository: name } = t.assignment;
  const repo = heldInPrimary(p, t) ? primaryRepository(p) : repository(name);
  if (repo.root !== real(p.root) && active(a) && pinned(state, t.assignment)) {
    const { record, owned } = assertSoleScheduler(p, repo);
    check(
      owned && registered(record, state, a) && isBound(a, repo),
      "This attempt is not registered in " + repo.root + ". Stop the child and reconcile.",
    );
  }
  check(
    canonical(reported) && worktrees(repo).includes(reported),
    "The child is not in a separate worktree of " +
      repo.root +
      ", reported by its canonical absolute path. Stop it before it edits files.",
  );
  const head = linkedWorktree(repo, reported);
  check(
    contains(repo, base, head),
    "The child checkout does not contain the approved base " + base + ". Stop it and reconcile.",
  );
  // The claim covers the links of the approved base. A later commit can add others.
  const writes = (active(a) || a.requiresCheckout) && pinned(state, t.assignment);
  if (head !== base && writes) {
    const claim = (at) => writeClaim(state, { ...t.assignment, base: at }, p);
    check(
      same(claim(head), claim(base)),
      "The child checkout tracks links that change the approved write paths. Stop it before it edits files, then approve its commit " +
        head +
        " as the new base.",
    );
  }
  if (writes) assertWorkerPaths(p, state, t, reported, head);
  const ref = git(reported, ["symbolic-ref", "-q", "HEAD"], { allowOne: true });
  return {
    repository: repo.root,
    checkout: reported,
    branch: ref?.replace(/^refs\/heads\//, "") ?? null,
    head,
    atBase: head === base,
    localGit: "verified",
    nativeRouting: "reported",
  };
}
