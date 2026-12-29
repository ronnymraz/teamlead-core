import test from "node:test";
import assert from "node:assert/strict";
import { assertAvailable, selectModel } from "./teamlead-v2/selection.mjs";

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
    /Same provider .* because of the explicit choice/,
  );
  const alone = pick({ ...review, catalog: catalog(claude(), second) });
  assert.match(alone.why, /Same provider .* No different one is available/);
  assert.match(pick({ ...review, implementationProvider: null }).why, /was not given/);
  const unknown = catalog(claude(), codex({ driverKind: undefined }));
  assert.match(pick({ ...review, catalog: unknown }).why, /cannot confirm/);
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
