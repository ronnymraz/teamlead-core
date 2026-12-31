import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { excerpt, guide, topics } from "./teamlead-v2/startup.mjs";

const cli = fileURLToPath(new URL("./teamlead-v2/tl.mjs", import.meta.url));

test("each operating procedure is available on demand without loading the entire manual", () => {
  const content = (name) => readFileSync(new URL("./teamlead-v2/" + name, import.meta.url), "utf8");
  const book = content("EVENTS.md");
  const skill = content("SKILL.md");
  assert.ok(Buffer.byteLength(skill) < 6000);
  assert.doesNotMatch(skill, /^ +tlv2 (show|memory read|memory list|handoff)$/m);
  const sections = new Set(Object.values(topics).flat());
  for (const [, title] of book.matchAll(/^#{2,3} (.+)$/gm))
    assert.ok(sections.has(title), "unreachable guide section " + title);
  for (const topic of Object.keys(topics)) {
    assert.ok(skill.includes(topic));
    assert.ok(guide(topic).length < book.length / 2);
  }
  assert.match(guide("dispatch"), /clientRequestId/);
  assert.match(guide("recovery"), /cancel/);
  assert.match(guide("delivery"), /approve-landing/);
  assert.doesNotMatch(guide("plan"), /Correction procedure/);
  assert.throws(() => guide("constructor"), /Use guide/);
});

test("startup scopes recovery to the lead, omits history and keeps holds visible", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "teamlead-startup-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd });
  const call = (thread, ...args) =>
    execFileSync(process.execPath, [cli, ...args], {
      cwd, env: { ...process.env, T3CODE_THREAD_ID: thread }, encoding: "utf8", stdio: "pipe",
    });
  const get = (...args) => JSON.parse(call("me", ...args));
  const binding = { lead: "me", environment: "here", project: "fixture" };
  const send = (rev, op, data) => get("event", JSON.stringify({
    ...binding, rev, key: "e" + rev, op, ...data,
  }));
  assert.equal(get("startup").board, null);
  assert.equal(get("startup").correctionLimit, "unlimited");
  assert.deepEqual(get("startup").workflow, { reviewWorkflow: "project", source: "default" });
  send(0, "init", { goal: "private goal" });
  const session = get("startup").board.session;
  assert.equal(get("startup").correctionLimit, "unlimited");
  assert.deepEqual(get("startup").evaluations, { pending: 0, unavailable: 0 });
  send(1, "note", { session, reason: "private note " + "x".repeat(32000) });
  send(2, "halt", { session, reason: "owner requested halt" });
  const raw = call("me", "startup");
  assert.ok(raw.length < 1500);
  assert.doesNotMatch(raw, /private|owner requested/);
  assert.deepEqual(JSON.parse(raw).board, { ...binding, phase: "halt", revision: 3, session });
  assert.equal(JSON.parse(call("other", "startup")).board, null);
  assert.throws(() => call("", "startup"), /specify --session/);
  assert.equal(JSON.parse(call("", "startup", "--session", "legacy")).board.session, session);
  assert.throws(() => get("show", "task", "unknown"), /Unknown task/);
  assert.equal(get("show", "proposal").proposal, null);
  assert.ok(call("me", "show").length > 32000);
  assert.equal(send(3, "close", { session, reason: "owner requested closure" }).occupied, 0);
  assert.equal(get("startup").occupied, 0);
  assert.match(call("me", "board"), /closed .+ occupied 0\//);
  send(0, "init", { session, goal: "new work", key: "new" });
  assert.equal(get("startup").correctionLimit, "unlimited");
});

test("a single long line stays bounded and excerpts preserve exact Unicode text", () => {
  const note = { path: "MEMORY.md", revision: "r", content: "x".repeat(1599) + "🔎more" };
  const page = excerpt(note);
  assert.equal(page.next, 1599);
  const rest = excerpt(note, String(page.next));
  assert.equal(rest.next, null);
  assert.equal(page.text + rest.text, note.content);
  assert.equal(page.revision, note.revision);
  for (const offset of ["1600", "-1", "2.5", "5000"]) assert.throws(() => excerpt(note, offset));
  assert.throws(() => excerpt({ ...note, content: null }), /not found/);
});
