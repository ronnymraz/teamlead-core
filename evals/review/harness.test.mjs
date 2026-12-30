import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { trials, score, summarize } from "./harness.mjs";
import { suite, grade, example } from "./run.mjs";

const items = suite().slice(0, 1);
const settings = { effort: "medium", nested: { seed: 4 } };
const requests = trials(items, "demo", settings, 2);
const responses = requests.map(({ trial, model, settings }) => ({
  trial, model, settings, costUsd: 0.25, answer: example(items[0]),
}));
const evaluate = (rows) => score(requests, rows, items, grade);

test("reject bad counts, incomplete pairs, duplicate trials and execution mismatches", () => {
  for (const n of [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(() => trials(items, "demo", settings, n));
  for (const model of ["", "  ", null, 3])
    assert.throws(() => trials(items, model, settings, 1));
  for (const options of [null, false, ["medium"], "medium"])
    assert.throws(() => trials(items, "demo", options, 1));
  for (const rows of [
    responses.slice(1), [...responses, responses[0]], [responses[1], ...responses.slice(1)],
    [null, ...responses.slice(1)],
  ]) assert.throws(() => evaluate(rows));
  for (const patch of [
    { trial: "invented" }, { model: "Demo" }, { settings: { ...settings, nested: { seed: "4" } } },
    { settings: {} }, { settings: { ...settings, more: 1 } }, { costUsd: -1 },
    { costUsd: undefined }, { costUsd: "0" }, { costUsd: Infinity },
    { answer: undefined }, { error: " " }, { pass: true },
  ]) assert.throws(() => evaluate([{ ...responses[0], ...patch }, ...responses.slice(1)]));
});

test("invalid decisions fail, outages stay incomplete and unreported cost stays unknown", () => {
  const rows = structuredClone(responses);
  rows[1].answer = null;
  rows[2].error = "disconnected";
  rows[2].costUsd = null;
  const report = summarize(evaluate(rows));
  assert.equal(report.costUsd, null);
  assert.equal(report.before.costUsd, null);
  assert.equal(report.after.costUsd, 0.5);
  assert.equal(report.incomplete, 1);
  assert.equal(report.regressed, 1);
  assert.equal(report.before.errors, 1);
  assert.equal(report.before.passed, 1);
  assert.equal(report.after.failed, 1);
});

for (const role of ["review", "worker"]) {
  test(role + " CLI runs scripted cases, generates dry trials and scores both directions", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "tl-eval-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const script = fileURLToPath(new URL("../" + role + "/run.mjs", import.meta.url));
    function invoke(name, args, expected = 0) {
      const out = join(dir, name);
      const result = spawnSync(process.execPath, [script, "--out", out, ...args], { encoding: "utf8" });
      assert.equal(result.status, expected, result.stderr);
      const summary = join(out, "summary.json");
      return existsSync(summary) ? JSON.parse(readFileSync(summary)) : undefined;
    }
    const read = (name) => readFileSync(join(dir, name), "utf8").trim().split("\n").map(JSON.parse);
    const scriptReport = invoke("script", []);
    assert.deepEqual(scriptReport.failures, []);
    const reference = read("script/replay.jsonl");
    assert.equal(scriptReport.cases, reference.length);
    const args = ["--model", "demo", "--settings", JSON.stringify(settings), "--samples", "2"];
    assert.equal(invoke("dry", args).trials, reference.length * 4);
    const requests = read("dry/trials.jsonl");
    const path = join(dir, "responses.jsonl");
    for (const reverse of [false, true]) {
      const rows = requests.map(({ id, trial, model, settings, arm }) => {
        const ref = reference.find((r) => r.id === id);
        const answer = (arm === "after") !== reverse ? ref.after.answer : ref.before.answer;
        return JSON.stringify({ trial, model, settings, answer, costUsd: null });
      });
      writeFileSync(path, rows.join("\n"));
      const report = invoke("score-" + reverse, [...args, "--responses", path], Number(reverse));
      assert.equal(report.improved, reverse ? 0 : reference.length * 2);
      assert.equal(report.regressed, reverse ? reference.length * 2 : 0);
      assert.equal(report.costUsd, null);
    }
    writeFileSync(path, "not JSON");
    assert.equal(invoke("bad-json", [...args, "--responses", path], 1), undefined);
    assert.equal(invoke("bad-case", ["--case", "recovery-1,recovery-1"], 1), undefined);
    assert.equal(invoke("bad-count", ["--model", "demo", "--samples", "0"], 1), undefined);
  });
}
