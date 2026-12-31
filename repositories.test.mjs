import assert from "node:assert/strict";
import { clearCapacity } from "./simulated-capacity.mjs";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import test from "node:test";
import { hostStatus, updateHost } from "./teamlead-v2/claims.mjs";
import { locked } from "./teamlead-v2/files.mjs";
import { apply, current, start } from "./teamlead-v2/policy.mjs";
import {
  repositoryGuard,
  saveReservations,
  verifyWorkerCheckout,
} from "./teamlead-v2/repositories.mjs";
import { retention } from "./teamlead-v2/retention.mjs";
import { assertDispatch, readiness, reserve } from "./teamlead-v2/scheduling.mjs";
import { accounted, closed, projectBoards, selectBoard, writer } from "./teamlead-v2/sessions.mjs";

const environment = "env";
const project = "project-1";
const target = { providerInstanceId: "codex", model: "sol", options: {} };
const catalog = {
  providers: [
    {
      providerInstanceId: "codex",
      driverKind: "codex",
      canRunChildTask: true,
      models: [{ id: "sol" }],
    },
  ],
};

function temp(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "repositories-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd, ...args) {
  return execFileSync(
    "git",
    ["-c", "user.email=test@example.invalid", "-c", "user.name=Test", ...args],
    { cwd, encoding: "utf8", stdio: "pipe" },
  ).trim();
}

function repo(dir, name) {
  const root = join(dir, name);
  fs.mkdirSync(root);
  git(root, "init", "-q", "-b", "main", "--template=");
  fs.writeFileSync(join(root, "file"), name);
  git(root, "add", "file");
  git(root, "commit", "-qm", "base");
  return { root, common: join(root, ".git"), base: git(root, "rev-parse", "HEAD") };
}

const work = (id, { root, base }, extra) => ({
  id,
  role: "implementation",
  title: id,
  scope: "source",
  checks: "test",
  repository: root,
  branch: "main",
  base,
  target,
  why: "fit",
  writePaths: ["file"],
  ...extra,
});

const record = (repo) => join(repo.common, "teamlead-v2-primary.json");

// Every durable file that scheduling could leave in a repository.
const traces = (...repos) =>
  repos.map(({ common }) =>
    fs
      .readdirSync(common)
      .filter((name) => name.startsWith("teamlead-v2"))
      .map((name) => [name, fs.readFileSync(join(common, name), "utf8")]),
  );

// Real boards, locks and Git checkouts. Only the T3 replies are fixtures: the
// worktrees below stand in for folders that a child would report.
function team(p, lead, tasks, binding = { environment, project }) {
  const owner = { ...binding, lead };
  const read = () => selectBoard(p.root, lead);
  const find = (id) => read().tasks.find((item) => item.id === id);
  // The same order as the event command: apply every event, then save once.
  function batch(items, { routing, live = catalog, register = true, before = () => {} } = {}) {
    return locked(p, () => {
      const store = writer(p.root, owner, { includePeers: true });
      const renewed = store.state?.phase === "closed" && items[0][0] === "init";
      const s = (!renewed && store.state) || start({ ...owner, goal: "fixture" });
      if (renewed) s.previousSession = store.state.history[0].at;
      const routes = new Map();
      for (const [op, fields] of items) {
        const e = {
          ...owner,
          op,
          rev: s.revision,
          key: "k" + s.revision,
          ...(s.history[0] && { session: s.history[0].at }),
          ...fields,
        };
        const resources = { catalog: live, capacity: clearCapacity(live), verifyBase: repositoryGuard(p, s, { routing }) };
        if (op === "reserve") {
          if (reserve(s, e, store.peers, resources, p)) routes.set(e.key, routing);
        } else {
          if (op === "launch") assertDispatch(s, e, resources, p);
          apply(s, e, resources);
        }
      }
      before();
      if (register) return saveReservations(p, store, s, "fixture", routes);
      store.save(s, "fixture");
    });
  }
  const send = (op, fields = {}, options) => batch([[op, fields]], options);
  const reservation = (id) => [
    "reserve",
    {
      id,
      proposal: "k1",
      base: find(id).assignment.base,
      host: find(id).assignment.host,
      target,
      strategy: "edit " + find(id).attempts.length,
      why: "fit",
      ...(current(find(id)) && { attempt: current(find(id)).key }),
    },
  ];
  const reserveTask = (id, options) => batch([reservation(id)], options);
  const launch = (id, options) =>
    send("launch", { id, attempt: current(find(id)).key, proposal: "k1" }, options);
  const observe = (id, threadId) => {
    const a = current(find(id));
    return send("observe", {
      id,
      attempt: a.key,
      clientRequestId: a.clientRequestId,
      state: "running",
      taskId: "task-" + threadId,
      childThreadId: threadId,
    });
  };
  // T3 reports that the child stopped without a result.
  const settle = (id, threadId) =>
    send("reconcile", {
      id,
      attempt: current(find(id)).key,
      source: "recovery",
      native: {
        taskId: "task-" + threadId,
        status: "cancelled",
        childThreadId: threadId,
        childRunId: "run",
        workState: "result_available",
        hasPendingChildRuns: false,
        hasPendingQuestion: false,
      },
    });
  const ready = (routing) =>
    readiness(
      read(),
      projectBoards(p.root),
      { catalog, capacity: clearCapacity(catalog) },
      repositoryGuard(p, read(), { routing }),
      p,
    );
  const reason = (id, routing) => ready(routing).blocked.find((row) => row.id === id)?.reason;
  send("init");
  send("propose", { tasks });
  send("approve", { proposal: "k1", reason: "owner" });
  return {
    read,
    send,
    batch,
    reservation,
    reserve: reserveTask,
    launch,
    observe,
    settle,
    ready,
    reason,
    find,
  };
}

function fixture(t, sibling = {}, more = () => []) {
  const dir = temp(t);
  const a = repo(dir, "core");
  const b = repo(dir, "ui");
  const lead = team(a, "lead", [
    work("probe", a, { role: "review", writePaths: undefined }),
    work("own", a),
    work("sibling", b, sibling),
    ...more(a, b, dir),
  ].map((item) => JSON.parse(JSON.stringify(item))));
  lead.reserve("probe");
  lead.launch("probe");
  lead.observe("probe", "child-1");
  const folders = ["core", "ui"].map((name) => join(dir, "worktrees", name));
  git(a.root, "worktree", "add", "-q", "--detach", folders[0]);
  git(b.root, "worktree", "add", "-q", "--detach", folders[1]);
  const routing = {
    environment,
    project,
    folders: [a.root, b.root],
    observed: { threadId: "child-1", folders },
  };
  return { dir, a, b, lead, routing };
}

test("one primary board dispatches to a pinned sibling repository with an observed route", (t) => {
  const { dir, a, b, lead, routing } = fixture(t);
  assert.deepEqual(lead.ready(routing).ready, ["own", "sibling"]);
  assert.deepEqual(lead.ready().ready, ["own"]);
  lead.reserve("own");
  lead.reserve("sibling", { routing });
  assert.deepEqual(current(lead.find("sibling")).claim.files[0].names, ["file"]);
  assert.throws(() => lead.launch("sibling"), /No T3 routing evidence/);
  lead.launch("sibling", { routing });
  lead.observe("sibling", "child-2");
  assert.equal(fs.existsSync(join(b.root, ".teamlead")), false);
  const { version, owner, repository, boards } = JSON.parse(fs.readFileSync(record(b)));
  assert.deepEqual([version, owner.root, repository], [2, a.root, b.root]);
  assert.equal(owner.id, JSON.parse(fs.readFileSync(join(a.common, "teamlead-v2-scheduler.json"))).id);
  assert.deepEqual(boards.map((row) => row.session), [lead.read().history[0].at]);
  assert.equal(fs.existsSync(join(b.common, "teamlead-v2.lock")), false);

  // Local Git evidence and the reported thread stay separate in the result.
  const attempt = current(lead.find("sibling")).key;
  const checkout = join(dir, "child-2");
  const request = { id: "sibling", attempt, threadId: "child-2", checkout };
  const verify = (extra) => verifyWorkerCheckout(a, lead.read(), { ...request, ...extra });
  assert.throws(() => verify(), /not in a separate worktree/);
  git(b.root, "worktree", "add", "-q", "-b", "work", checkout);
  assert.deepEqual(verify(), {
    repository: b.root,
    checkout,
    branch: "work",
    head: b.base,
    atBase: true,
    localGit: "verified",
    nativeRouting: "reported",
  });
  git(checkout, "commit", "-q", "--allow-empty", "-m", "result");
  assert.equal(verify().atBase, false);
  for (const wrong of [b.root, a.root, routing.observed.folders[0], join(checkout, "file"), "child-2"])
    assert.throws(() => verify({ checkout: wrong }), /not in a separate worktree/);
  assert.throws(() => verify({ threadId: "child-1" }), /child thread/);
  assert.throws(() => verify({ attempt: "old" }), /Stale/);
  git(checkout, "checkout", "-q", "--orphan", "unrelated");
  git(checkout, "commit", "-qm", "unrelated");
  assert.throws(() => verify(), /approved base/);
});

test("membership, another project and unverifiable observations cannot authorize a route", (t) => {
  const { a, b, dir, lead, routing } = fixture(t);
  const observed = (extra) => ({ ...routing, observed: { ...routing.observed, ...extra } });
  const before = lead.read();
  for (const [evidence, expected] of [
    [undefined, /No T3 routing evidence/],
    [{ ...routing, project: "project-2" }, /different T3 environment or project/],
    [{ ...routing, environment: "other" }, /different T3 environment or project/],
    [{ ...routing, folders: [a.root] }, /do not include/],
    [{ ...routing, folders: [b.root] }, /do not include/],
    [{ ...routing, folders: [a.root, dir] }, /do not include/],
    [{ ...routing, folders: "ui" }, /do not include/],
    [{ ...routing, observed: undefined }, /membership does not show/],
    [observed({ threadId: "lead" }), /not a recorded local child/],
    [observed({ threadId: "stranger" }), /not a recorded local child/],
    [observed({ folders: routing.folders }), /route is unsupported/],
    [observed({ folders: [routing.observed.folders[0]] }), /route is unsupported/],
    [observed({ folders: [routing.observed.folders[1]] }), /route is unsupported/],
  ]) {
    assert.match(lead.reason("sibling", evidence), expected);
    assert.throws(() => lead.reserve("sibling", { routing: evidence }), expected);
  }
  assert.deepEqual(lead.read(), before);
  assert.deepEqual(lead.ready().ready, ["own"]);

  const path = team(repo(dir, "third"), "path", [work("sibling", b)], {
    environment,
    project: join(dir, "third"),
  });
  assert.match(path.reason("sibling", { ...routing, project: join(dir, "third") }), /project ID/);
});

test("pins must be the canonical primary checkout and must declare write paths", (t) => {
  assert.throws(() => fixture(t, { writePaths: undefined }), /Declare writePaths/);
  const { b, dir, lead, routing } = fixture(t, {}, (a, b, dir) => {
    fs.symlinkSync(b.root, join(dir, "alias"), "junction");
    fs.mkdirSync(join(b.root, "sub"));
    return [
      work("alias", { ...b, root: join(dir, "alias") }),
      work("dots", { ...b, root: a.root + "/../ui" }),
      work("subfolder", { ...b, root: join(b.root, "sub") }),
      work("worktree", { ...b, root: join(dir, "worktrees/ui") }),
      work("own-worktree", { ...a, root: join(dir, "worktrees/core") }),
      work("case", { ...b, root: join(dir, "UI") }),
      work("missing", { ...b, root: join(dir, "absent") }),
      work("relative", { ...b, root: "ui" }),
    ];
  });
  assert.equal(lead.reason("sibling", routing), undefined);
  assert.match(lead.reason("alias", routing), /Pin the canonical repository path/);
  assert.match(lead.reason("dots", routing), /Pin the canonical repository path/);
  for (const id of ["subfolder", "worktree", "own-worktree"])
    assert.match(lead.reason(id, routing), /root of a primary Git checkout/);
  assert.match(lead.reason("missing", routing), /not found/);
  assert.match(lead.reason("relative", routing), /absolute/);
  assert.equal(fs.existsSync(record(b)), false);
  assert.throws(() => lead.reserve("worktree", { routing }), /primary Git checkout/);
  if (fs.existsSync(join(dir, "UI")))
    assert.match(lead.reason("case", routing), /Pin the canonical repository path/);
});

test("a sibling checkout that moves or becomes dirty after reservation blocks launch", (t) => {
  const { b, lead, routing } = fixture(t);
  lead.reserve("sibling", { routing });
  const reserved = lead.read();
  const blocked = (expected) => {
    assert.throws(() => lead.launch("sibling", { routing }), expected);
    assert.deepEqual(lead.read(), reserved);
  };
  git(b.root, "checkout", "-q", "-b", "other");
  blocked(/Expected main @ .*found other @/);
  git(b.root, "checkout", "-q", "--detach");
  blocked(/found detached @/);
  git(b.root, "checkout", "-q", "main");
  git(b.root, "commit", "-q", "--allow-empty", "-m", "drift");
  blocked(/Pinned checkout changed/);
  git(b.root, "reset", "-q", "--hard", b.base);
  fs.writeFileSync(join(b.root, "file"), "edited");
  blocked(/Dirty checkout/);
  git(b.root, "add", "file");
  blocked(/Dirty checkout/);
  git(b.root, "reset", "-q", "--hard", b.base);
  fs.writeFileSync(join(b.root, "untracked"), "");
  blocked(/Dirty checkout.*untracked/);
  fs.unlinkSync(join(b.root, "untracked"));
  fs.writeFileSync(join(b.common, "MERGE_HEAD"), b.base);
  blocked(/pending Git operation/);
  fs.unlinkSync(join(b.common, "MERGE_HEAD"));
  lead.launch("sibling", { routing });
  assert.equal(current(lead.find("sibling")).state, "unknown");
  assert.throws(() => lead.launch("sibling", { routing }), /already claimed/);
});

test("the primary checkout keeps its strict branch and SHA guard, including when dirty", (t) => {
  const { a, lead } = fixture(t);
  fs.writeFileSync(join(a.root, "file"), "local edit");
  lead.reserve("own");
  git(a.root, "commit", "-q", "--allow-empty", "-m", "drift");
  assert.throws(() => lead.launch("own"), /^Error: Dispatch checkout changed\./);
  git(a.root, "reset", "-q", "--soft", a.base);
  git(a.root, "checkout", "-q", "-b", "other");
  assert.throws(() => lead.launch("own"), /^Error: Dispatch checkout changed\./);
  git(a.root, "checkout", "-q", "main");
  lead.launch("own");
});

test("two primaries cannot schedule unresolved work in the same repository", (t) => {
  const { a, b, dir, lead, routing } = fixture(t);
  const own = team(b, "b-lead", [work("local", b, { writePaths: ["elsewhere"] })]);
  lead.reserve("sibling", { routing });
  const blocked = new RegExp("unresolved work in " + b.root);
  assert.match(own.reason("local"), blocked);
  assert.throws(() => own.reserve("local"), blocked);

  // A third checkout with its own valid route cannot see that claim.
  const c = repo(dir, "third");
  const third = team(c, "c-lead", [
    work("probe", c, { role: "review", writePaths: undefined }),
    work("sibling", b, { writePaths: ["elsewhere"] }),
  ].map((item) => JSON.parse(JSON.stringify(item))));
  third.reserve("probe");
  third.launch("probe");
  third.observe("probe", "child-3");
  const folder = join(dir, "worktrees/third");
  git(c.root, "worktree", "add", "-q", "--detach", folder);
  const evidence = {
    ...routing,
    folders: [c.root, b.root],
    observed: { threadId: "child-3", folders: [folder, routing.observed.folders[1]] },
  };
  assert.throws(() => third.reserve("sibling", { routing: evidence }), blocked);
  assert.equal(fs.existsSync(join(c.common, "teamlead-v2-scheduler.json")), false);

  const attempt = current(lead.find("sibling")).key;
  lead.send("observe", { id: "sibling", attempt, state: "cancelled", reason: "not launched" });
  own.reserve("local");
  assert.match(lead.reason("sibling", routing), /unresolved work/);
  assert.throws(
    () => repositoryGuard(a, lead.read(), { routing })(lead.find("sibling").assignment),
    /unresolved work/,
  );
});

test("damaged records, missing registration and busy repositories fail closed", (t) => {
  const { a, b, lead, routing } = fixture(t);
  const file = record(b);
  const before = lead.read();
  fs.writeFileSync(file, "torn");
  assert.throws(() => lead.reserve("sibling", { routing }), /Invalid repository scheduler record/);
  // A path alone cannot identify the scheduler.
  fs.writeFileSync(file, JSON.stringify({ version: 1, root: a.root }));
  assert.throws(() => lead.reserve("sibling", { routing }), /Invalid repository scheduler record/);
  fs.unlinkSync(file);
  locked(b, () => assert.throws(() => lead.reserve("sibling", { routing }), /Writer busy/));
  assert.deepEqual(lead.read(), before);
  assert.equal(fs.existsSync(join(b.common, "teamlead-v2.lock")), false);
  lead.reserve("sibling", { routing, register: false });
  assert.throws(() => lead.launch("sibling", { routing }), /not registered/);
});

function writingSibling(t) {
  const f = fixture(t);
  f.lead.reserve("sibling", { routing: f.routing });
  f.lead.launch("sibling", { routing: f.routing });
  f.lead.observe("sibling", "child-2");
  f.own = team(f.b, "b-lead", [work("local", f.b)]);
  assert.throws(() => f.own.reserve("local"), /unresolved work/);
  return f;
}

test("a moved, replaced, copied or incomplete scheduler never releases its sibling claim", (t) => {
  const { a, b, dir, lead, own } = writingSibling(t);
  const blocked = () => {
    assert.match(own.reason("local"), /Cannot read the boards/);
    assert.throws(() => own.reserve("local"), /Cannot read the boards/);
  };
  const moved = join(dir, "archived");
  fs.renameSync(a.root, moved);
  blocked();
  const other = repo(dir, "core");
  blocked();
  team(other, "stranger", [work("own", other)]).reserve("own");
  blocked();
  fs.writeFileSync(join(other.common, "teamlead-v2-scheduler.json"), JSON.stringify({ version: 1, id: "x" }));
  blocked();
  // Some filesystems give the replacement the old inode. Its new ID still differs.
  const saved = fs.readFileSync(record(b), "utf8");
  const reused = JSON.parse(saved);
  reused.owner.ino = String(fs.statSync(other.common, { bigint: true }).ino);
  reused.boards = [{ ...reused.boards[0], session: "2000-01-01T00:00:00.000Z" }];
  fs.cpSync(join(moved, ".teamlead"), join(a.root, ".teamlead"), { recursive: true, force: true });
  const board = join(a.root, ".teamlead/v2/board.json");
  fs.writeFileSync(board, JSON.stringify({ ...JSON.parse(fs.readFileSync(board)), tasks: [] }));
  fs.writeFileSync(record(b), JSON.stringify(reused));
  fs.writeFileSync(
    join(other.common, "teamlead-v2-scheduler.json"),
    JSON.stringify({ version: 1, id: "00000000-0000-4000-8000-000000000000" }),
  );
  blocked();
  fs.writeFileSync(record(b), saved);
  fs.rmSync(a.root, { recursive: true });
  fs.cpSync(moved, a.root, { recursive: true });
  blocked();
  fs.rmSync(a.root, { recursive: true });
  fs.symlinkSync(moved, a.root, "junction");
  blocked();
  fs.unlinkSync(a.root);
  fs.renameSync(moved, a.root);
  assert.throws(() => own.reserve("local"), /unresolved work/);

  // The original checkout is back, but its ledger is missing or from an earlier time.
  const boards = join(a.root, ".teamlead/v2");
  fs.renameSync(boards, join(dir, "lost"));
  blocked();
  fs.cpSync(join(dir, "lost"), boards, { recursive: true });
  const old = lead.read();
  old.history.length = old.revision = 2;
  old.tasks = [];
  fs.writeFileSync(join(boards, "board.json"), JSON.stringify(old));
  blocked();
  fs.rmSync(boards, { recursive: true });
  fs.renameSync(join(dir, "lost"), boards);
  assert.throws(() => own.reserve("local"), /unresolved work/);
  lead.settle("sibling", "child-2");
  own.reserve("local");
  assert.equal(b.root, own.find("local").assignment.repository);
});

test("a moved sibling stays claimed and a moved scheduler keeps its own identity", (t) => {
  const f = writingSibling(t);
  const { a, b, dir, lead, routing } = f;
  const home = b.root;
  b.root = join(dir, "ui-moved");
  b.common = join(b.root, ".git");
  fs.renameSync(home, b.root);
  const own = team(b, "c-lead", [work("local", b)]);
  assert.throws(() => own.reserve("local"), /unresolved work/);
  fs.renameSync(b.root, home);
  b.root = home;
  b.common = join(home, ".git");

  const next = repo(dir, "next");
  git(next.root, "worktree", "add", "-q", "--detach", join(dir, "worktrees/next"));
  a.root = join(dir, "core-moved");
  a.common = join(a.root, ".git");
  fs.renameSync(routing.folders[0], a.root);
  git(a.root, "worktree", "repair", routing.observed.folders[0]);
  routing.folders[0] = a.root;
  const second = team(a, "second", [
    work("probe", a, { role: "review", writePaths: undefined }),
    work("more", b, { writePaths: ["elsewhere"] }),
  ].map((item) => JSON.parse(JSON.stringify(item))));
  second.reserve("probe");
  second.launch("probe");
  second.observe("probe", "child-3");
  second.reserve("more", { routing: { ...routing, observed: { ...routing.observed, threadId: "child-3" } } });
  const saved = JSON.parse(fs.readFileSync(record(b)));
  assert.equal(saved.owner.root, a.root);
  assert.equal(saved.boards.length, 2, "both boards that hold a claim are listed");
  assert.throws(() => f.own.reserve("local"), /unresolved work/);
  assert.equal(current(lead.find("sibling")).state, "running");
});

test("observed and worker folders must be intact linked worktrees with the approved base", (t) => {
  const { a, b, dir, lead, routing } = fixture(t);
  lead.reserve("sibling", { routing });
  const folder = routing.observed.folders[1];
  const aside = folder + "-aside";
  const nested = join(b.root, "worktrees/child");
  fs.mkdirSync(join(b.common, "info"), { recursive: true });
  fs.appendFileSync(join(b.common, "info/exclude"), "\n/worktrees/\n");
  git(b.root, "worktree", "add", "-q", "--detach", nested);
  const reserved = lead.read();
  const observed = (...folders) => ({ ...routing, observed: { threadId: "child-1", folders } });
  const refused = (expected, evidence = routing) => {
    assert.throws(() => lead.launch("sibling", { routing: evidence }), expected);
    assert.deepEqual(lead.read(), reserved);
  };
  const replaced = (make) => {
    fs.renameSync(folder, aside);
    make();
    refused(/no longer an intact linked worktree/);
    fs.rmSync(folder, { recursive: true, force: true });
    fs.renameSync(aside, folder);
  };
  replaced(() => fs.mkdirSync(folder));
  replaced(() => repo(join(dir, "worktrees"), "ui"));
  const unrelated = repo(dir, "unrelated");
  replaced(() => git(unrelated.root, "worktree", "add", "-q", "--detach", folder));

  // Git can move an old registration to the folder it runs in. Read, never repair.
  const link = fs.readFileSync(join(folder, ".git"), "utf8");
  const registration = join(b.common, "worktrees/child/gitdir");
  const past = new Date(Date.now() - 3 * 86400000);
  fs.utimesSync(registration, past, past);
  fs.writeFileSync(join(folder, ".git"), "gitdir: " + join(b.common, "worktrees/child") + "\n");
  refused(/no longer an intact linked worktree/);
  assert.equal(fs.readFileSync(registration, "utf8").trim(), join(nested, ".git"));
  fs.writeFileSync(join(folder, ".git"), link);

  const alias = join(dir, "ui-alias");
  fs.symlinkSync(folder, alias, "junction");
  for (const name of [alias, "worktrees/ui", folder + "/", join(folder, "file")])
    refused(/canonical absolute path/, observed(routing.observed.folders[0], name));
  refused(/do not include/, { ...routing, folders: [a.root, b.root + "/"] });

  const [main] = routing.observed.folders;
  for (const [name, expected] of [
    [folder, /does not contain the approved base/],
    [main, /unrelated history/],
  ]) {
    git(name, "checkout", "-q", "--orphan", "lost-" + (name === main));
    refused(/no longer an intact linked worktree/); // An unborn branch has no commit.
    git(name, "commit", "-qm", "unrelated");
    refused(expected);
    git(name, "checkout", "-q", "--detach", name === main ? a.base : b.base);
  }

  // One intact folder is enough. A nested one must not fall back to its parent.
  lead.launch("sibling", { routing: observed(main, nested) });
  lead.observe("sibling", "child-2");
  const verify = (checkout) =>
    verifyWorkerCheckout(a, lead.read(), {
      id: "sibling",
      attempt: current(lead.find("sibling")).key,
      threadId: "child-2",
      checkout,
    });
  assert.equal(verify(nested).head, b.base);
  assert.throws(() => verify(alias), /canonical absolute path/);
  fs.renameSync(record(b), record(b) + ".aside");
  assert.throws(() => verify(nested), /not registered/);
  fs.renameSync(record(b) + ".aside", record(b));
  fs.unlinkSync(join(nested, ".git"));
  assert.equal(git(nested, "rev-parse", "--show-toplevel"), b.root);
  assert.throws(() => verify(nested), /no longer an intact linked worktree/);
});

// Reserves in two siblings. "ui" sorts before "zed", so its lock is taken first.
function twoSiblings(t) {
  let c;
  const f = fixture(t, {}, (a, b, dir) => [work("later", (c = repo(dir, "zed")))]);
  const folder = join(f.dir, "worktrees/zed");
  git(c.root, "worktree", "add", "-q", "--detach", folder);
  f.routing.folders.push(c.root);
  f.routing.observed.folders.push(folder);
  const both = (options) =>
    f.lead.batch([f.lead.reservation("sibling"), f.lead.reservation("later")], {
      routing: f.routing,
      ...options,
    });
  return { ...f, c, both };
}

test("rejected or cancelled reservations leave no registration in any repository", (t) => {
  const { a, b, c, lead, routing, both } = twoSiblings(t);
  const state = lead.read();
  const unchanged = () => {
    assert.deepEqual(traces(a, b, c), [[], [], []]);
    assert.deepEqual(lead.read(), state);
  };
  const refused = (fn, expected) => {
    assert.throws(fn, expected);
    unchanged();
  };
  refused(() => both({ routing: { ...routing, project: "foreign" } }), /different T3/);
  locked(c, () => assert.throws(both, /Writer busy/));
  unchanged();
  fs.writeFileSync(join(c.root, "file"), "edited");
  refused(both, /Dirty checkout/);
  git(c.root, "checkout", "-q", "file");

  // Another process changes a sibling after admission but before its lock is held.
  refused(
    () => both({ before: () => git(c.root, "checkout", "-q", "-b", "other") }),
    /Pinned checkout changed/,
  );
  git(c.root, "checkout", "-q", "main");
  refused(
    () => both({ before: () => fs.linkSync(join(b.root, "file"), join(b.root, "extra")) }),
    /Dirty checkout|Write path changed/,
  );
  fs.unlinkSync(join(b.root, "extra"));

  const cancel = { attempt: "k" + state.revision, state: "cancelled", reason: "not launched" };
  lead.batch([lead.reservation("sibling"), ["observe", { id: "sibling", ...cancel }]], { routing });
  assert.equal(current(lead.find("sibling")).state, "cancelled");
  assert.deepEqual(traces(a, b, c), [[], [], []]);

  lead.send("halt", { reason: "owner" });
  const halted = lead.read();
  assert.throws(() => lead.reserve("later", { routing }), /suspended/);
  assert.deepEqual(lead.read(), halted);
  assert.deepEqual(traces(a, b, c), [[], [], []]);
});

test("a failed registration is undone, but one before an uncertain board write is kept", (t) => {
  const { a, b, c, lead, both } = twoSiblings(t);
  const board = join(a.root, ".teamlead/v2/board.json");
  const state = lead.read();
  const rename = fs.renameSync;
  const failing = (file, after) => {
    const mock = t.mock.method(fs, "renameSync", (from, to) => {
      if (to !== file) return rename(from, to);
      if (after) rename(from, to);
      throw Error("disk failure");
    });
    assert.throws(both, /disk failure/);
    mock.mock.restore();
  };
  // The second registration fails before the board write begins.
  failing(record(c));
  assert.deepEqual(traces(a, b, c), [[], [], []]);
  assert.deepEqual(lead.read(), state);

  // The board was edited without the lock. Reject before registering.
  const text = fs.readFileSync(board, "utf8");
  assert.throws(() => both({ before: () => fs.writeFileSync(board, text + "\n") }), /Conflict/);
  assert.deepEqual(traces(a, b, c), [[], [], []]);
  fs.writeFileSync(board, text);

  // Nothing was saved. That looks the same as a board restored after the launch, so
  // both siblings stay blocked for every lead, including after unrelated events.
  const own = team(b, "b-lead", [work("local", b)]);
  failing(board);
  assert.deepEqual(lead.read(), state);
  for (const { common } of [b, c])
    assert.equal(JSON.parse(fs.readFileSync(record({ common }))).boards[0].revision, state.revision + 2);
  for (let i = 0; i < 3; i++) {
    assert.match(own.reason("local"), /Cannot read the boards.*interrupted/);
    assert.throws(both, /Cannot read the boards/);
    lead.send("note", { reason: "unrelated" });
  }
  // A link in the primary checkout could reach the files of the work that may be missing.
  assert.match(lead.reason("own"), /Cannot read the boards.*interrupted/);
  // The documented recovery, after checking that no attempt is active.
  for (const sibling of [b, c]) fs.unlinkSync(record(sibling));
  assert.deepEqual(own.ready().ready, ["local"]);
  assert.deepEqual(lead.ready().ready, ["own"]);

  // The board was saved although its writer failed. The claim must stay visible.
  failing(board, true);
  assert.equal(current(lead.find("sibling")).state, "reserved");
  const third = team(c, "c-lead", [work("local", c)]);
  assert.throws(() => third.reserve("local"), /unresolved work/);
});

test("a registration names the saved reservation, which a restored board cannot replace", (t) => {
  const { a, b, lead, routing } = fixture(t);
  const own = team(b, "b-lead", [work("local", b)]);
  const board = join(a.root, ".teamlead/v2/board.json");
  const before = fs.readFileSync(board);
  const { revision } = lead.read();
  lead.reserve("sibling", { routing });
  const [entry] = JSON.parse(fs.readFileSync(record(b))).boards;
  assert.equal(entry.revision, lead.read().revision);
  assert.equal(entry.revision, revision + 1);
  assert.equal(entry.session, lead.read().history[0].at);
  lead.launch("sibling", { routing });
  lead.observe("sibling", "child-2");
  const saved = fs.readFileSync(board);
  const lost = () => {
    assert.match(own.reason("local"), /Cannot read the boards/);
    assert.throws(() => own.reserve("local"), /Cannot read the boards/);
    assert.match(lead.reason("sibling", routing), /Cannot read the boards|suspended or closed/);
  };

  // The restored board reaches and passes the recorded revision with other events.
  fs.writeFileSync(board, before);
  lost();
  for (let i = 0; i < 3; i++) {
    lead.send("note", { reason: "unrelated" });
    lost();
  }
  assert.ok(lead.read().revision > entry.revision);
  // Closing it and starting a new session proves nothing about the lost claim.
  lead.settle("probe", "child-1");
  lead.send("close", { reason: "handoff" });
  lost();
  lead.send("init");
  assert.match(own.reason("local"), /Cannot read the boards/);

  // The board that holds the reservation is back.
  fs.writeFileSync(board, saved);
  assert.match(own.reason("local"), /unresolved work/);
});

test("continued history, closure and a new session release a settled sibling", (t) => {
  const { a, b, lead, routing } = fixture(t);
  const own = team(b, "b-lead", [work("local", b)]);
  const tasks = lead.read().proposal.tasks;
  lead.reserve("sibling", { routing });
  lead.send("note", { reason: "progress" });
  lead.launch("sibling", { routing });
  lead.observe("sibling", "child-2");
  assert.match(own.reason("local"), /unresolved work/);
  const { history, revision } = lead.read();
  retention(a, "compact", { id: "legacy", session: history[0].at, revision }, "lead");
  assert.match(own.reason("local"), /unresolved work/);
  lead.settle("sibling", "child-2");
  assert.deepEqual(own.ready().ready, ["local"]);
  lead.settle("probe", "child-1");
  lead.send("close", { reason: "handoff" });
  assert.deepEqual(own.ready().ready, ["local"]);
  lead.send("init");
  assert.notEqual(lead.read().history[0].at, history[0].at);
  assert.deepEqual(own.ready().ready, ["local"]);

  // The closed board is the only evidence that the earlier session was settled.
  const archive = join(
    a.root,
    ".teamlead/v2/history",
    history[0].at.replaceAll(":", "-") + ".json",
  );
  const closed = fs.readFileSync(archive, "utf8");
  for (const change of [
    (s) => ({ ...s, phase: "open" }),
    (s) => ({ ...s, history: s.history.slice(0, 6), revision: 6 }),
    (s) => ({ ...s, lead: "other" }),
  ]) {
    fs.writeFileSync(archive, JSON.stringify(change(JSON.parse(closed))));
    assert.match(own.reason("local"), /Cannot read the boards/);
  }
  fs.unlinkSync(archive);
  assert.match(own.reason("local"), /Cannot read the boards/);
  fs.writeFileSync(archive, closed);

  // The new session can use the sibling again and replaces the old registration.
  lead.send("propose", { tasks });
  lead.send("approve", { proposal: "k1", reason: "owner" });
  lead.reserve("probe");
  lead.launch("probe");
  lead.observe("probe", "child-3");
  const evidence = { ...routing, observed: { ...routing.observed, threadId: "child-3" } };
  lead.reserve("sibling", { routing: evidence });
  lead.launch("sibling", { routing: evidence });
  const { boards } = JSON.parse(fs.readFileSync(record(b)));
  assert.deepEqual(boards.map((row) => row.session), [lead.read().history[0].at]);
  assert.match(own.reason("local"), /unresolved work/);
});

test("an earlier registration does not cover a later unregistered reservation", (t) => {
  const { lead, routing } = fixture(t);
  const cancel = () => {
    const attempt = current(lead.find("sibling")).key;
    lead.send("observe", { id: "sibling", attempt, state: "cancelled", reason: "not launched" });
  };
  lead.reserve("sibling", { routing });
  cancel();
  lead.reserve("sibling", { routing, register: false });
  assert.throws(() => lead.launch("sibling", { routing }), /not registered/);
  cancel();
  lead.reserve("sibling", { routing });
  lead.launch("sibling", { routing });
});

test("one guard rechecks every pin, and the primary needs its canonical path", (t) => {
  const { a, b, dir, lead, routing } = fixture(t, {}, (a, b, dir) => {
    fs.symlinkSync(a.root, join(dir, "core-link"), "junction");
    fs.symlinkSync(dir, join(dir, "above"), "junction");
    fs.mkdirSync(join(dir, "links"));
    fs.symlinkSync(a.root, join(dir, "links/core"), "junction");
    return [
      work("above", { ...a, root: join(dir, "above/core") }),
      work("link", { ...a, root: join(dir, "core-link") }, { writePaths: ["other"] }),
      work("same-name", { ...a, root: join(dir, "links/core") }, { writePaths: ["other"] }),
      work("slash", { ...a, root: a.root + "/" }, { writePaths: ["other"] }),
    ];
  });
  for (const id of ["link", "same-name", "slash"]) {
    assert.match(lead.reason(id), /Pin the canonical repository path/);
    assert.throws(() => lead.reserve(id), /Pin the canonical repository path/);
  }
  const guard = repositoryGuard(a, lead.read(), { routing });
  for (const [id, { root, base }] of [["own", a], ["sibling", b]]) {
    const { assignment } = lead.find(id);
    guard(assignment);
    git(root, "checkout", "-q", "-b", "other");
    assert.throws(() => guard(assignment), /checkout changed/);
    git(root, "checkout", "-q", "main");
    guard(assignment);
    git(root, "commit", "-q", "--allow-empty", "-m", "drift");
    assert.throws(() => guard(assignment), /checkout changed/);
    git(root, "reset", "-q", "--hard", base);
    guard(assignment);
  }

  // An alias above the root keeps the same claims, and stops working if it moves.
  lead.reserve("above");
  assert.throws(() => lead.reserve("own"), /Overlapping write paths/);
  const elsewhere = join(dir, "elsewhere");
  fs.mkdirSync(elsewhere);
  git(dir, "clone", "-q", a.root, join(elsewhere, "core"));
  fs.unlinkSync(join(dir, "above"));
  fs.symlinkSync(elsewhere, join(dir, "above"), "junction");
  assert.throws(() => lead.launch("above"), /Write path changed/);
  assert.throws(() => guard(lead.find("above").assignment), /Pin the canonical repository path/);
});

// Every file that a restored project folder would bring back. The record in the
// sibling's Git directory is not part of it.
const boardFiles = ({ root }) => {
  const dir = join(root, ".teamlead/v2");
  const saved = join(root, ".git/saved-" + fs.readdirSync(join(root, ".git")).length);
  fs.cpSync(dir, saved, { recursive: true });
  return () => {
    fs.rmSync(dir, { recursive: true });
    fs.cpSync(saved, dir, { recursive: true });
  };
};
const recorded = (repo) => JSON.parse(fs.readFileSync(record(repo))).boards;

test("a restored reservation cannot be launched again or cancelled as unused", (t) => {
  const { a, b, lead, routing } = fixture(t);
  const own = team(b, "b-lead", [work("local", b)]);
  const attempt = () => ({ id: "sibling", attempt: current(lead.find("sibling")).key });
  const unused = { state: "cancelled", reason: "not launched", notLaunched: true, proof: "none" };
  const lost = () => {
    assert.throws(() => own.reserve("local"), /Cannot read the boards/);
    const before = lead.read();
    assert.throws(
      () => lead.send("observe", { ...attempt(), ...unused }),
      /older than the work recorded/,
    );
    assert.deepEqual(lead.read(), before, "the attempt is still active on the board");
  };
  lead.reserve("sibling", { routing });
  const reserved = boardFiles(a);
  lead.launch("sibling", { routing });
  assert.equal(recorded(b)[0].revision, lead.read().revision, "the launch is recorded");
  const launched = boardFiles(a);
  assert.deepEqual(lead.observe("sibling", "child-2"), []);
  assert.equal(recorded(b)[0].revision, lead.read().revision, "the native IDs are recorded");
  const running = boardFiles(a);

  reserved();
  assert.equal(current(lead.find("sibling")).state, "reserved");
  assert.throws(() => lead.launch("sibling", { routing }), /Cannot read the boards/);
  lost();
  // Later events on the restored board do not make up for the lost ones.
  lead.send("note", { reason: "unrelated" });
  lead.send("note", { reason: "unrelated" });
  assert.throws(() => lead.launch("sibling", { routing }), /Cannot read the boards/);
  lost();
  launched();
  lost();

  // The latest board can be restored, continue and settle normally.
  running();
  assert.match(own.reason("local"), /unresolved work/);
  lead.settle("sibling", "child-2");
  own.reserve("local");
  assert.equal(current(own.find("local")).state, "reserved");
});

test("a reservation that was never launched is still released, and a retry is recorded", (t) => {
  const { a, b, lead, routing } = fixture(t);
  const own = team(b, "b-lead", [work("local", b)]);
  const cancel = () =>
    lead.send("observe", {
      id: "sibling",
      attempt: current(lead.find("sibling")).key,
      state: "cancelled",
      reason: "not launched",
    });
  lead.reserve("sibling", { routing });
  const reserved = boardFiles(a);
  reserved(); // Nothing happened after the reservation, so this is the latest board.
  cancel();
  assert.deepEqual(own.ready().ready, ["local"]);
  lead.reserve("sibling", { routing });
  lead.launch("sibling", { routing });
  lead.observe("sibling", "child-2");
  lead.settle("sibling", "child-2");
  assert.deepEqual(own.ready().ready, ["local"]);
  reserved();
  assert.throws(() => lead.launch("sibling", { routing }), /Cannot read the boards/);
  assert.throws(cancel, /older than the work recorded/);
});

test("a launch needs its record, while observations never wait for the sibling", (t) => {
  const { a, b, dir, lead, routing } = fixture(t);
  const board = join(a.root, ".teamlead/v2/board.json");
  const rename = fs.renameSync;
  const failing = (file, fn) => {
    const mock = t.mock.method(fs, "renameSync", (from, to) => {
      if (to === file) throw Error("disk failure");
      return rename(from, to);
    });
    try {
      assert.throws(fn, /disk failure/);
    } finally {
      mock.mock.restore();
    }
  };
  const launch = () => lead.launch("sibling", { routing });
  const cancel = () =>
    lead.send("observe", {
      id: "sibling",
      attempt: current(lead.find("sibling")).key,
      state: "cancelled",
      reason: "not launched",
    });
  lead.reserve("sibling", { routing });
  const reserved = lead.read();
  const entry = recorded(b);
  // Nothing is launched while the record is locked or cannot be written.
  locked(b, () => assert.throws(launch, /Writer busy/));
  failing(record(b), launch);
  assert.deepEqual([lead.read(), recorded(b)], [reserved, entry]);
  // The board write failed after the launch was recorded. That could be a restored board.
  failing(board, launch);
  assert.deepEqual(lead.read(), reserved);
  assert.throws(launch, /Cannot read the boards.*launch was interrupted/);
  assert.throws(cancel, /older than the work recorded/);
  // The documented recovery, after checking in T3 that no attempt is active.
  fs.unlinkSync(record(b));
  assert.throws(launch, /not registered/);
  cancel();
  lead.reserve("sibling", { routing });
  launch();

  const revision = () => recorded(b)[0].revision;
  const before = revision();
  locked(b, () => assert.deepEqual(lead.observe("sibling", "child-2"), [b.root]));
  assert.equal(current(lead.find("sibling")).childThreadId, "child-2");
  assert.equal(revision(), before);
  const again = { id: "sibling", attempt: current(lead.find("sibling")).key, state: "running" };
  assert.deepEqual(lead.send("observe", again), []);
  assert.equal(revision(), lead.read().revision, "the next observation catches up");
  const away = join(dir, "away");
  fs.renameSync(b.root, away);
  assert.deepEqual(lead.send("observe", again), [b.root]);
  lead.send("halt", { reason: "owner" });
  lead.settle("sibling", "child-2");
  assert.equal(current(lead.find("sibling")).state, "cancelled");
  fs.renameSync(away, b.root);
  assert.deepEqual(team(b, "b-lead", [work("local", b)]).ready().ready, ["local"]);
});

test("whole-repository claims cover files that are shared with a sibling", (t) => {
  const whole = { writePaths: ["."] };
  const { a, b, lead, routing } = fixture(t, whole, (a) => [work("all", a, whole)]);
  const shared = join(a.root, "shared");
  for (const share of [
    () => fs.linkSync(join(b.root, "file"), shared),
    () => fs.symlinkSync(join(b.root, "file"), shared),
    () => fs.symlinkSync(b.root, shared, "junction"),
  ]) {
    // The control has no shared file. Neither claim blocks the other.
    lead.reserve("sibling", { routing });
    assert.deepEqual(lead.ready().ready, ["own", "all"]);
    share();
    assert.match(lead.reason("all"), /Overlapping write paths/);
    assert.throws(() => lead.reserve("all"), /Overlapping write paths/);
    fs.unlinkSync(shared);
    lead.reserve("all");
    share();
    // The files became shared after both were reserved.
    assert.throws(() => lead.launch("all"), /Write path changed|Overlapping/);
    assert.throws(() => lead.launch("sibling", { routing }), /Write path changed|Overlapping/);
    fs.unlinkSync(shared);
    for (const id of ["all", "sibling"])
      lead.send("observe", {
        id,
        attempt: current(lead.find(id)).key,
        state: "cancelled",
        reason: "not launched",
      });
    if (lead.find("all").attempts.length === 2) break; // Failure retry limit.
  }
});

test("whole-repository claims without shared files both launch", (t) => {
  const whole = { writePaths: ["."] };
  const { a, lead, routing } = fixture(t, whole, (a) => [work("all", a, whole)]);
  fs.symlinkSync("file", join(a.root, "internal"));
  fs.symlinkSync("absent", join(a.root, "dangling"));
  fs.symlinkSync("loop", join(a.root, "loop"));
  lead.reserve("all");
  lead.launch("all");
  lead.reserve("sibling", { routing });
  lead.launch("sibling", { routing });
  assert.equal(current(lead.find("sibling")).state, "unknown");
});

// Both repositories track a link. Its targets differ in the primary checkouts, but are one
// file from the worker checkouts that Git prepares next to each other.
function converging(t, { target, dirty = false, paths = ["."] }) {
  const dir = temp(t);
  const file = join(dir, "worktrees/shared.json");
  fs.mkdirSync(join(dir, "worktrees"));
  fs.writeFileSync(file, "{}");
  const [a, b] = ["core", "ui"].map((name) => {
    fs.mkdirSync(join(dir, name));
    fs.writeFileSync(join(dir, name, "shared.json"), name);
    const r = repo(join(dir, name), "src");
    fs.symlinkSync(target ?? file, join(r.root, "shared"));
    git(r.root, "add", "shared");
    git(r.root, "commit", "-qm", "link");
    return { ...r, base: git(r.root, "rev-parse", "HEAD") };
  });
  const lead = team(a, "lead", [
    JSON.parse(JSON.stringify(work("probe", a, { role: "review", writePaths: undefined }))),
    work("core", a, { writePaths: paths }),
    work("ui", b, { writePaths: ["."] }),
  ]);
  lead.reserve("probe");
  lead.launch("probe");
  lead.observe("probe", "probe");
  const checkouts = (thread) =>
    [a, b].map(({ root }, i) => {
      const folder = join(dir, "worktrees", thread, ["core", "ui"][i]);
      git(root, "worktree", "add", "-q", "--detach", folder);
      return folder;
    });
  const folders = checkouts("probe");
  if (dirty) fs.unlinkSync(join(a.root, "shared"));
  for (const folder of folders)
    assert.equal(fs.realpathSync.native(join(folder, "shared")), file, "the links converge");
  const routing = {
    environment,
    project,
    folders: [a.root, b.root],
    observed: { threadId: "probe", folders },
  };
  const run = (id) => {
    lead.reserve(id, { routing });
    lead.launch(id, { routing });
    lead.observe(id, "child-" + id);
    return checkouts("child-" + id)[id === "core" ? 0 : 1];
  };
  const verify = (id, checkout) =>
    verifyWorkerCheckout(a, lead.read(), {
      id,
      attempt: current(lead.find(id)).key,
      threadId: "child-" + id,
      checkout,
    });
  return { a, b, lead, routing, run, verify };
}

const relocated = "../../shared.json";
for (const [name, options] of [
  ["clean", { target: relocated }],
  ["dirty", { dirty: true }],
  ["visible", {}],
])
  for (const first of ["core", "ui"])
    test(name + " links that meet in worker checkouts admit one writer, " + first + " first", (t) => {
      const { a, b, lead, routing, run, verify } = converging(t, options);
      const second = first === "core" ? "ui" : "core";
      assert.deepEqual(lead.ready(routing).ready, ["core", "ui"]);
      assert.equal(verify(first, run(first)).atBase, true);
      const board = lead.read();
      const saved = traces(a, b);
      assert.match(lead.reason(second, routing), /Overlapping write paths/);
      assert.throws(() => lead.reserve(second, { routing }), /Overlapping write paths/);
      assert.deepEqual(lead.read(), board);
      assert.deepEqual(traces(a, b), saved);
      lead.settle(first, "child-" + first);
      assert.equal(verify(second, run(second)).atBase, true);
    });

test("paths without the link run next to a whole repository, and with it are refused", (t) => {
  const { lead, routing, run, verify } = converging(t, { target: relocated, paths: ["file"] });
  assert.deepEqual(lead.ready(routing).ready, ["core", "ui"]);
  lead.reserve("core");
  // The link in ui could lead to any folder, so ui cannot start next to core.
  assert.match(lead.reason("ui", routing), /Overlapping write paths/);
  lead.send("observe", {
    id: "core",
    attempt: current(lead.find("core")).key,
    state: "cancelled",
    reason: "not launched",
  });
  assert.equal(verify("core", run("core")).atBase, true);
  const other = converging(t, { target: relocated, dirty: true, paths: ["shared"] });
  assert.match(other.lead.reason("core"), /outside repository through the tracked link shared/);
  assert.throws(() => other.lead.reserve("core"), /outside repository through the tracked link/);
  assert.deepEqual(other.lead.ready(other.routing).ready, ["ui"]);
});

test("a worker checkout ahead of its base cannot bring links that nobody claimed", (t) => {
  const { a, b, lead, routing } = fixture(t, { writePaths: ["."] });
  lead.reserve("sibling", { routing });
  lead.launch("sibling", { routing });
  lead.observe("sibling", "child-2");
  const [, checkout] = routing.observed.folders;
  const verify = () =>
    verifyWorkerCheckout(a, lead.read(), {
      id: "sibling",
      attempt: current(lead.find("sibling")).key,
      threadId: "child-2",
      checkout,
    });
  const commit = (target) => {
    fs.symlinkSync(target, join(checkout, "link"));
    git(checkout, "add", "link");
    git(checkout, "commit", "-qm", "link");
  };
  commit("file");
  assert.equal(verify().atBase, false);
  git(checkout, "checkout", "-q", "--detach", b.base);
  commit("../../outside");
  assert.throws(verify, /tracks links that change the approved write paths/);
  lead.settle("sibling", "child-2");
  assert.equal(verify().atBase, false, "settled work holds no claim");
});

test("tasks that do not account for the saved history never release a claim", (t) => {
  const { a, b, lead, own, routing } = writingSibling(t);
  const board = join(a.root, ".teamlead/v2/board.json");
  const saved = fs.readFileSync(board, "utf8");
  const intact = lead.read();
  const damage = (change) => {
    const state = JSON.parse(saved);
    change(state, state.tasks.find((item) => item.id === "sibling"));
    fs.writeFileSync(board, JSON.stringify(state));
  };
  for (const change of [
    (s) => (s.tasks = []),
    (s) => (s.tasks = s.tasks.filter((item) => item.id !== "sibling")),
    (s) => (s.tasks = [null]),
    (s, item) => (item.attempts = []),
    (s, item) => delete item.attempts,
    (s, item) => (current(item).state = "completed"),
    (s, item) => delete current(item).state,
    (s, item) => (current(item).key = "other"),
    (s, item) => item.attempts.push({ key: "later", state: "cancelled" }),
    (s, item) => delete item.assignment,
    (s, item) => (item.assignment.repository = a.root),
    (s, item) => (item.assignment.role = "review"),
    (s, item) => (item.assignment.host = "elsewhere"),
    (s, item) => delete item.assignment.writePaths,
  ]) {
    damage(change);
    // A changed assignment can still name the repository.
    assert.match(own.reason("local"), /Cannot read the boards|unresolved work/, String(change));
    assert.throws(() => own.reserve("local"), /Cannot read the boards|unresolved work/);
    // Leads on the same primary are refused too, although their own checkout is intact.
    assert.throws(
      () => repositoryGuard(a, intact, { routing })(intact.tasks[2].assignment),
      /lost work that its history leaves open/,
    );
  }
  fs.writeFileSync(board, saved);
  assert.match(own.reason("local"), /unresolved work/);
  lead.settle("sibling", "child-2");
  assert.deepEqual(own.ready().ready, ["local"]);
  // A review holds no write claim, so losing one does not block other work.
  const reviewed = fs.readFileSync(board, "utf8");
  const tasks = JSON.parse(reviewed).tasks.filter((item) => item.id !== "probe");
  fs.writeFileSync(board, JSON.stringify({ ...JSON.parse(reviewed), tasks }));
  assert.deepEqual(own.ready().ready, ["local"]);
  fs.writeFileSync(board, reviewed);

  // The same applies to the sibling's own board when another primary wants the repository.
  own.reserve("local");
  const local = join(b.root, ".teamlead/v2/board.json");
  const state = JSON.parse(fs.readFileSync(local));
  fs.writeFileSync(local, JSON.stringify({ ...state, tasks: [] }));
  const guard = () => repositoryGuard(a, lead.read(), { routing })(lead.find("sibling").assignment);
  assert.throws(guard, /unresolved work/);
  fs.writeFileSync(local, JSON.stringify(state));
  const attempt = current(own.find("local")).key;
  own.send("observe", { id: "local", attempt, state: "cancelled", reason: "unused" });
  assert.equal(guard().repository, b.root);
});

test("every follow-up needs its own result before the history counts as settled", (t) => {
  const { a, lead, own } = writingSibling(t);
  const attempt = current(lead.find("sibling")).key;
  lead.send("observe", {
    id: "sibling",
    attempt,
    state: "running",
    followup: { taskId: "task-later", runId: "run-later" },
  });
  lead.settle("sibling", "child-2");
  const board = join(a.root, ".teamlead/v2/board.json");
  const saved = fs.readFileSync(board, "utf8");
  assert.match(own.reason("local"), /unresolved work/);
  const state = JSON.parse(saved);
  current(state.tasks.find((item) => item.id === "sibling")).state = "cancelled";
  fs.writeFileSync(board, JSON.stringify(state));
  assert.match(own.reason("local"), /Cannot read the boards/);
  fs.writeFileSync(board, saved);
  lead.send("reconcile", {
    id: "sibling",
    attempt,
    source: "recovery",
    native: {
      taskId: "task-later",
      status: "interrupted",
      childThreadId: "child-2",
      childRunId: "run-later",
      workState: "result_available",
      hasPendingChildRuns: false,
      hasPendingQuestion: false,
    },
  });
  assert.deepEqual(own.ready().ready, ["local"]);
});

test("an archived session releases its claim only when its history was closed", (t) => {
  const { a, lead, own } = writingSibling(t);
  const running = lead.read();
  lead.settle("sibling", "child-2");
  lead.settle("probe", "child-1");
  const settled = lead.read();
  lead.send("close", { reason: "handoff" });
  const closed = lead.read();
  lead.send("init");
  assert.deepEqual(own.ready().ready, ["local"], "an ordinary closed session releases its claim");
  const archive = join(
    a.root,
    ".teamlead/v2/history",
    closed.history[0].at.replaceAll(":", "-") + ".json",
  );
  const { tasks } = running;
  const last = closed.history.at(-1);
  const rows = [
    { ...running, phase: "closed" },
    { ...running, phase: "closed", tasks: settled.tasks },
    { ...settled, phase: "closed" },
    { ...closed, tasks },
    { ...closed, phase: "halt" },
    // A close event without the results that closing requires.
    {
      ...running,
      phase: "closed",
      tasks: settled.tasks,
      history: [...running.history, last],
      revision: running.revision + 1,
    },
  ];
  for (const [i, board] of rows.entries()) {
    fs.writeFileSync(archive, JSON.stringify(board));
    assert.match(own.reason("local"), /Cannot read the boards/, "archive " + i);
  }
  fs.writeFileSync(archive, JSON.stringify(closed));
  assert.deepEqual(own.ready().ready, ["local"]);
});

test("a sibling assigned to a linked host is refused before it is reserved", (t) => {
  const { a, b, lead, routing } = fixture(t, { host: "remote" });
  const refused = (expected) => {
    assert.match(lead.reason("sibling", routing), expected);
    assert.throws(() => lead.reserve("sibling", { routing }), expected);
    assert.deepEqual(traces(b), [[]]);
  };
  refused(/Linked host disconnected/);
  const { epoch } = hostStatus(a, { environment, host: "remote" });
  const link = { environmentId: "remote", status: "reachable", epoch };
  updateHost(a, { environment, host: "remote", epoch, connected: true, attempts: [], link });
  // The catalog of this computer does not describe the linked host.
  refused(/live provider catalog/);
  // A linked host works on this project only, so the sibling's commit is unknown to it.
  const byHost = { remote: { catalog: { ...catalog, environmentId: "remote" } } };
  const state = lead.read();
  const guard = repositoryGuard(a, state, { routing });
  const { blocked } = readiness(state, projectBoards(a.root), { byHost }, guard, a);
  assert.match(blocked.find((row) => row.id === "sibling").reason, /linked base/);
});

test("a linked host is limited to this project for both roles, even when a sibling shares its base", (t) => {
  const host = "remote";
  const linked = { host, writePaths: ["file"] };
  const review = { host, role: "review", writePaths: undefined };
  const { dir, a, b, lead, routing } = fixture(t, {}, (a, b, dir) => {
    // An exact copy has the same commits as the primary, but is another repository.
    const copy = { ...a, root: join(dir, "copy") };
    fs.cpSync(a.root, copy.root, { recursive: true, filter: (name) => !name.includes(".teamlead") });
    fs.mkdirSync(join(a.root, "sub"));
    fs.symlinkSync(copy.root, join(dir, "copy-link"), "junction");
    git(copy.root, "worktree", "add", "-q", "--detach", join(dir, "copy-worktree"));
    fs.mkdirSync(join(dir, "broken"));
    fs.writeFileSync(join(dir, "broken/.git"), "gitdir: absent\n");
    for (const name of ["empty", "listed-folder"]) fs.mkdirSync(join(dir, name));
    return [
      ["copy", copy.root],
      ["copy-link", join(dir, "copy-link")],
      ["copy-worktree", join(dir, "copy-worktree")],
      ["copy-git", join(copy.root, ".git")],
      ["sub", join(a.root, "sub")],
      ["broken", join(dir, "broken")],
      ["listed", join(dir, "listed")],
      ["listed-folder", join(dir, "listed-folder")],
      ["relative", "../copy"],
      ["dots", "C:\\Repo\\..\\ui"],
      ["distinct", b.root, b],
      ["remote-distinct", "/srv/ui", b],
      ["windows", "C:\\Repo"],
      ["posix", "/srv/checkouts/core"],
      ["same-path", a.root],
      ["empty", join(dir, "empty")],
    ].flatMap(([id, root, { base } = a]) => [
      work(id, { root, base }, linked),
      work(id + "-review", { root, base }, review),
    ]);
  });
  const { epoch } = hostStatus(a, { environment, host });
  const link = { environmentId: host, status: "reachable", epoch };
  updateHost(a, { environment, host, epoch, connected: true, attempts: [], link });
  const live = { ...catalog, environmentId: host };
  const evidence = { ...routing, folders: [...routing.folders, join(dir, "listed"), join(dir, "listed-folder")] };
  const report = (guard) =>
    readiness(lead.read(), projectBoards(a.root), { catalog, capacity: clearCapacity(catalog), byHost: { [host]: { catalog: live, capacity: clearCapacity(live) } } }, guard, a);
  const guarded = () => report(repositoryGuard(a, lead.read(), { routing: evidence }));
  const reserve = (id) => {
    const [op, fields] = lead.reservation(id);
    // Admission alone would issue a ticket for most of these. The guard must refuse them.
    const ticket = report().tickets[id];
    lead.batch([[op, { ...fields, ticket }]], { routing: evidence, live });
  };
  const before = lead.read();
  const { ready, blocked } = guarded();
  const allowed = ["windows", "posix", "same-path", "empty"];
  assert.deepEqual(ready, ["own", "sibling", ...allowed.flatMap((id) => [id, id + "-review"])]);
  for (const [id, expected] of [
    ["copy", /not a checkout of this project.*Linked host remote can only work on this project/],
    ["copy-link", /not a checkout of this project/],
    ["copy-worktree", /not a checkout of this project/],
    ["copy-git", /not a checkout of this project/],
    ["sub", /not a checkout of this project/],
    ["broken", /not a checkout of this project/],
    ["listed", /another folder of the local T3 project/],
    ["listed-folder", /another folder of the local T3 project/],
    ["relative", /absolute/],
    ["dots", /Pin the absolute path/],
    ["distinct", /not a checkout of this project|linked base/],
    ["remote-distinct", /not a commit in this project|linked base/],
  ])
    for (const name of [id, id + "-review"]) {
      assert.match(blocked.find((row) => row.id === name).reason, expected, name);
      assert.throws(() => reserve(name), expected, name);
    }
  assert.deepEqual(lead.read(), before);
  assert.deepEqual(traces(b), [[]]);
  assert.deepEqual(traces({ common: join(dir, "copy/.git") }), [[]]);

  for (const id of ["windows", "posix-review"]) {
    reserve(id);
    lead.launch(id, { live });
    assert.equal(current(lead.find(id)).state, "unknown");
  }
  // The path is checked again at launch, when a sibling may have appeared there.
  reserve("empty-review");
  git(join(dir, "empty"), "init", "-q", "--template=");
  assert.throws(() => lead.launch("empty-review", { live }), /not a checkout of this project/);
});

const boardFile = ({ root }) => join(root, ".teamlead/v2/board.json");
const edit = (file, change) => {
  const state = JSON.parse(fs.readFileSync(file));
  change(state);
  fs.writeFileSync(file, JSON.stringify(state));
};

test("a task restored without its history can neither launch nor settle, in any repository", (t) => {
  const { a, b, lead, routing } = fixture(t);
  const own = team(b, "b-lead", [work("local", b)]);
  const file = boardFile(a);
  for (const id of ["own", "sibling"]) {
    const item = (s) => s.tasks.find((row) => row.id === id);
    const options = id === "sibling" ? { routing } : {};
    const planned = lead.find(id);
    lead.reserve(id, options);
    const reserved = lead.find(id);
    const { key: attempt, clientRequestId } = current(reserved);
    lead.launch(id, options);
    const launched = lead.find(id);
    const child = "child-" + id;
    lead.observe(id, child);
    const running = lead.find(id);
    const next = { taskId: "next-" + id, runId: "next" };
    lead.send("observe", { id, attempt, state: "running", followup: next });
    const saved = fs.readFileSync(file);
    const latest = lead.read();
    const refused = (fn) => {
      const before = fs.readFileSync(file);
      const recorded = traces(b);
      assert.throws(fn, /does not match the history of its own board/);
      assert.deepEqual(fs.readFileSync(file), before);
      assert.deepEqual(traces(b), recorded);
    };
    const restore = (task) => edit(file, (s) => Object.assign(item(s), task));
    const native = {
      taskId: "task-" + child,
      status: "cancelled",
      childThreadId: child,
      childRunId: "run",
      workState: "result_available",
      hasPendingChildRuns: false,
      hasPendingQuestion: false,
    };
    const unused = { id, attempt, state: "cancelled", reason: "unused" };

    restore(reserved);
    refused(() => lead.launch(id, options));
    refused(() => lead.send("observe", unused));
    restore(planned);
    assert.throws(() => lead.reserve(id, options), /lost work that its history|Cannot read the boards/);
    restore(launched);
    refused(() => lead.send("observe", { ...unused, notLaunched: true, proof: "none" }));
    refused(() =>
      lead.send("reconcile", { id, attempt, source: "recovery", clientRequestId, native }),
    );
    refused(() =>
      lead.send("observe", { id, attempt, clientRequestId, state: "running", taskId: "other", childThreadId: "other" }),
    );
    restore(running); // Only the follow-up is missing.
    refused(() => lead.send("reconcile", { id, attempt, source: "recovery", native }));
    for (const change of [
      (x) => (x.launch = "k0"),
      (x) => (x.taskId = "other"),
      (x) => (x.childThreadId = "other"),
      (x) => (x.followups[0].taskId = "other"),
      (x) => (x.followups[0].runId = "other"),
      (x) => (x.followups[0].outcome = { status: "cancelled" }),
      (x) => (x.state = "waiting"),
    ]) {
      fs.writeFileSync(file, saved);
      edit(file, (s) => change(current(item(s))));
      refused(() => lead.send("observe", { id, attempt, state: "running" }));
    }
    // Other tasks, notes and stops do not depend on the damaged task.
    lead.send("note", { reason: "unrelated" });
    lead.send("halt", { reason: "owner" });
    assert.equal(lead.read().phase, "halt");
    if (id === "sibling") assert.throws(() => own.reserve("local"), /unresolved work|Cannot read/);

    // The complete board accepts exact replays and then settles.
    fs.writeFileSync(file, saved);
    for (const { payload } of latest.history.slice(-4)) {
      const { op, ...event } = JSON.parse(payload);
      if (op === "launch")
        assert.throws(() => lead.batch([[op, event]], options), /already claimed|Stale/);
      else lead.batch([[op, event]], options);
    }
    assert.deepEqual(lead.read(), latest);
    lead.settle(id, child);
    lead.send("reconcile", {
      id,
      attempt,
      source: "recovery",
      native: { ...native, taskId: next.taskId, childRunId: next.runId },
    });
    assert.equal(current(lead.find(id)).state, "cancelled");
  }
  assert.deepEqual(own.ready().ready, ["local"]);
});

test("a history that already released a launched task as unused keeps its claim", (t) => {
  const { a, lead, own } = writingSibling(t);
  edit(boardFile(a), (s) => {
    const task = s.tasks.find((row) => row.id === "sibling");
    const e = { ...JSON.parse(s.history.at(-1).payload), key: "unused", rev: s.revision };
    for (const name of ["taskId", "childThreadId", "clientRequestId"]) delete e[name];
    Object.assign(e, { state: "cancelled", reason: "unused" });
    s.history.push({ key: e.key, at: s.history[0].at, payload: JSON.stringify(e) });
    s.revision++;
    task.state = current(task).state = "cancelled";
  });
  assert.throws(() => own.reserve("local"), /Cannot read the boards/);
  // A link in the primary checkout could reach the same files.
  assert.match(lead.reason("own"), /lost work that its history leaves open/);
});

// Two leads on one primary checkout. The second one wants the same files.
function peers(t) {
  const f = fixture(t);
  const { a, b, lead, routing } = f;
  const peer = team(
    a,
    "peer",
    [
      work("probe", a, { role: "review", writePaths: undefined }),
      work("own", a),
      work("other", a, { writePaths: ["other"] }),
      work("sibling", b),
    ].map((item) => JSON.parse(JSON.stringify(item))),
  );
  peer.reserve("probe");
  peer.launch("probe");
  peer.observe("probe", "child-3");
  const evidence = { ...routing, observed: { ...routing.observed, threadId: "child-3" } };
  lead.reserve("own");
  lead.launch("own");
  lead.observe("own", "child-own");
  lead.reserve("sibling", { routing });
  lead.launch("sibling", { routing });
  lead.observe("sibling", "child-2");
  return { ...f, peer, evidence, file: boardFile(a) };
}

test("a board that is only marked closed keeps its seats and claims from peers", (t) => {
  const { a, b, lead, peer, evidence, file } = peers(t);
  const saved = fs.readFileSync(file);
  const { seats } = peer.ready(evidence);
  assert.deepEqual(peer.ready(evidence).ready, ["other"]);
  edit(file, (s) => (s.phase = "closed"));
  assert.equal(lead.read().phase, "closed", "reading the board shows what was saved");
  assert.deepEqual(peer.ready(evidence).seats, seats);
  for (const id of ["own", "sibling"]) {
    assert.match(peer.reason(id, evidence), /Overlapping write paths/);
    assert.throws(() => peer.reserve(id, { routing: evidence }), /Overlapping write paths/);
  }
  peer.reserve("other");
  // Starting over would archive the running work.
  assert.throws(() => lead.send("init"), /does not show that its work was settled/);
  assert.equal(fs.existsSync(join(a.root, ".teamlead/v2/history")), false);

  // Changing or removing the tasks as well does not hide what the history leaves open.
  for (const change of [
    (s) => (s.tasks = []),
    (s) => s.tasks.forEach((row) => row.attempts.forEach((x) => (x.state = "cancelled"))),
  ])
    for (const phase of ["closed", "open"]) {
      fs.writeFileSync(file, saved);
      edit(file, (s) => {
        s.phase = phase;
        change(s);
      });
      assert.match(peer.reason("own"), /lost work that its history leaves open/);
      assert.throws(() => peer.reserve("own"), /lost work that its history leaves open/);
      assert.throws(() => peer.launch("other"), /lost work that its history leaves open/);
      assert.match(peer.reason("sibling", evidence), /lost work that its history leaves open/);
      if (phase === "open")
        assert.throws(() => lead.send("close", { reason: "done" }), /unresolved work that its tasks/);
    }
  // A stop never depends on the damaged peer.
  peer.send("pause", { reason: "owner" });
  peer.send("resume", { reason: "owner" });

  fs.writeFileSync(file, saved);
  lead.settle("own", "child-own");
  lead.settle("sibling", "child-2");
  lead.settle("probe", "child-1");
  lead.send("close", { reason: "done" });
  assert.deepEqual(peer.ready(evidence).ready, ["own", "sibling"]);
  lead.send("init");
  assert.deepEqual(peer.ready(evidence).ready, ["own", "sibling"]);
  assert.equal(b.root, peer.find("sibling").assignment.repository);
});

test("an archived peer releases the primary checkout only when its history was closed", (t) => {
  const { a, lead, peer, evidence, file } = peers(t);
  const running = JSON.parse(fs.readFileSync(file));
  for (const [id, child] of [["own", "child-own"], ["sibling", "child-2"], ["probe", "child-1"]])
    lead.settle(id, child);
  lead.send("close", { reason: "done" });
  lead.send("init");
  const name = running.history[0].at.replaceAll(":", "-") + ".json";
  const archive = join(a.root, ".teamlead/v2/history", name);
  const closed = fs.readFileSync(archive);
  assert.deepEqual(peer.ready(evidence).ready, ["own", "other", "sibling"]);
  for (const content of [
    JSON.stringify({ ...running, phase: "closed" }),
    JSON.stringify({ ...running, phase: "closed", tasks: [] }),
    JSON.stringify({ ...JSON.parse(closed), phase: "halt" }),
    "torn",
  ]) {
    fs.writeFileSync(archive, content);
    assert.match(peer.reason("own"), /archived session does not show/);
    assert.throws(() => peer.reserve("own"), /archived session does not show/);
    assert.match(peer.reason("sibling", evidence), /archived session does not show/);
    peer.send("pause", { reason: "owner" });
    peer.send("resume", { reason: "owner" });
  }
  fs.writeFileSync(archive, closed);
  fs.writeFileSync(join(a.root, ".teamlead/v2/history/notes.txt"), "not an archive");
  peer.reserve("own");
  peer.launch("own");
  fs.writeFileSync(archive, "torn");
  peer.send("halt", { reason: "owner" });
  assert.equal(peer.read().phase, "halt");
});

test("an archived session of the sibling's own lead must be closed as well", (t) => {
  const { b, lead, routing } = fixture(t);
  const own = team(b, "b-lead", [work("local", b)]);
  own.reserve("local");
  own.launch("local");
  own.observe("local", "child-b");
  const running = own.read();
  own.settle("local", "child-b");
  own.send("close", { reason: "done" });
  own.send("init");
  assert.deepEqual(lead.ready(routing).ready, ["own", "sibling"]);
  const name = running.history[0].at.replaceAll(":", "-") + ".json";
  const archive = join(b.root, ".teamlead/v2/history", name);
  fs.writeFileSync(archive, JSON.stringify({ ...running, phase: "closed" }));
  assert.match(lead.reason("sibling", routing), /archived session does not show/);
  assert.throws(() => lead.reserve("sibling", { routing }), /archived session does not show/);
  assert.deepEqual(lead.ready(routing).ready, ["own"]);
});

test("a missing file reached through a linked folder stays claimed", (t) => {
  const whole = { writePaths: ["."] };
  const { a, b, dir, lead, routing } = fixture(t, { writePaths: ["new"] }, (a) => [
    work("all", a, whole),
  ]);
  fs.mkdirSync(join(b.root, "src"));
  fs.symlinkSync(join(b.root, "src"), join(dir, "bridge"), "junction");
  // The control uses the text of the link, which names an unrelated file.
  fs.symlinkSync("../new", join(a.root, "shared"));
  assert.deepEqual(lead.ready(routing).ready, ["own", "sibling", "all"]);
  lead.reserve("all");
  assert.deepEqual(lead.ready(routing).ready, ["sibling"]);
  fs.unlinkSync(join(a.root, "shared"));
  fs.symlinkSync("../bridge/../new", join(a.root, "shared"));
  assert.throws(() => lead.reserve("sibling", { routing }), /Overlapping write paths/);
  fs.writeFileSync(join(a.root, "shared"), "landed");
  assert.equal(fs.readFileSync(join(b.root, "new"), "utf8"), "landed");
});

// A lead whose own primary checkout is linked to another host.
function linkedTeam(p, lead, tasks, writePaths = ["file"]) {
  const host = "remote";
  const live = { ...catalog, environmentId: host };
  const remote = work("linked", { ...p, root: "/srv/checkouts/ui" }, { host, writePaths });
  const own = team(p, lead, [remote, ...tasks]);
  const { epoch } = hostStatus(p, { environment, host });
  const link = { environmentId: host, status: "reachable", epoch };
  updateHost(p, { environment, host, epoch, connected: true, attempts: [], link });
  const report = (guard) =>
    readiness(own.read(), projectBoards(p.root), { catalog, capacity: clearCapacity(catalog), byHost: { [host]: { catalog: live, capacity: clearCapacity(live) } } }, guard, p);
  return {
    ...own,
    reserveLinked(options) {
      // Admission alone issues the ticket. The guard has to refuse on its own.
      const { linked: ticket } = report().tickets;
      const [op, fields] = own.reservation("linked");
      return own.batch([[op, { ...fields, ticket }]], { live, ...options });
    },
    launchLinked: () => own.launch("linked", { live }),
    linkedReason: () =>
      report(repositoryGuard(p, own.read())).blocked.find((row) => row.id === "linked")?.reason,
  };
}

test("a linked writer and a sibling writer never hold the same repository, in either order", (t) => {
  const { a, b, lead, routing } = fixture(t);
  const own = linkedTeam(b, "b-lead", []);
  // Exercise repeated cancellations of historic reservations without a progress evaluator.
  for (const repo of [a, b]) edit(boardFile(repo), (s) => delete s.runProtocol);
  const cancel = (team, id) =>
    team.send("observe", {
      id,
      attempt: current(team.find(id)).key,
      state: "cancelled",
      reason: "not launched",
    });
  const blocked = new RegExp("unresolved work in " + b.root);

  // The sibling claim comes first, reserved and then launched.
  const free = own.read();
  lead.reserve("sibling", { routing });
  for (const step of [
    () => lead.launch("sibling", { routing }),
    () => lead.observe("sibling", "child-2"),
  ]) {
    assert.match(own.linkedReason(), blocked);
    assert.throws(() => own.reserveLinked(), blocked);
    step();
  }
  assert.throws(() => own.reserveLinked(), blocked);
  assert.deepEqual(own.read(), free);
  const running = boardFiles(a);
  lead.settle("sibling", "child-2");

  // The claim appears after admission. The check before the board is saved repeats it.
  assert.throws(() => own.reserveLinked({ before: running }), blocked);
  assert.deepEqual(own.read(), free);
  lead.settle("sibling", "child-2");

  // The linked claim comes first.
  own.reserveLinked();
  assert.match(lead.reason("sibling", routing), /unresolved work/);
  assert.throws(() => lead.reserve("sibling", { routing }), /unresolved work/);
  cancel(own, "linked");
  lead.reserve("sibling", { routing });
  assert.throws(() => own.reserveLinked(), blocked);
  cancel(lead, "sibling");
  own.reserveLinked();

  // A sibling claim that was missed while this board was away also stops the launch.
  const reserved = boardFiles(b);
  cancel(own, "linked");
  lead.reserve("sibling", { routing });
  reserved();
  const before = own.read();
  assert.throws(() => own.launchLinked(), blocked);
  assert.deepEqual(own.read(), before);
  cancel(lead, "sibling");
  own.launchLinked();
  assert.equal(current(own.find("linked")).state, "unknown");
  const guard = repositoryGuard(a, lead.read(), { routing });
  assert.throws(() => guard(lead.find("sibling").assignment), /unresolved work/);
});

// The primary's whole-repository task reaches the sibling's file through a link.
function aliased(t) {
  const whole = { writePaths: ["."] };
  const f = fixture(t, {}, (a, b) => {
    fs.symlinkSync("../ui/file", join(a.root, "shared"));
    return [work("all", a, whole), work("notes", a, { writePaths: ["notes"] })];
  });
  return { ...f, file: boardFile(f.a) };
}

for (const first of ["sibling", "all"])
  test("a lost or restored task never lets a link reach its files, with " + first + " running", (t) => {
    const { a, b, lead, routing, file } = aliased(t);
    const second = first === "all" ? "sibling" : "all";
    const other = work("other", a, { writePaths: ["elsewhere"] });
    const peer = linkedTeam(a, "peer", [other], ["docs"]);
    const planned = lead.find(first);
    lead.reserve(first, { routing });
    const reserved = lead.find(first);
    lead.launch(first, { routing });
    lead.observe(first, "child-2");
    assert.throws(() => lead.reserve(second, { routing }), /Overlapping write paths/);
    const saved = fs.readFileSync(file);
    const replace = (task) => (s) =>
      (s.tasks = s.tasks.flatMap((row) => (row.id !== first ? [row] : task ? [task] : [])));
    for (const [change, hidden] of [
      [replace(null), true],
      [replace(planned), true],
      [replace(reserved)],
      [(s) => s.tasks.push(planned)],
      [(s) => (s.tasks.find((row) => row.id === first).assignment.base = "0".repeat(40))],
      [
        (s) => {
          const notes = s.tasks.find((row) => row.id === "notes");
          notes.attempts.push({ ...current(reserved), key: "x" });
        },
      ],
    ]) {
      fs.writeFileSync(file, saved);
      edit(file, change);
      const damaged = fs.readFileSync(file);
      const recorded = traces(b);
      // A claim that is still visible can already be refused as an overlap.
      const lost = hidden
        ? /lost work that its history leaves open/
        : /lost work that its history leaves open|Overlapping|Unresolved/;
      for (const id of [second, "notes"]) {
        assert.throws(() => lead.reserve(id, { routing }), lost, id + change);
        assert.match(lead.reason(id, routing), lost);
      }
      assert.match(peer.reason("other"), lost);
      assert.throws(() => peer.reserve("other"), lost);
      assert.throws(() => peer.reserveLinked(), lost);
      assert.deepEqual(fs.readFileSync(file), damaged, "nothing was written");
      assert.deepEqual(traces(b), recorded);
      // The board can still be read, and other work can be recorded and stopped.
      assert.equal(lead.read().history.length, JSON.parse(saved).history.length);
      const probe = { id: "probe", attempt: current(lead.find("probe")).key };
      lead.send("observe", { ...probe, state: "waiting", question: "Continue?" });
      lead.send("halt", { reason: "owner" });
      lead.settle("probe", "child-1");
      assert.equal(lead.read().phase, "halt");
      peer.send("note", { reason: "waiting for " + lead.read().lead });
    }
    // The latest complete board resumes, settles and then releases its files.
    fs.writeFileSync(file, saved);
    if (first === "sibling") assert.deepEqual(peer.ready().ready, ["other"]);
    lead.settle(first, "child-2");
    lead.reserve(second, { routing });
    lead.launch(second, { routing });
    assert.equal(current(lead.find(second)).state, "unknown");
  });

// Two leads on one primary checkout, which reaches the sibling's file through a link.
function sharedPrimary(t, extra = []) {
  const f = aliased(t);
  const peer = linkedTeam(
    f.a,
    "peer",
    [
      work("all", f.a, { writePaths: ["."] }),
      work("other", f.a, { writePaths: ["elsewhere"] }),
      ...extra,
    ],
    ["docs"],
  );
  return { ...f, peer };
}
const lostBoards = /Cannot read the boards in .* that last scheduled/;
const siblingList = (repo) => join(repo.common, "teamlead-v2-siblings.json");

// Restoring every board file from before a reservation leaves boards that agree with
// themselves. Only the registrations in the Git directories still know about the work.
for (const first of ["sibling", "all"])
  test("a complete older copy of the boards never releases " + first + " to a peer", (t) => {
    const { a, b, lead, peer, routing } = sharedPrimary(t);
    const [holder, waiting, second] =
      first === "sibling" ? [lead, peer, "all"] : [peer, lead, "sibling"];
    const older = boardFiles(a);
    holder.reserve(first, { routing });
    const reserved = boardFiles(a);
    holder.launch(first, { routing });
    const launched = boardFiles(a);
    holder.observe(first, "child-2");
    const latest = boardFiles(a);
    const overlap = () => {
      assert.match(waiting.reason(second, routing), /Overlapping write paths/);
      assert.throws(() => waiting.reserve(second, { routing }), /Overlapping write paths/);
    };
    overlap();

    const refused = (expected) => {
      const before = [lead.read(), peer.read(), traces(a, b)];
      for (const [team, id] of [
        [waiting, second],
        [holder, first],
        [peer, "other"],
        [lead, "notes"],
      ]) {
        assert.match(team.reason(id, routing), expected, id);
        assert.throws(() => team.reserve(id, { routing }), expected, id);
      }
      assert.match(peer.linkedReason(), expected);
      assert.throws(() => peer.reserveLinked(), expected);
      assert.deepEqual([lead.read(), peer.read(), traces(a, b)], before, "nothing was written");
    };
    older();
    assert.equal(current(holder.find(first)), undefined);
    refused(lostBoards);
    // Later events do not make up for the lost ones, also after passing that revision.
    for (let i = 0; i < 4; i++) holder.send("note", { reason: "unrelated" });
    refused(lostBoards);
    // An observation of other work must stay possible, and releases nothing.
    const probe = { id: "probe", attempt: current(lead.find("probe")).key };
    assert.deepEqual(lead.send("observe", { ...probe, state: "running" }), []);
    refused(lostBoards);
    reserved();
    refused(/Cannot read the boards|Overlapping|Unresolved/);
    // The restored reservation does not show its launch, so releasing it proves nothing.
    const { key: attempt } = current(holder.find(first));
    const unused = { id: first, attempt, state: "cancelled", reason: "not launched" };
    if (first === "sibling")
      assert.throws(() => holder.send("observe", unused), /older than the work recorded/);
    else {
      holder.send("observe", unused);
      refused(lostBoards);
    }

    // With the launch on the board its claim is visible again, for every repository.
    launched();
    overlap();
    latest();
    overlap();
    holder.settle(first, "child-2");
    waiting.reserve(second, { routing });
    waiting.launch(second, { routing });
    assert.equal(current(waiting.find(second)).state, "unknown");
  });

for (const order of [["sibling", "other"], ["other", "sibling"]])
  test("disjoint work runs in both repositories, " + order[0] + " first", (t) => {
    const { a, b, lead, peer, routing } = sharedPrimary(t);
    const owners = { sibling: lead, other: peer };
    for (const id of order) {
      assert.ok(owners[id].ready(routing).ready.includes(id));
      owners[id].reserve(id, { routing });
      owners[id].launch(id, { routing });
      owners[id].observe(id, "child-" + id);
    }
    assert.match(peer.reason("all"), /Overlapping write paths/);
    assert.deepEqual([recorded(a).length, recorded(b).length], [1, 1]);
    // An exact copy of the latest boards is complete.
    boardFiles(a)();
    peer.reserveLinked();
    peer.launchLinked();
    assert.equal(recorded(a)[0].revision, peer.read().revision);
    for (const id of order) owners[id].settle(id, "child-" + id);
    assert.equal(current(lead.find("sibling")).state, "cancelled");
  });

test("a peer that was already admitted cannot launch over a claim that a restore hid", (t) => {
  const { a, lead, peer, routing } = sharedPrimary(t);
  peer.reserve("all");
  const older = boardFiles(a);
  const { key: attempt } = current(peer.find("all"));
  peer.send("observe", { id: "all", attempt, state: "cancelled", reason: "not launched" });
  lead.reserve("sibling", { routing });
  lead.launch("sibling", { routing });
  older();
  const before = peer.read();
  assert.throws(() => peer.launch("all"), lostBoards);
  assert.deepEqual(peer.read(), before);
});

for (const first of ["sibling", "all"])
  test("removing the named registration of " + first + " is the verified recovery", (t) => {
    const { a, b, lead, peer, routing } = sharedPrimary(t);
    const [holder, waiting, second] =
      first === "sibling" ? [lead, peer, "all"] : [peer, lead, "sibling"];
    const older = boardFiles(a);
    holder.reserve(first, { routing });
    holder.launch(first, { routing });
    older();
    const file = record(first === "sibling" ? b : a);
    const reason = waiting.reason(second, routing);
    assert.match(reason, /verify that no attempt is active there and remove /);
    assert.ok(reason.endsWith(file), reason);
    fs.unlinkSync(file);
    waiting.reserve(second, { routing });
    waiting.launch(second, { routing });
    assert.equal(current(waiting.find(second)).state, "unknown");
    assert.match(holder.reason(first, routing), /Overlapping write paths/);
  });

test("the registration is found when the restored boards do not name the sibling", (t) => {
  const dir = temp(t);
  const [a, b] = [repo(dir, "core"), repo(dir, "ui")];
  const peer = team(a, "peer", [work("all", a, { writePaths: ["."] })]);
  const older = boardFiles(a);
  const { lead, routing } = (() => {
    const tasks = [work("probe", a, { role: "review", writePaths: undefined }), work("sibling", b)];
    const own = team(a, "lead", tasks.map((item) => JSON.parse(JSON.stringify(item))));
    own.reserve("probe");
    own.launch("probe");
    own.observe("probe", "child-1");
    const folders = ["core", "ui"].map((name) => join(dir, "worktrees", name));
    git(a.root, "worktree", "add", "-q", "--detach", folders[0]);
    git(b.root, "worktree", "add", "-q", "--detach", folders[1]);
    const observed = { threadId: "child-1", folders };
    return { lead: own, routing: { environment, project, folders: [a.root, b.root], observed } };
  })();
  lead.reserve("sibling", { routing });
  lead.launch("sibling", { routing });
  lead.observe("sibling", "child-2");
  const latest = boardFiles(a);
  older();
  assert.equal(lead.read(), undefined);
  assert.match(peer.reason("all"), lostBoards);
  assert.throws(() => peer.reserve("all"), lostBoards);

  // The sibling is not at its path, or another checkout is there.
  const home = b.root;
  fs.renameSync(home, home + "-moved");
  assert.ok(peer.reason("all").endsWith("remove its entry from " + siblingList(a)));
  repo(dir, "ui");
  assert.ok(peer.reason("all").endsWith("remove its entry from " + siblingList(a)));
  latest();
  // The claim is visible again. The links of a different checkout cannot be known.
  assert.match(peer.reason("all"), /Overlapping write paths/);
  lead.settle("sibling", "child-2");
  fs.rmSync(home, { recursive: true });
  peer.reserve("all");
  peer.launch("all");
  fs.renameSync(home + "-moved", home);

  // Proposed paths that are not a checkout cannot hold a registration.
  for (const [name, target] of [["loop", "loop"], ["nothing", "absent"], ["plain", "core/file"]])
    fs.symlinkSync(target, join(dir, name));
  const odd = ["loop", "nothing", "plain"].map((name) => work(name, { ...b, root: join(dir, name) }));
  const other = team(a, "other", [work("late", a, { writePaths: ["late"] }), ...odd]);
  assert.match(other.reason("late"), /Overlapping write paths/);

  // A list that cannot be read could name any repository.
  const saved = fs.readFileSync(siblingList(a), "utf8");
  for (const text of ["torn", '{"version":1,"siblings":[{}]}', saved.replace(/"boards":\[.*\]/, '"boards":[]}]')]) {
    fs.writeFileSync(siblingList(a), text);
    assert.throws(() => repositoryGuard(a, peer.read())(peer.find("all").assignment), /Invalid list/);
  }
  fs.writeFileSync(siblingList(a), saved);
  repositoryGuard(a, peer.read())(peer.find("all").assignment);
});

test("registrations from before the list, and a replaced primary, are still compared", (t) => {
  const { a, b, lead, peer, routing } = sharedPrimary(t);
  const older = boardFiles(a);
  lead.reserve("sibling", { routing });
  lead.launch("sibling", { routing });
  lead.observe("sibling", "child-2");
  const latest = boardFiles(a);
  fs.unlinkSync(siblingList(a));
  assert.match(peer.reason("all"), /Overlapping write paths/);
  assert.deepEqual(peer.ready().ready, ["other"]);
  older();
  assert.match(peer.reason("all"), lostBoards);
  // The whole project folder was restored, so its Git directory is a different one.
  const restore = swap(a);
  assert.match(peer.reason("all"), lostBoards);
  restore();
  latest();
  lead.settle("sibling", "child-2");
  assert.deepEqual(peer.ready().ready, ["all", "other"]);
  assert.equal(recorded(b).length, 1);
});

test("a project without siblings registers nothing, and another primary's record is not its own", (t) => {
  const dir = temp(t);
  const single = repo(dir, "single");
  const alone = team(single, "alone", [work("own", single)]);
  const older = boardFiles(single);
  alone.reserve("own");
  alone.launch("own");
  assert.deepEqual(traces(single), [[]]);
  older();
  assert.deepEqual(alone.ready().ready, ["own"]);

  // The sibling's own lead took it over after our work was settled.
  const { a, b, lead, peer, routing } = sharedPrimary(t);
  lead.reserve("sibling", { routing });
  lead.launch("sibling", { routing });
  lead.observe("sibling", "child-2");
  lead.settle("sibling", "child-2");
  const saved = JSON.parse(fs.readFileSync(record(b)));
  saved.owner = { root: single.root, id: "00000000-0000-4000-8000-000000000000", ino: "1" };
  saved.boards[0].history = "other";
  fs.writeFileSync(record(b), JSON.stringify(saved));
  assert.deepEqual(peer.ready().ready, ["all", "other"]);
  peer.reserve("all");
  assert.equal(JSON.parse(fs.readFileSync(record(a))).owner.root, a.root);
});

// Replace a checkout with a complete copy of itself. The result puts the original back.
function swap(repo) {
  const aside = repo.root + "-original";
  fs.renameSync(repo.root, aside);
  fs.cpSync(aside, repo.root, { recursive: true });
  assert.notEqual(fs.statSync(repo.common).ino, fs.statSync(join(aside, ".git")).ino);
  return () => {
    fs.rmSync(repo.root, { recursive: true });
    fs.renameSync(aside, repo.root);
  };
}

const twoTasks = (a, b) => [work("disjoint", b, { writePaths: ["disjoint"] })];
const replaced = /not registered for the checkout that is now in/;

test("a copied checkout cannot launch work that was reserved for the original", (t) => {
  const { a, b, lead, routing } = fixture(t, {}, twoTasks);
  lead.reserve("sibling", { routing });
  const saved = lead.read();
  const refused = () => {
    for (const fn of [
      () => lead.launch("sibling", { routing }),
      () => lead.reserve("disjoint", { routing }),
    ])
      assert.throws(fn, replaced);
    assert.match(lead.reason("disjoint", routing), replaced);
    assert.deepEqual(lead.read(), saved);
  };
  const identityFile = join(b.common, "teamlead-v2-scheduler.json");
  const restore = swap(b);
  const registration = fs.readFileSync(record(b));
  refused();
  fs.unlinkSync(record(b)); // A new registration must not cover the earlier reservation.
  refused();
  fs.unlinkSync(identityFile);
  refused();
  const other = { version: 1, id: "00000000-0000-4000-8000-000000000000" };
  fs.writeFileSync(identityFile, JSON.stringify(other));
  fs.writeFileSync(record(b), registration);
  refused();
  restore();

  // The original checkout is back, also after it was moved away for a while.
  fs.renameSync(b.root, b.root + "-moved");
  assert.throws(() => lead.launch("sibling", { routing }), /not found/);
  fs.renameSync(b.root + "-moved", b.root);
  lead.reserve("disjoint", { routing });
  lead.launch("sibling", { routing });
  lead.launch("disjoint", { routing });
  assert.deepEqual(
    traces(a)[0].map(([name]) => name).sort(),
    ["teamlead-v2-scheduler.json", "teamlead-v2-siblings.json"],
  );
});

test("a replaced checkout is usable once the work for the original is settled", (t) => {
  const { a, b, dir, lead, routing } = fixture(t, {}, twoTasks);
  const peer = team(a, "peer", [work("later", a, { writePaths: ["later"] })]);
  lead.reserve("sibling", { routing });
  lead.launch("sibling", { routing });
  lead.observe("sibling", "child-2");
  const checkout = join(dir, "child-2");
  git(b.root, "worktree", "add", "-q", "--detach", checkout);
  const { key: attempt } = current(lead.find("sibling"));
  const request = { id: "sibling", attempt, threadId: "child-2", checkout };
  assert.equal(verifyWorkerCheckout(a, lead.read(), request).atBase, true);
  swap(b);
  assert.throws(() => verifyWorkerCheckout(a, lead.read(), request), /not registered/);
  assert.throws(() => lead.reserve("disjoint", { routing }), replaced);
  // Work elsewhere and observations of the running child continue.
  peer.reserve("later");
  const again = { id: "sibling", attempt, state: "running" };
  assert.deepEqual(lead.send("observe", again), [b.root], "the copied record is not advanced");
  lead.settle("sibling", "child-2");
  lead.reserve("disjoint", { routing });
  lead.launch("disjoint", { routing });
  assert.equal(current(lead.find("disjoint")).state, "unknown");
});

test("settling and reserving in one batch uses the checkout that is there", (t) => {
  const { b, lead, routing } = fixture(t, {}, twoTasks);
  lead.reserve("sibling", { routing });
  const { key: attempt } = current(lead.find("sibling"));
  const unused = { id: "sibling", attempt, state: "cancelled", reason: "replaced" };
  swap(b);
  fs.unlinkSync(record(b));
  // The first reservation of a batch does not vouch for one that is already saved.
  assert.throws(() => lead.batch([lead.reservation("disjoint")], { routing }), replaced);
  lead.batch([["observe", unused], lead.reservation("disjoint")], { routing });
  lead.launch("disjoint", { routing });
  const { checkout } = current(lead.find("disjoint"));
  assert.equal(checkout.ino, String(fs.statSync(b.common, { bigint: true }).ino));
  assert.equal(current(lead.find("sibling")).state, "cancelled");
});

const wake = (child, extra) => ({
  source: "wake",
  native: {
    taskId: "task-" + child,
    status: "running",
    childThreadId: child,
    childRunId: "run",
    workState: "working",
    hasPendingChildRuns: false,
    hasPendingQuestion: false,
    ...extra,
  },
});

test("a live state that recovery derived from a wake does not contradict the history", (t) => {
  const { a, lead, routing } = fixture(t);
  lead.reserve("own");
  lead.launch("own");
  lead.observe("own", "child-own");
  const id = "own";
  const attempt = current(lead.find(id)).key;
  const reconcile = (extra) => lead.send("reconcile", { id, attempt, ...wake("child-own", extra) });
  const file = boardFile(a);
  const live = (state) =>
    edit(file, (s) => {
      const task = s.tasks.find((row) => row.id === id);
      task.state = current(task).state = state;
    });
  const ready = () => lead.ready(routing).ready;
  const refused = (fn) => assert.throws(fn, /does not match the history of its own board/);
  // Recovery can count pending child runs or a delayed signal as waiting or unconfirmed.
  for (const state of ["waiting", "unknown", "running"]) {
    reconcile({ hasPendingChildRuns: true });
    live(state);
    assert.deepEqual(ready(), ["sibling"]);
  }
  reconcile();
  // Everything that decides ownership is still compared.
  const saved = fs.readFileSync(file);
  for (const change of [
    (x) => (x.state = "stopping"),
    (x) => (x.state = "reserved"),
    (x) => (x.state = "cancelled"),
    (x) => delete x.launch,
    (x) => (x.runId = "other"),
    (x) => (x.outcome = { status: "cancelled" }),
  ]) {
    edit(file, (s) => change(current(s.tasks.find((row) => row.id === id))));
    assert.throws(
      () => reconcile(),
      /history of its own board|Verify original|Need live|mismatch|already terminal/,
    );
    assert.deepEqual(ready(), [], String(change));
    fs.writeFileSync(file, saved);
  }
  // An observation states exactly what the lead saw.
  lead.send("observe", { id, attempt, state: "running" });
  live("waiting");
  refused(() => reconcile());
  assert.deepEqual(ready(), []);
  live("running");
  lead.settle(id, "child-own");
  assert.equal(current(lead.find(id)).state, "cancelled");
});

test("boards from before launch claims keep the results that they recorded", () => {
  const at = "2026-12-01T00:00:00.000Z";
  const base = "a".repeat(40);
  const bind = { environment, project, lead: "old" };
  // Those versions settled a task with observe and could repeat a task ID for a follow-up.
  const board = (events, a) => {
    const history = events.map((e, rev) => ({ ...bind, rev, key: "k" + rev, session: at, ...e }))
      .map((e) => ({ key: e.key, at, payload: JSON.stringify(e) }));
    const tasks = [{ id: "t", state: a.state, deps: [], pins: {}, attempts: [{ key: "k2", ...a }] }];
    return { version: 2, ...bind, phase: "open", revision: history.length, tasks, history };
  };
  const plan = [{ op: "init" }, { op: "plan", tasks: [{ id: "t" }] }, { op: "reserve", id: "t", base }];
  const see = (state, extra) => ({ op: "observe", id: "t", attempt: "k2", state, ...extra });
  const ids = { taskId: "old", runId: "one", childThreadId: "child" };
  const next = { taskId: "old", runId: "two" };
  const running = [...plan, see("running", ids)];
  const followed = [...running, see("running", { followup: next })];
  const end = (extra) => ({
    op: "reconcile",
    id: "t",
    attempt: "k2",
    ...wake("child", { taskId: "old", childRunId: "one", workState: "result_available", ...extra }),
  });
  const ended = [
    ...followed,
    end({ status: "completed", latestTerminalRunId: "two", latestTerminalStatus: "completed" }),
    end({ status: "interrupted", latestTerminalRunId: "one", latestTerminalStatus: "interrupted" }),
  ];
  const outcome = (status) => ({ outcome: { status } });
  // The launch and its result name the same request, whichever version derived its ID.
  const request = { clientRequestId: "request" };
  const launch = { op: "launch", id: "t", attempt: "k2", ...request };
  for (const [name, events, saved] of [
    ["reserved", plan, { state: "reserved" }],
    ["running", running, { state: "running", ...ids }],
    [
      "launched",
      [...plan, launch, see("running", { ...ids, ...request })],
      { state: "running", launch: "k3", ...ids, ...request },
    ],
    [
      "completed",
      [...running, see("completed", { commit: base, result: "done" })],
      { state: "completed", ...ids },
    ],
    ["failed", [...plan, see("failed")], { state: "failed" }],
    [
      "cancelled",
      [...running, see("unknown"), see("cancelled", { reason: "gone" })],
      { state: "cancelled", ...ids },
    ],
    ["follow-up", followed, { state: "running", ...ids, followups: [next] }],
    [
      "both runs",
      ended,
      {
        state: "completed",
        ...ids,
        ...outcome("interrupted"),
        followups: [{ ...next, ...outcome("completed") }],
      },
    ],
  ]) {
    const s = board(events, saved);
    assert.equal(accounted(s), true, name);
    const open = ["reserved", "running"].includes(saved.state);
    assert.equal(accounted({ ...s, tasks: [] }), !open, name + " without its task");
    s.history.push({ key: "end", at, payload: JSON.stringify({ op: "close", reason: "done" }) });
    s.revision++;
    s.phase = "closed";
    assert.equal(closed(s), !open, name + " closed");
  }
});

// Rename a repository as an operator would, and repair its worktrees.
function move(repo, root, ...folders) {
  fs.renameSync(repo.root, root);
  repo.root = root;
  repo.common = join(root, ".git");
  if (folders.length) git(root, "worktree", "repair", ...folders);
}

// The board names the primary at /core. Two leads keep working after it moved.
function movedPrimary(t) {
  const f = fixture(t, {}, (a) => [work("other", a, { writePaths: ["other"] })]);
  const { a, dir, lead, routing } = f;
  const checkout = join(dir, "child-own");
  lead.reserve("own");
  lead.launch("own");
  lead.observe("own", "child-own");
  git(a.root, "worktree", "add", "-q", "--detach", checkout, a.base);
  lead.reserve("sibling", { routing });
  lead.launch("sibling", { routing });
  lead.observe("sibling", "child-ui");
  const relocate = (name) => {
    move(a, join(dir, name), routing.observed.folders[0], checkout);
    routing.folders[0] = a.root;
  };
  const amend = (...tasks) => {
    lead.send("propose", { tasks: [...lead.read().proposal.tasks, ...tasks] });
    const proposal = lead.read().proposal.key;
    lead.send("approve", { proposal, reason: "owner" });
    return (id) => {
      const [op, fields] = lead.reservation(id);
      return lead.send(op, { ...fields, proposal });
    };
  };
  return { ...f, checkout, relocate, amend };
}
const overlapping = /Overlapping write paths/;
const inode = (repo) => fs.statSync(repo.common).ino;

for (const binding of [undefined, { environment, project: "reopened" }])
  test("a moved primary keeps its writer, with " + (binding ? "another project" : "a peer"), (t) => {
    const { a, b, checkout, lead, relocate } = movedPrimary(t);
    const before = inode(a);
    relocate("core-moved");
    assert.equal(inode(a), before);
    const peer = team(
      a,
      "peer",
      [work("same", a), work("free", a, { writePaths: ["free"] }), work("all", a, { writePaths: ["."] })],
      binding,
    );
    const refused = () => {
      for (const id of ["same", "all"]) {
        assert.match(peer.reason(id), overlapping);
        assert.throws(() => peer.reserve(id), overlapping);
      }
    };
    assert.deepEqual(peer.ready().ready, ["free"]);
    refused();
    // Unrelated work continues, and does not drop the board of the first writer.
    peer.reserve("free");
    assert.deepEqual(recorded(a).map((row) => row.session).sort(), [
      lead.read().history[0].at,
      peer.read().history[0].at,
    ].sort());
    peer.launch("free");
    peer.observe("free", "child-free");
    assert.equal(recorded(a).length, 2);
    refused();

    // The running child can still be checked and observed.
    const { key: attempt } = current(lead.find("own"));
    const request = { id: "own", attempt, threadId: "child-own", checkout };
    assert.equal(verifyWorkerCheckout(a, lead.read(), request).repository, a.root);
    assert.deepEqual(lead.send("observe", { id: "own", attempt, state: "running" }), []);
    assert.deepEqual(recorded(b).map((row) => row.session), [lead.read().history[0].at]);

    lead.settle("own", "child-own");
    assert.match(peer.reason("all"), overlapping, "its own running task is still there");
    peer.reserve("same");
    peer.launch("same");
    assert.equal(current(peer.find("same")).state, "unknown");
  });

test("a lead cannot claim a file twice by naming the new location of its primary", (t) => {
  const { a, lead, relocate, amend } = movedPrimary(t);
  relocate("core-moved");
  const reserveNow = amend(work("again", a), work("free", a, { writePaths: ["free"] }));
  assert.match(lead.reason("again"), overlapping);
  assert.throws(() => reserveNow("again"), overlapping);
  assert.match(lead.reason("other"), /not found/, "the old path is no longer a checkout");
  reserveNow("free");

  // Later moves, also back to the first path, keep the claims of both locations.
  for (const name of ["core-last", "core"]) {
    relocate(name);
    const [own, free] = ["own-" + name, "free-" + name];
    amend(work(own, a), work(free, a, { writePaths: ["free/inner"] }));
    assert.match(lead.reason(own), overlapping);
    assert.match(lead.reason(free), overlapping);
  }
  assert.ok(lead.ready().ready.includes("other"));
  lead.settle("own", "child-own");
  assert.ok(lead.ready().ready.includes("own-core"));
});

test("without a move the same file waits for settlement and other files do not", (t) => {
  const { a, lead, amend } = movedPrimary(t);
  const reserveNow = amend(work("again", a), work("free", a, { writePaths: ["free"] }));
  assert.throws(() => reserveNow("again"), overlapping);
  reserveNow("free");
  assert.equal(current(lead.find("own")).claim.movedTo, undefined);
  assert.equal(current(lead.find("own")).claim.primary, undefined, "saved as before");
  lead.settle("own", "child-own");
  reserveNow("again");
});

test("a reservation from before a move cannot be launched, and is released as unused", (t) => {
  const { a, lead, relocate, amend } = movedPrimary(t);
  lead.reserve("other");
  relocate("core-moved");
  const before = lead.read();
  assert.throws(() => lead.launch("other"), /Reconcile before dispatch/);
  assert.deepEqual(lead.read(), before);
  const reserveNow = amend(work("next", a, { writePaths: ["other"] }));
  assert.throws(() => reserveNow("next"), overlapping);
  const { key: attempt } = current(lead.find("other"));
  lead.send("observe", { id: "other", attempt, state: "cancelled", reason: "not launched" });
  reserveNow("next");
});

test("an unrelated checkout at the old path does not release the moved primary", (t) => {
  const { a, dir, lead, relocate } = movedPrimary(t);
  relocate("core-moved");
  const other = repo(dir, "core");
  const peer = team(a, "peer", [work("same", a), work("free", a, { writePaths: ["free"] })]);
  assert.throws(() => peer.reserve("same"), overlapping);
  peer.reserve("free");
  // The replacement belongs to its own lead, who holds no claim in the moved checkout.
  team(other, "stranger", [work("local", other)]).reserve("local");
  assert.throws(() => peer.reserve("same"), overlapping);
  lead.settle("own", "child-own");
  peer.reserve("same");
});

test("boards from before moves were tracked keep both possible locations", (t) => {
  const { a, lead, relocate } = movedPrimary(t);
  relocate("core-moved");
  const peer = team(a, "peer", [work("same", a), work("free", a, { writePaths: ["free"] })]);
  const file = boardFile(a);
  const saved = fs.readFileSync(file);
  const attempt = (s, id) => s.tasks.find((item) => item.id === id).attempts.at(-1);
  for (const change of [
    (s) => delete attempt(s, "own").claim,
    // Nothing shows that this one was reserved for another repository.
    (s) => {
      s.tasks = s.tasks.filter((item) => item.id !== "own");
      delete attempt(s, "sibling").checkout;
      delete attempt(s, "sibling").claim;
    },
  ]) {
    edit(file, change);
    const board = JSON.parse(fs.readFileSync(file));
    const { blocked } = readiness(peer.read(), [board, peer.read()], { catalog, capacity: clearCapacity(catalog) }, undefined, a);
    assert.deepEqual(blocked, [{ id: "same", reason: "Overlapping write paths" }]);
    fs.writeFileSync(file, saved);
  }
  lead.settle("own", "child-own");
  // The other repository is known here, so the same file name in it is separate.
  assert.deepEqual(peer.ready().ready, ["same", "free"]);
});

test("an older board of a moved primary never releases its writer to a peer", (t) => {
  const { a, dir, lead, routing } = fixture(t);
  lead.reserve("sibling", { routing });
  const file = ".teamlead/v2/board.json";
  const older = fs.readFileSync(join(a.root, file));
  lead.reserve("own");
  lead.launch("own");
  lead.observe("own", "child-own");
  move(a, join(dir, "core-moved"), routing.observed.folders[0]);
  const peer = team(a, "peer", [work("same", a), work("free", a, { writePaths: ["free"] })]);
  // The registration that this writes has to keep the first lead's board.
  peer.reserve("free");
  const latest = fs.readFileSync(join(a.root, file));
  fs.writeFileSync(join(a.root, file), older);
  const before = traces(a);
  assert.match(peer.reason("same"), lostBoards);
  assert.throws(() => peer.reserve("same"), lostBoards);
  assert.deepEqual(traces(a), before);
  fs.writeFileSync(join(a.root, file), latest);
  assert.throws(() => peer.reserve("same"), overlapping);
  lead.settle("own", "child-own");
  peer.reserve("same");
});

test("an interrupted save after a move keeps the claims and registrations of both leads", (t) => {
  const { a, lead, relocate } = movedPrimary(t);
  relocate("core-moved");
  const peer = team(a, "peer", [work("same", a), work("free", a, { writePaths: ["free"] })]);
  const saved = fs.readFileSync(record(a), "utf8");
  const rename = fs.renameSync;
  const interrupt = (after) => {
    const mock = t.mock.method(fs, "renameSync", (from, to) => {
      if (path.basename(to) !== "board.json") return rename(from, to);
      if (after) rename(from, to);
      throw Error("disk failure");
    });
    assert.throws(() => peer.reserve("free"), /disk failure/);
    mock.mock.restore();
    assert.equal(recorded(a).length, 2);
    assert.throws(() => peer.reserve("same"), overlapping);
    assert.equal(current(lead.find("own")).state, "running");
  };
  // The reservation may be missing from the board, so other files wait as well.
  interrupt(false);
  assert.match(peer.reason("free"), lostBoards);
  fs.writeFileSync(record(a), saved); // Stands in for the verified recovery.
  interrupt(true);
  assert.equal(current(peer.find("free")).state, "reserved");
  peer.launch("free");
  lead.settle("own", "child-own");
  peer.reserve("same");
});

// Commit a link in one repository to a file in the other.
function commitLink(from, to, worktree) {
  fs.symlinkSync(join(to.root, "file"), join(from.root, "shared"));
  git(from.root, "add", "shared");
  git(from.root, "commit", "-qm", "link");
  from.base = git(from.root, "rev-parse", "HEAD");
  if (worktree) git(worktree, "checkout", "-q", "--detach", from.base);
}
const plain = (...tasks) => tasks.map((item) => JSON.parse(JSON.stringify(item)));

for (const moved of [false, true]) {
  const suffix = moved ? " that moved" : " that did not move";
  test("a sibling link cannot reach the writer of a primary" + suffix, (t) => {
    const { a, b, dir, lead, routing } = fixture(t);
    lead.reserve("own");
    lead.launch("own");
    lead.observe("own", "child-own");
    if (moved) move(a, join(dir, "core-moved"), routing.observed.folders[0]);
    routing.folders[0] = a.root;
    commitLink(b, a, routing.observed.folders[1]);
    const peer = team(a, "peer", plain(
      work("probe", a, { role: "review", writePaths: undefined }),
      work("linked", b, { writePaths: ["."] }),
      work("free", b),
    ));
    peer.reserve("probe");
    peer.launch("probe");
    peer.observe("probe", "child-3");
    routing.observed.threadId = "child-3";
    assert.deepEqual(peer.ready(routing).ready, ["free"]);
    assert.throws(() => peer.reserve("linked", { routing }), overlapping);
    lead.settle("own", "child-own");
    peer.reserve("linked", { routing });
    peer.launch("linked", { routing });
    // The other order: the sibling now holds the file of the primary.
    const last = team(a, "last", [work("same", a), work("apart", a, { writePaths: ["apart"] })]);
    assert.throws(() => last.reserve("same"), overlapping);
    last.reserve("apart");
  });

  test("a primary link cannot reach the writer of a sibling" + suffix, (t) => {
    const { a, b, dir, lead, routing } = fixture(t);
    lead.reserve("sibling", { routing });
    lead.launch("sibling", { routing });
    lead.observe("sibling", "child-ui");
    if (moved) move(b, join(dir, "ui-moved"), routing.observed.folders[1]);
    commitLink(a, b);
    const peer = team(a, "peer", [work("linked", a, { writePaths: ["."] }), work("free", a)]);
    assert.deepEqual(peer.ready().ready, ["free"]);
    assert.throws(() => peer.reserve("linked"), overlapping);
    lead.settle("sibling", "child-ui");
    peer.reserve("linked");
  });
}

test("a sibling that links to the primary keeps that file after the primary moves", (t) => {
  const { a, dir, lead, routing } = fixture(t, {}, (a, b) => {
    commitLink(b, a);
    return [work("linked", b, { writePaths: ["."] }), work("apart", b, { writePaths: ["apart"] })];
  });
  lead.reserve("linked", { routing });
  lead.launch("linked", { routing });
  lead.observe("linked", "child-ui");
  assert.equal(current(lead.find("linked")).claim.primary, a.root.toLowerCase());
  move(a, join(dir, "core-moved"), routing.observed.folders[0]);
  // The link leads to a file again, in a checkout that is not the primary.
  repo(dir, "core");
  const peer = team(a, "peer", [work("same", a), work("free", a, { writePaths: ["free"] })]);
  assert.throws(() => peer.reserve("same"), overlapping);
  peer.reserve("free");
  lead.settle("linked", "child-ui");
  peer.reserve("same");
});

test("a sibling reservation can be launched after the primary moves", (t) => {
  const { a, b, dir, lead, routing } = fixture(t);
  lead.reserve("sibling", { routing });
  move(a, join(dir, "core-moved"), routing.observed.folders[0]);
  routing.folders[0] = a.root;
  lead.launch("sibling", { routing });
  lead.observe("sibling", "child-ui");
  const saved = JSON.parse(fs.readFileSync(record(b)));
  assert.deepEqual([saved.owner.root, saved.boards.length], [a.root, 1]);
});
