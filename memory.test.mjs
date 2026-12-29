import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync, execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { locked, memory, project } from "./teamlead-v2/files.mjs";
import { memoryCommand } from "./teamlead-v2/memory.mjs";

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
