import assert from "node:assert/strict";
import { clearCapacity } from "./simulated-capacity.mjs";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import test from "node:test";
import { overlaps, writeClaim } from "./teamlead-v2/claims.mjs";
import { locked } from "./teamlead-v2/files.mjs";
import { apply, current, start } from "./teamlead-v2/policy.mjs";
import {
  repositoryGuard,
  saveReservations,
  verifyWorkerCheckout,
} from "./teamlead-v2/repositories.mjs";
import { assertDispatch, readiness, reserve } from "./teamlead-v2/scheduling.mjs";
import { projectBoards, selectBoard, writer } from "./teamlead-v2/sessions.mjs";

// Names that write claims fold together, for repositories that Git and the filesystem keep
// apart. Boards, locks and checkouts are real. Only the T3 replies are fixtures: the linked
// worktrees stand in for the folders that T3 generates for a child.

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
const twin = "bu\u0131ld"; // A dotless i. Its upper case is that of "build".
const overlapping = /Overlapping write paths/;

function temp(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "routing-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.email=test@example.invalid", "-c", "user.name=Test", ...args], {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
  }).trim();

function commit(root) {
  git(root, "add", "-A");
  git(root, "commit", "-qm", "change");
  return git(root, "rev-parse", "HEAD");
}

function repo(root) {
  fs.mkdirSync(root, { recursive: true });
  git(root, "init", "-q", "-b", "main", "--template=");
  fs.writeFileSync(join(root, "file"), root);
  fs.writeFileSync(join(root, "other"), "other");
  return { root, common: join(root, ".git"), base: commit(root) };
}

function worktree({ root }, folder) {
  fs.mkdirSync(path.dirname(folder), { recursive: true });
  git(root, "worktree", "add", "-q", "--detach", folder);
  return folder;
}

const work = (id, { root, base }, extra) =>
  JSON.parse(
    JSON.stringify({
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
    }),
  );

const registration = ({ common }) => join(common, "teamlead-v2-primary.json");

function team(p, lead, tasks) {
  const owner = { environment, project, lead };
  const read = () => selectBoard(p.root, lead);
  const find = (id) => read().tasks.find((item) => item.id === id);
  const attempt = (id) => current(find(id));
  const send = (op, fields = {}, routing) =>
    locked(p, () => {
      const store = writer(p.root, owner, { includePeers: true });
      const s = store.state ?? start({ ...owner, goal: "fixture" });
      const e = {
        ...owner,
        op,
        rev: s.revision,
        key: "k" + s.revision,
        ...(s.history[0] && { session: s.history[0].at }),
        ...fields,
      };
      const resources = { catalog, capacity: clearCapacity(catalog), verifyBase: repositoryGuard(p, s, { routing }) };
      const routes = new Map();
      if (op === "reserve") {
        if (reserve(s, e, store.peers, resources, p)) routes.set(e.key, routing);
      } else {
        if (op === "launch") assertDispatch(s, e, resources, p);
        apply(s, e, resources);
      }
      return saveReservations(p, store, s, "fixture", routes);
    });
  send("init");
  send("propose", { tasks });
  send("approve", { proposal: "k1", reason: "owner" });
  return {
    read,
    find,
    attempt,
    reserve(id, routing) {
      const { base, host } = find(id).assignment;
      const last = attempt(id);
      const strategy = "edit " + find(id).attempts.length;
      const e = { id, proposal: "k1", base, host, target, strategy, why: "fit" };
      return send("reserve", { ...e, ...(last && { attempt: last.key }) }, routing);
    },
    launch: (id, routing) =>
      send("launch", { id, attempt: attempt(id).key, proposal: "k1" }, routing),
    observe: (id, threadId) =>
      send("observe", {
        id,
        attempt: attempt(id).key,
        clientRequestId: attempt(id).clientRequestId,
        state: "running",
        taskId: "task-" + threadId,
        childThreadId: threadId,
      }),
    cancel: (id) =>
      send("observe", {
        id,
        attempt: attempt(id).key,
        state: "cancelled",
        reason: "Never launched",
      }),
    reason(id, routing) {
      const guard = repositoryGuard(p, read(), { routing });
      const { blocked } = readiness(read(), projectBoards(p.root), { catalog, capacity: clearCapacity(catalog) }, guard, p);
      return blocked.find((row) => row.id === id)?.reason;
    },
    checkout: (id, threadId, checkout) =>
      verifyWorkerCheckout(p, read(), { id, attempt: attempt(id).key, threadId, checkout }),
  };
}

// The primary is a and the sibling is b, with one observed read-only child for the route.
function fixture(t, [x, y], { prepare = () => {}, more = () => [], sibling, own } = {}) {
  const dir = temp(t);
  const a = repo(join(dir, x));
  const b = repo(join(dir, y));
  assert.notEqual(fs.statSync(a.common).ino, fs.statSync(b.common).ino);
  prepare(a, b, dir);
  const lead = team(a, "lead", [
    work("probe", a, { role: "review", writePaths: undefined }),
    work("own", a, own),
    work("sibling", b, sibling),
    ...more(a, b, dir),
  ]);
  lead.reserve("probe");
  lead.launch("probe");
  lead.observe("probe", "child-1");
  const folders = [worktree(a, join(dir, "wt", x)), worktree(b, join(dir, "wt", y))];
  const observed = { threadId: "child-1", folders };
  const routing = { environment, project, folders: [a.root, b.root], observed };
  return { dir, a, b, lead, routing };
}

const layouts = [
  ["core", "ui"], // Control: these names already worked.
  ["x/app", "y/app"],
  ["build", twin],
  [twin, "build"],
  ["build/app", twin + "/app"],
];

for (const names of layouts)
  test("distinct repositories stay distinct from reservation to checkout, " + names, (t) => {
    const { dir, a, b, lead, routing } = fixture(t, names);
    lead.reserve("sibling", routing);
    const { claim, checkout } = lead.attempt("sibling");
    assert.equal(claim.repository, b.root);
    assert.ok(claim.primary);
    assert.equal(checkout.ino, String(fs.statSync(b.common).ino));
    const saved = JSON.parse(fs.readFileSync(registration(b), "utf8"));
    assert.deepEqual([saved.owner.root, saved.repository], [a.root, b.root]);

    // A board in the sibling itself cannot take the reserved file, or launch anything else.
    const rival = team(b, "rival", [work("same", b), work("free", b, { writePaths: ["other"] })]);
    for (const id of ["same", "free"]) {
      assert.match(rival.reason(id), /has unresolved work in/);
      assert.throws(() => rival.reserve(id), /has unresolved work in/);
    }
    lead.launch("sibling", routing);
    lead.observe("sibling", "child-2");

    // The same relative path in the primary is another file.
    assert.equal(lead.reason("own", routing), undefined);
    lead.reserve("own");
    lead.launch("own");
    lead.observe("own", "child-3");

    // Generated folders can share a name too. Only the Git registration tells them apart.
    const own = worktree(a, join(dir, "generated/1/build"));
    const other = worktree(b, join(dir, "generated/2/build"));
    assert.equal(lead.checkout("own", "child-3", own).repository, a.root);
    assert.equal(lead.checkout("sibling", "child-2", other).repository, b.root);
    assert.throws(() => lead.checkout("own", "child-3", other), /not in a separate worktree/);
    assert.throws(() => lead.checkout("sibling", "child-2", own), /not in a separate worktree/);
  });

test("a folder generated under a folded name is matched to its own repository", (t) => {
  const { dir, a, b, lead, routing } = fixture(t, ["build", twin]);
  lead.reserve("sibling", routing);
  lead.launch("sibling", routing);
  lead.observe("sibling", "child-2");
  // The names are crossed: each folder is called like the other repository.
  const crossed = worktree(b, join(dir, "generated/build"));
  const foreign = worktree(a, join(dir, "generated", twin));
  assert.equal(lead.checkout("sibling", "child-2", crossed).repository, b.root);
  assert.throws(() => lead.checkout("sibling", "child-2", foreign), /not in a separate worktree/);
});

test("evidence for a folded name does not route its twin", (t) => {
  const { dir, a, b, lead, routing } = fixture(t, ["build", twin], {
    prepare: (a) => fs.mkdirSync(join(path.dirname(a.root), "plain")),
  });
  const revision = lead.read().revision;
  const [primary] = routing.observed.folders;
  const observed = (folders) => ({ ...routing, observed: { threadId: "child-1", folders } });
  for (const [evidence, reason] of [
    [undefined, /No T3 routing evidence/],
    [{ ...routing, folders: [a.root] }, /do not include the exact repository root/],
    [observed([primary]), /did not report a separate worktree/],
    [observed([primary, worktree(a, join(dir, "wt2", twin))]), /did not report a separate/],
    [observed([primary, join(dir, "plain")]), /did not report a separate worktree/],
  ]) {
    assert.match(lead.reason("sibling", evidence), reason);
    assert.throws(() => lead.reserve("sibling", evidence), reason);
  }
  assert.equal(lead.read().revision, revision);
  assert.equal(fs.existsSync(registration(b)), false);
  assert.equal(lead.reason("sibling", routing), undefined);
});

test("branch or commit drift in a folded twin stops the launch until it is repaired", (t) => {
  const { b, lead, routing } = fixture(t, ["build", twin]);
  lead.reserve("sibling", routing);
  git(b.root, "switch", "-qc", "drift");
  assert.throws(() => lead.launch("sibling", routing), /Pinned checkout changed/);
  git(b.root, "switch", "-q", "main");
  git(b.root, "commit", "-q", "--allow-empty", "-m", "later");
  assert.throws(() => lead.launch("sibling", routing), /Pinned checkout changed/);
  git(b.root, "reset", "-q", "--hard", b.base);
  lead.launch("sibling", routing);
});

test("a busy writer in a folded twin prevents the save, and a retry succeeds", (t) => {
  const { b, lead, routing } = fixture(t, ["build", twin]);
  const revision = lead.read().revision;
  locked(b, () => assert.throws(() => lead.reserve("sibling", routing), /Writer busy/));
  assert.equal(lead.read().revision, revision);
  assert.equal(fs.existsSync(registration(b)), false);
  lead.reserve("sibling", routing);
  lead.cancel("sibling");
  lead.reserve("sibling", routing);
  lead.launch("sibling", routing);
});

test("an interrupted save keeps both folded repositories closed to other writers", (t) => {
  const { a, b, lead, routing } = fixture(t, ["build", twin]);
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (path.basename(to) === "board.json") throw Error("interrupted");
    return rename(from, to);
  };
  try {
    assert.throws(() => lead.reserve("sibling", routing), /interrupted/);
  } finally {
    fs.renameSync = rename;
  }
  assert.equal(lead.attempt("sibling"), undefined);
  assert.ok(fs.existsSync(registration(b)));
  const rival = team(b, "rival", [work("same", b)]);
  assert.throws(() => rival.reserve("same"), /Cannot read the boards in/);
  const peer = team(a, "peer", [work("peer", a)]);
  assert.throws(() => peer.reserve("peer"), /Cannot read the boards in/);
});

test("two writers of one file in a folded twin still wait for each other", (t) => {
  const more = (a, b) => [work("again", b), work("rest", b, { writePaths: ["other"] })];
  const { lead, routing } = fixture(t, ["build", twin], { more });
  lead.reserve("sibling", routing);
  assert.match(lead.reason("again", routing), overlapping);
  assert.equal(lead.reason("rest", routing), undefined);
});

// Files that really are shared stay exclusive, although the repositories are separate.
const shared = {
  "a hard link": (a, b) => {
    fs.rmSync(join(b.root, "file"));
    fs.linkSync(join(a.root, "file"), join(b.root, "file"));
    b.base = commit(b.root);
  },
  "an absolute link to the primary": (a, b) => {
    fs.symlinkSync(join(a.root, "file"), join(b.root, "link"));
    b.base = commit(b.root);
  },
  "an absolute link to the sibling": (a, b) => {
    fs.symlinkSync(join(b.root, "file"), join(a.root, "link"));
    a.base = commit(a.root);
  },
  "a relative link that a worker follows elsewhere": (a, b) => {
    fs.symlinkSync("../build/file", join(b.root, "link"));
    b.base = commit(b.root);
  },
};
for (const [name, prepare] of Object.entries(shared))
  for (const first of ["sibling", "own"])
    test("folded twins that share a file through " + name + " exclude each other, " + first, (t) => {
      const writes = { writePaths: ["."] };
      const options = { prepare, sibling: writes, own: writes };
      const { lead, routing } = fixture(t, ["build", twin], options);
      const second = first === "own" ? "sibling" : "own";
      lead.reserve(first, routing);
      assert.match(lead.reason(second, routing), overlapping);
      assert.throws(() => lead.reserve(second, routing), overlapping);
    });

test("a repository inside a folded twin is not separate from the one around it", (t) => {
  const dir = temp(t);
  const outer = repo(join(dir, "build"));
  const inner = repo(join(outer.root, "nested"));
  const board = { environment, tasks: [] };
  const claim = (id, at, writePaths) =>
    writeClaim(board, { ...work(id, at, { writePaths }), host: environment }, outer);
  const nested = claim("inner", inner, ["file"]);
  assert.equal(overlaps(claim("all", outer, ["nested"]), nested), true);
  assert.equal(overlaps(claim("one", outer, ["file"]), nested), false);
  const apart = repo(join(dir, twin, "nested"));
  assert.equal(overlaps(claim("all", outer, ["nested"]), claim("apart", apart, ["file"])), false);
});

test("a claim without its exact folder is compared by folded name", (t) => {
  const { a, b } = fixture(t, ["build", twin]);
  const board = { environment, tasks: [] };
  const claim = (at) => writeClaim(board, { ...work("w", at), host: environment }, a);
  const [own, other] = [claim(a), claim(b)];
  assert.equal(overlaps(own, other), false);
  for (const damaged of [
    { ...own, repository: undefined },
    { ...own, repository: join(path.dirname(a.root), "missing") },
    { ...own, repository: path.dirname(a.root) },
  ])
    for (const pair of [[damaged, other], [other, damaged]])
      assert.equal(overlaps(...pair), true);
});

test("links that cannot be read are never compared by folded name alone", (t) => {
  const { a, b } = fixture(t, ["build", twin], {
    prepare: (a, b) => {
      // Two links with one folded name leave it open which of them a worker follows.
      for (const name of ["li", "l\u0131"]) fs.symlinkSync("file", join(b.root, name));
      b.base = commit(b.root);
    },
  });
  const board = { environment, tasks: [] };
  const claim = (at, name) =>
    writeClaim(board, { ...work("w", at, { writePaths: [name] }), host: environment }, a);
  const unknown = claim(b, "other");
  assert.ok(unknown.files.some((file) => file.external));
  const own = claim(a, "file");
  assert.equal(overlaps(own, unknown), true);
  // Only the claim on the sibling says that the primary is elsewhere.
  assert.equal(overlaps({ ...own, repository: undefined }, unknown), true);
  assert.equal(overlaps(claim(b, "file"), unknown), false);
});

test("a reservation from before exact folders were saved can still be launched", (t) => {
  const { a, lead } = fixture(t, ["core", "ui"]);
  lead.reserve("own");
  const file = join(a.root, ".teamlead/v2/board.json");
  const board = JSON.parse(fs.readFileSync(file, "utf8"));
  const saved = current(board.tasks.find((item) => item.id === "own"));
  assert.equal(saved.claim.repository, a.root);
  assert.equal(saved.claim.primary, undefined);
  delete saved.claim.repository;
  fs.writeFileSync(file, JSON.stringify(board, null, 2) + "\n");
  lead.launch("own");
  assert.equal(lead.attempt("own").state, "unknown");
});

for (const legacy of [false, true])
  test("a primary moved to a folded name keeps its writer, legacy claim " + legacy, (t) => {
    const dir = temp(t);
    const from = repo(join(dir, "build"));
    fs.symlinkSync("other", join(from.root, "alias"));
    from.base = commit(from.root);
    const paths = { writePaths: ["alias"] };
    const lead = team(from, "lead", [work("own", from, paths)]);
    lead.reserve("own");
    lead.launch("own");
    lead.observe("own", "child-1");
    const root = join(dir, twin);
    fs.renameSync(from.root, root);
    const to = { root, common: join(root, ".git"), base: from.base };
    if (legacy) {
      const file = join(root, ".teamlead/v2/board.json");
      const board = JSON.parse(fs.readFileSync(file, "utf8"));
      delete current(board.tasks[0]).claim;
      fs.writeFileSync(file, JSON.stringify(board, null, 2) + "\n");
    }
    // Another repository takes the old path. It does not have the link.
    repo(from.root);
    const peer = team(to, "peer", [
      work("target", to, { writePaths: ["other"] }),
      work("free", to),
    ]);
    assert.match(peer.reason("target"), overlapping);
    assert.throws(() => peer.reserve("target"), overlapping);
    assert.equal(peer.reason("free"), undefined);
  });

test("a folded twin that was replaced does not release or accept the original's work", (t) => {
  const { dir, b, lead, routing } = fixture(t, ["build", twin]);
  lead.reserve("sibling", routing);
  fs.renameSync(b.root, join(dir, "away"));
  fs.cpSync(join(dir, "away"), b.root, { recursive: true });
  assert.throws(() => lead.launch("sibling", routing), /not registered for the checkout/);
  // The worker's repository is somewhere else now, so names prove nothing about it.
  assert.match(lead.reason("own", routing), overlapping);
  fs.rmSync(b.root, { recursive: true });
  fs.renameSync(join(dir, "away"), b.root);
  assert.equal(lead.reason("own", routing), undefined);
  lead.launch("sibling", routing);
});

test("an evaluation only reads, so it needs no writer pin and holds no repository", (t) => {
  const { a, b, lead, routing } = fixture(t, ["build", twin]);
  // The sibling's own board has a running reader, first as a writer for the control.
  const rival = team(b, "rival", [work("reader", b, { role: "review", writePaths: undefined })]);
  rival.reserve("reader");
  rival.launch("reader");
  rival.observe("reader", "child-9");
  const file = join(b.root, ".teamlead/v2/board.json");
  const board = fs.readFileSync(file, "utf8");
  const as = (role) => fs.writeFileSync(file, board.replace(/(role\W+)review/g, "$1" + role));
  as("implementation");
  assert.match(lead.reason("sibling", routing), /has unresolved work/);
  as("evaluation");
  assert.equal(lead.reason("sibling", routing), undefined);

  // The branch can advance between a result and its evaluation.
  fs.writeFileSync(join(a.root, "file"), "later");
  commit(a.root);
  const s = lead.read();
  const guard = repositoryGuard(a, s);
  const { assignment } = lead.find("own");
  assert.throws(() => guard(assignment), /Dispatch checkout changed/);
  for (const role of ["review", "evaluation"]) {
    const reader = { ...assignment, id: role, role, writePaths: undefined };
    assert.doesNotThrow(() => guard(reader));
    assert.throws(() => guard({ ...reader, host: "linked", repository: b.root }), /Linked host/);
  }
  assert.throws(() => guard({ ...assignment, role: "unknown" }), /Dispatch checkout changed/);
});

// macOS shows the same folders below its data volume, and realpath keeps that spelling.
const volume = "/System/Volumes/Data";
const doubled = (name) => {
  const file = volume + name;
  return fs.existsSync(file) && fs.realpathSync.native(file) === file;
};
test("a second real path of the primary is not another repository", (t) => {
  const { a, lead, routing } = fixture(t, ["core", "ui"]);
  if (!doubled(a.root)) return t.skip("This system has one real path for each folder");
  const other = { ...a, root: volume + a.root };
  const peer = team(a, "peer", [work("alias", other)]);
  const evidence = { ...routing, folders: [...routing.folders, other.root] };
  assert.throws(() => peer.reserve("alias", evidence), /Pin the root of a primary Git checkout/);
  lead.reserve("own");
  assert.match(peer.reason("alias", evidence), overlapping);
});
test("a second real path of a sibling cannot add another writer", (t) => {
  const more = (a, b) =>
    doubled(b.root) ? [work("alias", { ...b, root: volume + b.root })] : [];
  const { b, lead, routing } = fixture(t, ["core", "ui"], { more });
  if (!doubled(b.root)) return t.skip("This system has one real path for each folder");
  const evidence = { ...routing, folders: [...routing.folders, volume + b.root] };
  lead.reserve("sibling", evidence);
  assert.throws(() => lead.reserve("alias", evidence), overlapping);
  assert.equal(lead.attempt("alias"), undefined);
});

const whole = { writePaths: ["."] };
const link = (r, target, name = "asset") => {
  fs.symlinkSync(target, join(r.root, name));
  r.base = commit(r.root);
};
// Tests for a second spelling of a file only have one to use on macOS.
const spelled = (t, dir) =>
  doubled(dir) || t.skip("This system has one real path for each folder");
const external = (dir, name = "shared") => {
  const file = join(dir, name);
  fs.writeFileSync(file, "before");
  return file;
};

for (const first of ["own", "sibling"])
  for (const data of ["own", "sibling"])
    test("one external file with two real paths has one writer, " + first + " first, " + data + " below the data volume", (t) => {
      const spelling = (id, file) => (id === data ? volume + file : file);
      const { dir, lead, routing } = fixture(t, ["core", "ui"], {
        own: whole,
        sibling: whole,
        prepare: (a, b, dir) => {
          if (!doubled(dir)) return;
          const file = external(dir);
          link(a, spelling("own", file));
          link(b, spelling("sibling", file));
        },
      });
      if (!spelled(t, dir)) return;
      const second = first === "own" ? "sibling" : "own";
      lead.reserve(first, routing);
      const revision = lead.read().revision;
      assert.match(lead.reason(second, routing), overlapping);
      assert.throws(() => lead.reserve(second, routing), overlapping);
      assert.equal(lead.read().revision, revision);

      // A program can save the file by replacing it. The claims still launch and still meet.
      fs.writeFileSync(join(dir, "next"), "replaced");
      fs.renameSync(join(dir, "next"), join(dir, "shared"));
      lead.launch(first, routing);
      assert.match(lead.reason(second, routing), overlapping);
      fs.unlinkSync(join(dir, "shared"));
      assert.match(lead.reason(second, routing), overlapping, "the file is missing");
    });

test("external files that are distinct do not wait for each other in either spelling", (t) => {
  const { dir, lead, routing } = fixture(t, ["core", "ui"], {
    own: whole,
    sibling: whole,
    prepare: (a, b, dir) => {
      if (!doubled(dir)) return;
      link(a, external(dir, "one"));
      link(b, volume + external(dir, "two"));
    },
  });
  if (!spelled(t, dir)) return;
  lead.reserve("own");
  lead.reserve("sibling", routing);
  lead.launch("own");
  lead.launch("sibling", routing);
});

for (const [source, writer] of [
  ["own", "sibling"],
  ["sibling", "own"],
])
  test("a second real path into the repository of " + writer + " is one of its files", (t) => {
    const { dir, lead, routing } = fixture(t, ["core", "ui"], {
      [source]: whole,
      prepare: (a, b, dir) => {
        if (!doubled(dir)) return;
        const [from, to] = source === "own" ? [a, b] : [b, a];
        link(from, volume + join(to.root, "file"));
      },
      more: (a, b) => [work("free", writer === "own" ? a : b, { writePaths: ["other"] })],
    });
    if (!spelled(t, dir)) return;
    lead.reserve(source, routing);
    assert.match(lead.reason(writer, routing), overlapping);
    assert.equal(lead.reason("free", routing), undefined);
    lead.cancel(source);
    lead.reserve(writer, routing);
    assert.match(lead.reason(source, routing), overlapping);
  });

test("a claim keeps its saved form, and a missing file is found through either real path", (t) => {
  const dir = temp(t);
  if (!spelled(t, dir)) return;
  const [a, b] = ["core", "ui"].map((name) => repo(join(dir, name)));
  const claim = (r, writePaths = ["."]) =>
    writeClaim({ environment, tasks: [] }, { ...work("w", r, { writePaths }), host: environment }, a);
  // These links are not committed, so only the file system shows them.
  fs.symlinkSync(volume + join(b.root, "new"), join(a.root, "asset"));
  const held = claim(a);
  assert.deepEqual(JSON.parse(JSON.stringify(held)), held);
  for (const [name, expected] of [["new", true], ["new/below", true], ["other", false]]) {
    assert.equal(overlaps(held, claim(b, [name])), expected, name);
    assert.equal(overlaps(claim(b, [name]), held), expected, name);
  }
  fs.unlinkSync(join(a.root, "asset"));
  fs.symlinkSync(volume + join(dir, "new"), join(a.root, "asset"));
  fs.symlinkSync(join(dir, "new"), join(b.root, "asset"));
  assert.equal(overlaps(claim(a), claim(b)), true);
  fs.unlinkSync(join(b.root, "asset"));
  fs.symlinkSync(join(dir, "new-2"), join(b.root, "asset"));
  assert.equal(overlaps(claim(a), claim(b)), false);
});

// Two running writers whose checkouts are prepared by setup, before either edits a file.
function workers(t, writePaths, prepare = () => {}) {
  const paths = { writePaths };
  const f = fixture(t, ["core", "ui"], {
    own: paths,
    sibling: paths,
    prepare: (a, b, dir) => {
      for (const r of [a, b]) {
        fs.writeFileSync(join(r.root, ".gitignore"), "local.json\nstate/\n");
        for (const folder of ["config", "docs"]) {
          fs.mkdirSync(join(r.root, folder));
          fs.writeFileSync(join(r.root, folder, "file"), folder);
        }
        r.base = commit(r.root);
      }
      prepare(a, b, dir);
    },
  });
  const checkouts = {};
  for (const [id, r] of [["own", f.a], ["sibling", f.b]]) {
    f.lead.reserve(id, f.routing);
    f.lead.launch(id, f.routing);
    f.lead.observe(id, "child-" + id);
    checkouts[id] = worktree(r, join(f.dir, "generated", id));
  }
  const verify = (id) => f.lead.checkout(id, "child-" + id, checkouts[id]);
  return { ...f, checkouts, verify };
}

// Removes a link itself, also when it leads to a folder or to nothing.
const remove = (file) => {
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(file);
  else fs.rmSync(file, { recursive: true, force: true });
};
const swap = (file, create) => {
  remove(file);
  create(file);
};
// The declared paths, and what setup replaces below them. Names that end in a slash are folders.
const redirects = {
  "single files": [
    ["local.json", "state/data.json", "file", "config/file", "docs/new"],
    ["local.json", "state/data.json", "file", "config/file", "docs/new", "config/", "docs/"],
  ],
  folders: [
    ["config", "state"],
    ["config/local.json", "config/file", "config/new", "state/deep/data.json", "config/", "state/"],
  ],
  "the whole repository": [["."], ["local.json", "config/local.json", "file", "new", "config/"]],
};
for (const [name, [paths, replaced]] of Object.entries(redirects))
  for (const advanced of [false, true])
    test("a worker cannot start while setup redirects " + name + ", ahead of its base " + advanced, (t) => {
      const { dir, checkouts, verify } = workers(t, paths);
      const common = external(dir, "common.json");
      const folder = join(dir, "common");
      fs.mkdirSync(folder);
      fs.writeFileSync(join(folder, "file"), "common");
      const commit = (id) => advanced && git(checkouts[id], "commit", "-q", "--allow-empty", "-m", "later");
      for (const id of ["own", "sibling"]) {
        commit(id);
        assert.equal(verify(id).atBase, !advanced);
      }
      const refused = (id, item, create, staged) => {
        const file = join(checkouts[id], item);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        swap(file, create);
        if (staged) git(checkouts[id], "add", "--force", "--all", "--", item);
        assert.throws(() => verify(id), /The write path .* in the child checkout/, item + create);
        if (staged) git(checkouts[id], "reset", "-q");
      };
      for (const entry of replaced) {
        const item = entry.replace(/\/$/, "");
        const target = item === entry ? common : folder;
        refused("sibling", item, (at) => fs.symlinkSync(target, at));
        refused("sibling", item, (at) => fs.symlinkSync(path.relative(path.dirname(at), target), at), true);
        if (item === entry) {
          refused("sibling", item, (at) => fs.symlinkSync(join(dir, "absent"), at));
          refused("sibling", item, (at) => fs.linkSync(target, at));
        }
        // A file or folder of its own in the same place is what the claim allows.
        const file = join(checkouts.sibling, item);
        swap(file, (at) => {
          if (item !== entry) fs.mkdirSync(at);
          fs.writeFileSync(item === entry ? at : join(at, "file"), "own");
        });
        assert.equal(verify("sibling").atBase, !advanced, item);
      }
      refused("own", replaced[0], (at) => fs.symlinkSync(common, at));
      assert.equal(fs.readFileSync(common, "utf8"), "before");
    });

test("a declared path cannot be redirected to an undeclared one in the same checkout", (t) => {
  const { checkouts, verify } = workers(t, ["config", "file"]);
  const at = (name) => join(checkouts.sibling, name);
  for (const [name, create] of [
    ["config/file", (file) => fs.symlinkSync("../docs/file", file)],
    ["config", (file) => fs.symlinkSync("docs", file)],
    ["config/up", (file) => fs.symlinkSync("..", file)],
    ["file", (file) => fs.linkSync(at("docs/file"), file)],
  ]) {
    swap(at(name), create);
    assert.throws(() => verify("sibling"), /The write path .* in the child checkout/, name);
    remove(at(name));
    git(checkouts.sibling, "checkout", "-q", "--", ".");
    assert.equal(verify("sibling").atBase, true, name);
  }
  // Links and hard links between declared paths stay within the claim.
  fs.symlinkSync("../file", at("config/link"));
  fs.linkSync(at("file"), at("config/hard"));
  fs.symlinkSync("absent", at("config/dangling"));
  fs.symlinkSync("loop", at("config/loop"));
  assert.equal(verify("sibling").atBase, true);
});

test("a file that is known by two spellings does not hide a hard link to another file", (t) => {
  const { dir, checkouts, verify } = workers(t, ["docs", "docs/FILE"]);
  // Git keeps the name from the commit. Some systems find the file by either one.
  const file = join(checkouts.sibling, "docs/FILE");
  fs.unlinkSync(join(checkouts.sibling, "docs/file"));
  fs.writeFileSync(file, "own");
  assert.equal(verify("sibling").atBase, true);
  swap(file, (at) => fs.linkSync(external(dir), at));
  assert.throws(() => verify("sibling"), /The write path .* is a hard link/);
});

test("whole-repository claims cover nested ignored dependencies and tool folders", (t) => {
  const { dir, checkouts, verify } = workers(t, ["."]);
  const program = external(dir, "program");
  // The first folder is ignored by the project. The second one ignores itself.
  for (const name of ["state", ".venv"]) {
    fs.mkdirSync(join(checkouts.own, name, "bin"), { recursive: true });
    fs.symlinkSync(program, join(checkouts.own, name, "bin/run"));
    fs.linkSync(program, join(checkouts.own, name, "bin/copy"));
  }
  assert.throws(() => verify("own"), /The write path .*bin\//);
  fs.writeFileSync(join(checkouts.own, ".venv/.gitignore"), "*\n");
  assert.throws(() => verify("own"), /The write path .*bin\//);
  remove(join(checkouts.own, "state"));
  assert.throws(() => verify("own"), /The write path .venv\/bin\//);
  // A folder that is itself a link is one shared place, whatever it is called.
  swap(join(checkouts.own, ".venv"), (at) => fs.symlinkSync(join(dir, "wt"), at));
  assert.throws(() => verify("own"), /The write path .venv in the child checkout leads to/);
});

test("an approved external link is accepted only while it leads to a file of its own", (t) => {
  const { dir, checkouts, verify, lead } = workers(t, ["."], (a, b, dir) => {
    external(dir, "one");
    external(dir, "two");
    // The project links to a name that is itself a link outside both repositories.
    fs.symlinkSync("one", join(dir, "current"));
    link(a, join(dir, "current"));
    link(b, join(dir, "two"));
  });
  for (const id of ["own", "sibling"]) assert.equal(verify(id).atBase, true);
  // The approved text is unchanged, but it leads to the file of the other writer now.
  swap(join(dir, "current"), (at) => fs.symlinkSync("two", at));
  assert.throws(() => verify("own"), /leads to files that sibling by lead lead can write/);
  assert.throws(() => verify("sibling"), /leads to files that own by lead lead can write/);
  swap(join(dir, "current"), (at) => fs.symlinkSync("one", at));
  assert.equal(verify("own").atBase, true);
  // The same link with another target was never approved.
  swap(join(checkouts.own, "asset"), (at) => fs.symlinkSync(external(dir, "three"), at));
  assert.throws(() => verify("own"), /The write path asset .* not part of the approved claim/);
  lead.observe("own", "child-own");
  git(checkouts.own, "checkout", "-q", "--", "asset");
  assert.equal(verify("own").atBase, true);
});

for (const legacy of ["without its exact folder", "without a claim"])
  test("a worker that was reserved " + legacy + " is still checked", (t) => {
    const { dir, a, checkouts, verify, lead } = workers(t, ["local.json", "file"]);
    const file = join(a.root, ".teamlead/v2/board.json");
    const board = JSON.parse(fs.readFileSync(file, "utf8"));
    const saved = current(board.tasks.find((item) => item.id === "own"));
    if (legacy === "without a claim") delete saved.claim;
    else delete saved.claim.repository;
    fs.writeFileSync(file, JSON.stringify(board, null, 2) + "\n");
    assert.equal(lead.attempt("own").claim?.repository, undefined);
    assert.equal(verify("own").atBase, true);
    const local = join(checkouts.own, "local.json");
    fs.symlinkSync(external(dir), local);
    assert.throws(() => verify("own"), /The write path local.json in the child checkout leads to/);
    swap(local, (at) => fs.writeFileSync(at, "own"));
    assert.equal(verify("own").atBase, true);
  });
