// Drives the read-only observer over local stdio against disposable synthetic boards.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { apply } from "./teamlead-v2/policy.mjs";
import { compactBoard } from "./teamlead-v2/retention.mjs";
import { readiness } from "./teamlead-v2/scheduling.mjs";
import { bindingId } from "./teamlead-v2/sessions.mjs";
import { formatReport, statusSnapshot } from "./teamlead-v2/status.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const stock = join(here, "teamlead-v2/stock.mjs");
const { fixtures } = JSON.parse(
  execFileSync(process.execPath, [join(here, "status.test.mjs"), "--fixtures"], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  }),
);
const refused = "TeamLead status is unavailable. The observer binding or access cannot be verified.";
const provider = {
  providerInstanceId: "codex",
  driverKind: "codex",
  canRunChildTask: true,
  models: [{ id: "sol", options: [{ id: "effort", values: ["high"] }] }],
};
const posix = { skip: process.platform === "win32" && "POSIX file modes" };

function setup(t) {
  const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "tl-observer-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = join(home, "project");
  const elsewhere = join(home, "elsewhere");
  fs.mkdirSync(join(root, ".git"), { recursive: true });
  fs.mkdirSync(elsewhere);
  const save = (board, id = "legacy") => {
    const dir = join(root, ".teamlead/v2", ...(id === "legacy" ? [] : ["sessions", id]));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(join(dir, "board.json"), JSON.stringify(board, null, 2) + "\n");
    return join(dir, "board.json");
  };
  let n = 0;
  const grant = (board, extra = {}, file = join(home, "grant-" + n++ + ".json")) => {
    const { environment, project, lead, history } = board;
    const data = {
      version: 1,
      access: "observe",
      root,
      environment,
      project,
      lead,
      session: history[0].at,
      ...extra,
    };
    fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
    return file;
  };
  const connect = (args, env = {}) => {
    const child = spawn(process.execPath, [stock, ...args], {
      cwd: elsewhere,
      env: { PATH: process.env.PATH, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let errors = "";
    // A closed pipe is reported by the next read, not as an uncaught error.
    child.stdin.on("error", (error) => (errors += error.message));
    child.stderr.on("data", (chunk) => (errors += chunk));
    t.after(() => child.kill());
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let id = 0;
    const raw = async (text) => {
      child.stdin.write(text + "\n");
      const { value } = await lines.next();
      assert.equal(errors, "");
      return JSON.parse(value);
    };
    const rpc = async (method, params) => {
      const response = await raw(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }));
      assert.equal(response.id, id);
      return response;
    };
    const status = async (args) =>
      rpc("tools/call", { name: "teamlead_status", ...(args && { arguments: args }) });
    const read = async (args) => {
      const { result } = await status(args);
      assert.ok(!result.isError, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    const denied = async () => {
      const { result } = await status();
      assert.deepEqual(result, { isError: true, content: [{ type: "text", text: refused }] });
    };
    return { raw, rpc, status, read, denied };
  };
  const observe = (file, env) => connect(["--observe", file], env);
  return { home, root, save, grant, connect, observe };
}

function tree(dir) {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).map((entry) => {
    const path = join(entry.parentPath, entry.name);
    const { mtimeMs, ctimeMs, mode, size } = fs.statSync(path);
    return [path, mtimeMs, ctimeMs, mode, size, entry.isFile() && fs.readFileSync(path, "utf8")];
  });
}

test("the observer matches the shared snapshot at the same revision and writes nothing", async (t) => {
  const { home, save, grant, observe } = setup(t);
  for (const [name, { board, request }] of Object.entries(fixtures)) {
    if (board.history.length !== board.revision) continue;
    save(board);
    const file = grant(board);
    const before = tree(home);
    const client = observe(file);
    const { now, ...args } = request;
    const snapshot = await client.read(args);
    const { observedAt } = snapshot.freshness;
    assert.deepEqual(snapshot, statusSnapshot(board, { ...args, now: observedAt }), name);
    assert.equal(snapshot.revision, board.revision);
    const again = await client.read(args);
    assert.deepEqual(
      { ...again, freshness: null },
      { ...snapshot, freshness: null },
      "duplicate reads agree",
    );
    const { result } = await client.status({ ...args, format: "text" });
    const age = / \(\d+s ago\)/;
    assert.equal(
      result.content[0].text.replace(age, ""),
      formatReport(snapshot).replace(age, ""),
    );
    assert.doesNotMatch(JSON.stringify([snapshot, result]), /PRIVATE|sk-|someone|native-|tl-obs/);
    assert.deepEqual(tree(home), before, name);
  }
});

test("scheduling, extensions and routes are reported the same over stdio", async (t) => {
  const { save, grant, observe } = setup(t);
  const both = async (board, args = {}) => {
    save(board);
    const client = observe(grant(board));
    const { result } = await client.status({ ...args, format: "text" });
    return { snapshot: await client.read(args), text: result.content[0].text };
  };
  for (const [name, scheduling] of [
    ["unproposed", "approval-required"],
    ["proposed", "approval-required"],
    ["rejected", "approval-required"],
    ["amended", "approval-required"],
    ["working", "allowed"],
    ["paused", "suspended"],
    ["halted", "suspended"],
  ]) {
    const { snapshot, text } = await both(fixtures[name].board);
    assert.equal(snapshot.scheduling, scheduling, name);
    assert.equal(/Scheduling allowed/.test(text), scheduling === "allowed", name);
    assert.equal(/until the owner approves/.test(text), scheduling === "approval-required", name);
  }
  const closed = { ...fixtures.landing.board, phase: "closed" };
  assert.equal((await both(closed)).snapshot.scheduling, "closed");

  const { board, request } = fixtures.extended;
  const { snapshot, text } = await both(board, { since: request.since });
  const attempt = board.tasks[0].attempts.at(-1).key;
  assert.deepEqual(snapshot.changes.items[0].targets.items, [{ task: "build", attempt }]);
  assert.ok(text.endsWith("remaining rounds set to 2 for build (" + attempt + ")"));

  for (const [value, shown] of [
    ["C:/Users/Synthetic/work", "withheld"],
    ["openrouter/org/model:free", "openrouter/org/model:free"],
    ["config/clients/acme.json", "withheld"],
    ["org/project/config.yaml", "withheld"],
    ["bedrock/us.vendor.model-2.5-v1:0", "bedrock/us.vendor.model-2.5-v1:0"],
  ]) {
    const routed = structuredClone(fixtures.working.board);
    Object.assign(routed.tasks[0].attempts[0], {
      target: { providerInstanceId: value, model: value, options: { effort: value } },
      executedModel: value,
      actualOptions: { effort: value },
    });
    const result = await both(routed);
    assert.deepEqual(result.snapshot.tasks.items[0].model, {
      requested: { provider: shown, model: shown, options: { effort: shown }, optionsOmitted: 0 },
      confirmed: { model: shown, options: { effort: shown }, optionsOmitted: 0 },
      matches: true,
    });
    assert.equal(JSON.stringify(result).includes(value), value === shown);
  }
});

test("damaged evidence is not reported as a stop or a change over stdio", async (t) => {
  const { save, grant, observe } = setup(t);
  const both = async (board, args = {}) => {
    const file = save(board);
    const before = fs.readFileSync(file, "utf8");
    const client = observe(grant(board));
    const { result } = await client.status({ ...args, format: "text" });
    const snapshot = await client.read(args);
    assert.equal(fs.readFileSync(file, "utf8"), before);
    return { snapshot, text: result.content[0].text };
  };
  for (const edit of [
    (task) => (task.attempts[0].outcome = {}),
    (task) => (task.attempts[0].outcome = { status: "running" }),
    (task) => delete task.attempts,
    // Attempts that cannot be told apart by key still count one by one.
    (task) => delete task.attempts[0].key,
    (task) => (task.attempts[0].key = "same"),
  ]) {
    const board = structuredClone(fixtures.halted.board);
    board.tasks.forEach(edit);
    const { snapshot, text } = await both(board);
    assert.equal(snapshot.status, "stopping");
    assert.equal(snapshot.controls.suspension.stopped, false);
    assert.ok(snapshot.controls.items.every((i) => !i.confirmed));
    assert.match(text, /Stop not confirmed for 5 runs/);
  }
  const { board } = fixtures.working;
  const first = { ...board, revision: 8, history: board.history.slice(0, 8) };
  const { cursor } = (await both(first)).snapshot;
  const valid = await both(board, { since: cursor });
  assert.equal(valid.snapshot.changes.status, "changes");
  assert.equal(valid.text.match(/pending decisions/gi).length, 1);
  for (const edit of [
    (h) => (h[8] = structuredClone(h[7])),
    (h) => ([h[8], h[9]] = [h[9], h[8]]),
  ]) {
    const damaged = structuredClone(board);
    edit(damaged.history);
    const { snapshot, text } = await both(damaged, { since: cursor });
    assert.deepEqual([snapshot.changes.status, snapshot.changes.items], ["resync", []]);
    assert.match(text, /Changes unavailable \(history-unavailable\)/);
  }
});

test("outcomes, holds and proposal blocks agree with the board over stdio", async (t) => {
  const { home, save, grant, observe } = setup(t);
  const both = async (board, args = {}) => {
    save(board);
    const file = grant(board);
    const before = tree(home);
    const client = observe(file);
    const { result } = await client.status({ ...args, format: "text" });
    const snapshot = await client.read(args);
    assert.deepEqual(tree(home), before);
    assert.doesNotMatch(JSON.stringify([snapshot, result]), /PRIVATE|sk-|someone|native-|tl-obs/);
    return { snapshot, text: result.content[0].text };
  };
  const { board, request } = fixtures.reordered;
  const { snapshot, text } = await both(board, { since: request.since });
  assert.equal(board.tasks[0].state, "completed");
  assert.deepEqual(
    snapshot.changes.items.map((c) => [c.outcome, c.run]),
    [
      ["running", { number: 2, total: 2, status: "completed" }],
      ["completed", { number: 1, total: 2, status: "failed" }],
    ],
  );
  assert.match(text, /^r9 build reconcile completed; run 1 of 2 failed$/m);
  // The first event reads the same before the second one exists.
  const earlier = structuredClone(board);
  earlier.history.pop();
  earlier.revision--;
  const [task] = earlier.tasks;
  delete task.attempts[0].outcome;
  task.state = task.attempts[0].state = "running";
  const first = await both(earlier, { since: request.since });
  assert.deepEqual(first.snapshot.changes.items, snapshot.changes.items.slice(0, 1));

  const { since } = fixtures.assessment.request;
  const advised = await both(fixtures.assessment.board, { since });
  assert.equal(advised.text.match(/assessment required$/gm).length, 1);
  assert.match(advised.text, /blocked by assessment-required/);
  const excluded = await both(fixtures.excluded.board);
  assert.deepEqual(
    excluded.snapshot.tasks.items.map((item) => [item.id, item.next]),
    [
      ["dropped", "approval"],
      ["kept", "retry"],
    ],
  );
  assert.match(excluded.text, /^- dropped .*blocked by attempt-failed, outside-proposal$/m);

  // The advice matches the scheduler before and at the limit on repeated failures.
  const resources = { catalog: { providers: [provider] } };
  for (const [name, next, blockers] of [
    ["retryable", "retry", ["attempt-failed"]],
    ["exhausted", "propose", ["attempt-failed", "retry-limit"]],
  ]) {
    const { board: failed } = fixtures[name];
    const { snapshot: saved, text: shown } = await both(failed);
    const [build] = saved.tasks.items;
    assert.deepEqual([build.next, build.blockers], [next, blockers]);
    assert.deepEqual(readiness(failed, [], resources).ready, next === "retry" ? ["build"] : []);
    assert.match(shown, new RegExp("; blocked by " + blockers.join(", ") + "$", "m"));
  }

  const halted = structuredClone(fixtures.halted.board);
  for (const item of halted.tasks) {
    item.state = item.attempts[0].state = "cancelled";
    item.attempts[0].outcome = { status: "cancelled", source: "wake", key: " " };
  }
  assert.equal((await both(halted)).snapshot.status, "stopping");
  const optioned = structuredClone(fixtures.working.board);
  optioned.tasks[1].attempts[0].actualOptions = Array.from({ length: 11 }, (_, i) => ({
    id: "o" + i,
    value: true,
  }));
  assert.match((await both(optioned)).text, /confirmed unknown o0=true .*o9=true and 1 more option;/);
});

test("questions and assessments agree with inline status over stdio, read again later", async (t) => {
  const { home, save, grant, observe } = setup(t);
  // One observer per session keeps its cursor while the board moves on.
  const follow = async ({ board, request: { since } }) => {
    const request = { since };
    save(board);
    const client = observe(grant(board));
    const read = async (s) => {
      save(s);
      const before = tree(home);
      const snapshot = await client.read(request);
      const { result } = await client.status({ ...request, format: "text" });
      assert.deepEqual(tree(home), before);
      const inline = statusSnapshot(s, { ...request, now: snapshot.freshness.observedAt });
      assert.deepEqual(snapshot, inline);
      const { text } = result.content[0];
      const age = / \(\d+s ago\)/;
      assert.equal(text.replace(age, ""), formatReport(inline).replace(age, ""));
      assert.doesNotMatch(JSON.stringify([snapshot, text]), /PRIVATE|sk-|someone|native-|tl-obs/);
      return { snapshot, text };
    };
    const first = await read(board);
    // A later note, large enough for a compacted board, changes none of the earlier items.
    const later = structuredClone(board);
    const { environment, project, lead, revision: rev } = later;
    const fields = { environment, project, lead, rev, session: later.history[0].at };
    apply(later, { ...fields, key: "later", op: "note", reason: "x".repeat(1100000) });
    const packed = JSON.parse(compactBoard(later));
    assert.ok(packed.pageHash);
    const again = await read(packed);
    assert.deepEqual(again.snapshot.changes.items.slice(0, -1), first.snapshot.changes.items);
    assert.deepEqual(again.snapshot.decisions, first.snapshot.decisions);
    // Another team's binding never sees this board.
    const wrong = observe(grant(board, { lead: "other" }));
    await wrong.denied();
    return first;
  };
  const asks = ({ decisions }) => decisions.items.some((d) => d.kind === "question");

  const uncertain = await follow(fixtures.uncertain);
  const [asked] = uncertain.snapshot.changes.items;
  assert.equal(asked.outcome, fixtures.uncertain.board.tasks[0].state);
  assert.deepEqual([asked.question, asked.notable, asks(uncertain.snapshot)], [true, true, true]);
  assert.match(uncertain.text, /^Pending decisions: question build\.$/m);
  assert.match(uncertain.text, /^r9 build reconcile (waiting|unknown; question pending)$/m);

  const answered = await follow(fixtures.answered);
  const [copy] = answered.snapshot.changes.items;
  const { state } = fixtures.answered.board.tasks[0];
  const waits = state === "waiting";
  assert.deepEqual([copy.outcome, copy.question, copy.notable], [state, waits, waits]);
  assert.equal(asks(answered.snapshot), waits);
  assert.equal(/^r\d+ build reconcile/m.test(answered.text), waits);

  // A wait for child runs is progress. The same wait with a question needs an answer.
  for (const [name, pending] of [
    ["child-wait", false],
    ["child-question", true],
  ]) {
    const { snapshot, text } = await follow(fixtures[name]);
    const [item] = snapshot.changes.items;
    assert.equal(item.outcome, "waiting");
    assert.deepEqual([item.question, item.notable, asks(snapshot)], [pending, pending, pending]);
    assert.deepEqual(snapshot.tasks.items[0].blockers, pending ? ["question"] : []);
    assert.equal(/question/.test(text), pending);
    assert.equal(/^r\d+ build reconcile waiting$/m.test(text), pending);
  }

  // An answer from an earlier version stays one, before and after the first newer event.
  for (const [name, seen, alerts] of [
    ["answer-recorded", [["running", false, false]], []],
    ["contact-lost", [["unknown", false, true]], ["r9 build observe unknown"]],
    [
      "contact-restored",
      [
        ["unknown", false, true],
        ["running", false, false],
      ],
      ["r9 build observe unknown"],
    ],
  ]) {
    const { snapshot, text } = await follow(fixtures[name]);
    const { items } = snapshot.changes;
    assert.deepEqual(items.map((c) => [c.outcome, c.question, c.notable]), seen, name);
    assert.deepEqual(text.match(/^r\d+ .*$/gm) ?? [], alerts, name);
    assert.equal(asks(snapshot), false);
    assert.doesNotMatch(text, /question/);
  }
  const { board: restored, request: missed } = fixtures["contact-restored"];
  save(restored);
  const first = { since: missed.since, changeLimit: 1 };
  const { result } = await observe(grant(restored)).status({ ...first, format: "text" });
  const [alert, more] = result.content[0].text.match(/^(r\d+|More) .*$/gm);
  assert.deepEqual([alert, more], ["r9 build observe unknown", "More changes after revision 9."]);

  const upgraded = await follow(fixtures.upgraded);
  assert.deepEqual(
    upgraded.snapshot.changes.items.map((c) => [c.outcome, c.requires]),
    [
      ["rejected", null],
      ["rejected", "assessment"],
    ],
  );
  assert.equal(upgraded.text.match(/assessment required$/gm).length, 1);
  assert.match(upgraded.text, /^- build .*blocked by assessment-required, review-rejected$/m);
});

test("observer and lead modes are separate, even inside the lead's own thread", async (t) => {
  const { root, save, grant, observe, connect } = setup(t);
  const { board } = fixtures.paused;
  save(board);
  const client = observe(grant(board), { T3CODE_THREAD_ID: board.lead });
  const { result } = await client.rpc("initialize", { protocolVersion: "2025-06-18" });
  assert.equal(result.serverInfo.name, "teamlead-status");
  assert.match(result.instructions, /grants no lead role/);
  assert.doesNotMatch(result.instructions, /You are|teamlead_recover/);
  const { tools } = (await client.rpc("tools/list")).result;
  assert.deepEqual(
    tools.map((tool) => [tool.name, tool.annotations.readOnlyHint]),
    [["teamlead_status", true]],
  );
  assert.equal(tools[0].inputSchema.additionalProperties, false);
  assert.equal(
    (await client.rpc("tools/call", { name: "teamlead_recover" })).error.code,
    -32602,
  );
  for (const method of ["resources/list", "tools/write"])
    assert.equal((await client.rpc(method)).error.code, -32601);

  const lead = connect([], { T3CODE_THREAD_ID: board.lead });
  assert.deepEqual(
    (await lead.rpc("tools/list")).result.tools.map((tool) => tool.name),
    ["teamlead_recover"],
  );
  assert.equal((await lead.status()).error.code, -32602);
  const run = execFileSync(process.execPath, [stock], {
    cwd: root,
    env: { PATH: process.env.PATH, T3CODE_THREAD_ID: board.lead },
    input: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "teamlead_recover", arguments: {} },
    }),
    encoding: "utf8",
  });
  assert.match(JSON.parse(run).result.content[0].text, /existing integrating lead. Phase pause/);
});

test("each observer sees one session and a damaged peer cannot block it", async (t) => {
  const { root, save, grant, observe } = setup(t);
  const alpha = fixtures.paused.board;
  const beta = structuredClone(fixtures.working.board);
  beta.lead = "beta-lead";
  beta.project = root;
  save(alpha);
  const file = save(beta, bindingId(beta));
  const first = observe(grant(alpha));
  const second = observe(grant(beta));
  const a = await first.read();
  const b = await second.read();
  assert.equal(a.session.lead, alpha.lead);
  assert.equal(b.session.lead, "beta-lead");
  assert.equal(b.session.project, "withheld");
  assert.notEqual(a.session.binding, b.session.binding);
  assert.doesNotMatch(JSON.stringify(a), /beta-lead/);
  assert.doesNotMatch(JSON.stringify(b), new RegExp(alpha.lead + "|" + root));
  // A cursor from another session never yields changes from either one.
  const other = { session: "2030-02-01T00:00:00.000Z", revision: 1 };
  assert.equal((await first.read({ since: other })).changes.reason, "session-changed");
  fs.writeFileSync(file, "{ damaged");
  assert.equal((await first.read()).revision, alpha.revision);
  await second.denied();
});

test("a missing, wrong or unsafe binding fails closed without details", posix, async (t) => {
  const { home, root, save, grant, connect, observe } = setup(t);
  const { board } = fixtures.paused;
  save(board);
  const valid = grant(board);
  const write = (name, text, mode = 0o600) => {
    const file = join(home, name);
    fs.writeFileSync(file, text, { mode });
    // The umask limits the mode above, so set the exact one.
    fs.chmodSync(file, mode);
    return file;
  };
  const open = write("open.json", fs.readFileSync(valid, "utf8"), 0o644);
  assert.equal(fs.statSync(open).mode & 0o777, 0o644);
  const nested = join(root, "nested");
  fs.mkdirSync(nested);
  const linkedRoot = join(home, "linked-root");
  fs.symlinkSync(root, linkedRoot);
  const linkedGrant = join(home, "linked.json");
  fs.symlinkSync(valid, linkedGrant);
  const hard = grant(board);
  fs.linkSync(hard, join(home, "hard.json"));
  const worktree = join(home, "worktree");
  fs.mkdirSync(worktree);
  fs.writeFileSync(join(worktree, ".git"), "gitdir: elsewhere");
  const cases = [
    ["--observe"],
    ["--observe", "grant-0.json"],
    ["--observe", valid, "extra"],
    [valid, "--observe"],
    ...[
      join(home, "absent.json"),
      home,
      linkedGrant,
      hard,
      open,
      write("text.json", "not json"),
      write("null.json", "null"),
      write("large.json", " ".repeat(5000)),
      grant(board, {}, join(root, "grant.json")),
      grant(board, { version: 2 }),
      grant(board, { access: "lead" }),
      grant(board, { extra: true }),
      grant(board, { session: undefined }),
      grant(board, { root: nested }),
      grant(board, { root: linkedRoot }),
      grant(board, { root: worktree }),
      grant(board, { root: "." }),
      grant(board, { root: join(home, "missing") }),
      grant(board, { environment: "windows" }),
      grant(board, { project: "other" }),
      grant(board, { lead: "worker" }),
      grant(board, { session: "2020-01-01T00:00:00.000Z" }),
    ].map((file) => ["--observe", file]),
  ];
  // Let every client finish before the test ends, so a failure cannot write to a closed pipe.
  const outcomes = await Promise.allSettled(
    cases.map(async (args) => {
      // The lead's own thread identity must not rescue a bad observer binding.
      const client = connect(args, { T3CODE_THREAD_ID: board.lead });
      const { tools } = (await client.rpc("tools/list")).result;
      assert.deepEqual(
        tools.map((tool) => tool.name),
        ["teamlead_status"],
      );
      await client.denied();
    }),
  );
  assert.deepEqual(
    outcomes.flatMap((o, i) => (o.reason ? [[cases[i], o.reason.message]] : [])),
    [],
  );
  await observe(valid).read();
  // The same file is accepted once its mode is private.
  fs.chmodSync(open, 0o600);
  await observe(open).read();
});

test("revoked or changed access stays closed until a new observer starts", posix, async (t) => {
  const { save, grant, observe } = setup(t);
  const { board } = fixtures.paused;
  save(board);
  const revoke = [
    (file) => fs.unlinkSync(file),
    (file) => fs.chmodSync(file, 0o644),
    (file) => fs.appendFileSync(file, "\n"),
    (file) => grant(board, { lead: "other-lead" }, file),
  ];
  for (const change of revoke) {
    const file = grant(board);
    const original = fs.readFileSync(file, "utf8");
    const client = observe(file);
    await client.read();
    change(file);
    await client.denied();
    fs.writeFileSync(file, original, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    await client.denied();
    await observe(file).read();
  }
});

test("a lost, damaged or replaced board is refused and a verified one recovers", async (t) => {
  const { save, grant, observe } = setup(t);
  const { board } = fixtures.paused;
  const file = save(board);
  const client = observe(grant(board));
  await client.read();
  fs.unlinkSync(file);
  await client.denied();
  fs.writeFileSync(file, "{");
  await client.denied();
  const replaced = structuredClone(board);
  replaced.history[0].at = "2031-01-01T00:00:00.000Z";
  save(replaced);
  await client.denied();
  save({ ...board, lead: "someone-else" });
  await client.denied();
  save(board);
  assert.equal((await client.read()).revision, board.revision);
});

test("malformed input is rejected without echo and leaves the observer usable", async (t) => {
  const { save, grant, observe } = setup(t);
  const { board } = fixtures.paused;
  save(board);
  const client = observe(grant(board));
  const session = board.history[0].at;
  const probe = "/private/probe";
  const bad = [
    { root: probe },
    { lead: probe },
    { session: probe },
    { now: session },
    { format: probe },
    { since: probe },
    { since: { session: probe, revision: 1 } },
    { since: { session, revision: "1" } },
    { after: { session, revision: 1, offset: -1 } },
    { taskLimit: 51 },
    { changeLimit: 1e9 },
    [probe],
    probe,
  ];
  for (const args of bad) {
    const response = await client.status(args);
    assert.equal(response.error?.code, -32602, JSON.stringify(args));
    assert.doesNotMatch(JSON.stringify(response), /probe/);
  }
  assert.equal((await client.raw("{ " + probe)).error.code, -32700);
  assert.equal((await client.raw("[]")).error.code, -32600);
  assert.equal((await client.read()).revision, board.revision);
});

test("a client follows new revisions, pages them and resyncs after a rollback", async (t) => {
  const { save, grant, observe } = setup(t);
  const { board } = fixtures.working;
  const at = (revision) => ({ ...board, revision, history: board.history.slice(0, revision) });
  save(at(5));
  const client = observe(grant(board));
  const { cursor } = await client.read();
  assert.deepEqual((await client.read({ since: cursor })).changes.items, []);
  save(board);
  const revisions = [];
  let since = cursor;
  for (let more = true; more; ) {
    const { changes } = await client.read({ since, changeLimit: 3 });
    assert.ok(changes.items.length <= 3);
    revisions.push(...changes.items.map((c) => c.revision));
    ({ next: since, more } = changes);
  }
  assert.deepEqual(revisions, [6, 7, 8, 9, 10, 11, 12, 13]);
  save(at(5));
  const { changes } = await client.read({ since });
  assert.deepEqual([changes.status, changes.reason], ["resync", "revision-ahead"]);
  assert.deepEqual(changes.next, cursor);
  // Paging tasks across a changed revision restarts from the first page.
  const { tasks } = await client.read({ taskLimit: 2 });
  assert.deepEqual([tasks.items.length, tasks.total, tasks.next.offset], [2, 5, 2]);
  save(board);
  const moved = (await client.read({ after: tasks.next, taskLimit: 2 })).tasks;
  assert.deepEqual([moved.resync, moved.offset], [true, 0]);
});
