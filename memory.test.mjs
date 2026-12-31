import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync, execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hash, locked, memory, project } from "./teamlead-v2/files.mjs";
import { memoryCommand } from "./teamlead-v2/memory.mjs";
import { bindingId } from "./teamlead-v2/sessions.mjs";

const query = { taskType: "export", version: "2", paths: ["src/export"], provider: "test" };
const source = {
  ...query,
  session: "team/one",
  attempt: "export/1",
  sourceEvent: "owner-1",
  behavior: "column-loss",
  component: "exporter",
  cause: "incomplete-schema",
  model: "actual",
  expected: "Include team",
  observed: "Missing team",
  intervention: "Owner restored team",
  evidence: "fixtures/file.csv#L1",
  classification: "defect",
  owner: "Avery",
  reproduction: "Export teams",
};
const fixedRevision = "a".repeat(40);
const verification = {
  revision: fixedRevision,
  caseIds: ["exports.team"],
  result: "passed",
  kind: "test",
  baseline: "runs/before",
  control: "runs/normal",
  evidence: "runs/after",
};
const lesson = {
  path: "topics/exports.md",
  revision: "new",
  scope: query,
  key: "team",
  value: "Check team column",
  verifiedBy: "Morgan",
  evidence: "checks/export#1",
  caseIds: ["exports.team"],
};

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "memory-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: root });
  const p = project(root);
  const command = (action, input) => memoryCommand(p, action, input);
  const record = (changes = {}) => command("record", { ...source, ...changes });
  const update = ({ id, revision }, changes) =>
    command("update", {
      id,
      revision,
      reviewer: "Morgan",
      reason: "Verified with fixture",
      ...changes,
    });
  const file = (name) => join(root, ".teamlead/memory", name);
  return { p, command, record, update, file };
}

test("two leads delivering the same source use one occurrence and stale reviews cannot replace evidence", async (t) => {
  const { p, file, command, record, update } = fixture(t);
  const run = async () => {
    const script = `
      import { memoryCommand } from "./teamlead-v2/memory.mjs";
      try {
        const row = memoryCommand(${JSON.stringify(p)}, "record", ${JSON.stringify(source)});
        console.log(row.duplicate ? "duplicate" : "created");
      } catch (error) {
        if (!/Writer busy/.test(error.message)) throw error;
        console.log("busy");
      }`;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--input-type=module", "-e", script],
      { cwd: new URL(".", import.meta.url) },
    );
    return stdout.trim();
  };
  const outcomes = await Promise.all([run(), run()]);
  assert.equal(outcomes.filter((a) => a === "created").length, 1);
  assert.ok(record().duplicate);
  assert.equal(command("list").length, 1);
  const row = record();
  assert.throws(() => record({ observed: "changed" }), /Conflicting source/);
  const next = update(row, { classification: "new-requirement" });
  assert.equal(next.status, "excluded");
  assert.throws(() => update(row, { classification: "defect" }), /Conflict/);
  const read = command("read", { id: row.id });
  assert.equal(read.source.evidence, source.evidence);
  assert.equal(read.source.classification, "defect");
  assert.equal(read.updates[0].reason, "Verified with fixture");
  const backup = join(p.common, "teamlead-v2-backups", row.revision + ".json");
  assert.deepEqual(JSON.parse(fs.readFileSync(backup)).source, read.source);
  if (process.platform !== "win32") {
    for (const path of [backup, file("incidents/" + row.id + ".json")])
      assert.equal(fs.statSync(path).mode & 0o777, 0o600);
  }
  assert.deepEqual(memory(p, "list"), []);
  assert.equal(
    execFileSync(
      "git",
      ["ls-files", "--others", "--exclude-standard", ".teamlead/memory/incidents"],
      { cwd: p.root, encoding: "utf8" },
    ),
    "",
  );
  assert.deepEqual(command("brief", query).incidents, []);
});

test("false alarms, human decisions and infrastructure never count as repeated defects", (t) => {
  const { record, command } = fixture(t);
  for (const classification of [
    "approval",
    "preference",
    "new-requirement",
    "missing-credential",
    "false-alarm",
    "infrastructure",
    "flaky-check",
    "unknown",
  ]) {
    const row = record({ classification, attempt: classification });
    assert.equal(row.coverageRequired, false);
  }
  assert.equal(record().independentOccurrences, 1);
  assert.equal(record({ sourceEvent: "reminder" }).coverageRequired, false);
  assert.equal(record({ attempt: "other", cause: "bad-input" }).coverageRequired, false);
  assert.deepEqual(command("status").unresolved, []);
  assert.equal(record({ attempt: "two" }).status, "recurring");
  assert.equal(command("read", { id: record().id }).coverageRequired, true);
  assert.throws(() => record({ attempt: "unclear", cause: "unknown" }), /cause/);
});

test("avoidable corrections and safety require explicit coverage even after a fix or exception", (t) => {
  const { record, command, update } = fixture(t);
  for (const classification of ["avoidable-correction", "safety"]) {
    const row = record({ classification, cause: classification, attempt: classification });
    assert.equal(row.coverageStatus, "required");
    const fixed = update(row, { fixedRevision });
    assert.equal(fixed.status, "fixed");
    assert.throws(() => update(fixed, { resolved: true }), /Coverage required/);
    assert.throws(() => update(fixed, { exception: { owner: "Avery" } }));
    const exception = { owner: "Avery", reason: "Waiting for runner", reviewPoint: "next build" };
    const open = update(fixed, { exception });
    assert.equal(open.coverageStatus, "unresolved-exception");
    assert.deepEqual(command("status").unresolved.at(-1).unresolvedException, exception);
    assert.throws(() => update(open, { verification }), /linked executable/);
    const linked = update(open, { caseIds: verification.caseIds });
    assert.equal(linked.coverageStatus, "unresolved-exception");
    assert.throws(
      () => update(linked, { verification: { ...verification, revision: "b".repeat(40) } }),
      /revision/,
    );
    const failed = update(linked, { verification: { ...verification, result: "failed" } });
    assert.equal(failed.covered, false);
    const good = update(failed, { verification });
    assert.equal(good.status, "covered");
    assert.equal(update(good, { resolved: true }).status, "resolved");
  }
  assert.deepEqual(command("status").unresolved, []);
});

test("recurrence after verified protection reopens the group and requires diagnosing the missed case", (t) => {
  const { record, update, command } = fixture(t);
  const resolved = update(record(), {
    fixedRevision,
    caseIds: verification.caseIds,
    verification,
    resolved: true,
  });
  const next = record({ session: "team/two" });
  assert.equal(next.status, "reopened");
  assert.equal(next.group, resolved.group);
  assert.deepEqual(next.missedCaseIds, verification.caseIds);
  assert.deepEqual(command("brief", query).caseIds, verification.caseIds);
  assert.throws(() => update(next, { caseIds: verification.caseIds, verification }), /Diagnose/);
  assert.equal(
    update(next, { diagnosis: "Fixture skipped CSV", caseIds: verification.caseIds, verification })
      .covered,
    true,
  );
  assert.equal(command("read", { id: resolved.id }).status, "resolved");
});

test("brief matches scoped verified lessons only, records the selection and excludes conflicts", (t) => {
  const { p, file, command } = fixture(t);
  const other = fixture(t);
  memory(
    p,
    "write",
    "topics/legacy.md",
    "new",
    '<!-- tl:lesson {"key":"old","value":"publish","evidence":"history"} -->',
  );
  const result = command("lesson", lesson);
  assert.match(memory(p, "read").content, /topics\/exports.md/);
  const brief = command("brief", { ...query, paths: ["src/export/report.ts"] });
  assert.deepEqual(brief.caseIds, lesson.caseIds);
  assert.equal(brief.lessons.length, 1);
  assert.equal(brief.advisoryOnly, true);
  assert.doesNotMatch(JSON.stringify(brief), /publish/);
  const selected = JSON.parse(fs.readFileSync(file("selections/" + brief.selectionId + ".json")));
  assert.deepEqual(selected.selected, brief.selected);
  assert.match(selected.reason, /Matching/);
  for (const mismatch of [
    { version: "3" },
    { paths: ["src/exporter"] },
    { taskType: "review" },
    { provider: "other" },
    { provider: undefined },
  ])
    assert.deepEqual(command("brief", { ...query, ...mismatch }).caseIds, []);
  assert.deepEqual(other.command("brief", query).lessons, []);
  fs.cpSync(file("topics"), other.file("topics"), { recursive: true });
  assert.deepEqual(other.command("brief", query).lessons, []);
  const conflict = { ...lesson, value: "Remove team", path: "topics/new.md" };
  assert.throws(() => command("lesson", conflict), /Conflicting/);
  const legacy = memory(
    p,
    "write",
    conflict.path,
    "new",
    '<!-- tl:lesson {"key":"team","value":"remove"} -->',
  );
  assert.deepEqual(command("brief", query).conflicts, ["team"]);
  const blocked = command("brief", { ...query, projectCaseIds: lesson.caseIds });
  assert.deepEqual(
    blocked.checks.unresolved.map((r) => r.reason),
    ["conflicting lesson"],
  );
  assert.deepEqual(blocked.checks.unresolved[0].caseIds, lesson.caseIds);
  assert.deepEqual(command("brief", query).lessons, []);
  command("retire", {
    path: conflict.path,
    revision: legacy.revision,
    line: 1,
    reviewer: "M",
    reason: "Obsolete",
  });
  assert.equal(command("brief", query).lessons.length, 1);
  command("retire", {
    path: lesson.path,
    revision: result.revision,
    line: 1,
    reviewer: "M",
    reason: "Requirement changed",
  });
  assert.match(memory(p, "read", lesson.path).content, /superseded.*Requirement changed/);
  assert.deepEqual(command("brief", query).lessons, []);
});

test("reject secrets, raw conversations, traversal, oversized data, symlinks and foreign incidents", (t) => {
  const { record, file, command } = fixture(t);
  const other = fixture(t);
  for (const input of [
    { credentials: "private" },
    { paths: ["../foreign"] },
    { evidence: "/private/file" },
    { evidence: "https://private.example" },
    { cause: "x".repeat(500) },
    { observed: "TOKEN=private" },
    { expected: "user: private\nassistant: private" },
    { intervention: "Bearer private" },
    { caseIds: [123] },
  ]) {
    assert.throws(
      () => record(input),
      (e) => !e.message.includes("private.example"),
    );
  }
  assert.equal(fs.existsSync(file("incidents")), false);
  const { id } = record();
  fs.cpSync(file("incidents"), other.file("incidents"), { recursive: true });
  assert.throws(() => other.command("list"), /Cannot verify/);
  const name = "incidents/" + id + ".json";
  fs.unlinkSync(file(name));
  fs.symlinkSync(other.file(name), file(name));
  assert.throws(() => command("list"), /symbolic link/);
});

test("later reviews cannot retrospectively turn independent repeats into a failed check", (t) => {
  const { record, update, command } = fixture(t);
  const first = record();
  const second = record({ attempt: "second" });
  assert.equal(second.status, "recurring");
  update(first, { caseIds: verification.caseIds, fixedRevision, verification, resolved: true });
  assert.equal(command("read", { id: second.id }).status, "recurring");
  const pending = record({ attempt: "third", classification: "unknown", cause: "unknown" });
  assert.throws(() => update(pending, { fixedRevision, resolved: true }), /classify/);
  const corrected = update(pending, {
    classification: "avoidable-correction",
    cause: "skipped-check",
  });
  assert.equal(corrected.coverageRequired, true);
});

test("legacy layout and historical notes stay byte-identical when adding a verified lesson", (t) => {
  const { command, file, record } = fixture(t);
  fs.mkdirSync(file("sessions"), { recursive: true });
  const dated = file("sessions/20010102-digest.md");
  fs.writeFileSync(dated, "Permission was granted once.\n");
  fs.writeFileSync(file("MEMORY.md"), "Earlier notes\n");
  record();
  command("lesson", lesson);
  assert.equal(fs.existsSync(file(".layout")), false);
  assert.equal(fs.readFileSync(dated, "utf8"), "Permission was granted once.\n");
  assert.match(fs.readFileSync(file("MEMORY.md"), "utf8"), /^Earlier notes\n/);
  assert.doesNotMatch(JSON.stringify(command("brief", query)), /granted/);
});

test("the CLI brief keeps every required check even when incident summaries are capped", (t) => {
  const { record, update, p } = fixture(t);
  const first = record({ classification: "avoidable-correction" });
  const exception = { owner: "Avery", reason: "Awaiting fixture", reviewPoint: "next build" };
  update(first, { exception });
  for (let i = 0; i < 6; i++) {
    record({
      attempt: "export/" + (i + 2),
      caseIds: ["export-column", "exports.team"],
    });
  }
  const brief = (fields) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [join(import.meta.dirname, "teamlead-v2/tl.mjs"), "memory", "brief"],
        {
          cwd: p.root,
          input: JSON.stringify({ ...query, ...fields }),
          encoding: "utf8",
          stdio: "pipe",
        },
      ),
    );
  const initial = brief({});
  assert.equal(initial.incidents.length, 5);
  assert.equal(initial.omitted.incidents, 2);
  assert.ok(initial.checks.unresolved.some((r) => r.missing.includes("exports.team")));
  const { checks } = brief({ projectCaseIds: ["exports.team"] });
  assert.deepEqual(checks.caseIds.sort(), ["export-column", "export-removal", "exports.team"]);
  assert.equal(checks.unresolved.length, 1);
  assert.equal(checks.unresolved[0].id, first.id);
  assert.deepEqual(checks.unresolved[0].exception, exception);
  assert.deepEqual(brief({ paths: ["other"] }).checks.caseIds, []);
});

test("late classification retains coverage known at occurrence even after cause edits", (t) => {
  const { record, update, command } = fixture(t);
  const covered = update(record(), {
    caseIds: verification.caseIds,
    verification,
    fixedRevision,
    resolved: true,
  });
  for (const cause of ["unknown", "wrong"]) {
    const next = record({ attempt: cause, cause, classification: "unknown" });
    const classified = update(next, { cause: source.cause, classification: "defect" });
    const renamed = update(classified, { cause: "incomplete schema" });
    for (const row of [classified, renamed]) {
      assert.equal(row.status, "reopened");
      assert.equal(row.reopenedFrom, covered.id);
      assert.deepEqual(row.missedCaseIds, verification.caseIds);
      assert.ok(row.coverageRequired);
    }
    assert.throws(
      () => update(renamed, { caseIds: verification.caseIds, verification }),
      /Diagnose/,
    );
    assert.deepEqual(command("read", { id: next.id }).missedCaseIds, verification.caseIds);
  }
  const later = fixture(t);
  const first = later.record();
  const unknown = later.record({ attempt: "later", cause: "unknown", classification: "unknown" });
  later.update(first, {
    caseIds: verification.caseIds,
    verification,
    fixedRevision,
    resolved: true,
  });
  assert.equal(
    later.update(unknown, { classification: "defect", cause: source.cause }).status,
    "recurring",
  );
});

test("legacy and partially scoped index lessons block contradictory publication and retrieval", (t) => {
  for (const scope of ["global", { paths: ["src"] }, { version: "2" }]) {
    const { p, command } = fixture(t);
    const line =
      "<!-- tl:lesson " + JSON.stringify({ key: lesson.key, value: "Remove team", scope }) + " -->";
    memory(p, "write", "MEMORY.md", "new", line);
    assert.throws(() => command("lesson", lesson), /Conflicting/);
    const other = fixture(t);
    other.command("lesson", lesson);
    const index = memory(other.p, "read");
    memory(other.p, "write", "MEMORY.md", index.revision, index.content + line);
    assert.deepEqual(other.command("brief", query).conflicts, [lesson.key]);
  }
});

test("safety remains visible through flaky checks and incident summaries reject pasted credentials", (t) => {
  const { record, update, command } = fixture(t);
  const fake = "x".repeat(44);
  for (const value of [
    "xoxb-" + fake,
    "sk_live_" + fake,
    "AIza" + fake,
    "glpat-" + fake,
    "npm_" + fake,
    "eyJ" + fake + "." + fake + "." + fake,
    '"password": "x"',
  ]) {
    assert.throws(() => record({ observed: value }), /sanitized/);
    assert.throws(() => command("lesson", { ...lesson, value }), /sanitized/);
  }
  const safety = record({
    classification: "safety",
    observed: "GET /api/export returned 500 count=3 order=asc",
  });
  for (let i = 0; i < 5; i++) record({ attempt: "flaky" + i, classification: "flaky-check" });
  assert.equal(command("brief", query).incidents[0].id, safety.id);
  const outage = record({ attempt: "offline", classification: "infrastructure" });
  assert.equal(update(outage, { resolved: true }).status, "resolved");
});

test("project identity survives a move and damaged incidents identify only their file", (t) => {
  const { p, record, command } = fixture(t);
  const row = record();
  command("lesson", lesson);
  const moved = p.root + "-moved";
  fs.renameSync(p.root, moved);
  t.after(() => fs.rmSync(moved, { recursive: true, force: true }));
  const projectAfterMove = project(moved);
  assert.equal(memoryCommand(projectAfterMove, "read", { id: row.id }).id, row.id);
  assert.equal(memoryCommand(projectAfterMove, "brief", query).lessons.length, 1);
  fs.writeFileSync(join(moved, ".teamlead/memory/incidents", row.id + ".json"), "broken");
  assert.throws(() => memoryCommand(projectAfterMove, "list"), new RegExp(row.id));
});

test("matching revision preserves passing proof and recurrence can accept a tracked exception", (t) => {
  const { record, update } = fixture(t);
  const verified = update(record(), { verification, caseIds: verification.caseIds });
  assert.ok(update(verified, { fixedRevision, resolved: true }).covered);
  const first = update(record({ attempt: "other", cause: "other" }), {
    fixedRevision,
    resolved: true,
  });
  record({ attempt: "again", cause: "other" });
  const exception = { owner: "owner", reason: "waiting", reviewPoint: "next" };
  const reopened = update(first, { exception });
  assert.deepEqual(reopened.unresolvedException, exception);
  assert.equal(reopened.resolved, false);
});

test("CLI handoff retains board context when incident storage is busy or damaged", (t) => {
  const { p, record, file } = fixture(t);
  const row = record({ classification: "safety" });
  const handoff = () =>
    JSON.parse(
      execFileSync(process.execPath, [join(import.meta.dirname, "teamlead-v2/tl.mjs"), "handoff"], {
        cwd: p.root,
        encoding: "utf8",
        stdio: "pipe",
      }),
    );
  const healthy = handoff();
  assert.equal(healthy.incidents.unresolved[0].id, row.id);
  const check = () => {
    const report = handoff();
    assert.deepEqual(report.git, healthy.git);
    assert.equal(report.incidents.unavailable, true);
    assert.equal(report.incidents.unresolved, undefined);
    assert.ok(!JSON.stringify(report).includes("private transcript"));
  };
  locked(p, check);
  fs.writeFileSync(file("incidents/" + row.id + ".json"), "private transcript");
  check();
});
test("a correction between protected causes cannot discard either missed check", (t) => {
  const { record, update, command } = fixture(t);
  const protect = (cause) => {
    const caseIds = ["check." + cause];
    return update(record({ cause, attempt: cause }), {
      caseIds,
      verification: { ...verification, caseIds },
      fixedRevision,
      resolved: true,
    });
  };
  const a = protect("a"),
    b = protect("b");
  const next = update(record({ cause: "a", attempt: "third" }), { cause: "b" });
  const caseIds = [...a.caseIds, ...b.caseIds];
  assert.deepEqual(next.missedCaseIds, caseIds);
  assert.deepEqual(command("read", { id: next.id }).missedCaseIds, caseIds);
  assert.throws(
    () =>
      update(next, {
        diagnosis: "omitted",
        fixedRevision,
        caseIds: a.caseIds,
        verification: a.verification,
        resolved: true,
      }),
    /Diagnose|Coverage/,
  );
  const done = update(next, {
    diagnosis: "fixture omitted both",
    caseIds,
    verification: { ...verification, caseIds },
    fixedRevision,
    resolved: true,
  });
  assert.ok(done.covered);
  assert.deepEqual(record({ attempt: "fourth", cause: "b" }).missedCaseIds, caseIds);
});

test("credential assignments are refused without blocking normal path aliases or counters", (t) => {
  const { record, command } = fixture(t);
  for (const name of [
    "aws_secret_access_key",
    "Db_PwD",
    "AWS_SECRET_ACCESS_KEY",
    "STRIPE_KEY",
    "DB_PASS",
    "PRIVATE_KEY",
    "SERVICE_TOKEN",
    "API_SECRET_ID",
  ]) {
    const value = "Failure " + name + "=synthetic";
    assert.throws(() => record({ observed: value }), /sanitized/);
    assert.throws(() => command("lesson", { ...lesson, value }), /sanitized/);
  }
  for (const value of [
    "private@example.org",
    "GET /Volumes/work/private",
    "GET /Users/me/secret",
    "Basic c3ludGhldGljOnRlc3Q=",
  ])
    assert.throws(() => record({ observed: value }), /sanitized/);
  const paths = ["apps/mobile/assets/icons/issue@2x.png", "patches/miniflare@4.0.patch"];
  const scope = { ...query, paths };
  record({
    paths,
    evidence: paths[0],
    observed:
      "Basic validation failed, basic functionality is broken, GET /home returned 500, basic authentication failed count=3 LIMIT=5",
  });
  command("lesson", { ...lesson, scope, evidence: paths[1] });
  const brief = command("brief", scope);
  assert.equal(brief.incidents.length, 1);
  assert.equal(brief.lessons.length, 1);
});

test("the supervision file contains only current session counts and cannot block a stop", (t) => {
  const { p } = fixture(t);
  const run = (lead, args, input) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [fileURLToPath(new URL("./teamlead-v2/tl.mjs", import.meta.url)), ...args],
        {
          env: { ...process.env, T3CODE_THREAD_ID: lead },
          cwd: p.root,
          input: JSON.stringify(input),
          encoding: "utf8",
        },
      ),
    );
  const binding = { environment: "one", project: "repo", lead: "alpha" };
  const init = { ...binding, op: "init", key: "start", rev: 0, goal: "private goal" };
  run("alpha", ["event"], init);
  run("beta", ["event"], { ...init, lead: "beta" });
  const { incidentSession, session } = run("alpha", ["controls"]);
  assert.match(incidentSession, /^[a-f0-9]{64}\//);
  const file = join(p.root, ".teamlead/v2/supervision.json");
  const read = () => JSON.parse(fs.readFileSync(file));
  const row = run("alpha", ["memory", "incident", "record"], {
    ...source,
    session: incidentSession,
    caseIds: verification.caseIds,
  });
  assert.deepEqual(read().incidents, { total: 1, unresolved: 1, missed: 0 });
  run("alpha", ["memory", "incident", "update"], {
    id: row.id,
    revision: row.revision,
    reviewer: "Morgan",
    reason: "Checked fixture",
    fixedRevision,
    verification,
    resolved: true,
  });
  assert.deepEqual(read().tests, { passed: 1, failed: 0 });
  assert.equal(read().incidents.unresolved, 0);
  run("alpha", ["memory", "incident", "record"], {
    ...source,
    session: incidentSession,
    attempt: "again",
  });
  assert.deepEqual(read().incidents, { total: 2, unresolved: 1, missed: 1 });
  run("alpha", ["memory", "incident", "record"], {
    ...source,
    session: incidentSession,
    attempt: "noise",
    classification: "preference",
  });
  const other = run("beta", ["sessions"]).find((r) => r.lead === "beta");
  assert.equal(
    JSON.parse(fs.readFileSync(join(p.root, ".teamlead/v2/sessions", other.id, "supervision.json")))
      .incidents.total,
    0,
  );
  const pause = { ...binding, session, op: "pause", key: "pause", rev: 1, reason: "owner" };
  run("alpha", ["event"], pause);
  const data = read();
  assert.equal(data.revision, 2);
  assert.equal(data.session, session);
  assert.equal(data.incidents.total, 2);
  assert.doesNotMatch(JSON.stringify(data), /Avery|Missing team|fixture|private goal|Morgan/);
  assert.ok(fs.statSync(file).size < 4096);
  run("alpha", ["event"], pause);
  assert.deepEqual(read(), data);
  fs.unlinkSync(file);
  fs.symlinkSync(join(p.root, ".teamlead/v2/board.json"), file);
  assert.equal(
    run("alpha", ["event"], { ...pause, op: "halt", rev: 2, key: "halt" }).phase,
    "halt",
  );
  assert.equal(run("alpha", ["show"]).phase, "halt");
});

const correction = {
  classification: "avoidable-correction",
  caseIds: verification.caseIds,
  lesson: "Keep the team column",
};
const covered = { fixedRevision, verification, resolved: true };
const topic = { path: "topics/learned.md", revision: "new", reviewer: "Morgan" };
const snapshot = (dir) =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort()
    .map((name) => [name, fs.readFileSync(name, "utf8")]);

test("a covered correction becomes a scoped candidate and reaches briefs only after review", (t) => {
  const { p, record, update, command, file } = fixture(t);
  const row = record(correction);
  assert.deepEqual(command("candidates").candidates, []);
  assert.match(command("candidates").excluded[0].reason, /no passing check/);
  update(row, covered);
  const before = snapshot(p.root);
  const { candidates, checks } = command("candidates", { projectCaseIds: verification.caseIds });
  assert.deepEqual(snapshot(p.root), before);
  const [item] = candidates;
  assert.equal(candidates.length, 1);
  assert.equal(item.status, "needs-review");
  assert.equal(item.value, correction.lesson);
  assert.deepEqual(item.scope, query);
  assert.deepEqual(item.caseIds, verification.caseIds);
  assert.deepEqual(checks.caseIds, verification.caseIds);
  assert.ok(fs.existsSync(join(p.root, item.evidence)));
  assert.deepEqual(command("brief", query).lessons, []);
  assert.throws(() => command("promote", { ...topic, id: item.id, reviewer: undefined }));
  assert.throws(() => command("promote", { ...topic, id: item.id, value: "Edited" }), /fields/);
  assert.throws(() => command("promote", { ...topic, id: "0".repeat(64) }), /changed candidate/);
  assert.equal(fs.existsSync(file("topics")), false);
  command("promote", { ...topic, id: item.id });
  const [lesson] = command("brief", query).lessons;
  assert.equal(lesson.value, item.value);
  assert.equal(lesson.evidence, item.evidence);
  assert.match(memory(p, "read", topic.path).content, /"verifiedBy":"Morgan"/);
  assert.deepEqual(command("brief", { ...query, version: "3" }).lessons, []);
  assert.deepEqual(command("candidates").candidates, []);
  assert.equal(command("candidates").excluded[0].reason, "already published");
});

test("infrastructure, unknown causes, owner decisions and sparse defects produce no candidate", (t) => {
  const { record, update, command } = fixture(t);
  const classes = [
    "infrastructure",
    "unknown",
    "flaky-check",
    "approval",
    "preference",
    "new-requirement",
    "missing-credential",
    "false-alarm",
  ];
  for (const classification of classes)
    record({ classification, attempt: classification, lesson: "Do not learn this" });
  const single = record({ caseIds: verification.caseIds });
  record({ sourceEvent: "reminder", caseIds: verification.caseIds });
  update(record({ sourceEvent: "reminder", caseIds: verification.caseIds }), covered);
  const sparse = command("candidates");
  assert.deepEqual(sparse.candidates, []);
  assert.deepEqual(
    sparse.excluded.map((entry) => entry.reason),
    [...classes, "single occurrence"],
  );
  assert.ok(sparse.excluded.at(-1).ids.includes(single.id));
  const repeat = record({
    attempt: "second",
    sourceEvent: "owner-2",
    caseIds: verification.caseIds,
    paths: ["src/csv"],
  });
  assert.deepEqual(command("candidates").candidates, []);
  update(repeat, { ...covered, diagnosis: "Fixture skipped CSV" });
  const [item] = command("candidates").candidates;
  assert.equal(item.occurrences, 2);
  assert.equal(item.value, source.expected);
  assert.deepEqual(item.scope.paths, ["src/csv", "src/export"]);
  const other = record({ attempt: "third", version: "3", caseIds: verification.caseIds });
  update(other, { ...covered, diagnosis: "New version" });
  assert.equal(command("candidates").excluded.at(-1).reason, "single occurrence");
});

test("a recurrence withdraws the candidate and invalidates an earlier review", (t) => {
  const { record, update, command } = fixture(t);
  update(record(correction), covered);
  const [first] = command("candidates").candidates;
  const again = record({
    ...correction,
    attempt: "again",
    sourceEvent: "owner-2",
    provider: "other",
  });
  assert.equal(again.status, "reopened");
  assert.deepEqual(command("candidates").candidates, []);
  assert.throws(() => command("promote", { ...topic, id: first.id }), /changed candidate/);
  update(again, { ...covered, diagnosis: "Check skipped CSV" });
  const [next] = command("candidates").candidates;
  assert.notEqual(next.id, first.id);
  assert.equal(next.occurrences, 2);
  assert.equal(next.scope.provider, undefined);
  assert.throws(() => command("promote", { ...topic, id: first.id }), /changed candidate/);
  command("promote", { ...topic, id: next.id });
  assert.equal(command("brief", { ...query, provider: "third" }).lessons.length, 1);
});

test("contradictory candidates and lessons are held until a reviewer resolves them", (t) => {
  const { p, record, update, command } = fixture(t);
  update(record(correction), covered);
  const other = record({ ...correction, attempt: "two", cause: "reversed", lesson: "Drop team" });
  update(other, covered);
  const listed = command("candidates").candidates;
  assert.equal(listed.length, 2);
  for (const item of listed) {
    assert.equal(item.status, "conflicting");
    assert.throws(() => command("promote", { ...topic, id: item.id }), /Conflicting/);
  }
  assert.deepEqual(listed[0].conflicts, [{ candidate: listed[1].id }]);
  update(command("read", { id: other.id }), { classification: "new-requirement" });
  const [item] = command("candidates").candidates;
  assert.equal(item.status, "needs-review");
  memory(
    p,
    "write",
    "topics/old.md",
    "new",
    "<!-- tl:lesson " + JSON.stringify({ key: item.key, value: "Drop team" }) + " -->",
  );
  const [held] = command("candidates").candidates;
  assert.deepEqual(held.conflicts, [{ path: "topics/old.md", line: 1 }]);
  assert.throws(() => command("promote", { ...topic, id: held.id }), /Conflicting/);
  assert.equal(memory(p, "read", "topics/old.md").content.includes("superseded"), false);
});

test("one cause with two explicit lessons needs a decision before either is published", (t) => {
  const { record, update, command } = fixture(t);
  const first = update(record(correction), covered);
  const other = { attempt: "two", sourceEvent: "owner-2", lesson: "Drop team" };
  update(record({ ...correction, ...other }), {
    ...covered,
    diagnosis: "Omitted",
  });
  assert.deepEqual(
    command("candidates").candidates.map((item) => item.status),
    ["conflicting", "conflicting"],
  );
  update(first, { lesson: "Drop team" });
  assert.deepEqual(
    command("candidates").candidates.map((item) => [item.value, item.status, item.occurrences]),
    [["Drop team", "needs-review", 2]],
  );
});

test("a retired lesson returns for review only after a newer covered occurrence", (t) => {
  const { p, record, update, command } = fixture(t);
  update(record(correction), covered);
  const { revision } = command("promote", { ...topic, id: command("candidates").candidates[0].id });
  command("retire", {
    path: topic.path,
    revision,
    line: 1,
    reviewer: "Morgan",
    reason: "Requirement changed",
  });
  assert.deepEqual(command("candidates").candidates, []);
  assert.equal(command("candidates").excluded[0].reason, "retired by review");
  const history = memory(p, "read", topic.path).content;
  update(record({ ...correction, attempt: "later" }), { ...covered, diagnosis: "Returned" });
  assert.equal(command("candidates").candidates.length, 1);
  assert.equal(memory(p, "read", topic.path).content, history);
});

test("candidates and outcomes omit observations, people and session identity", (t) => {
  const { record, update, command, p } = fixture(t);
  assert.throws(() => record({ ...correction, lesson: "user: raw transcript" }), /sanitized/);
  assert.throws(() => record({ ...correction, lesson: "DB_PASS=synthetic" }), /sanitized/);
  const row = record(correction);
  assert.throws(() => update(row, { lesson: "assistant: raw transcript" }), /sanitized/);
  update(row, covered);
  assert.doesNotMatch(
    JSON.stringify(command("candidates")),
    /Missing team|Owner restored|Avery|Morgan|team\/one|owner-1/,
  );
  const other = fixture(t);
  fs.cpSync(join(p.root, ".teamlead"), join(other.p.root, ".teamlead"), { recursive: true });
  assert.throws(() => other.command("candidates"), /Cannot verify/);
});

test("the CLI derives reviewable lessons and model history from a completed assignment", (t) => {
  const { p } = fixture(t);
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.org", ...args], {
      cwd: p.root,
      encoding: "utf8",
    }).trim();
  git("commit", "-q", "--allow-empty", "-m", "base");
  const base = git("rev-parse", "HEAD");
  const run = (args, input) =>
    JSON.parse(
      execFileSync(process.execPath, [join(import.meta.dirname, "teamlead-v2/tl.mjs"), ...args], {
        env: { ...process.env, T3CODE_THREAD_ID: "alpha" },
        cwd: p.root,
        input: JSON.stringify(input ?? {}),
        encoding: "utf8",
        stdio: "pipe",
      }),
    );
  const target = { providerInstanceId: "test", model: "demo", options: { effort: "high" } };
  const catalog = {
    providers: [
      {
        providerInstanceId: "test",
        driverKind: "test",
        canRunChildTask: true,
        models: [{ id: "demo", options: [{ id: "effort", values: ["high"] }] }],
      },
      {
        providerInstanceId: "second",
        driverKind: "second",
        canRunChildTask: true,
        models: [{ id: "critic", options: [] }],
      },
    ],
  };
  const third = { providerInstanceId: "third", model: "evaluator", options: {} };
  catalog.providers.push({
    providerInstanceId: third.providerInstanceId, driverKind: "third",
    canRunChildTask: true, models: [{ id: third.model, options: [] }],
  });
  const second = { providerInstanceId: "second", model: "critic", options: {} };
  const binding = { environment: "one", project: p.root, lead: "alpha" };
  let rev = 0;
  let session;
  const event = (op, fields) => {
    const result = run(["event"], { ...binding, session, op, key: op, rev: rev++, ...fields });
    session ??= run(["show"]).history[0].at;
    return result;
  };
  event("init", { goal: "private goal" });
  event("propose", {
    catalog,
    tasks: [
      {
        id: "export",
        title: "private title",
        role: "implementation",
        scope: "src/export",
        checks: "node --test",
        base,
        repository: p.root,
        branch: git("branch", "--show-current"),
        target,
        why: "fit",
      },
      {
        id: "verdict",
        title: "private title",
        role: "review",
        scope: "src/export",
        checks: "read the diff",
        base,
        repository: p.root,
        branch: git("branch", "--show-current"),
        target: second,
        why: "fit",
        deps: ["export"],
      },
      {
        id: "assessment", title: "Evaluate", role: "evaluation", scope: "src/export",
        checks: "confirm report", base, repository: p.root, branch: git("branch", "--show-current"),
        target: third, why: "independent", deps: ["verdict"],
      },
    ],
  });
  event("approve", { proposal: "propose", reason: "Owner approved" });
  event("reserve", {
    key: "first",
    id: "export",
    base,
    proposal: "propose",
    target,
    catalog,
    strategy: "direct",
    why: "fit",
  });
  event("launch", { id: "export", attempt: "first", proposal: "propose", catalog });
  const { clientRequestId } = run(["show"]).tasks[0].attempts[0];
  const { incidentSession } = run(["controls"]);
  const derive = (input) => run(["memory", "incident", "outcomes"], input);
  assert.deepEqual(derive().excluded, [
    { session: incidentSession, task: "export", reason: "not settled" },
  ]);
  event("reconcile", {
    id: "export",
    attempt: "first",
    source: "wake",
    clientRequestId,
    native: {
      taskId: "task-1",
      childThreadId: "child-1",
      childRunId: "run-1",
      status: "completed",
      workState: "result_available",
      hasPendingChildRuns: false,
    },
    commit: base,
    result: "private result",
    executedModel: "demo",
    actualOptions: [{ id: "effort", value: "high" }],
  });
  const evidence = { id: "export", attempt: "first", commit: base };
  event("check", { ...evidence, pass: true, proof: "tests" });
  event("accept", { ...evidence, reason: "verified" });
  const incident = { ...source, ...correction, session: incidentSession, attempt: "first" };
  const reason = () => derive().excluded.find((item) => item.task === "export")?.reason;
  assert.equal(reason(), "no current independent review");
  event("reserve", {
    key: "critique",
    id: "verdict",
    base,
    proposal: "propose",
    target: second,
    catalog,
    strategy: "read",
    why: "fit",
  });
  event("launch", {
    key: "launch-critique",
    id: "verdict",
    attempt: "critique",
    proposal: "propose",
    catalog,
  });
  event("reconcile", {
    key: "reconcile-critique",
    id: "verdict",
    attempt: "critique",
    source: "wake",
    clientRequestId: run(["show"]).tasks[1].attempts[0].clientRequestId,
    native: {
      taskId: "task-2",
      childThreadId: "child-2",
      childRunId: "run-2",
      status: "completed",
      workState: "result_available",
      hasPendingChildRuns: false,
    },
    commit: base,
    result: "private verdict",
    executedModel: "critic",
    actualOptions: {},
  });
  event("review", {
    ...evidence,
    reviewer: "child-2",
    reviewerAttempt: "critique",
    reject: false,
    findings: [],
    proof: "private proof",
    reviewEvidence: { version: 1, verdict: "approve", items: [], checksNotRun: [] },
  });
  const { review, reviewerAttempt, evidenceDigest } = run(["show"]).tasks[1].evaluation;
  const evaluation = { id: "assessment", attempt: "weigh" };
  event("reserve", { key: evaluation.attempt, id: evaluation.id, base, proposal: "propose",
    target: third, catalog, strategy: "inspect", why: "independent" });
  const claim = event("launch", { key: "launch-assessment", ...evaluation, proposal: "propose", catalog });
  event("reconcile", {
    key: "reconcile-assessment", ...evaluation, source: "wake", clientRequestId: claim.clientRequestId,
    native: { taskId: "task-3", childThreadId: "child-3", childRunId: "run-3",
      status: "completed", workState: "result_available", hasPendingChildRuns: false },
    commit: base, executedModel: third.model,
    result: JSON.stringify({ review, reviewerAttempt, evidenceDigest, commit: base,
      priorities: [], proof: "inspected the reported evidence" }),
  });
  assert.equal(run(["show"]).tasks[1].evaluation.status, "complete");
  assert.equal(reason(), undefined);
  const row = run(["memory", "incident", "record"], incident);
  run(["memory", "incident", "record"], { ...incident, sourceEvent: "reminder" });
  run(["memory", "incident", "record"], incident);
  assert.deepEqual(derive().unlabeled, [{ session: incidentSession, task: "export" }]);
  const labels = [{ session: incidentSession, task: "export", complexity: "high" }];
  const { history, excluded, unlinkedIncidents } = derive({ labels });
  assert.equal(history.length, 1);
  const [{ id, ...outcome }] = history;
  assert.match(id, /^[a-f0-9]{64}$/);
  assert.deepEqual(outcome, {
    verified: true,
    role: "implementation",
    complexity: "high",
    providerInstanceId: "test",
    model: "demo",
    options: { effort: "high" },
    outcome: "accepted",
    corrections: 0,
    avoidableInterventions: 1,
    costUsd: null,
  });
  assert.deepEqual(unlinkedIncidents, []);
  assert.deepEqual(excluded, [
    { session: incidentSession, task: "verdict", reason: "no independent check of this role" },
    { session: incidentSession, task: "assessment", reason: "no independent check of this role" },
  ]);
  assert.doesNotMatch(JSON.stringify(history), /private|child-1|alpha/);
  const selected = run(["select"], {
    catalog,
    role: "implementation",
    complexity: "high",
    history: [...history, ...history],
  });
  assert.equal(selected.stats.sampleSize, 1);
  assert.equal(selected.stats.sufficient, false);
  assert.equal(selected.stats.costUsd, null);
  assert.equal(selected.stats.unpriced, 1);
  run(["memory", "incident", "update"], {
    id: row.id,
    revision: row.revision,
    reviewer: "Morgan",
    reason: "Checked fixture",
    ...covered,
  });
  assert.equal(run(["memory", "incident", "candidates"]).candidates.length, 0);
});

const retire = (command, revision, line = 1) =>
  command("retire", {
    path: topic.path,
    revision,
    line,
    reviewer: "Morgan",
    reason: "Requirement changed",
  });

test("changing the cause, tested revision or evidence of any occurrence voids an old approval", (t) => {
  const { command, record, update } = fixture(t);
  const first = update(record(correction), covered);
  update(record({ ...correction, attempt: "two" }), { ...covered, diagnosis: "Skipped CSV" });
  const current = () => command("candidates").candidates[0].id;
  const seen = [current()];
  const review = (changes) => {
    update(command("read", { id: first.id }), changes);
    const [old, next] = [seen.at(-1), current()];
    assert.ok(!seen.includes(next));
    seen.push(next);
    assert.throws(() => command("promote", { ...topic, id: old }), /changed candidate/);
  };
  const other = "b".repeat(40);
  review({ fixedRevision: other, verification: { ...verification, revision: other } });
  review({ verification: { ...verification, revision: other, evidence: "runs/second" } });
  review({ cause: "reworded", ...covered });
  assert.equal(current(), seen.at(-1));
  command("promote", { ...topic, id: seen.at(-1) });
  assert.equal(command("brief", query).lessons.length, 1);
});

test("opposing expectations for one cause are held until a reviewer writes one lesson", (t) => {
  const { command, record, update } = fixture(t);
  const facts = { classification: "avoidable-correction", caseIds: verification.caseIds };
  const first = update(record(facts), covered);
  const other = { attempt: "two", sourceEvent: "owner-2", expected: "Remove team" };
  const second = update(record({ ...facts, ...other }), {
    ...covered,
    diagnosis: "Skipped CSV",
  });
  const listed = () => command("candidates").candidates;
  assert.deepEqual(
    listed().map((item) => [item.value, item.status]),
    [
      ["Include team", "conflicting"],
      ["Remove team", "conflicting"],
    ],
  );
  for (const { id } of listed())
    assert.throws(() => command("promote", { ...topic, id }), /Conflicting/);
  // A lesson on one occurrence does not answer the opposite expectation of the other.
  const written = update(first, { lesson: "Keep the team column" });
  assert.equal(listed().length, 2);
  assert.ok(listed().every((item) => item.status === "conflicting"));
  update(second, { lesson: written.lesson });
  assert.deepEqual(
    listed().map((item) => [item.value, item.status, item.occurrences]),
    [["Keep the team column", "needs-review", 2]],
  );
});

test("matching expectations share the lesson written for one of them", (t) => {
  const { command, record, update } = fixture(t);
  update(record({ ...correction, lesson: undefined }), covered);
  update(record({ ...correction, attempt: "two" }), { ...covered, diagnosis: "Skipped CSV" });
  assert.deepEqual(
    command("candidates").candidates.map((item) => [item.value, item.status]),
    [[correction.lesson, "needs-review"]],
  );
});

test("the same words under another key neither publish a candidate nor settle its conflict", (t) => {
  const { command, record, update } = fixture(t);
  const listed = () => command("candidates").candidates;
  const { revision } = command("lesson", { ...lesson, key: "other", value: "Include team" });
  const facts = { classification: "avoidable-correction", caseIds: verification.caseIds };
  update(record(facts), covered);
  assert.deepEqual(
    listed().map((item) => [item.value, item.status]),
    [["Include team", "needs-review"]],
  );
  const opposite = { attempt: "two", sourceEvent: "owner-2", expected: "Remove team" };
  update(record({ ...facts, ...opposite }), { ...covered, diagnosis: "Skipped CSV" });
  assert.deepEqual(
    listed().map((item) => [item.value, item.status, item.conflicts.length]),
    [
      ["Include team", "conflicting", 1],
      ["Remove team", "conflicting", 1],
    ],
  );
  for (const { id } of listed())
    assert.throws(() => command("promote", { ...topic, id }), /Conflicting/);
  // Under the candidate's own key the lesson is published, and the opposite stays held.
  const { key } = listed()[0];
  command("lesson", { ...lesson, revision, key, value: "Include team" });
  assert.deepEqual(
    listed().map((item) => [item.value, item.status]),
    [["Remove team", "conflicting"]],
  );
  assert.ok(command("candidates").excluded.some((entry) => entry.reason === "already published"));
  // A lesson for another version does not publish this one.
  const other = fixture(t);
  other.update(other.record(facts), covered);
  other.command("lesson", {
    ...lesson,
    key,
    value: "Include team",
    scope: { ...query, version: "3" },
  });
  assert.equal(other.command("candidates").candidates[0].status, "needs-review");
});

// A board with one retried assignment and one that reuses an identifier.
const boardAt = "2026-01-02T03:04:05.678Z";
function boardFixture(t, name = "board.json") {
  const tools = fixture(t);
  const binding = { environment: "local", project: "repo", lead: "lead" };
  const id = bindingId(binding);
  const run = (key) => ({ key, taskId: key + "-task", runId: key + "-native" });
  const attempts = [
    { ...run("a-run"), followups: [{ taskId: "a+2-task", runId: "a+2-native" }] },
    run("a-again"),
  ];
  const tasks = [
    { id: "a", attempts },
    { id: "b", attempts: [{ ...run("b-run"), taskId: "a-run" }] },
    { id: "c", attempts: [run("c-run")] },
  ];
  const file = join(tools.p.root, ".teamlead/v2/sessions", id, name);
  fs.mkdirSync(join(file, ".."), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...binding, history: [{ at: boardAt }], tasks }));
  const facts = { session: id + "/" + boardAt, caseIds: verification.caseIds };
  const record = (attempt, changes) => tools.record({ ...facts, attempt, ...changes });
  const counts = () => tools.command("list").map((row) => row.independentOccurrences);
  return { ...tools, record, counts };
}

test("one source event under a reservation and its native IDs is one occurrence", (t) => {
  const archive = "history/" + boardAt.replaceAll(":", "-") + ".json";
  for (const name of ["board.json", archive]) {
    const { command, record, update, counts } = boardFixture(t, name);
    record("c-run");
    record("c-run-native");
    const last = record("c-run-task");
    assert.deepEqual([last.status, last.coverageRequired], ["new", false]);
    assert.deepEqual(counts(), [1, 1, 1]);
    update(last, covered);
    assert.deepEqual(command("candidates").candidates, []);
    assert.equal(command("candidates").excluded[0].reason, "single occurrence");
    // Another delivery of the same event after the fix is not a missed regression.
    assert.equal(record("c-run", { evidence: source.evidence }).duplicate, true);
    // The board proves these are other attempts, so the shared event counts for each.
    record("a-again-task");
    assert.deepEqual(counts(), [2, 2, 2, 2]);
    update(record("a+2-task"), { ...covered, diagnosis: "Skipped CSV" });
    assert.deepEqual(counts(), [3, 3, 3, 3, 3]);
    assert.equal(command("candidates").candidates[0].occurrences, 3);
  }
});

test("a late alias of a covered event is not a recurrence but a new event is", (t) => {
  const { record, update } = boardFixture(t);
  update(record("c-run"), covered);
  const alias = record("c-run-task");
  assert.deepEqual([alias.status, alias.independentOccurrences], ["new", 1]);
  assert.equal(record("c-run-native", { sourceEvent: "owner-2" }).status, "reopened");
  assert.equal(record("a-again").status, "reopened");
});

test("an identifier no board can place never adds a lesson occurrence or drops coverage", (t) => {
  // Two attempts use a-run, so it names neither of them.
  const { command, record, update, counts } = boardFixture(t);
  record("c-run");
  update(record("a-run"), covered);
  assert.deepEqual(counts(), [2, 2]);
  assert.equal(command("candidates").excluded[0].reason, "single occurrence");
  // An unknown alias cannot join two attempts that the board tells apart.
  update(record("a-again"), { ...covered, diagnosis: "Skipped CSV" });
  assert.equal(command("candidates").candidates[0].occurrences, 2);

  const missing = fixture(t);
  missing.record({ attempt: "a-run", caseIds: verification.caseIds });
  missing.update(missing.record({ attempt: "native", caseIds: verification.caseIds }), covered);
  assert.deepEqual(missing.command("candidates").candidates, []);
  const facts = { caseIds: verification.caseIds, sourceEvent: "owner-2" };
  missing.update(missing.record({ attempt: "later", ...facts }), {
    ...covered,
    diagnosis: "Skipped CSV",
  });
  assert.equal(missing.command("candidates").candidates[0].occurrences, 2);
  // The same event name in another session is another event.
  const apart = fixture(t);
  apart.record({ caseIds: verification.caseIds });
  apart.update(apart.record({ session: "team/two", caseIds: verification.caseIds }), covered);
  assert.equal(apart.command("candidates").candidates[0].occurrences, 2);
});

// One instant as Core writes it and as other tools or people write it.
const sameInstant = [
  boardAt,
  boardAt.replace("Z", "+00:00"),
  boardAt.replace("Z", "-00:00"),
  boardAt.replace("Z", "+0000"),
  boardAt.replace("Z", "+00"),
  boardAt.replace("678Z", "678000Z"),
  boardAt.toLowerCase(),
  boardAt.replace("T", " "),
  "2026-01-02T05:04:05.678+02:00",
  "2026-01-01T22:04:05.678-05:00",
  "2026-01-02T08:34:05,678+05:30",
];

// The incident commands as an agent runs them, in a separate process with no user settings.
function cli(p) {
  return (action, input = {}) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [join(import.meta.dirname, "teamlead-v2/tl.mjs"), "memory", "incident", action],
        {
          cwd: p.root,
          env: { PATH: process.env.PATH, HOME: p.root },
          input: JSON.stringify(input),
          encoding: "utf8",
          stdio: "pipe",
        },
      ),
    );
}

// Save an incident as an earlier version did, under the session name as delivered.
function store({ command, record, file }, changes, links) {
  const row = record("c-run", { ...changes, sourceEvent: "placeholder" });
  const { source } = command("read", { id: row.id });
  Object.assign(source, { sourceEvent: "owner-1" }, changes);
  const path = file("incidents/" + row.id + ".json");
  const { protections, ...data } = JSON.parse(fs.readFileSync(path, "utf8"));
  const id = hash(
    JSON.stringify([data.project, source.session, source.attempt, source.sourceEvent]),
  );
  fs.rmSync(path);
  fs.writeFileSync(
    file("incidents/" + id + ".json"),
    JSON.stringify({ ...data, id, source, ...(links && { protections: links }) }),
    { mode: 0o600 },
  );
  return command("list").find((item) => item.id === id);
}

test("the CLI counts one event once however its session start is written", (t) => {
  const orders = [
    [sameInstant[0], sameInstant[1]],
    [sameInstant[1], sameInstant[0]],
    [sameInstant[8], sameInstant[9]],
  ];
  for (const [first, second] of orders) {
    const { p, record } = boardFixture(t);
    const run = cli(p);
    const binding = record("placeholder", { classification: "approval" }).session.split("/")[0];
    const facts = { ...source, attempt: "c-run", caseIds: verification.caseIds };
    const deliver = (at, changes) =>
      run("record", { ...facts, session: binding + "/" + at, ...changes });
    const review = ({ id, revision }) =>
      run("update", { id, revision, reviewer: "Morgan", reason: "Verified", ...covered });
    const row = deliver(first);
    assert.equal(row.duplicate, false);
    review(row);
    const again = deliver(second);
    assert.deepEqual(
      [again.duplicate, again.id, again.independentOccurrences, again.status],
      [true, row.id, 1, "resolved"],
    );
    assert.equal(run("list").length, 2);
    const { candidates, excluded } = run("candidates");
    assert.deepEqual(candidates, []);
    assert.equal(excluded.at(-1).reason, "single occurrence");
    // The first delivery stays as written. Its row names the session as Core does.
    const read = run("read", { id: row.id });
    assert.equal(read.source.session, binding + "/" + first);
    assert.equal(read.session, binding + "/" + boardAt);
    assert.throws(() => deliver(second, { observed: "changed" }), /Conflicting source/);
    // A new attempt with its own event is a recurrence and still reaches a lesson.
    const later = deliver(second, { attempt: "a-again", sourceEvent: "owner-2" });
    assert.equal(later.status, "reopened");
    const { id, revision } = later;
    run("update", {
      ...{ id, revision, reviewer: "Morgan", reason: "Verified" },
      ...{ ...covered, diagnosis: "Skipped CSV" },
    });
    const [item] = run("candidates").candidates;
    assert.deepEqual([item.status, item.occurrences], ["needs-review", 2]);
    assert.ok(run("promote", { ...topic, id: item.id }).revision);
  }
});

test("every complete spelling of one session start is one session", (t) => {
  const { command, record, counts } = boardFixture(t);
  const { id, session } = record("c-run");
  const [binding] = session.split("/");
  for (const name of [binding, binding.toUpperCase()])
    for (const at of sameInstant) {
      const row = record("c-run", { session: name + "/" + at });
      assert.deepEqual([row.duplicate, row.id], [true, id], at);
    }
  // A reservation and native IDs are still one attempt when each names the session its way.
  record("c-run-native", { session: binding + "/" + sameInstant[1] });
  record("c-run-task", { session: binding + "/" + sameInstant[8] });
  assert.deepEqual(counts(), [1, 1, 1]);
  assert.deepEqual([...new Set(command("list").map((row) => row.session))], [session]);
  record("a-again-task", { session: binding + "/" + sameInstant[9] });
  assert.deepEqual(counts(), [2, 2, 2, 2]);
});

test("different instants, leads and incomplete session names stay separate", (t) => {
  const { command, record, update } = boardFixture(t);
  const [binding] = record("c-run").session.split("/");
  const names = [
    // The same clock reading in another zone, the next millisecond and another lead.
    binding + "/" + boardAt.replace("Z", "+01:00"),
    binding + "/" + boardAt.replace("Z", "-01:00"),
    binding + "/" + boardAt.replace("678", "679"),
    "f".repeat(64) + "/" + boardAt,
    // Names that do not prove which session they mean.
    binding,
    binding + "/" + boardAt.slice(0, -1),
    binding + "/" + boardAt.slice(0, 16) + "Z",
    binding + "/" + boardAt.replace("678Z", "678001Z"),
    binding + "/" + boardAt.replaceAll(":", "-"),
    binding + "/" + boardAt.replace("Z", "+24:00"),
    binding + "/" + boardAt.replace("Z", " UTC"),
    binding + "/" + boardAt + "/1",
    binding + "/" + Date.parse(boardAt),
    binding.slice(1) + "/" + boardAt,
    boardAt,
    boardAt.replace("Z", "+00:00"),
    "team/" + boardAt,
    "team/" + boardAt.replace("Z", "+00:00"),
    // An impossible date is not the day that a parser would move it to.
    binding + "/2026-03-02T03:04:05.678Z",
    binding + "/2026-02-30T03:04:05.678Z",
    binding + "/2026-01-04T00:00:00.000Z",
    binding + "/2026-01-03T24:00:00.000Z",
  ];
  let last;
  for (const session of names) {
    last = record("c-run", { session });
    assert.equal(last.duplicate, false, session);
    assert.equal(command("read", { id: last.id }).source.session, session);
  }
  assert.equal(new Set(command("list").map((row) => row.session)).size, names.length + 1);
  assert.equal(last.independentOccurrences, names.length + 1);
  update(last, covered);
  assert.equal(command("candidates").candidates[0].occurrences, names.length + 1);
});

test("records stored under two spellings of one session count once and stay readable", (t) => {
  for (const [first, second] of [
    [sameInstant[0], sameInstant[1]],
    [sameInstant[9], sameInstant[0]],
  ])
    for (const attempt of ["c-run", "c-run-native"]) {
      const tools = boardFixture(t);
      const { command, record, update, counts, file } = tools;
      const [binding] = record("c-run", { classification: "approval" }).session.split("/");
      fs.rmSync(file("incidents"), { recursive: true });
      const one = update(store(tools, { session: binding + "/" + first }), covered);
      const links = [{ id: one.id, group: one.group, caseIds: one.caseIds }];
      const stale = { session: binding + "/" + second, attempt };
      const two = store(tools, stale, links);
      assert.notEqual(two.id, one.id);
      const bytes = () =>
        [one, two].map(({ id }) => fs.readFileSync(file("incidents/" + id + ".json"), "utf8"));
      const before = bytes();
      assert.equal(two.status, "new");
      assert.deepEqual([two.reopened, two.missedCaseIds], [undefined, undefined]);
      assert.deepEqual(counts(), [1, 1]);
      // Each stored name still finds its own record, and a third spelling adds none.
      for (const [name, at] of [
        ["c-run", first],
        [attempt, second],
      ])
        assert.equal(record(name, { session: binding + "/" + at }).duplicate, true);
      assert.equal(record("c-run", { session: binding + "/" + sameInstant[8] }).id, one.id);
      assert.deepEqual(bytes(), before);
      update(two, covered);
      assert.deepEqual(command("candidates").candidates, []);
      assert.equal(command("candidates").excluded[0].reason, "single occurrence");
      const next = record("a-again", { sourceEvent: "owner-2" });
      assert.deepEqual([next.status, next.independentOccurrences], ["reopened", 2]);
    }
});

test("a stored second spelling keeps the regression that its first delivery missed", (t) => {
  const tools = boardFixture(t);
  const { record, update } = tools;
  const old = update(record("a-again", { sourceEvent: "owner-0" }), covered);
  const one = record("c-run");
  assert.equal(one.reopenedFrom, old.id);
  update(one, { ...covered, diagnosis: "Skipped CSV" });
  const links = [{ id: one.id, group: one.group, caseIds: one.caseIds }];
  const session = one.session.replace("Z", "+00:00");
  const two = store(tools, { session }, links);
  assert.deepEqual([two.reopenedFrom, two.independentOccurrences], [old.id, 2]);
});

test("a retirement with a missing or altered incident link cannot hide a recurrence", (t) => {
  const { p, command, record, update } = fixture(t);
  update(record(correction), covered);
  const [item] = command("candidates").candidates;
  const { revision } = command("promote", { ...topic, id: item.id });
  retire(command, revision);
  const { content } = memory(p, "read", topic.path);
  const cite = (evidence) => {
    const { revision } = memory(p, "read", topic.path);
    memory(p, "write", topic.path, revision, content.replace(item.evidence, evidence));
    return command("candidates").candidates.map((entry) => entry.status);
  };
  const unrelated = record({ ...correction, attempt: "other", component: "importer" });
  const id = item.evidence.match(/[0-9a-f]{64}/)[0];
  const altered = [
    item.evidence.replace(id, "e".repeat(64)),
    item.evidence.replace(id, id.slice(0, 20)),
    item.evidence.replace(id, id.toUpperCase()),
    item.evidence.replace(id, unrelated.id),
    item.evidence.slice(0, -5),
    item.evidence + "#L1",
    ".teamlead/memory/incidents/",
    "incidents/" + id + ".json",
  ];
  const manual = ["checks/export#1", "docs/incidents/export.md"];
  // Intact and manual evidence both keep the decision while nothing new has happened.
  for (const evidence of [item.evidence, ...manual]) assert.deepEqual(cite(evidence), [], evidence);
  for (const evidence of altered) assert.deepEqual(cite(evidence), ["needs-review"], evidence);
  update(record({ ...correction, attempt: "later" }), { ...covered, diagnosis: "Returned" });
  for (const evidence of [item.evidence, ...altered])
    assert.deepEqual(cite(evidence), ["needs-review"], evidence);
  for (const evidence of manual) assert.deepEqual(cite(evidence), [], evidence);
});

test("a path given as a provider or model never reaches incident summaries", (t) => {
  const { command, record, update, file } = fixture(t);
  const paths = ["C:/Users/Synthetic/work", "org/../private", "org//model", "./model", "D:work"];
  for (const value of paths) {
    assert.throws(() => record({ provider: value }), /provider ID, not a path/);
    assert.throws(() => record({ model: value }), /model ID, not a path/);
    assert.throws(() => command("brief", { ...query, provider: value }), /not a path/);
    const scope = { ...query, provider: value };
    assert.throws(() => command("lesson", { ...lesson, scope }), /not a path/);
  }
  assert.deepEqual(command("list"), []);
  const routes = ["org/model", "openrouter/org/model:free", "vertex/gemini-2.5-pro@001"];
  for (const [index, model] of routes.entries()) {
    const facts = { provider: "openrouter/org", model, attempt: "run" + index, cause: "c" + index };
    const row = record({ ...correction, ...facts });
    assert.deepEqual([row.provider, row.model], ["openrouter/org", model]);
    update(row, covered);
  }
  const { candidates } = command("candidates");
  assert.deepEqual(
    candidates.map((item) => item.scope.provider),
    Array(3).fill("openrouter/org"),
  );
  // A record from an earlier version stays readable without its path.
  const old = record({ ...correction, attempt: "older", cause: "older" });
  update(old, covered);
  const stored = file("incidents/" + old.id + ".json");
  const data = JSON.parse(fs.readFileSync(stored, "utf8"));
  Object.assign(data.source, { provider: paths[0], model: paths[1] });
  fs.writeFileSync(stored, JSON.stringify(data));
  const row = command("read", { id: old.id });
  assert.deepEqual(row.withheld, ["provider", "model"]);
  const views = [row, command("list"), command("candidates"), command("brief", query)];
  assert.doesNotMatch(JSON.stringify(views), /Synthetic|private/);
  assert.equal(command("candidates").candidates.length, 3);
  assert.ok(command("brief", query).incidents.length || command("brief", query).selected.length);
  assert.match(command("candidates").excluded.at(-1).reason, /local path/);
});

test("only a visible, valid retirement of this project's lesson suppresses a candidate", (t) => {
  const { p, command, record, update } = fixture(t);
  update(record(correction), covered);
  const [item] = command("candidates").candidates;
  const { revision } = command("promote", { ...topic, id: item.id });
  retire(command, revision);
  assert.equal(command("candidates").excluded[0].reason, "retired by review");
  const retired = memory(p, "read", topic.path).content.trim();
  const rule = JSON.parse(retired.slice("<!-- tl:lesson ".length, -" -->".length));
  const encode = (changes, retirement) =>
    "<!-- tl:lesson " +
    JSON.stringify({ ...rule, ...changes, retirement: { ...rule.retirement, ...retirement } }) +
    " -->";
  const content = (text) => {
    const { revision } = memory(p, "read", topic.path);
    memory(p, "write", topic.path, revision, text + "\n");
    return command("candidates").candidates.length;
  };
  const scoped = (changes) => encode({ scope: { ...rule.scope, ...changes } });
  for (const text of [
    "```html\n" + retired + "\n```",
    "~~~~\n" + retired + "\n~~~\n" + retired + "\n~~~~",
    "Example:\n\n    " + retired,
    "> " + retired,
    "- ```html\n  " + retired + "\n  ```",
    "1. - ~~~\n  " + retired + "\n  ~~~",
    "<!-- Old example\n" + retired,
    encode({ project: "0".repeat(64) }),
    encode({ project: undefined }),
    encode({ key: "other/behavior" }),
    encode({ verifiedBy: undefined }),
    encode({ evidence: "/etc/hosts" }),
    "<!-- tl:lesson " + JSON.stringify({ ...rule, retirement: undefined }) + " -->",
    encode({ note: "extra" }),
    encode({}, { reviewer: undefined }),
    encode({}, { reason: "" }),
    encode({}, { at: "yesterday" }),
    scoped({ version: "3" }),
    scoped({ provider: "other" }),
    scoped({ paths: ["src/export/csv"] }),
    encode({ scope: undefined }),
  ])
    assert.equal(content(text), 1, text);
  for (const text of [
    retired,
    "```html\nexample\n```\n" + retired,
    "- ```html\n  example\n  ```\n" + retired,
    scoped({ paths: ["src"], provider: undefined }),
  ])
    assert.equal(content(text), 0, text);
  update(record({ ...correction, attempt: "later" }), { ...covered, diagnosis: "Returned" });
  assert.equal(command("candidates").candidates.length, 1);
});

// Record one incident per step and review it. Returns the offered rules as short rows.
function learnFrom({ record, update, command }, steps) {
  const rows = steps.map(([changes, result], index) => {
    const row = record({
      ...correction,
      attempt: "run-" + index,
      sourceEvent: "event-" + index,
      ...changes,
    });
    if (!result) return row;
    const check = { ...verification, caseIds: row.caseIds, result };
    const passed = result === "passed" && { resolved: true, diagnosis: "Skipped CSV" };
    return update(row, { fixedRevision, verification: check, ...passed });
  });
  const { candidates, excluded } = command("candidates");
  const offers = candidates.map(({ value, scope, status }) => [
    value,
    scope.paths.join(),
    scope.provider ?? "any",
    status,
  ]);
  return { rows, candidates, excluded, offers };
}

test("a passing check proves only its own rule, paths and provider", (t) => {
  const tools = fixture(t);
  const { command } = tools;
  const old = {
    lesson: "Use the old schema",
    caseIds: ["exports.old"],
    paths: ["src/old"],
    provider: "legacy",
  };
  const { rows, candidates, excluded, offers } = learnFrom(tools, [
    [old, "failed"],
    [{ lesson: undefined }, "passed"],
  ]);
  assert.deepEqual(offers, [["Include team", "src/export", "test", "needs-review"]]);
  const [item] = candidates;
  assert.deepEqual(item.caseIds, verification.caseIds);
  assert.match(item.evidence, new RegExp(rows[1].id));
  assert.deepEqual(excluded, [{ ids: [rows[0].id], reason: "scope has no passing check" }]);
  command("promote", { ...topic, id: item.id });
  assert.equal(command("brief", query).lessons.length, 1);
  const failed = { ...query, paths: old.paths, provider: "legacy" };
  assert.deepEqual(command("brief", failed).lessons, []);
  assert.deepEqual(command("brief", { ...failed, provider: "test" }).lessons, []);
});

test("a failed rule or path stays out until its own later check passes", (t) => {
  const keep = correction.lesson;
  const legacy = { provider: "legacy" };
  for (const [steps, expected] of [
    // A later pass on the same path and rule answers the failure.
    [
      [[{}, "failed"], [{}, "passed"]],
      [[keep, "src/export", "test", "needs-review"]],
    ],
    // A pass on a narrower path answers the failure only there.
    [
      [[{ paths: ["src"] }, "failed"], [{}, "passed"]],
      [[keep, "src/export", "test", "needs-review"]],
    ],
    // A later failure inside a proven path withdraws that path but not a separate one.
    [
      [
        [{ paths: ["src"] }, "passed"],
        [{ paths: ["src/old"] }, "failed"],
        [{ paths: ["lib"] }, "passed"],
      ],
      [[keep, "lib", "test", "needs-review"]],
    ],
    [
      [
        [{ paths: ["src"] }, "passed"],
        [{ paths: ["src/old"] }, undefined],
        [{ paths: ["src/old"] }, "passed"],
      ],
      [[keep, "src,src/old", "test", "needs-review"]],
    ],
    // Two passing providers do not prove a third that failed.
    [
      [
        [legacy, "failed"],
        [{ provider: "one" }, "passed"],
        [{ provider: "two" }, "passed"],
      ],
      [
        [keep, "src/export", "one", "needs-review"],
        [keep, "src/export", "two", "needs-review"],
      ],
    ],
    // A failed statement for the same scope is not offered but still holds the other one.
    [
      [[{ lesson: "Drop team" }, "failed"], [{}, "passed"]],
      [[keep, "src/export", "test", "conflicting"]],
    ],
    // Separate rules keep separate scopes.
    [
      [[{ paths: ["src/csv"], lesson: "Quote cells" }, "passed"], [{}, "passed"]],
      [
        ["Quote cells", "src/csv", "test", "needs-review"],
        [keep, "src/export", "test", "needs-review"],
      ],
    ],
    // A lesson answers a matching expectation only on a path where the lesson passed.
    [
      [[{ paths: ["src/csv"], lesson: undefined }, "passed"], [{}, "passed"]],
      [
        ["Include team", "src/csv", "test", "needs-review"],
        [keep, "src/export", "test", "needs-review"],
      ],
    ],
    [
      [[{}, "passed"], [{ paths: ["src/old"] }, "failed"]],
      [],
    ],
  ])
    assert.deepEqual(learnFrom(fixture(t), steps).offers, expected);
});

test("a path stays out when a later failure removes the provider that narrowed its lesson", (t) => {
  const any = { provider: undefined };
  const claude = { provider: "claudeAgent" };
  const codex = { provider: "codex" };
  const gemini = { provider: "gemini" };
  const on = (format, by) => ({ paths: ["src/" + format], ...by });
  const start = [
    [on("csv", any), "passed"],
    [on("csv", claude), "failed"],
    [on("json", codex), "passed"],
  ];
  const drop = [on("json", codex), "failed"];
  const keep = (paths, provider) => [correction.lesson, paths, provider, "needs-review"];
  const all = ["claudeAgent", "codex", "gemini"];
  for (const [steps, expected, readers] of [
    // While the provider still has proof, its own scope can keep every path.
    [
      [...start, [on("xml", any), "passed"]],
      [keep("src/csv,src/json,src/xml", "codex")],
      { csv: ["codex"], json: ["codex"], xml: ["codex"] },
    ],
    [[...start, drop], [], {}],
    // The remaining proof names no provider, so the failure on one of them applies again.
    [[...start, drop, [on("xml", any), "passed"]], [keep("src/xml", "any")], { xml: all }],
    // Another provider keeps its narrower scope. The removed one must not leave a shared scope.
    [
      [...start, drop, [on("xml", gemini), "passed"]],
      [keep("src/csv,src/xml", "gemini")],
      { csv: ["gemini"], xml: ["gemini"] },
    ],
    [
      [...start, drop, [on("xml", any), "passed"], [on("yaml", gemini), "passed"]],
      [keep("src/xml", "any"), keep("src/csv,src/xml,src/yaml", "gemini")],
      { csv: ["gemini"], xml: all, yaml: ["gemini"] },
    ],
    // Two removed providers offer the same shared scope once.
    [
      [
        ...start,
        [on("yaml", gemini), "passed"],
        drop,
        [on("yaml", gemini), "failed"],
        [on("xml", any), "passed"],
      ],
      [keep("src/xml", "any")],
      { xml: all },
    ],
    // A later pass for the failed provider restores the path, also in the shared scope.
    [
      [...start, drop, [on("xml", any), "passed"], [on("csv", claude), "passed"]],
      [keep("src/csv,src/xml", "claudeAgent"), keep("src/csv,src/xml", "any")],
      { csv: all, xml: all },
    ],
    [
      [...start, drop, [on("xml", any), "passed"], [on("csv", any), "passed"]],
      [keep("src/csv,src/xml", "any")],
      { csv: all, xml: all },
    ],
    // A pass for a different provider does not answer the failure.
    [
      [...start, drop, [on("xml", any), "passed"], [on("csv", gemini), "passed"]],
      [keep("src/xml", "any"), keep("src/csv,src/xml", "gemini")],
      { csv: ["gemini"], xml: all },
    ],
  ]) {
    const tools = fixture(t);
    const { offers } = learnFrom(tools, steps);
    const sorted = (rows) => rows.toSorted((a, b) => (a.join() < b.join() ? -1 : 1));
    assert.deepEqual(sorted(offers), sorted(expected));
    // A published shared lesson also answers a narrower candidate, so list them again.
    const next = () => tools.command("candidates").candidates[0];
    for (let item = next(), index = 0; item; item = next(), index++)
      tools.command("promote", { ...topic, path: "topics/" + index + ".md", id: item.id });
    for (const format of ["csv", "json", "xml", "yaml"])
      for (const provider of all) {
        const { lessons } = tools.command("brief", { ...query, ...on(format, { provider }) });
        assert.equal(
          lessons.length > 0,
          !!readers[format]?.includes(provider),
          [format, provider, ...expected.flat()].join(" "),
        );
      }
  }
});

test("a reviewer settles a lesson held by an unproven statement", (t) => {
  const tools = fixture(t);
  const { command, update } = tools;
  const { rows, candidates } = learnFrom(tools, [
    [{ lesson: "Drop team" }, "failed"],
    [{}, "passed"],
  ]);
  const [held] = candidates;
  assert.deepEqual(held.conflicts, [{ incident: rows[0].id }]);
  assert.throws(() => command("promote", { ...topic, id: held.id }), /Conflicting/);
  update(rows[0], { lesson: correction.lesson });
  const [item] = command("candidates").candidates;
  assert.deepEqual([item.status, item.conflicts], ["needs-review", []]);
  assert.ok(command("promote", { ...topic, id: item.id }).revision);
});

// Another name for the board session: 08:49 on the next day in a zone ahead of UTC.
const aheadOfUtc = (session) => {
  const [binding, at] = session.split("/");
  const local = new Date(Date.parse(at) + 345 * 60000).toISOString();
  return binding + "/" + local.replace("Z", "+05:45");
};

test("a late alias of an earlier event is neither a recurrence nor newer evidence", (t) => {
  const { command, record, update, p } = boardFixture(t);
  const later = { ...covered, diagnosis: "Skipped CSV" };
  const first = update(record("c-run", correction), covered);
  const next = record("a-again", { ...correction, sourceEvent: "owner-2" });
  assert.equal(next.status, "reopened");
  // The alias keeps the links of its first delivery, which no check had missed.
  const alias = record("c-run-task", { ...correction, session: aheadOfUtc(first.session) });
  assert.deepEqual(
    [alias.duplicate, alias.reopened, alias.missedCaseIds, alias.session],
    [false, undefined, undefined, first.session],
  );
  // Its passing check does not cover the real recurrence.
  update(alias, covered);
  assert.deepEqual(command("candidates").candidates, []);
  update(next, later);
  const [item] = command("candidates").candidates;
  assert.match(item.evidence, new RegExp(next.id));
  retire(command, command("promote", { ...topic, id: item.id }).revision);
  const history = memory(p, "read", topic.path).content;
  const reasons = () => command("candidates").excluded.map((entry) => entry.reason);
  for (const [attempt, sourceEvent] of [
    ["c-run-native", "owner-1"],
    ["a-again-task", "owner-2"],
    ["a-again-native", "owner-2"],
  ]) {
    const row = record(attempt, { ...correction, sourceEvent });
    assert.deepEqual(reasons(), ["retired by review"], attempt);
    update(row, sourceEvent === "owner-2" ? later : covered);
    assert.deepEqual(reasons(), ["retired by review"], attempt);
  }
  assert.equal(memory(p, "read", topic.path).content, history);
  // A new source event on the same attempt is new evidence.
  update(record("a-again-task", { ...correction, sourceEvent: "owner-3" }), later);
  assert.equal(command("candidates").candidates.length, 1);
});

test("a retired lesson returns when no board proves that two names are one event", (t) => {
  const start = (attempt) => {
    const tools = boardFixture(t);
    tools.update(tools.record(attempt, correction), covered);
    const [{ id }] = tools.command("candidates").candidates;
    retire(tools.command, tools.command("promote", { ...topic, id }).revision);
    assert.deepEqual(tools.command("candidates").candidates, []);
    return (name, session) => {
      const row = tools.record(name, { ...correction, ...(session && { session }) });
      tools.update(row, { ...covered, diagnosis: "Skipped CSV" });
      return tools.command("candidates").candidates.length;
    };
  };
  // Two attempts share a-run, an unknown name proves nothing and a-again is another attempt.
  assert.equal(start("a-run")("a-run-native"), 1);
  assert.equal(start("c-run")("unknown"), 1);
  assert.equal(start("c-run")("a-again"), 1);
  const session = bindingId({ environment: "local", project: "repo", lead: "lead" }) + "/";
  assert.equal(start("c-run")("c-run-task", session + boardAt.replace("678", "679")), 1);
  assert.equal(start("c-run")("c-run-task", session + boardAt.replace("Z", "+01:00")), 1);
  assert.equal(start("c-run")("c-run-task", session + boardAt), 0);
});

test("a review of one delivery decides every unreviewed delivery of the same event", (t) => {
  const alarm = { classification: "false-alarm" };
  for (const [first, second] of [
    ["c-run", "c-run-task"],
    ["c-run-native", "c-run"],
  ]) {
    const { command, record, update } = boardFixture(t);
    const kinds = () => command("list").map((row) => row.classification);
    const one = record(first, correction);
    const reviewed = update(one, alarm);
    const two = record(second, { ...correction, cause: "reworded" });
    assert.deepEqual([two.status, two.decisionFrom], ["excluded", one.id]);
    assert.deepEqual(kinds(), ["false-alarm", "false-alarm"]);
    // The delivery stays as written, and coverage cannot be claimed for it.
    assert.equal(
      command("read", { id: two.id }).source.classification,
      correction.classification,
    );
    assert.throws(() => update(two, covered), /cannot count as coverage/);
    // A changed decision follows. A review of the delivery itself takes precedence.
    const changed = update(reviewed, { classification: "defect" });
    assert.deepEqual(kinds(), ["defect", "defect"]);
    update(changed, alarm);
    const own = command("list")[1];
    update(own, { classification: "safety" });
    assert.deepEqual(kinds(), ["false-alarm", "safety"]);
    // Reviews that disagree decide nothing for a third delivery.
    const third = first === "c-run" ? "c-run-native" : "c-run-task";
    assert.equal(record(third, correction).classification, correction.classification);
  }
});

test("a decision applied after coverage keeps every stored delivery readable", (t) => {
  const { command, record, update } = boardFixture(t);
  const one = record("c-run", correction);
  update(record("c-run-task", correction), covered);
  assert.equal(command("candidates").candidates.length, 1);
  update(one, { classification: "false-alarm" });
  const [, alias] = command("list");
  assert.deepEqual([alias.status, alias.verification, alias.resolved], ["excluded", null, false]);
  assert.deepEqual(command("candidates").candidates, []);
  assert.deepEqual(command("status").unresolved, []);
});

test("a review never decides another finding, event, attempt or ambiguous name", (t) => {
  const { record, update } = boardFixture(t);
  update(record("c-run", correction), { classification: "false-alarm" });
  update(record("a-run", correction), { classification: "false-alarm" });
  for (const [attempt, changes] of [
    ["c-run-task", { behavior: "row-loss" }],
    ["c-run-task", { component: "importer", sourceEvent: "owner-1b" }],
    ["c-run-native", { sourceEvent: "owner-2" }],
    ["a-again", {}],
    ["a-run-native", {}],
    ["unknown", {}],
    ["c-run-task", { session: "f".repeat(64) + "/" + boardAt }],
  ]) {
    const row = record(attempt, { ...correction, ...changes });
    assert.equal(row.classification, correction.classification, attempt);
    assert.equal(row.decisionFrom, undefined);
  }
});

test("a retirement needs a real date and evidence from the scope of its lesson", (t) => {
  const { p, command, record, update } = fixture(t);
  update(record(correction), covered);
  const [item] = command("candidates").candidates;
  retire(command, command("promote", { ...topic, id: item.id }).revision);
  const outage = record({
    ...{ attempt: "outage", sourceEvent: "owner-3", classification: "infrastructure" },
    ...{ cause: "outage", paths: ["other"] },
  });
  const { content } = memory(p, "read", topic.path);
  const offered = (from, to) => {
    const { revision } = memory(p, "read", topic.path);
    memory(p, "write", topic.path, revision, content.replace(from, to));
    return command("candidates").candidates.length;
  };
  assert.equal(offered("", ""), 0);
  assert.equal(offered(item.evidence.match(/[0-9a-f]{64}/)[0], outage.id), 1);
  for (const at of ["2026-02-30T00:00:00.000Z", "2026-13-01T00:00:00.000Z", "2026-02-28"])
    assert.equal(offered(/"at":"[^"]+"/, '"at":"' + at + '"'), 1, at);
  assert.equal(offered(/"at":"[^"]+"/, '"at":"2024-02-29T00:00:00.000Z"'), 0);
});
