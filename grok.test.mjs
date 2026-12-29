import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grokReadiness, isGrokModel, reviewIdentity } from "./teamlead-v2/grok.mjs";
import { reservationRoute } from "./teamlead-v2/policy.mjs";
import { selectModel } from "./teamlead-v2/selection.mjs";

const levels = ["low", "medium", "high", "xhigh"];
const fast = { id: "fastMode", values: [false, true], default: false };
const current = {
  id: "grok-4.7",
  options: [
    { id: "reasoning_effort", values: levels },
    { id: "contextWindow", values: ["256k", "500k"] },
    fast,
  ],
};
const previous = { id: "grok-4.6", options: [{ id: "effort", values: levels }, fast] };
const cursor = {
  providerInstanceId: "cursor",
  driverKind: "cursor",
  displayName: "Grok Build",
  canRunChildTask: true,
  canRunCrossProviderChildTask: true,
  constraints: [],
  models: [{ id: "default" }, current, previous, { id: "composer-2.5" }, { id: "claude-opus-5" }],
};
const catalog = {
  inheritedProviderInstanceId: "codex",
  providers: [cursor, { providerInstanceId: "codex", driverKind: "codex", models: [] }],
};
const target = {
  providerInstanceId: "cursor",
  model: current.id,
  options: { reasoning_effort: "xhigh", contextWindow: "500k", fastMode: false },
};
const withProvider = (changes) => ({ ...catalog, providers: [{ ...cursor, ...changes }] });

test("discover the actual Grok models and typed options, independent of instance name and label", () => {
  const r = grokReadiness({ catalog });
  assert.equal(r.ready, true);
  assert.deepEqual(r.providers[0].models, [current, previous]);
  assert.match(r.reason, /unverified/);
  assert.equal(isGrokModel("spacexai/grok-4.7"), true);
  for (const model of ["default", "composer-2.5", "claude-opus-5", "grok/claude", "grokish"]) {
    assert.equal(isGrokModel(model), false);
    assert.equal(
      grokReadiness({ catalog, target: { ...target, model, options: {} } }).ready,
      false,
    );
  }
  const custom = withProvider({ providerInstanceId: "work", displayName: "Team" });
  assert.equal(grokReadiness({ catalog: custom, target }).ready, false);
  const request = { ...target, providerInstanceId: "work" };
  assert.equal(grokReadiness({ catalog: custom, target: request }).ready, true);
  assert.deepEqual(reservationRoute(custom, request), { driverKind: "cursor", target: request });
  for (const driverKind of ["grok", "acpRegistry", "fx", undefined])
    assert.equal(grokReadiness({ catalog: withProvider({ driverKind }) }).ready, false);
});

test("fail closed on missing, disabled, ambiguous or unavailable providers and partial results", () => {
  for (const bad of [
    undefined,
    {},
    { providers: [] },
    { providers: [cursor, cursor] },
    { ...catalog, features: { appOwnedSubagents: false } },
    withProvider({ models: [] }),
    withProvider({ models: [current, current] }),
    withProvider({ models: [{ ...current, options: [fast, fast] }] }),
    withProvider({ canRunChildTask: false }),
    withProvider({ canRunChildTask: undefined }),
    withProvider({ canRunCrossProviderChildTask: undefined }),
    withProvider({ enabled: false }),
  ])
    assert.equal(grokReadiness({ catalog: bad }).ready, false);
  const disabled = withProvider({
    canRunChildTask: false,
    constraints: ["Provider instance is disabled."],
  });
  assert.match(grokReadiness({ catalog: disabled }).reason, /disabled/);
  const partial = withProvider({ models: [{ id: "default" }], omittedModels: 12 });
  assert.match(
    grokReadiness({ catalog: partial, target }).reason,
    /Search orchestrator_capabilities/,
  );
  const restricted = withProvider({ canRunCrossProviderChildTask: false });
  assert.equal(grokReadiness({ catalog: restricted, target }).ready, false);
  restricted.inheritedProviderInstanceId = "cursor";
  assert.equal(grokReadiness({ catalog: restricted, target }).ready, true);
});

test("selection, diagnostics and reservation agree on exact model-specific options", () => {
  for (const [model, key] of [
    [current, "reasoning_effort"],
    [previous, "effort"],
  ]) {
    for (const effort of levels) {
      const options =
        model === current ? { contextWindow: "256k", fastMode: false } : { fastMode: true };
      const preferred = { providerInstanceId: "cursor", model: model.id, effort, options };
      const chosen = selectModel({
        catalog,
        preferred,
        role: "implementation",
        complexity: "high",
      });
      assert.deepEqual(chosen.target, {
        providerInstanceId: "cursor",
        model: model.id,
        options: { ...options, [key]: effort },
      });
      assert.equal(grokReadiness({ catalog, target: chosen.target }).ready, true);
      assert.deepEqual(reservationRoute(catalog, chosen.target).target, chosen.target);
    }
  }
  const ok = [{ id: "fastMode", value: false }];
  assert.equal(grokReadiness({ catalog, target: { ...target, options: ok } }).ready, true);
  for (const options of [
    { effort: "high" },
    { fastMode: "false" },
    { contextWindow: 500 },
    { reasoning_effort: "max" },
    [...ok, ...ok],
    null,
  ])
    assert.equal(grokReadiness({ catalog, target: { ...target, options } }).ready, false);
  assert.equal(grokReadiness({ catalog, target: { ...target, model: previous.id } }).ready, false);
});

test("a new version and its own option schema become eligible only when advertised", () => {
  const next = { id: "grok-99.10-test", options: [{ id: "newKey", values: ["newValue"] }] };
  const candidate = { ...target, model: next.id, options: { newKey: "newValue" } };
  const input = { target: candidate, role: "evaluation" };
  assert.equal(grokReadiness({ ...input, catalog }).ready, false);
  const fresh = withProvider({ models: [...cursor.models, next] });
  assert.equal(grokReadiness({ ...input, catalog: fresh }).ready, true);
  assert.deepEqual(reservationRoute(fresh, candidate).target, candidate);
  assert.equal(
    grokReadiness({ catalog: fresh, target: { ...target, model: next.id } }).ready,
    false,
  );
});

test("independent reviews require verified different drivers across accounts and aliases", () => {
  const review = { role: "review", target, catalog };
  assert.equal(grokReadiness(review).ready, false);
  assert.equal(grokReadiness({ ...review, implementationProvider: "codex" }).ready, true);
  for (const alias of [
    "cursor",
    " Cursor ",
    "grok",
    "Grok Build",
    "grok-build",
    "Grok Build (legacy ACP)",
  ]) {
    assert.equal(reviewIdentity(alias), reviewIdentity("cursor"));
    const other = { providerInstanceId: "other", driverKind: alias };
    const r = grokReadiness({
      ...review,
      implementationProvider: "other",
      catalog: { providers: [cursor, other] },
    });
    assert.equal(r.ready, false);
    assert.match(r.reason, /same provider/);
  }
  assert.equal(reviewIdentity("other-cursor"), "other-cursor");
  assert.equal(reviewIdentity(undefined), null);
});

test("lead readiness requires the inherited Grok route and T3 delegation evidence", () => {
  const input = {
    role: "lead",
    catalog: {
      ...catalog,
      features: { appOwnedSubagents: true },
      inheritedProviderInstanceId: "cursor",
      inheritedModel: current.id,
      parentThreadId: "lead",
      inheritedOptions: [{ id: "fastMode", value: true }],
    },
  };
  assert.equal(grokReadiness(input).ready, true);
  for (const patch of [
    { parentThreadId: null },
    { inheritedModel: "default" },
    { features: {} },
    { inheritedOptions: [{ id: "effort", value: "high" }] },
  ])
    assert.equal(grokReadiness({ ...input, catalog: { ...input.catalog, ...patch } }).ready, false);
  assert.equal(grokReadiness({ ...input, role: "unknown" }).ready, false);
});

function sandbox(t) {
  const home = fs.mkdtempSync(join(tmpdir(), "grok trial-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, PATH: process.env.PATH };
  const cwd = join(home, "project");
  execFileSync("git", ["init", "-q", cwd], { env });
  const install = (...args) =>
    execFileSync(process.execPath, [join(import.meta.dirname, "install.mjs"), ...args], {
      cwd,
      env,
      encoding: "utf8",
      stdio: "pipe",
    });
  return { home, cwd, env, install };
}

test("Grok project installation shares the protected .agents copy without touching Cursor", (t) => {
  const { cwd, install } = sandbox(t);
  const root = join(cwd, ".agents/skills/teamlead-v2");
  assert.throws(() => install(cwd, "--grok", "--claude"));
  assert.match(install(cwd, "--grok"), /Grok Build/);
  assert.ok(fs.existsSync(join(root, "grok.mjs")));
  assert.match(install(cwd, "--grok"), /already installed/i);
  assert.equal(fs.existsSync(join(cwd, ".cursor")), false);
  assert.throws(() => install(cwd, "--grok", "remove"), /shared/i);
  assert.ok(fs.existsSync(join(root, "SKILL.md")));
  install(cwd, "remove");
  assert.equal(fs.existsSync(root), false);
});

test("adding Grok to a shared project preserves existing and edited skills", (t) => {
  const { cwd, install } = sandbox(t);
  install(cwd);
  const skill = join(cwd, ".agents/skills/teamlead-v2/SKILL.md");
  const output = install(cwd, "--grok");
  assert.match(output, /already installed/i);
  assert.match(output, /Full access/);
  assert.throws(() => install(cwd, "remove", "--grok"), /shared/i);
  fs.appendFileSync(skill, "owner edit");
  assert.throws(() => install(cwd, "--grok"), /differs/i);
  assert.match(fs.readFileSync(skill, "utf8"), /owner edit$/);
});

test("a broken catalog neighbor cannot hide an unambiguous Grok route", () => {
  const broken = { ...previous, options: [fast, fast] };
  for (const models of [[current, broken], [current, previous, previous]]) {
    const catalog = withProvider({ models, omittedModels: 52 });
    assert.equal(grokReadiness({ catalog, target }).ready, true);
    assert.deepEqual(grokReadiness({ catalog }).providers[0].models, [current]);
    const inspect = (model) => grokReadiness({ catalog, target: { ...target, model } });
    assert.match(inspect(previous.id).reason, /invalid|ambiguous/i);
    assert.match(inspect("default").reason, /not a Grok model/);
    assert.match(inspect("grok-future").reason, /Partial catalog/);
  }
});

test("sandbox global update keeps Cursor settings intact and recovers only the owning lead", (t) => {
  const { home, cwd, env, install } = sandbox(t);
  const root = join(home, ".agents/skills/teamlead-v2");
  const settings = join(home, ".cursor/mcp.json");
  fs.mkdirSync(join(home, ".cursor"));
  fs.writeFileSync(settings, '{"mcpServers":{}}');
  assert.match(install("--global"), /Grok Build/);
  install("--global", "update");
  assert.match(install("--global", "status"), /Grok Build/);
  assert.ok(fs.readFileSync(join(root, "SKILL.md"), "utf8").includes(join(root, "tl.mjs")));
  const run = (args, thread, event) =>
    execFileSync(process.execPath, [join(root, "tl.mjs"), ...args], {
      cwd,
      env: { ...env, T3CODE_THREAD_ID: thread },
      input: JSON.stringify(event),
      encoding: "utf8",
    });
  const binding = { lead: "lead", environment: "test", project: cwd };
  run(["event"], "lead", { ...binding, key: "start", rev: 0, op: "init", goal: "test" });
  run(["event"], "lead", { ...binding, key: "stop", rev: 1, op: "halt", reason: "owner" });
  for (const thread of ["other", undefined]) assert.equal(run(["recover"], thread), "");
  assert.match(run(["recover"], "lead"), /Phase halt.*suspended/);
  install("--global", "remove");
  assert.equal(fs.existsSync(root), false);
  assert.deepEqual(fs.readdirSync(join(home, ".cursor")), ["mcp.json"]);
  assert.equal(fs.readFileSync(settings, "utf8"), '{"mcpServers":{}}');
});
