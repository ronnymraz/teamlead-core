import assert from "node:assert/strict";
import test from "node:test";
import { sessionRequests, attention } from "../../examples/outside-agent.mjs";

const api = sessionRequests("env", "project");
const lead = { projectId: "project", threadId: "lead", latestRunId: "run1", status: "running" };
const id = "op-101";

test("launch uses a stable request, explicit project and requested effort", () => {
  const modelSelection = { instanceId: "codex", model: "example", options: { reasoningEffort: "high" } };
  const start = api.start(id, "Quality", "Check the build", { modelSelection, runtimeMode: "approval-required" });
  assert.equal(start.name, "t3_thread_launch");
  assert.deepEqual(start.arguments, {
    environmentId: "env", projectId: "project", clientRequestId: id, title: "Quality",
    message: "$teamlead-v2 Check the build", modelSelection, runtimeMode: "approval-required",
  });
  assert.deepEqual(api.findLaunch(id).arguments, { environmentId: "env", projectId: "project", clientRequestId: id });
  assert.throws(() => api.start(id, "Quality", "Check", { projectId: "other" }));
});

test("active listing includes input waits and monitoring can also see terminal updates", () => {
  assert.equal(api.list().name, "t3_thread_list");
  assert.ok(api.list().arguments.statuses.includes("waiting"));
  assert.equal(api.list({ cursor: 20 }).arguments.cursor, 20);
  assert.equal(api.list({ activeOnly: false }).arguments.statuses, undefined);
  assert.equal(attention({ ...lead, waitingForInput: true }), "needs-input");
  assert.equal(attention({ ...lead, status: "waiting" }), "waiting");
  assert.equal(attention({ ...lead, status: "completed" }), "turn-completed");
  assert.equal(attention({ ...lead, status: "completed", pendingBackgroundTasks: [{}] }), "work-pending");
  assert.equal(attention({ ...lead, movedTo: {} }), "moved");
  assert.equal(attention({ ...lead, updatedAt: "2001-01-01T00:00:00Z" }), "running");
});

test("output defaults to recent messages and supports incremental activity", () => {
  assert.equal(api.read(lead).name, "t3_thread_read");
  assert.equal(api.read(lead).arguments.view, "messages");
  assert.deepEqual(api.read(lead, { view: "activity", afterPosition: 0 }).arguments,
    { environmentId: "env", threadId: "lead", view: "activity", afterPosition: 0, limit: 20 });
  assert.equal(api.send(lead, id, "What needs input?").name, "t3_thread_send");
  assert.equal(api.send(lead, id, "What needs input?").arguments.mode, "auto");
});

test("do not target workers, other projects, moved or read-only conversations", () => {
  for (const change of [{ parentThreadId: "p" }, { relationshipToParent: "subagent" },
    { delegatedFrom: {} }, { readOnly: true }, { movedTo: {} }, { projectId: "other" }]) {
    const row = { ...lead, ...change };
    assert.throws(() => api.send(row, id, "hello"));
    assert.throws(() => api.stop(row, id));
  }
});

test("turn interruption, T3 Stop and a durable TeamLead halt request are distinct", () => {
  assert.equal(api.interrupt(lead, id).arguments.runId, "run1");
  assert.throws(() => api.interrupt({ ...lead, latestRunId: null }, id));
  assert.deepEqual(api.stop(lead, id), { name: "t3_thread_interrupt",
    arguments: { environmentId: "env", threadId: "lead", clientRequestId: id, stop: true } });
  const session = "2026-01-01T00:00:00.000Z";
  const halt = api.requestHalt(lead, id, session);
  assert.equal(halt.name, "t3_thread_send");
  assert.ok(halt.arguments.message.includes(session));
  assert.throws(() => api.requestHalt(lead, id, "other session"));
  assert.equal(attention({ status: "interrupt_requested" }), "unknown");
  assert.equal(attention({ status: "no_active_run" }), "unknown");
});
