import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { locked, memory, project } from "./teamlead-v2/files.mjs";
import { memoryCommand } from "./teamlead-v2/memory.mjs";
import { selectBoard } from "./teamlead-v2/sessions.mjs";
import { incidentSession } from "./teamlead-v2/supervision.mjs";
import { captureLearning, startupMemory } from "./teamlead-v2/learning.mjs";

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "learning-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git(
    "-c",
    "user.name=T",
    "-c",
    "user.email=t@example.org",
    "commit",
    "-qm",
    "base",
    "--allow-empty",
  );
  const p = project(root);
  const base = git("rev-parse", "HEAD");
  const lead = "owner";
  const board = () => selectBoard(root, lead);
  const capture = (b = board(), thread = lead) => locked(p, () => captureLearning(p, b, thread));
  const event = (op, data = {}) => {
    const s = board();
    const e = {
      environment: "test",
      project: root,
      lead,
      op,
      rev: s?.revision ?? 0,
      session: s?.history[0].at,
      key: op + (s?.revision ?? 0),
      ...data,
    };
    execFileSync(process.execPath, [join(import.meta.dirname, "teamlead-v2/tl.mjs"), "event"], {
      cwd: root,
      input: JSON.stringify(e),
      stdio: "pipe",
      env: { ...process.env, T3CODE_THREAD_ID: lead },
    });
    return e;
  };
  event("init", { goal: "private-goal" });
  const file = (path) => join(root, ".teamlead/memory", path);
  const command = (action, input) => memoryCommand(p, action, input);
  const complete = () => {
    const target = { providerInstanceId: "test", model: "demo", options: {} };
    const catalog = {
      providers: [
        {
          providerInstanceId: "test",
          driverKind: "test",
          canRunChildTask: true,
          models: [{ id: "demo", options: [] }],
        },
      ],
    };
    const id = "export";
    const task = {
      id,
      title: "private-title",
      role: "implementation",
      scope: "export",
      checks: "unit",
      writePaths: ["src/export"],
      base,
      repository: root,
      branch: "main",
      target,
      why: "fit",
    };
    const proposal = event("propose", { catalog, tasks: [task, { ...task, id: "later" }] }).key;
    event("approve", { proposal, reason: "private-decision" });
    const attempt = event("reserve", {
      id,
      base,
      proposal,
      target,
      catalog,
      strategy: "direct",
      why: "fit",
    }).key;
    event("launch", { id, proposal, attempt, catalog });
    event("reconcile", {
      id,
      attempt,
      source: "recovery",
      clientRequestId: board().tasks[0].attempts[0].clientRequestId,
      native: {
        taskId: "task-1",
        childThreadId: "child-1",
        childRunId: "run-1",
        status: "completed",
        workState: "result_available",
        hasPendingChildRuns: false,
      },
      commit: base,
      result: "API_KEY=private-result",
      executedModel: "demo",
      actualOptions: {},
    });
    return { id, attempt, commit: base };
  };
  return { p, file, board, capture, event, command, complete };
}

test("the persisted owner alone captures a retry-safe dated digest with no private payloads", (t) => {
  const { p, board, capture, file, event, complete } = fixture(t);
  const evidence = complete();
  const old = board();
  assert.equal(capture(old, "other").verified, false);
  const first = capture();
  assert.equal(first.verified, true);
  assert.deepEqual(capture(), first);
  assert.match(first.digest.path, /^sessions\/\d{4}-\d\d-\d\d-/);
  fs.appendFileSync(file(first.digest.path), "Keep this observation.\n");
  const previous = memory(p, "read", first.digest.path);
  event("check", { ...evidence, pass: true, proof: "private-proof" });
  event("accept", { ...evidence, reason: "private-decision" });
  event("delivery", { ...evidence, integrationRepo: p.root, integrationCommit: evidence.commit });
  event("close", { reason: "private-close" });
  assert.equal(capture(old).verified, false);
  const receipt = capture();
  assert.equal(receipt.verified, true);
  assert.equal(receipt.revision, board().revision);
  assert.equal(receipt.digest.path, first.digest.path);
  const note = memory(p, "read", first.digest.path);
  assert.equal(note.revision, receipt.digest.revision);
  assert.match(note.content, /Keep this observation/);
  // The CLI can also refresh between the explicit captures.
  let prior = note.content;
  for (let i = 0; i < board().revision && prior !== previous.content; i++) {
    const link = prior.match(/^Earlier evidence: (teamlead-v2-backups\/[a-f0-9]{64}\.md)$/m);
    assert.ok(link);
    prior = fs.readFileSync(join(p.common, link[1]), "utf8");
  }
  assert.equal(prior, previous.content);
  assert.match(note.content, /closed at revision/);
  assert.match(note.content, /integrated/);
  assert.match(note.content, /planned/);
  assert.doesNotMatch(
    note.content + JSON.stringify(receipt),
    /private-|API_KEY|child-1|task-1|\/Users\//,
  );
  assert.deepEqual(capture(), receipt);
});

test("startup has a fixed byte bound even with legacy notes and thousands of pointers", (t) => {
  const { p, board, file, capture } = fixture(t);
  fs.mkdirSync(file("topics"), { recursive: true });
  fs.writeFileSync(file("MEMORY.md"), "- private-index 🔒\n".repeat(100000));
  fs.writeFileSync(file("topics/private-topic.md"), "private-topic");
  const { digest } = capture();
  fs.appendFileSync(file(digest.path), "private-observation".repeat(10000));
  const view = startupMemory(p, board());
  const serialized = JSON.stringify(view, null, 2);
  assert.ok(Buffer.byteLength(serialized) <= 1024);
  assert.match(serialized, /MEMORY.md/);
  assert.ok(serialized.includes(digest.path));
  assert.match(serialized, /memory brief/);
  assert.doesNotMatch(serialized, /private-|goal|🔒/);
});

const query = { taskType: "export", version: "2", paths: ["src/export"] };

function reviewed(f, { lesson = "Keep the team column", review = true } = {}) {
  const evidence = f.complete();
  const session = incidentSession(f.board());
  const caseIds = ["export-column"];
  const { id, revision } = f.command("record", {
    session,
    attempt: evidence.attempt,
    sourceEvent: "owner-1",
    ...query,
    behavior: "team",
    component: "csv",
    cause: "column order",
    classification: "avoidable-correction",
    expected: "Include team",
    observed: "Missing team",
    intervention: "Restore column",
    evidence: "runs/export",
    owner: "tester",
    caseIds,
    reproduction: "Export with team",
    lesson,
  });
  const result = f.command("update", {
    id,
    revision,
    reviewer: "reviewer",
    reason: "Checked export",
    fixedRevision: evidence.commit,
    resolved: true,
    ...(review && { lesson }),
    verification: {
      revision: evidence.commit,
      caseIds,
      result: "passed",
      kind: "test",
      baseline: "runs/failing",
      control: "runs/ordinary",
      evidence: "runs/passing",
    },
  });
  return result;
}

test("a correction links its blocked baseline and control once without claiming coverage", (t) => {
  const { p, complete, command, event, capture, file, board } = fixture(t);
  const evidence = complete();
  // This pre-upgrade correction has no evaluator assignment.
  const historical = board();
  delete historical.runProtocol;
  fs.writeFileSync(join(p.root, ".teamlead/v2/board.json"), JSON.stringify(historical));
  event("check", { ...evidence, pass: false, proof: "private-proof" });
  const change = event("change", {
    ...evidence,
    commit: "b".repeat(40),
    correction: {
      baseline: evidence.commit,
      cause: "private-cause",
      remedy: "private-remedy",
      reproduction: "private-reproduction",
      control: "private-control",
      findings: [],
    },
  });
  const first = capture();
  assert.equal(first.verified, true);
  assert.deepEqual(capture(), first);
  assert.equal(first.corrections, 1);
  const rows = command("list");
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.attempt, evidence.attempt);
  assert.equal(row.sourceEvent, change.key);
  assert.equal(row.baseline, evidence.commit);
  assert.match(row.control, /correction\.control$/);
  assert.equal(row.covered, false);
  assert.equal(row.resolved, false);
  assert.equal(row.verification, null);
  assert.doesNotMatch(JSON.stringify(rows) + fs.readFileSync(file(first.digest.path)), /private-/);
  command("update", {
    id: row.id,
    revision: row.revision,
    reviewer: "owner",
    reason: "Rechecked",
    classification: "false-alarm",
  });
  assert.ok(capture().verified);
  assert.equal(command("list")[0].status, "excluded");
  assert.deepEqual(command("candidates").candidates, []);
  assert.equal(memory(p, "read").content, null);
});

test("only explicit verified lessons are promoted and later evidence can withhold them", (t) => {
  const f = fixture(t);
  const row = reviewed(f);
  const receipt = f.capture();
  assert.ok(receipt.verified);
  assert.deepEqual(f.capture(), receipt);
  assert.equal(memory(f.p, "read").content, "- See `topics/verified.md`\n");
  const brief = () => f.command("brief", query);
  assert.equal(brief().lessons.length, 1);
  assert.deepEqual(brief().checks.caseIds, ["export-column", "export-removal"]);
  assert.equal(f.command("brief", { ...query, version: "3" }).lessons.length, 0);
  const prior = memory(f.p, "read", "topics/verified.md");
  f.command("update", {
    id: row.id,
    revision: row.revision,
    reviewer: "owner",
    reason: "Changed",
    classification: "new-requirement",
  });
  assert.ok(f.capture().verified);
  assert.deepEqual(brief().lessons, []);
  assert.equal(memory(f.p, "read", prior.path).content, prior.content);
});

test("manual conflicts and drafts stay under review without changing the index", (t) => {
  const f = fixture(t);
  reviewed(f);
  f.command("lesson", {
    path: "topics/manual.md",
    revision: "new",
    key: "csv/team",
    scope: query,
    value: "Remove team",
    verifiedBy: "owner",
    evidence: "runs/check",
  });
  const index = memory(f.p, "read");
  assert.ok(f.capture().verified);
  assert.deepEqual(memory(f.p, "read"), index);
  assert.equal(f.command("candidates").candidates[0].status, "conflicting");
  const draft = fixture(t);
  reviewed(draft, { review: false });
  assert.ok(draft.capture().verified);
  assert.deepEqual(draft.command("brief", query).lessons, []);
  assert.equal(draft.command("candidates").candidates.length, 1);
});

test("a partial capture cannot gate retirement and retry preserves human edits and the index pointer", (t) => {
  const f = fixture(t);
  reviewed(f);
  const { path } = f.capture().digest;
  fs.appendFileSync(f.file(path), "human note\n<!-- tl:digest -->\n");
  const before = memory(f.p, "read", path);
  assert.deepEqual(f.capture(), { verified: false, stage: "digest" });
  assert.deepEqual(memory(f.p, "read", path), before);
  fs.writeFileSync(f.file(path), before.content.replace(/<!-- tl:digest -->\n$/, ""));
  assert.ok(f.capture().verified);
  assert.match(memory(f.p, "read", path).content, /human note/);
  assert.equal(f.command("brief", query).lessons.length, 1);
});

test("unavailable checks and unstarted assignments never imply a pass or selection evidence", (t) => {
  const f = fixture(t);
  const evidence = f.complete();
  f.event("check", { ...evidence, unavailable: true, proof: "private-reason" });
  f.event("close", { reason: "owner stopped" });
  const receipt = f.capture();
  const body = memory(f.p, "read", receipt.digest.path).content;
  assert.match(body, /check unavailable/);
  assert.doesNotMatch(body, /passed|accepted|private-/);
  assert.deepEqual(f.command("outcomes").history, []);
  assert.deepEqual(f.command("list"), []);
});

test("closed sessions retain verified outcomes after a new goal without duplicating a sample", (t) => {
  const f = fixture(t);
  const evidence = f.complete();
  f.event("check", { ...evidence, pass: false, proof: "regression" });
  f.event("close", { reason: "rejected by owner" });
  assert.ok(f.capture().verified);
  const session = incidentSession(f.board());
  const outcomes = () =>
    f.command("outcomes", { labels: [{ session, task: "export", complexity: "high" }] });
  const before = outcomes();
  assert.equal(before.history.length, 1);
  assert.equal(before.history[0].outcome, "rejected");
  f.event("init", { goal: "a separate goal", rev: 0 });
  assert.ok(f.capture().verified);
  assert.deepEqual(outcomes().history, before.history);
  assert.deepEqual(outcomes().history, before.history);
  assert.equal(memory(f.p, "list").filter((path) => path.startsWith("sessions/")).length, 2);
});

test("a full legacy index is preserved and promotion resumes once a writer makes room", (t) => {
  const f = fixture(t);
  reviewed(f);
  const body = "# User notes\n" + "x".repeat(6144);
  fs.writeFileSync(f.file("MEMORY.md"), body, { mode: 0o600 });
  const pending = f.capture();
  assert.deepEqual(pending, { verified: false, stage: "lessons" });
  assert.equal(memory(f.p, "read").content, body);
  assert.equal(startupMemory(f.p, f.board()).overBudget, true);
  assert.ok(startupMemory(f.p, f.board()).digest);
  assert.equal(memory(f.p, "read", "topics/verified.md").content, null);
  fs.writeFileSync(f.file("MEMORY.md"), "# User notes\n");
  const receipt = f.capture();
  assert.ok(receipt.verified);
  assert.deepEqual(f.capture(), receipt);
  assert.equal(memory(f.p, "read").content, "# User notes\n- See `topics/verified.md`\n");
});

test("a competing memory writer cannot interleave a capture, and retry sees the new revision", (t) => {
  const f = fixture(t);
  reviewed(f);
  const script = `
    import { locked } from "./teamlead-v2/files.mjs";
    import { selectBoard } from "./teamlead-v2/sessions.mjs";
    import { captureLearning } from "./teamlead-v2/learning.mjs";
    const p = ${JSON.stringify(f.p)};
    try {
      console.log(locked(p, () => captureLearning(p, selectBoard(p.root, "owner"), "owner")).verified);
    } catch (error) {
      if (!/Writer busy/.test(error.message)) throw error;
      console.log("busy");
    }
  `;
  const attempt = () =>
    execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: import.meta.dirname,
      encoding: "utf8",
    }).trim();
  locked(f.p, () => {
    const index = memory(f.p, "read");
    assert.equal(attempt(), "busy");
    memory(f.p, "write", index.path, index.revision, "# Human index\n");
  });
  assert.equal(attempt(), "true");
  assert.equal(attempt(), "true");
  assert.equal(memory(f.p, "read").content, "# Human index\n- See `topics/verified.md`\n");
  assert.equal(f.command("brief", query).lessons.length, 1);
});

test("paged boards compare the committed state and reject a damaged page hash", (t) => {
  const f = fixture(t);
  f.event("note", { reason: "🧩".repeat(270000) });
  const state = f.board();
  assert.match(state.pageHash, /^[a-f0-9]{64}$/);
  delete state.pageHash;
  const receipt = f.capture(state);
  assert.ok(receipt.verified);
  assert.deepEqual(f.capture(), receipt);
  const boardFile = join(f.p.root, ".teamlead/v2/board.json");
  fs.writeFileSync(boardFile, JSON.stringify({ ...state, pageHash: "0".repeat(64) }));
  assert.deepEqual(f.capture(), { verified: false, stage: "board" });
});

test("a retired automatic lesson stays retired across a replay", (t) => {
  const f = fixture(t);
  reviewed(f);
  assert.ok(f.capture().verified);
  const { path, revision } = memory(f.p, "read", "topics/verified.md");
  const old = f.command("retire", {
    path,
    revision,
    line: 1,
    reviewer: "owner",
    reason: "Obsolete",
  });
  assert.ok(f.capture().verified);
  assert.equal(memory(f.p, "read", path).revision, old.revision);
  assert.deepEqual(f.command("brief", query).lessons, []);
});

test("automatic guidance cannot outgrow the task or use a missing control", (t) => {
  const f = fixture(t);
  const row = reviewed(f);
  const { source } = f.command("read", { id: row.id });
  assert.throws(() =>
    f.command("record", { ...source, sourceEvent: "other", baseline: row.fixedRevision }),
  );
  const wide = f.command("record", {
    ...source,
    sourceEvent: "wide",
    behavior: "other",
    paths: ["."],
  });
  f.command("update", {
    id: wide.id,
    revision: wide.revision,
    reviewer: "reviewer",
    reason: "Verified",
    lesson: wide.lesson,
    fixedRevision: row.fixedRevision,
    resolved: true,
    verification: row.verification,
  });
  assert.ok(f.capture().verified);
  assert.deepEqual(f.command("brief", { ...query, paths: ["src/other"] }).lessons, []);
  assert.equal(f.command("brief", query).lessons.length, 1);
  const path = f.file("incidents/" + row.id + ".json");
  fs.writeFileSync(path, "private-corrupt-record");
  assert.deepEqual(f.capture(), { verified: false, stage: "incidents" });
});

test("the CLI captures acceptance and reconciles a lost PR response independently", (t) => {
  const { p, board, event, complete } = fixture(t);
  const result = complete();
  event("check", { ...result, pass: true, proof: "tests passed" });
  event("accept", { ...result, reason: "verified" });
  const { proposal } = board();
  const intent = event("increment", {
    ...result, status: "intent", authority: "open-pr", proposal: proposal.key,
    proposalDigest: proposal.digest, expectedHead: result.commit, expectedBranch: "main",
    prHead: result.commit, reason: "owner approved", proof: "verified local result",
  });
  assert.throws(() => event("increment", { ...intent, key: "duplicate", rev: board().revision }), /PR opening was claimed/);
  const follow = { ...result, intentKey: intent.key };
  event("increment", { ...follow, status: "unknown", proof: "lost reply" });
  event("increment", {
    ...follow, status: "pr-open", proof: "verified remote head",
    prUrl: "https://github.com/example/project/pull/1", prHead: result.commit,
  });
  const output = execFileSync(process.execPath, [join(import.meta.dirname, "teamlead-v2/tl.mjs"), "increments"], {
    cwd: p.root,
    env: { ...process.env, T3CODE_THREAD_ID: "owner" },
    encoding: "utf8",
  });
  assert.match(output, /pr-open/);
  assert.equal(board().tasks[0].increment.status, "pr-open");
});

test("reaffirming an automatic lesson refreshes one proof and preserves adjacent notes", (t) => {
  const f = fixture(t);
  const row = reviewed(f);
  assert.ok(f.capture().verified);
  const path = "topics/verified.md";
  fs.appendFileSync(f.file(path), "personal note\n");
  const before = memory(f.p, "read", path);
  f.command("update", {
    id: row.id, revision: row.revision, reviewer: "second", reason: "Confirmed again",
    lesson: "Keep the team column",
  });
  assert.equal(f.command("brief", query).lessons.length, 0);
  assert.ok(f.capture().verified);
  const after = memory(f.p, "read", path);
  assert.notEqual(after.revision, before.revision);
  assert.equal(after.content.split("tl:lesson").length, 2);
  assert.ok(after.content.endsWith("personal note\n"));
  assert.equal(f.command("brief", query).lessons.length, 1);
  assert.ok(f.capture().verified);
  assert.equal(memory(f.p, "read", path).revision, after.revision);
});

test("changed coverage returns to review and replaces the withheld proof only on approval", (t) => {
  const f = fixture(t);
  const row = reviewed(f);
  assert.ok(f.capture().verified);
  const path = "topics/verified.md";
  const prior = memory(f.p, "read", path);
  const caseIds = ["export-column", "export-removal"];
  f.command("update", {
    id: row.id, revision: row.revision, reviewer: "second", reason: "Checked expanded coverage",
    resolved: true, lesson: "Keep the team column", caseIds,
    verification: {
      revision: f.board().tasks[0].commit, caseIds, result: "passed", kind: "test",
      baseline: "runs/failing", control: "runs/ordinary", evidence: "runs/expanded",
    },
  });
  assert.ok(f.capture().verified);
  assert.equal(memory(f.p, "read", path).revision, prior.revision);
  assert.equal(f.command("brief", query).lessons.length, 0);
  const [candidate] = f.command("candidates", {}).candidates;
  assert.deepEqual(candidate.replaces, { path, line: 1 });
  const decision = { path, revision: prior.revision, id: candidate.id, reviewer: "owner" };
  assert.throws(() => f.command("promote", { ...decision, revision: "new" }), /Conflict/);
  assert.throws(() => f.command("promote", { ...decision, path: "topics/other.md" }), /original/);
  f.command("promote", decision);
  assert.equal(f.command("brief", query).lessons.length, 1);
  assert.equal(f.command("candidates", {}).candidates.length, 0);
  assert.equal(memory(f.p, "read", path).content.split("tl:lesson").length, 2);
  assert.throws(() => f.command("promote", decision), /changed candidate/);
});
