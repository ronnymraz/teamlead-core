import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as integration from "./teamlead-v2/integration.mjs";
import { deriveOutcomes } from "./teamlead-v2/outcomes.mjs";
import { apply, start } from "./teamlead-v2/policy.mjs";
import { assertAvailable, selectModel } from "./teamlead-v2/selection.mjs";
import { bindingId } from "./teamlead-v2/sessions.mjs";
import { incidentSession } from "./teamlead-v2/supervision.mjs";

const levels = ["low", "medium", "high"];
const model = (id, key = "effort", values = levels) => ({ id, options: [{ id: key, values }] });
const provider = (providerInstanceId, models, extra = {}) => ({
  providerInstanceId,
  driverKind: providerInstanceId,
  displayName: null,
  models,
  canRunChildTask: true,
  canRunCrossProviderChildTask: true,
  constraints: [],
  ...extra,
});
const claude = (extra) =>
  provider("claudeAgent", [model("claude-opus-5-5"), model("claude-opus-5-6")], extra);
const codex = (extra) => provider("codex", [model("gpt-5.6-sol", "reasoningEffort")], extra);
const catalog = (...providers) => ({
  inheritedProviderInstanceId: "claudeAgent",
  inheritedModel: null,
  providers,
});
const work = { role: "implementation", complexity: "high" };
const outcome = (id, result = "accepted", extra = {}) => ({
  ...work,
  model: id,
  outcome: result,
  ...extra,
});
const verified = (model, extra = {}) =>
  Array.from({ length: 3 }, (_, index) =>
    outcome(model, "accepted", {
      id: model + "/" + index,
      verified: true,
      providerInstanceId: model.startsWith("gpt-") ? "codex" : "claudeAgent",
      options: model.startsWith("gpt-") ? { reasoningEffort: "high" } : { effort: "high" },
      corrections: 0,
      avoidableInterventions: 0,
      ...extra,
    }),
  );
const pick = (input) => selectModel({ catalog: catalog(claude(), codex()), ...work, ...input });
const chosen = (input) => pick(input).target?.model ?? null;

test("effort uses the advertised key and is left unset when the level is not offered", () => {
  assert.deepEqual(pick({ preferred: { providerInstanceId: "codex" }, complexity: "low" }).target, {
    providerInstanceId: "codex",
    model: "gpt-5.6-sol",
    options: { reasoningEffort: "low" },
  });
  const odd = pick({ catalog: catalog(provider("cursor", [model("auto", "effort", ["max"])])) });
  assert.deepEqual(odd.target.options, {});
  assert.match(odd.why, /does not offer "high"/);
});

test("explicit choices beat history and accept record or array options", () => {
  const history = [outcome("claude-opus-5-6"), outcome("gpt-5.6-sol", "rejected")];
  for (const options of [{ reasoningEffort: "low" }, [{ id: "reasoningEffort", value: "low" }]]) {
    const { target } = pick({ history, preferred: { model: "gpt-5.6-sol", options } });
    assert.deepEqual(target.options, { reasoningEffort: "low" });
  }
  const { target } = pick({
    history,
    preferred: { providerInstanceId: "codex", effort: "medium" },
  });
  assert.deepEqual(target.options, { reasoningEffort: "medium" });
});

test("unsupported explicit choices propose nothing in their place", () => {
  const cases = [
    [{ model: "claude-opus-9" }, /"claude-opus-9" is not listed/],
    [{ providerInstanceId: "grok" }, /"grok" is not in the catalog/],
    [{ providerInstanceId: "codex", model: "claude-opus-5-6" }, /is not listed/],
    [{ model: "claude-opus-5-5", effort: "ultra" }, /effort="ultra".*advertises effort: low/],
    [{ model: "gpt-5.6-sol", options: { effort: "high" } }, /advertises reasoningEffort: low/],
    [
      { providerInstanceId: "codex", effort: "low", options: { reasoningEffort: "high" } },
      /effort/,
    ],
  ];
  for (const [preferred, why] of cases) {
    const result = pick({ preferred });
    assert.equal(result.target, null);
    assert.match(result.why, why);
    assert.ok(result.alternatives.length);
  }
  const [first] = pick({ preferred: { model: "claude-opus-5-5", effort: "ultra" } }).alternatives;
  assert.deepEqual(first.target.options, {});
  assert.match(first.why, /Does not support requested effort="ultra"/);
});

test("only providers that can run this child are proposed", () => {
  const off = { canRunChildTask: false, constraints: ["Provider is not authenticated."] };
  for (const extra of [off, { canRunChildTask: undefined }]) {
    const result = pick({ catalog: catalog(claude(extra), codex()) });
    assert.equal(result.target.providerInstanceId, "codex");
    assert.ok(result.alternatives.every((a) => a.target.providerInstanceId === "codex"));
  }
  const same = catalog(codex({ canRunCrossProviderChildTask: false }), claude());
  assert.equal(chosen({ catalog: same }), "claude-opus-5-5");
  same.inheritedProviderInstanceId = "codex";
  assert.equal(chosen({ catalog: same }), "gpt-5.6-sol");

  const refused = pick({
    catalog: catalog(claude(off), codex()),
    preferred: { providerInstanceId: "claudeAgent" },
  });
  assert.equal(refused.target, null);
  assert.match(refused.why, /not authenticated/);
});

test("missing metadata is tolerated and never read as support", () => {
  const bare = provider("opencode", [{ id: "bare" }, null, {}], { driverKind: undefined });
  const only = catalog(null, {}, bare);
  const result = pick({ catalog: only });
  assert.deepEqual(result.target, { providerInstanceId: "opencode", model: "bare", options: {} });
  assert.deepEqual(result.alternatives, []);
  assert.match(
    pick({ catalog: only, preferred: { model: "bare", effort: "high" } }).why,
    /advertises no options/,
  );
  for (const empty of [null, {}, catalog(), catalog({ ...bare, models: undefined })])
    assert.equal(pick({ catalog: empty }).target, null);
});

test("a truncated catalog asks for a search instead of calling a model unsupported", () => {
  const open = provider("opencode", [model("a")], { omittedModels: 40 });
  const missing = pick({ catalog: catalog(open), preferred: { model: "b" } });
  assert.equal(missing.target, null);
  assert.match(missing.why, /opencode omits 40 models\. Search orchestrator_capabilities for "b"/);
  assert.match(pick({ catalog: catalog(open) }).why, /Partial catalog: opencode omits 40/);
});

test("only comparable reviewed outcomes affect the choice", () => {
  assert.equal(chosen({ history: verified("gpt-5.6-sol") }), "gpt-5.6-sol");
  assert.equal(
    chosen({ history: verified("claude-opus-5-5", { outcome: "rejected" }) }),
    "claude-opus-5-6",
  );
  for (const history of [
    [outcome("gpt-5.6-sol", "accepted", { complexity: "low" })],
    [outcome("gpt-5.6-sol", "accepted", { role: "review" })],
    [outcome("gpt-5.6-sol", "accepted", { providerInstanceId: "cursor" })],
    [outcome("claude-opus-5-5", "failed"), null],
  ])
    assert.equal(chosen({ history }), "claude-opus-5-5");
});

test("a newer family member is surfaced without displacing a proven or requested model", () => {
  const history = [outcome("claude-opus-5-5")];
  for (const input of [{ history }, { preferred: { model: "claude-opus-5-5" } }]) {
    const result = pick(input);
    assert.equal(result.target.model, "claude-opus-5-5");
    assert.equal(result.alternatives[0].target.model, "claude-opus-5-6");
    assert.match(result.alternatives[0].why, /Newer version of claude-opus-5-5.*No comparable/);
  }
  const upgraded = catalog(provider("claudeAgent", [model("claude-opus-5-6")]), codex());
  assert.match(pick({ catalog: upgraded, history }).why, /Newer version of claude-opus-5-5/);
  const gone = pick({ catalog: upgraded, preferred: { model: "claude-opus-5-5" } });
  assert.equal(gone.target, null);
  assert.equal(gone.alternatives[0].target.model, "claude-opus-5-6");
});

test("version comparison is numeric, per family and ignores release dates", () => {
  const newer = (used, listed) =>
    /Newer version/.test(
      pick({ catalog: catalog(provider("p", [model(listed)])), history: [outcome(used)] }).why,
    );
  assert.ok(newer("claude-opus-5-9", "anthropic/claude-opus-5.10"));
  assert.ok(newer("claude-3-5-sonnet-20241022", "claude-sonnet-4"));
  assert.ok(!newer("claude-opus-5-5", "claude-opus-5-5-20260801"));
  assert.ok(!newer("claude-opus-5-5", "claude-sonnet-5-6"));
  assert.ok(!newer("gpt-5.5", "gpt-5.6-mini"));
  assert.ok(!newer("claude-opus-5-6", "claude-opus-5-5"));
  assert.ok(!newer("opus", "claude-opus-5-6"));
});

test("reviews prefer another provider over history, by driver rather than account", () => {
  const second = provider("claude-work", [model("claude-opus-5-6")], { driverKind: "claudeAgent" });
  const review = {
    role: "review",
    implementationProvider: "claudeAgent",
    catalog: catalog(claude(), second, codex()),
    history: [outcome("claude-opus-5-6", "accepted", { role: "review" })],
  };
  assert.equal(chosen(review), "gpt-5.6-sol");
  assert.equal(chosen({ ...review, role: "implementation" }), "claude-opus-5-5");
  const cursor = provider("cursor", [model("auto")]);
  const wide = { ...review, history: [outcome("claude-opus-5-5")] };
  wide.catalog = catalog(claude(), codex(), cursor);
  assert.equal(pick(wide).alternatives[0].target.model, "auto");
  assert.match(
    pick({ ...review, preferred: { providerInstanceId: "claude-work" } }).why,
    /not independent/,
  );
  const alone = pick({ ...review, catalog: catalog(claude(), second) });
  assert.equal(alone.target, null);
  assert.match(alone.why, /No independent reviewer/);
  assert.match(pick({ ...review, implementationProvider: null }).why, /cannot confirm/);
  const unknown = catalog(claude(), codex({ driverKind: undefined }));
  assert.match(pick({ ...review, catalog: unknown }).why, /No independent reviewer/);
});

test("capacity excludes full providers, demotes low ones and queues without a slot", () => {
  const limits = (limit) => ({ providers: { claudeAgent: limit } });
  for (const limit of [{ available: false }, { remaining: 0 }, { remaining: 0.05 }])
    assert.equal(
      chosen({ capacity: limits(limit), history: [outcome("claude-opus-5-5")] }),
      "gpt-5.6-sol",
    );
  const full = pick({
    preferred: { model: "claude-opus-5-6" },
    capacity: limits({ available: false, reason: "Resets at 15:00" }),
  });
  assert.equal(full.target, null);
  assert.match(full.why, /Resets at 15:00\./);
  const queued = pick({ capacity: { freeSlots: 0 } });
  assert.equal(queued.target, null);
  assert.match(queued.why, /Queue/);
  assert.equal(queued.alternatives[0].target.model, "claude-opus-5-5");
});

test("favorites and the inherited model only break ties", () => {
  const live = catalog(claude(), codex());
  live.inheritedModel = "claude-opus-5-6";
  assert.equal(chosen({ catalog: live }), "claude-opus-5-6");
  live.providers[1].models[0].favorite = true;
  assert.equal(chosen({ catalog: live }), "gpt-5.6-sol");
  assert.equal(chosen({ catalog: live, history: verified("claude-opus-5-5") }), "claude-opus-5-5");
});

test("malformed requests throw instead of dropping an owner choice", () => {
  for (const input of [
    { role: "design" },
    { complexity: "extreme" },
    { preferred: { provider: "codex" } },
    { preferred: { model: "" } },
    {
      preferred: {
        options: [
          { id: "effort", value: "low" },
          { id: "effort", value: "high" },
        ],
      },
    },
    { history: {} },
    { capacity: { freeSlots: -1 } },
    { capacity: { providers: { codex: { remaining: 40 } } } },
  ])
    assert.throws(() => pick(input), Error, JSON.stringify(input));
});

test("results are repeatable JSON and inputs stay untouched", () => {
  const input = {
    catalog: catalog(claude(), codex()),
    ...work,
    preferred: { effort: "high" },
    history: [outcome("claude-opus-5-5")],
    capacity: { freeSlots: 2, providers: { codex: { remaining: 0.5 } } },
  };
  const before = structuredClone(input);
  const result = selectModel(input);
  assert.deepEqual(selectModel(input), result);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  assert.deepEqual(input, before);
});

test("exclusions apply to recommendations and alternatives, even with a conflicting preference", () => {
  const exclude = { providers: ["codex"], models: ["claude-opus-5-5"] };
  assert.equal(chosen({ exclude }), "claude-opus-5-6");
  const result = pick({ exclude, preferred: { model: "claude-opus-5-5" } });
  assert.equal(result.target, null);
  assert.match(result.why, /excluded/);
  assert.deepEqual(
    result.alternatives.map((a) => a.target.model),
    ["claude-opus-5-6"],
  );
  assert.throws(() => pick({ exclude: { model: "wrong field" } }), /exclude/);
});
test("a first-pass acceptance outweighs an equally experienced corrected result", () => {
  const result = pick({
    history: [...verified("claude-opus-5-5", { corrections: 1 }), ...verified("gpt-5.6-sol")],
  });
  assert.equal(result.target.model, "gpt-5.6-sol");
  assert.ok(
    result.alternatives.some((a) => a.stats.correctionRounds === 3 && a.stats.firstPass === 0),
  );
});

test("unrelated historical upgrades cannot crowd out the selected model's successor", () => {
  const names = ["alpha", "beta", "gamma"];
  const { target, alternatives } = pick({
    catalog: catalog(
      provider("claudeAgent", [...names.map((n) => model(n + "-5-6")), ...claude().models]),
    ),
    history: [
      ...names.map((n) => outcome(n + "-5-5", "rejected", { role: "review" })),
      ...verified("claude-opus-5-5"),
    ],
  });
  assert.equal(target.model, "claude-opus-5-5");
  assert.equal(alternatives[0].target.model, "claude-opus-5-6");
});

test("sparse, missing, conflicting, unverified and unrelated history cannot change defaults", () => {
  const id = "gpt-5.6-sol";
  const rows = verified(id);
  for (const history of [
    [outcome(id)],
    rows.slice(0, 2),
    [rows[0], rows[0], rows[1]],
    [...rows, { ...rows[0], outcome: "rejected" }],
    ...[
      { verified: false },
      { role: "advisory" },
      { role: "review" },
      { complexity: "low" },
      { providerInstanceId: "other" },
      { providerInstanceId: null },
      { id: null },
      { options: { reasoningEffort: "low" } },
      { options: undefined },
      { corrections: -1 },
      { avoidableInterventions: null },
      { taskType: "mobile" },
      { outcome: "failed" },
      { outcome: "outage" },
      { outage: true },
    ].map((extra) => verified(id, extra)),
  ]) {
    const result = pick({ history });
    assert.equal(result.target.model, "claude-opus-5-5");
    assert.equal(result.stats.sampleSize, 0);
    assert.equal(result.stats.interventionsPerTask, null);
    assert.equal(result.alternatives.find((a) => a.target.model === id).stats.sufficient, false);
  }
  assert.equal(chosen({ history: rows, taskType: "api" }), "claude-opus-5-5");
  assert.equal(chosen({ history: verified(id, { taskType: "api" }), taskType: "api" }), id);
  assert.equal(chosen({ history: verified(id, { role: "advisory" }), role: "advisory" }), id);
});

test("counts verified tasks once and reports interventions, missing data and outages separately", () => {
  const rows = verified("gpt-5.6-sol");
  const result = pick({
    history: [
      ...rows,
      rows[0],
      null,
      { ...rows[0], id: "unverified", verified: false },
      { ...rows[0], id: "missing", corrections: null },
      { ...rows[0], id: "outage", outcome: "outage" },
      { ...rows[0], id: "fixed", corrections: 2, avoidableInterventions: 1 },
    ],
  });
  assert.equal(result.target.model, "gpt-5.6-sol");
  assert.equal(result.missingHistory, 2);
  assert.deepEqual(result.stats, {
    sampleSize: 4,
    accepted: 4,
    firstPass: 3,
    correctionRounds: 2,
    avoidableInterventions: 1,
    outages: 1,
    missing: 1,
    unpriced: 4,
    costUsd: null,
    interventionsPerTask: 0.25,
    sufficient: true,
  });
  assert.match(result.why, /4 of 4 verified comparable outcomes/);
  assert.equal(
    pick({ history: rows, preferred: { model: "claude-opus-5-5" } }).target.model,
    "claude-opus-5-5",
  );
});

test("Grok Build advertises multiple families and distinct effort keys through cursor", () => {
  const choices = [...levels, "xhigh"];
  const modern = model("grok-4.7", "reasoning_effort", choices);
  modern.options.push(
    { id: "contextWindow", values: ["256k", "500k"] },
    { id: "fastMode", values: [false, true] },
  );
  const live = catalog(
    provider("cursor", [modern, model("grok-4.6", "effort", choices), ...claude().models]),
    codex(),
  );
  const request = (preferred) =>
    pick({ catalog: live, preferred: { providerInstanceId: "cursor", ...preferred } });
  for (const effort of choices) {
    for (const contextWindow of ["256k", "500k"]) {
      for (const fastMode of [false, true]) {
        const options = { contextWindow, fastMode };
        const { target } = request({ model: "grok-4.7", effort, options });
        assert.deepEqual(target, {
          providerInstanceId: "cursor",
          model: "grok-4.7",
          options: { ...options, reasoning_effort: effort },
        });
        assertAvailable(live, target);
      }
    }
    assert.deepEqual(request({ model: "grok-4.6", effort }).target.options, { effort });
  }
  assert.equal(request({ model: "claude-opus-5-5" }).target.providerInstanceId, "cursor");
  assert.deepEqual(request({ model: "grok-4.7", options: {} }).target.options, {});
  for (const options of [{ effort: "high" }, { fastMode: "false" }, { contextWindow: "1m" }])
    assert.equal(request({ model: "grok-4.7", options }).target, null);
  const exact = request({ model: "grok-4.7" }).target;
  modern.enabled = false;
  assert.equal(request(exact).target, null);
  assert.throws(() => assertAvailable(live, exact), /unavailable/);
  assert.equal(request({ model: "grok-4.6" }).target.model, "grok-4.6");
  live.providers[0].enabled = false;
  assert.equal(request({ model: "grok-4.6" }).target, null);
});

test("duplicate provider or model identities do not resolve by catalog order", () => {
  for (const live of [
    catalog(codex(), codex()),
    catalog(provider("codex", [model("m"), model("m")])),
  ]) {
    assert.equal(pick({ catalog: live }).target, null);
  }
});

test("verified native options and equivalent defaults count once without erasing distinct settings", () => {
  const provider = codex();
  provider.models[0].options.push({ id: "tier", values: ["normal", "fast"], default: "normal" });
  const rows = verified("gpt-5.6-sol");
  const native = rows.map((row) => ({
    ...row,
    options: [
      { id: "reasoningEffort", value: "high" },
      { id: "tier", value: "normal" },
    ],
  }));
  const stats = (history) => pick({ catalog: catalog(provider), history }).stats;
  assert.equal(stats(native).sampleSize, 3);
  assert.equal(stats([...native, ...rows]).sampleSize, 3);
  assert.equal(
    stats(verified("gpt-5.6-sol", { options: { reasoningEffort: "high", tier: "fast" } }))
      .sampleSize,
    0,
  );
  assert.equal(
    stats(verified("gpt-5.6-sol", { options: [...native[0].options, ...native[0].options] }))
      .missing,
    3,
  );
});

test("missing costs stay unknown and a redelivery cannot drop a sample or change its cost", () => {
  const rows = verified("gpt-5.6-sol", { costUsd: 0.5 });
  const [{ costUsd, ...unpriced }] = rows;
  const stats = (history) => {
    const { sampleSize, costUsd, unpriced } = pick({
      history,
      preferred: { providerInstanceId: "codex" },
    }).stats;
    return [sampleSize, costUsd, unpriced];
  };
  assert.deepEqual(stats(rows), [3, 1.5, 0]);
  assert.deepEqual(stats([unpriced, ...rows.slice(1)]), [3, null, 1]);
  assert.deepEqual(stats([...rows, unpriced]), [3, 1.5, 0]);
  assert.deepEqual(stats([unpriced, ...rows]), [3, 1.5, 0]);
  assert.deepEqual(stats([...rows, { ...rows[0], costUsd: 2 }, rows[0]]), [2, 1, 0]);
  assert.deepEqual(stats([{ ...rows[0], costUsd: -1 }, ...rows.slice(1)]), [3, null, 1]);
  assert.deepEqual(stats(verified("gpt-5.6-sol", { costUsd: 0 })), [3, 0, 0]);
  assert.deepEqual(stats([]), [0, null, 0]);
});

const commit = "a".repeat(40);
const attempt = (extra = {}) => ({
  key: "one",
  state: "completed",
  commit,
  driverKind: "codex",
  taskId: "native",
  childThreadId: "worker",
  result: "done",
  resultRev: 4,
  launch: { key: "launch" },
  target: { providerInstanceId: "codex", model: "requested", options: {} },
  executedModel: "gpt-5.6-sol",
  actualOptions: [{ id: "reasoningEffort", value: "high" }],
  metrics: { costUsd: 0.5 },
  ...extra,
});
const settled = (id, extra = {}) => ({
  id,
  state: "accepted",
  stale: false,
  commit,
  corrections: 0,
  deps: [],
  pins: {},
  assignment: { role: "implementation", target: { providerInstanceId: "codex" } },
  attempts: [attempt()],
  checks: [{ op: "check", id, attempt: "one", commit, pass: true, proof: "tests", rev: 5 }],
  reviews: [
    {
      op: "review",
      key: id + "-verdict",
      id,
      attempt: "one",
      commit,
      rev: 9,
      reviewer: id + "-reviewer",
      reviewerAttempt: id + "-reviewed",
      reject: false,
      findings: [],
      proof: "read the diff",
    },
  ],
  decisions: [{ op: "accept", id, attempt: "one", commit, reason: "verified", rev: 6 }],
  ...extra,
});
const reviewer = ({ id }) => {
  const target = { providerInstanceId: "claudeAgent" };
  const run = { key: id + "-reviewed", taskId: id + "-native", childThreadId: id + "-reviewer" };
  return settled(id + "-review", {
    state: "completed",
    deps: [id],
    pins: { [id]: commit },
    assignment: { role: "review", target },
    attempts: [attempt({ ...run, driverKind: "claudeAgent", target, resultRev: 8 })],
    checks: [],
    reviews: [],
    decisions: [],
  });
};
const derive = (tasks, { incidents = [], labels, phase = "open" } = {}) => {
  const state = { phase, lead: "lead", tasks: [...tasks, ...tasks.map(reviewer)] };
  const result = deriveOutcomes(
    [{ session: "s", state }],
    incidents,
    labels ?? tasks.map(({ id }) => ({ session: "s", task: id, complexity: "high" })),
  );
  const own = ({ task }) => tasks.some(({ id }) => id === task);
  return { ...result, excluded: result.excluded.filter(own) };
};

test("settled assignments become history that selection can use", () => {
  const { history } = derive(["a", "b", "c"].map((id) => settled(id)));
  assert.equal(chosen({ history }), "gpt-5.6-sol");
  assert.equal(chosen({ history: history.slice(1) }), "claude-opus-5-5");
  assert.equal(pick({ history }).stats.costUsd, 1.5);
  assert.deepEqual(derive(["a", "b", "c"].map((id) => settled(id))).history, history);
  assert.equal(
    pick({ history: [...history, ...history], preferred: { model: "gpt-5.6-sol" } }).stats
      .sampleSize,
    3,
  );
  const { assignment } = settled("a");
  const typed = settled("a", { assignment: { ...assignment, complexity: "low", taskType: "ui" } });
  const [row] = derive([typed], { labels: [] }).history;
  assert.deepEqual([row.role, row.complexity, row.taskType], ["implementation", "low", "ui"]);
  assert.throws(() => derive([typed]), /Label differs/);
});

test("incidents decide which outcomes count and duplicates of one cause count once", () => {
  const incident = (classification, extra = {}) => ({
    id: classification,
    session: "s",
    attempt: "one",
    group: "g",
    classification,
    status: "new",
    ...extra,
  });
  const reason = (task, incidents) => derive([task], { incidents }).excluded[0]?.reason;
  const outcome = (task, incidents) => derive([task], { incidents }).history[0];
  const a = settled("a");
  assert.equal(reason(a, [incident("unknown")]), "unknown cause");
  assert.equal(outcome(a, [incident("infrastructure")]).avoidableInterventions, 0);
  const corrected = settled("a", { corrections: 1 });
  assert.equal(outcome(corrected, []).corrections, 1);
  for (const kind of ["infrastructure", "flaky-check"])
    assert.equal(reason(corrected, [incident(kind)]), "infrastructure");
  const correction = incident("avoidable-correction");
  const other = { ...correction, id: "other", group: "h" };
  assert.equal(outcome(a, [correction, correction]).avoidableInterventions, 1);
  assert.equal(outcome(a, [correction, other]).avoidableInterventions, 2);
  for (const kind of ["preference", "approval", "defect"])
    assert.equal(outcome(a, [incident(kind)]).avoidableInterventions, 0);
  const lost = settled("a", { state: "failed", attempts: [attempt({ state: "failed" })] });
  assert.equal(reason(lost, []), "no result");
  assert.equal(reason(lost, [incident("infrastructure")]), "infrastructure");
  const retried = settled("a", {
    attempts: [
      attempt({ key: "zero", taskId: "earlier", state: "failed", metrics: undefined }),
      attempt(),
    ],
  });
  const outage = incident("infrastructure", { attempt: "zero" });
  assert.equal(outcome(retried, [outage]).outcome, "accepted");
  assert.equal(outcome(retried, []).costUsd, null);
  delete retried.attempts[0].executedModel;
  assert.equal(reason(retried, [outage]), "execution settings not confirmed");
  // Cancelled before launch, so nothing ran and nothing needs confirming.
  retried.attempts[0] = { key: "zero", state: "cancelled", target: retried.attempts[1].target };
  assert.equal(outcome(retried, []).costUsd, 0.5);
  const unlinked = (extra) =>
    derive([a], {
      incidents: [
        incident("defect", { attempt: "gone", ...extra }),
        incident("approval", { attempt: "gone", status: "excluded" }),
      ],
    });
  assert.deepEqual(unlinked().unlinkedIncidents, ["defect"]);
  assert.equal(unlinked().excluded[0].reason, "unresolved incident link");
  // An archived session is known to be a different one. A free-form name is not.
  const archived = unlinked({ session: "a".repeat(64) + "/2026-01-01", attempt: "native" });
  assert.deepEqual([archived.history.length, archived.unlinkedIncidents], [1, ["defect"]]);
  assert.equal(unlinked({ session: "typed by hand" }).history.length, 1);
  const vague = unlinked({ session: "typed by hand", attempt: "one" });
  assert.equal(vague.excluded[0].reason, "unresolved incident link");
});

test("an approved catalog option is exported unless its name is sensitive", () => {
  const run = (approved, actual = approved) => {
    const target = { providerInstanceId: "codex", model: "requested", options: approved };
    const task = settled("a", { attempts: [attempt({ target, actualOptions: actual })] });
    const { history, excluded } = derive([task]);
    return history[0]?.options ?? excluded[0].reason;
  };
  assert.deepEqual(run({ agent: "build" }), { agent: "build" });
  assert.equal(run({ agent: "build" }, { agent: "other" }), "unsafe execution settings");
  for (const id of ["apiKey", "API_KEY", "auth-token", "clientSecret", "user"])
    assert.equal(run({ [id]: "synthetic" }), "unsafe execution settings");
  assert.equal(run({ agent: "synthetic private note" }), "unsafe execution settings");
});

test("older follow-ups that reuse a task ID are matched by run", () => {
  const options = { reasoningEffort: "high" };
  const report = (runId, executedModel) => ({
    payload: JSON.stringify({
      op: "reconcile",
      id: "a",
      attempt: "one",
      native: { taskId: "native", childRunId: runId },
      executedModel,
      actualOptions: options,
    }),
  });
  const task = settled("a", {
    attempts: [attempt({ runId: "r1", followups: [{ taskId: "native", runId: "r2" }] })],
  });
  const outcomes = (...history) => {
    const state = { phase: "open", lead: "lead", tasks: [task, reviewer(task)], history };
    const labels = [{ session: "s", task: "a", complexity: "high" }];
    const result = deriveOutcomes([{ session: "s", state }], [], labels);
    return result.history[0]?.model ?? result.excluded[0].reason;
  };
  const model = "gpt-5.6-sol";
  assert.equal(outcomes(report("r1", model), report("r2", model)), model);
  assert.match(outcomes(report("r1", "other"), report("r2", model)), /more than one/);
  assert.match(outcomes(report("r2", model)), /not confirmed/);
  assert.match(outcomes(report("unknown", model), report("r2", model)), /unreadable/);
  assert.match(outcomes({ payload: "{" }), /unreadable/);
});

test("an incident identifier shared by two attempts links to neither", () => {
  const tasks = ["a", "b"].map((id) =>
    settled(id, { attempts: [attempt({ taskId: id === "a" ? "native" : "one" })] }),
  );
  const incidents = [{ id: "x", session: "s", attempt: "one", classification: "unknown" }];
  const { history, excluded, unlinkedIncidents } = derive(tasks, { incidents });
  assert.deepEqual([history, unlinkedIncidents], [[], ["x"]]);
  assert.ok(excluded.every((row) => row.reason === "unresolved incident link"));
});

test("unsettled, unverified or ambiguous assignments never become history", () => {
  const failed = [
    { op: "check", id: "a", attempt: "one", commit, pass: false, proof: "failed", rev: 5 },
  ];
  const blocked = settled("a", { state: "blocked", checks: failed, decisions: [] });
  for (const [task, reason] of [
    [blocked, "not settled"],
    [settled("a", { state: "running", attempts: [attempt({ state: "running" })] }), "not settled"],
    [settled("a", { stale: true }), "not settled"],
    [settled("a", { checks: failed }), "acceptance not verified"],
    [settled("a", { decisions: [] }), "acceptance not verified"],
    [settled("a", { reviews: [] }), "no current independent review"],
    [settled("a", { deps: ["gone"] }), "acceptance not verified"],
    [settled("a", { assignment: undefined }), "unreadable record"],
    [settled("a", { attempts: [attempt({ executedModel: undefined })] }), /not confirmed/],
    [settled("a", { attempts: [attempt({ actualOptions: undefined })] }), /not confirmed/],
    [
      settled("a", {
        attempts: [attempt({ key: "zero", taskId: "earlier", executedModel: "other" }), attempt()],
      }),
      /more than one/,
    ],
    [settled("a", { attempts: [attempt({ executedModel: "user: pasted text" })] }), /unsafe/],
    [
      settled("a", { assignment: { ...settled("a").assignment, taskType: "pasted text" } }),
      /unsafe/,
    ],
    [settled("a", { corrections: undefined }), /unreadable/],
    [settled("a", { checks: undefined }), /unreadable/],
  ]) {
    const { history, excluded } = derive([task]);
    assert.deepEqual(history, []);
    assert.match(excluded[0].reason, new RegExp(reason));
    assert.doesNotMatch(JSON.stringify(excluded), /pasted/);
  }
  assert.equal(derive([blocked], { phase: "closed" }).history[0].outcome, "rejected");
  const tasks = [settled("pasted text"), reviewer({ id: "pasted text" })];
  const named = deriveOutcomes([{ session: "s", state: { phase: "open", tasks } }], []);
  assert.equal(named.excluded[0].reason, "unsafe label");
  assert.doesNotMatch(JSON.stringify(named), /pasted/);
  assert.deepEqual(derive([settled("a", { attempts: [] })]).excluded, []);
  assert.deepEqual(derive([settled("a")], { labels: [] }).unlabeled, [{ session: "s", task: "a" }]);
  const label = { session: "s", task: "a", complexity: "high" };
  for (const labels of [
    [label, label],
    [{ ...label, task: "missing" }],
    [{ ...label, complexity: "extreme" }],
    [{ ...label, note: "extra" }],
  ])
    assert.throws(() => derive([settled("a")], { labels }), /[Ll]abel/);
});

// Drives real boards through the event policy, then reads them back with the CLI.
// All identities, costs and text are synthetic.
const sha = (n) => n.toString(16).padStart(40, "0");
const routes = {
  implementation: {
    providerInstanceId: "codex",
    model: "gpt-5.6-sol",
    options: { reasoningEffort: "high" },
  },
  review: {
    providerInstanceId: "claudeAgent",
    model: "claude-opus-5-5",
    options: { effort: "high" },
  },
};

// Structured evidence for a verdict. A policy that does not read it ignores it.
const verdict = (verdict, items = []) => ({ version: 1, verdict, items, checksNotRun: [] });
const blocker = {
  id: "missing-case",
  disposition: "blocker",
  actor: "user",
  entryPoint: "command",
  source: "input file",
  steps: ["Run the command"],
  impact: "Data is lost",
  expected: "two rows",
  observed: "one row",
  method: "deterministic",
  runs: 1,
  failures: 1,
  control: "One row passes",
  evidence: ["probe"],
};

function team(
  t,
  ids,
  { lead = "lead", deps = {}, audits = [], live = catalog(claude(), codex()) } = {},
) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "outcomes-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: root });
  const binding = { environment: "local", project: "repo", lead };
  const state = start({ ...binding, goal: "goal" });
  // Historical two-provider outcomes remain valid ranking evidence.
  delete state.evaluationPolicy;
  const send = (op, fields = {}) =>
    apply(
      state,
      {
        ...binding,
        op,
        key: op + state.revision,
        rev: state.revision,
        ...(state.revision && { session: state.history[0].at }),
        ...fields,
      },
      { catalog: live, verifyBase: () => {} },
    );
  const assign = (id, role, needs) => ({
    id,
    title: id,
    role,
    scope: "src",
    checks: "node --test",
    base: sha(1),
    repository: "repo",
    branch: "main",
    target: routes[role],
    why: "fit",
    deps: needs,
  });
  send("init", { goal: "goal" });
  send("propose", {
    key: "plan",
    tasks: ids.flatMap((id) => [
      assign(id, "implementation", deps[id] ?? []),
      assign(id + "-review", "review", [id]),
      ...(audits.includes(id) ? [assign(id + "-audit", "review", [id])] : []),
    ]),
  });
  send("approve", { proposal: "plan", reason: "Owner approved" });
  const task = (id) => state.tasks.find((item) => item.id === id);
  const latest = (id) => task(id).attempts.at(-1);
  const bound = (id) => ({ id, attempt: latest(id).key, commit: task(id).commit });
  const launch = (id, key = id + "-run") => {
    const { target } = task(id).assignment;
    const prior = latest(id)?.key;
    const fields = { id, base: sha(1), proposal: "plan", target, strategy: key, why: "fit" };
    send("reserve", { ...fields, key, attempt: prior });
    send("launch", { id, attempt: key, proposal: "plan" });
  };
  const native = (key, extra) => ({
    taskId: key + "-task",
    childThreadId: key.split("+")[0] + "-thread",
    childRunId: key + "-native",
    status: "completed",
    workState: "result_available",
    hasPendingChildRuns: false,
    ...extra,
  });
  const settle = (id, { status = "completed", run = latest(id).key, ...extra } = {}) =>
    send("reconcile", {
      id,
      attempt: latest(id).key,
      source: "wake",
      clientRequestId: latest(id).clientRequestId,
      native: native(run, { status }),
      ...(status === "completed" && { commit: sha(2), result: "done" }),
      executedModel: task(id).assignment.target.model,
      actualOptions: task(id).assignment.target.options,
      ...extra,
    });
  const finish = (id, { key, ...extra } = {}) => {
    launch(id, key);
    settle(id, extra);
  };
  const accept = (id) => {
    send("check", { ...bound(id), pass: true, proof: "Tests passed" });
    send("accept", { ...bound(id), reason: "Verified" });
  };
  const review = (id, key) => {
    finish(id + "-review", { key, commit: task(id).commit });
    send("review", {
      ...bound(id),
      reviewer: latest(id + "-review").childThreadId,
      reviewerAttempt: latest(id + "-review").key,
      reject: false,
      findings: [],
      proof: "Read the diff",
      reviewEvidence: verdict("approve"),
    });
  };
  const object = (id) => {
    accept(id);
    const reviewer = id + "-review";
    finish(reviewer, { key: id + "-objection", commit: task(id).commit });
    send("review", {
      ...bound(id),
      reviewer: latest(reviewer).childThreadId,
      reviewerAttempt: latest(reviewer).key,
      reject: true,
      findings: [blocker.id],
      proof: "Reproduced",
      reviewEvidence: verdict("block", [blocker]),
    });
  };
  const session = incidentSession(state);
  const run = (args, input) =>
    JSON.parse(
      execFileSync(process.execPath, [join(import.meta.dirname, "teamlead-v2/tl.mjs"), ...args], {
        cwd: root,
        input: JSON.stringify(input),
        encoding: "utf8",
        stdio: "pipe",
      }),
    );
  const incident = (extra) =>
    run(["memory", "incident", "record"], {
      session,
      attempt: "a-run",
      sourceEvent: "owner-1",
      taskType: "api",
      version: "1",
      paths: ["src"],
      component: "api",
      behavior: "missing-case",
      cause: "skipped-check",
      expected: "Cover the case",
      observed: "Case failed",
      intervention: "Owner asked again",
      evidence: "checks/api",
      classification: "avoidable-correction",
      reproduction: "Run the case",
      owner: "fixture",
      ...extra,
    });
  const outcomes = (labels) => {
    const dir = join(root, ".teamlead/v2/sessions", bindingId(state));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(join(dir, "board.json"), JSON.stringify(state));
    return run(["memory", "incident", "outcomes"], {
      labels: labels ?? ids.map((id) => ({ session, task: id, complexity: "high" })),
    });
  };
  const archive = (at) => {
    const dir = join(root, ".teamlead/v2/sessions", bindingId(state), "history");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(join(dir, at.replaceAll(":", "-") + ".json"), "{}");
  };
  const reasons = (labels) =>
    Object.fromEntries(outcomes(labels).excluded.map((row) => [row.task, row.reason]));
  const select = (history) => run(["select"], { catalog: live, ...work, history }).target.model;
  const helpers = { send, task, latest, bound, launch, native, settle, finish, accept, review };
  return { ...helpers, run, state, session, object, incident, outcomes, archive, reasons, select };
}
const three = ["a", "b", "c"];

test("locally accepted work ranks a model only after a current independent review", (t) => {
  const board = team(t, three);
  for (const id of three) {
    board.finish(id);
    board.accept(id);
  }
  const unreviewed = board.outcomes();
  assert.deepEqual(unreviewed.history, []);
  assert.equal(board.select(unreviewed.history), "claude-opus-5-5");
  for (const id of three) {
    assert.equal(board.reasons()[id], "no current independent review");
    board.review(id);
  }
  const { history } = board.outcomes();
  assert.equal(history.length, 3);
  assert.equal(board.select(history), "gpt-5.6-sol");
  board.send("close", { reason: "Owner closed" });
  assert.deepEqual(board.outcomes().history, history);
});

test("a changed result, earlier objection or stale dependency needs its own review and decision", (t) => {
  const board = team(t, three, { deps: { c: ["a"] } });
  board.finish("a");
  board.accept("a");
  board.review("a");
  board.finish("c");
  board.accept("c");
  board.review("c");
  assert.equal(board.outcomes().history.length, 2);
  // The new commit has a check and a decision, but only the old commit was reviewed.
  board.send("change", { ...board.bound("a"), commit: sha(3) });
  assert.deepEqual(board.outcomes().history, []);
  board.accept("a");
  assert.equal(board.reasons().a, "no current independent review");
  assert.equal(board.reasons().c, "not settled");
  // Returning to the reviewed commit does not revive the earlier decision or review.
  board.send("change", { ...board.bound("a"), commit: sha(2) });
  board.task("a").state = "accepted";
  board.send("check", { ...board.bound("a"), pass: true, proof: "Tests passed" });
  assert.equal(board.reasons().a, "acceptance not verified");
  board.accept("a");
  board.review("a", "a-again");
  assert.equal(board.outcomes().history.length, 1);

  board.finish("b");
  board.object("b");
  board.send("change", {
    ...board.bound("b"),
    commit: sha(4),
    correction: {
      baseline: sha(2),
      findings: [blocker.id],
      priorities: [{
        id: blocker.id, exposure: "routine", severity: "material", recovery: "none",
        benefit: "substantial", approach: "distinct", reason: "A normal export silently loses data.",
      }],
      cause: "The last row is skipped",
      remedy: "Write every row",
      reproduction: "Export two rows",
      control: "One row passes",
    },
  });
  board.accept("b");
  assert.equal(board.reasons().b, "no current independent review");
  board.review("b");
  const fixed = board.outcomes().history.find((row) => row.corrections);
  assert.equal(fixed.corrections, 1);
});

test("an objection to an earlier result never leaves a first-pass record", (t) => {
  const board = team(t, ["a", "b"], { deps: { b: ["a"] } });
  board.finish("a");
  board.accept("a");
  board.finish("b");
  board.object("b");
  // The upstream change makes the blocked task stale, so its retry is not charged.
  board.send("change", { ...board.bound("a"), commit: sha(3) });
  board.accept("a");
  board.review("a");
  board.finish("b", { key: "b-again", commit: sha(5) });
  board.accept("b");
  board.review("b");
  assert.equal(board.task("b").corrections, 0);
  assert.deepEqual(
    board.outcomes().history.map((row) => row.corrections),
    [0, 1],
  );
});

test("a rejected result on a closed board stays a rejected outcome", (t) => {
  const board = team(t, ["a", "b"]);
  board.finish("a");
  board.object("a");
  board.finish("b");
  board.send("check", { ...board.bound("b"), pass: false, proof: "Test failed" });
  assert.deepEqual(board.outcomes().history, []);
  board.send("close", { reason: "Owner closed" });
  assert.deepEqual(
    board.outcomes().history.map((row) => [row.outcome, row.corrections]),
    [
      ["rejected", 0],
      ["rejected", 0],
    ],
  );
});

// Clarifications, disputes and checks that could not run exist only under the evidence-bound
// review policy. An earlier policy cannot record them, so there is nothing to withhold.
const skip =
  !("checkStatus" in integration) && "needs the evidence-bound review policy in integration.mjs";
const evidenceTest = (name, run) => test(name, { skip }, run);

// Complete three comparable assignments, the smallest sample that changes a recommendation.
function settledTeam(t, options) {
  const board = team(t, three, options);
  for (const id of three) {
    board.finish(id);
    board.accept(id);
    board.review(id);
  }
  const read = () => {
    const { history, excluded } = board.outcomes();
    return {
      history,
      ids: history.map((row) => row.id),
      choice: board.select(history),
      reason: excluded.find((row) => row.task === "a")?.reason,
    };
  };
  // Read the same evidence while work is paused and closed, then restore the open board.
  const phases = () => {
    const found = [read()];
    for (const op of ["pause", "close"]) {
      const saved = structuredClone(board.state);
      board.send(op, { reason: "Owner decided" });
      assert.notEqual(board.state.phase, "open");
      found.push(read());
      for (const field of Object.keys(board.state)) delete board.state[field];
      Object.assign(board.state, saved);
    }
    return found;
  };
  return { ...board, phases };
}

test("work settled before a board stops stays in history and keeps its recommendation", (t) => {
  const board = settledTeam(t);
  const [open, ...stopped] = board.phases();
  assert.equal(open.history.length, 3);
  assert.equal(open.choice, "gpt-5.6-sol");
  for (const found of stopped) assert.deepEqual(found, open);
});

evidenceTest("an unresolved check or evidence request withholds an outcome, also once closed", (t) => {
  const record = (board, id, fields) => board.send("check", { ...board.bound(id), ...fields });
  const audit = (board, reviewEvidence, proof) =>
    board.send("review", {
      ...board.bound("a"),
      reviewer: board.latest("a-audit").childThreadId,
      reviewerAttempt: board.latest("a-audit").key,
      reject: false,
      findings: [],
      proof,
      reviewEvidence,
    });
  const ask = (board) => {
    const item = { id: "export", disposition: "needs-evidence", reason: "Replay the export" };
    audit(board, verdict("clarify", [item]), "Export evidence missing");
  };
  const unavailable = { unavailable: true, proof: "Simulator could not start" };
  const failed = { pass: false, proof: "Export drops the last row" };
  const passed = { pass: true, proof: "Export includes the last row" };
  for (const [action, hold, settle] of [
    ["check", (board) => record(board, "a", unavailable), (board) => record(board, "a", passed)],
    ["clarify", ask, (board) => audit(board, verdict("approve"), "Replayed the export")],
    [
      "review",
      (board) => record(board, "a-audit", failed),
      (board) => record(board, "a-audit", passed),
    ],
    [
      "review",
      (board) => record(board, "a-audit", unavailable),
      (board) => record(board, "a-audit", passed),
    ],
  ]) {
    const board = settledTeam(t, { audits: ["a"] });
    board.finish("a-audit", { commit: board.task("a").commit });
    const [before] = board.phases();
    assert.equal(before.history.length, 3);
    assert.equal(before.choice, "gpt-5.6-sol");
    hold(board);
    assert.equal(integration.integrationStatus(board.state, "a").action, action);
    for (const held of board.phases()) {
      assert.deepEqual(held.ids, before.ids.slice(1));
      assert.equal(held.reason, "unresolved evidence or required check");
      assert.equal(held.choice, "claude-opus-5-5");
    }
    settle(board);
    for (const after of board.phases()) assert.deepEqual(after, before);
  }
});

evidenceTest("a disputed rejection is not a rejected outcome until its reviewer answers", (t) => {
  const board = team(t, ["a"]);
  board.finish("a");
  board.object("a");
  const closed = () => {
    const saved = structuredClone(board.state);
    board.send("close", { reason: "Owner closed" });
    const { history, excluded } = board.outcomes();
    Object.assign(board.state, saved);
    return [history.map((row) => row.outcome), excluded.find((row) => row.task === "a")?.reason];
  };
  assert.deepEqual(closed(), [["rejected"], undefined]);
  board.send("dispute", {
    ...board.bound("a"),
    review: board.task("a").reviews.at(-1).key,
    findings: [blocker.id],
    proof: "Exported two rows",
    reason: "Did not reproduce",
  });
  assert.deepEqual(closed(), [[], "not settled"]);
  // A failed check is separate evidence, so the result is rejected whatever the reviewer says.
  board.send("check", { ...board.bound("a"), pass: false, proof: "Export drops the last row" });
  assert.deepEqual(closed(), [["rejected"], undefined]);
});

test("incidents link by reservation or unique native ID and unresolved links withhold the session", (t) => {
  const board = team(t, three);
  for (const id of three) {
    board.launch(id);
    if (id === "a") {
      const followup = { taskId: "a+2-task", runId: "a+2-native" };
      const { taskId, childThreadId, childRunId } = board.native("a-run");
      const ids = { taskId, childThreadId, runId: childRunId };
      const { clientRequestId } = board.latest("a");
      board.send("observe", { id, attempt: "a-run", state: "running", clientRequestId, ...ids });
      board.send("observe", { id, attempt: "a-run", state: "running", followup });
      board.settle(id);
      board.settle(id, {
        native: { ...board.native("a+2"), childThreadId },
        clientRequestId: undefined,
      });
    } else board.settle(id);
    board.accept(id);
    board.review(id);
  }
  const counts = () => board.outcomes().history.map((row) => row.avoidableInterventions);
  assert.deepEqual(counts(), [0, 0, 0]);
  board.incident();
  // The same intervention delivered under native identifiers is still one intervention.
  board.incident({ attempt: "a-run-task", cause: "reworded" });
  board.incident({ attempt: "a+2-task", sourceEvent: "reminder" });
  assert.deepEqual(counts(), [1, 0, 0]);
  board.incident({ attempt: "b-run-task", cause: "other" });
  assert.deepEqual(counts(), [1, 1, 0]);
  board.incident({ attempt: "missing", classification: "preference", sourceEvent: "choice" });
  board.incident({ session: "other/session", attempt: "missing" });
  assert.deepEqual(counts(), [1, 1, 0]);
  const { id } = board.incident({ attempt: "missing" });
  const { history, excluded, unlinkedIncidents } = board.outcomes();
  assert.deepEqual(history, []);
  assert.deepEqual(
    excluded.filter((row) => three.includes(row.task)).map((row) => row.reason),
    Array(3).fill("unresolved incident link"),
  );
  assert.ok(unlinkedIncidents.includes(id));
  assert.equal(board.select(history), "claude-opus-5-5");
});

test("settings and labels that could carry private text are withheld from every export", (t) => {
  const board = team(t, three);
  const extra = [
    { apiKey: "synthetic-private" },
    { reasoningEffort: "synthetic-private" },
    { "acme-merger": true },
  ];
  for (const [index, id] of three.entries()) {
    board.finish(id, { actualOptions: { reasoningEffort: "high", ...extra[index] } });
    board.accept(id);
    board.review(id);
  }
  const result = board.outcomes();
  assert.deepEqual(result.history, []);
  assert.doesNotMatch(JSON.stringify(result), /private|apiKey|merger/);
  for (const id of three) assert.equal(board.reasons()[id], "unsafe execution settings");

  const safe = team(t, ["a"]);
  safe.finish("a", { actualOptions: { reasoningEffort: "high", fastMode: true } });
  safe.accept("a");
  safe.review("a");
  const label = { session: safe.session, task: "a", complexity: "high" };
  const [row] = safe.outcomes([{ ...label, taskType: "api/export" }]).history;
  assert.deepEqual([row.taskType, row.options.fastMode], ["api/export", true]);
  for (const taskType of [
    "synthetic private customer note",
    "synthetic@example.org",
    "synthetic-private-note-about-a-person",
    "API_KEY=synthetic",
    "x".repeat(80),
  ])
    assert.throws(
      () => safe.outcomes([{ ...label, taskType }]),
      ({ stderr }) => /label/.test(stderr) && !stderr.includes(taskType),
    );
});

test("cost and interventions from another model are never charged to the one that finished", (t) => {
  const board = team(t, three);
  const failed = (id, extra) =>
    board.finish(id, { key: id + "-first", status: "failed", metrics: { costUsd: 4 }, ...extra });
  failed("a", { executedModel: "gpt-5.6-mini" });
  failed("b", { executedModel: undefined, actualOptions: undefined });
  failed("c");
  for (const id of three) {
    board.finish(id, { metrics: { costUsd: 1 } });
    board.accept(id);
    board.review(id);
  }
  board.incident({ attempt: "a-first" });
  const { history } = board.outcomes();
  assert.equal(board.reasons().a, "more than one execution setting");
  assert.equal(board.reasons().b, "execution settings not confirmed");
  assert.deepEqual(
    history.map((row) => [row.model, row.costUsd, row.avoidableInterventions]),
    [["gpt-5.6-sol", 5, 0]],
  );
});

test("an incomplete or altered session name withholds only the session it could mean", (t) => {
  const [mine, other] = ["lead", "other"].map((lead) => {
    const board = team(t, three, { lead });
    for (const id of three) {
      board.finish(id);
      board.accept(id);
      board.review(id);
    }
    // Two leads that started an hour apart.
    board.state.history[0].at = `2026-01-02T0${lead === "lead" ? 3 : 4}:04:05.678Z`;
    return { ...board, session: incidentSession(board.state) };
  });
  const [binding, at] = mine.session.split("/");
  const archived = binding + "/2025-12-01T00:00:00.000Z";
  const row = mine.incident();
  const derive = (session, extra) => {
    const boards = [mine, other].map(({ session, state }) => ({ session, state }));
    const labels = boards.flatMap(({ session }) =>
      three.map((task) => ({ session, task, complexity: "high" })),
    );
    const rows = [{ ...row, session, attempt: "missing", ...extra }];
    const result = deriveOutcomes(boards, rows, labels, [archived]);
    assert.deepEqual(result.unlinkedIncidents, extra ? [] : [row.id]);
    const held = result.excluded.filter((item) => item.reason === "unresolved incident link");
    return [mine, other].map(({ session }) => held.some((item) => item.session === session));
  };
  const zone = (hours, suffix) =>
    new Date(Date.parse(at) + hours * 3600000).toISOString().replace("Z", suffix);
  const times = [
    at,
    at.slice(0, -1),
    at.replace("Z", "+00:00"),
    at.replace("Z", "+0000"),
    zone(2, "+02:00"),
    zone(-5, "-05:00"),
    at.replace(".678", ""),
    at.replace(".678Z", ""),
    at.replace("678", "6"),
    at.replace("678Z", "678901Z"),
    at.slice(0, 16),
    at.replace("T", " "),
    at.replaceAll(":", "-"),
    at.replace("678", "679"),
    at.replace("05.678", "35.678"),
  ];
  for (const time of times)
    for (const session of [time, binding + "/" + time])
      if (session !== mine.session) assert.deepEqual(derive(session), [true, false], session);
  for (const session of [
    mine.session,
    binding,
    binding + "/",
    binding.toUpperCase() + "/" + at,
    binding.slice(0, 12),
    binding.slice(0, -1) + "/" + at,
    binding + "/2024-01-01T00:00:00.000Z",
    "f".repeat(64) + "/" + at,
  ])
    assert.deepEqual(derive(session), [true, false], session);
  // Names that belong to other work leave both sessions usable.
  for (const session of [
    archived,
    archived.slice(0, -1),
    "f".repeat(64) + "/2024-01-01T00:00:00.000Z",
    "f".repeat(64) + "/" + at.replace("678", "679"),
    "2024-01-01T00:00:00.000Z",
    "typed by hand",
  ])
    assert.deepEqual(derive(session), [false, false], session);
  // An excluded event, such as an owner preference, needs no link.
  assert.deepEqual(derive(at.slice(0, -1), { status: "excluded" }), [false, false]);
});

test("a session name without its Z cannot erase an intervention or change the ranking", (t) => {
  const board = team(t, three);
  for (const id of three) {
    board.finish(id);
    board.accept(id);
    board.review(id);
  }
  assert.equal(board.select(board.outcomes().history), "gpt-5.6-sol");
  const { id } = board.incident({ session: board.session.slice(0, -1) });
  const result = board.outcomes();
  assert.deepEqual([result.history, result.unlinkedIncidents], [[], [id]]);
  assert.equal(board.select(result.history), "claude-opus-5-5");

  // An archived session of the same lead is known, so it withholds nothing.
  const next = team(t, three);
  for (const id of three) {
    next.finish(id);
    next.accept(id);
    next.review(id);
  }
  const earlier = "2025-12-01T00:00:00.000Z";
  const session = bindingId(next.state) + "/" + earlier;
  next.incident({ session, attempt: "earlier" });
  assert.equal(next.outcomes().history.length, 0);
  next.archive(earlier);
  assert.equal(next.outcomes().history.length, 3);
  next.incident();
  assert.deepEqual(
    next.outcomes().history.map((row) => row.avoidableInterventions),
    [1, 0, 0],
  );
});

test("an incident links to its assignment when the session start uses another offset", (t) => {
  const board = team(t, three);
  for (const id of three) {
    board.finish(id);
    board.accept(id);
    board.review(id);
  }
  const [binding, at] = board.session.split("/");
  const local = new Date(Date.parse(at) - 5 * 3600000).toISOString().replace("Z", "-05:00");
  const written = [at.replace("Z", "+00:00"), local].map((start) => binding + "/" + start);
  // One reminder, delivered under each name and again under a native ID.
  const { id } = board.incident({ session: written[0] });
  assert.equal(board.incident().id, id);
  assert.equal(board.incident({ session: written[1] }).id, id);
  board.incident({ session: written[1], attempt: "a-run-task" });
  const result = board.outcomes();
  assert.deepEqual(result.unlinkedIncidents, []);
  assert.deepEqual(
    result.history.map((row) => row.avoidableInterventions),
    [1, 0, 0],
  );
  // The same clock reading in another zone names no known session, so the lead's rows wait.
  board.incident({ session: binding + "/" + at.replace("Z", "+01:00"), sourceEvent: "other" });
  assert.equal(board.outcomes().history.length, 0);
});

test("local paths never become provider or model names in history", () => {
  const reported = (executedModel, providerInstanceId = "codex") => {
    const target = { providerInstanceId, model: "requested", options: {} };
    const assignment = { role: "implementation", target };
    const attempts = [attempt({ executedModel, target })];
    const result = derive([settled("a", { assignment, attempts })]);
    assert.doesNotMatch(JSON.stringify(result), /Synthetic|private/);
    const [row] = result.history;
    return row ? [row.providerInstanceId, row.model] : result.excluded[0].reason;
  };
  for (const path of [
    "C:/Users/Synthetic/work",
    "c:Synthetic",
    "model@C:/Synthetic",
    "org/../private",
    "org/./private",
    "org//private",
    "org/private/",
    "org/.private",
    "org/model:../private",
    "Users/Synthetic/work",
    "org/home/Synthetic",
    "file:/Synthetic",
    "org/private.md",
    "a/b/c/d/private",
  ]) {
    assert.equal(reported(path), "unsafe execution settings", path);
    assert.equal(reported("gpt-5.6-sol", path), "unsafe execution settings", path);
  }
  for (const route of [
    "gpt-5.6-sol",
    "org/model",
    "openrouter/org/model:free",
    "vertex/gemini-2.5-pro@001",
    "accounts/fireworks/models/llama-v3p1",
    "anthropic.claude-opus-v1:0",
    "claude-opus-5-6[1m]",
  ]) {
    assert.deepEqual(reported(route), ["codex", route]);
    assert.deepEqual(reported("model", route), [route, "model"]);
  }
});

test("a follow-up run on other or unreported settings withholds the outcome", (t) => {
  const board = team(t, three);
  const settings = {
    a: {},
    b: { executedModel: "gpt-5.6-mini" },
    c: { executedModel: undefined, actualOptions: undefined },
  };
  for (const id of three) {
    board.launch(id);
    const attempt = id + "-run";
    const { taskId, childThreadId, childRunId } = board.native(attempt);
    const { clientRequestId } = board.latest(id);
    const base = { id, attempt, state: "running" };
    board.send("observe", { ...base, clientRequestId, taskId, childThreadId, runId: childRunId });
    const followup = { taskId: id + "+2-task", runId: id + "+2-native" };
    board.send("observe", { ...base, followup });
    // The first run settles before the follow-up, so only the event keeps its settings.
    board.settle(id, { metrics: { costUsd: 4 }, ...settings[id] });
    board.settle(id, {
      native: { ...board.native(id + "+2"), childThreadId },
      clientRequestId: undefined,
      metrics: { costUsd: 1 },
    });
    board.accept(id);
    board.review(id);
  }
  const { history } = board.outcomes();
  assert.deepEqual(
    history.map((row) => row.costUsd),
    [null],
  );
  assert.equal(board.reasons().b, "more than one execution setting");
  assert.equal(board.reasons().c, "execution settings not confirmed");
});

test("a reviewed false alarm stays out of history when it arrives under a native ID", (t) => {
  const board = team(t, three);
  for (const id of three) {
    board.finish(id);
    board.accept(id);
    board.review(id);
  }
  const interventions = () => {
    const { history } = board.outcomes();
    return history.map((row) => row.avoidableInterventions);
  };
  const { history: before } = board.outcomes();
  const review = ({ id, revision }, classification) =>
    board.run(["memory", "incident", "update"], {
      ...{ id, revision, classification },
      ...{ reviewer: "fixture", reason: "Owner confirmed" },
    });
  const original = board.incident();
  assert.deepEqual(interventions(), [1, 0, 0]);
  const reviewed = review(original, "false-alarm");
  const session = board.session.replace("Z", "+00:00");
  assert.equal(board.incident({ session }).duplicate, true);
  for (const attempt of ["a-run-task", "a-run-native"]) {
    assert.equal(board.incident({ session, attempt }).duplicate, false);
    assert.deepEqual(board.outcomes().history, before);
  }
  assert.equal(board.select(board.outcomes().history), board.select(before));
  // A different event or attempt is still charged, and so is a changed decision.
  board.incident({ attempt: "b-run-task" });
  assert.deepEqual(interventions(), [0, 1, 0]);
  const reminder = board.incident({ attempt: "a-run-task", sourceEvent: "owner-2" });
  assert.deepEqual(interventions(), [1, 1, 0]);
  review(reminder, "defect");
  assert.deepEqual(interventions(), [0, 1, 0]);
  review(reviewed, "avoidable-correction");
  assert.deepEqual(interventions(), [1, 1, 0]);
});
