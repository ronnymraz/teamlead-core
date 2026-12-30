import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs, isDeepStrictEqual as same } from "node:util";

const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v) => typeof v === "string" && v.trim() !== "";
const digest = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const arms = ["before", "after"];

export function trials(items, model, settings, samples) {
  if (!text(model) || !object(settings) || !Number.isSafeInteger(samples) || samples < 1)
    throw Error("Expected model, JSON object settings and positive integer samples");
  const rows = [];
  for (const item of items) {
    for (let sample = 1; sample <= samples; sample++) {
      for (const arm of arms) {
        const brief = arm === "before" ? "" : item.brief;
        const input = { ...item.input, brief };
        const row = { id: item.id, sample, arm, model, settings, input };
        rows.push({ ...row, trial: digest(row) });
      }
    }
  }
  return rows;
}

export function score(requests, responses, items, grade) {
  const cases = new Map(items.map((item) => [item.id, item]));
  const byTrial = new Map();
  for (const row of responses) {
    if (!object(row) || !text(row.trial) || byTrial.has(row.trial))
      throw Error("Malformed or duplicate trial");
    byTrial.set(row.trial, row);
  }
  if (!requests.length || requests.length !== responses.length)
    throw Error("Expected exactly one response per trial");
  return requests.map(({ input, ...request }) => {
    const row = byTrial.get(request.trial);
    if (!row || request.model !== row.model || !same(request.settings, row.settings))
      throw Error("Missing trial or model/settings mismatch");
    const { costUsd, answer, error } = row;
    if (costUsd !== null && (!Number.isFinite(costUsd) || costUsd < 0))
      throw Error("Expected nonnegative costUsd or explicit null");
    if (Object.keys(row).some((k) => !["trial", "model", "settings", "costUsd", "answer", "error"].includes(k)) ||
        (error !== undefined && !text(error)) || (answer === undefined && !error))
      throw Error("Malformed sample");
    const result = grade(cases.get(request.id), answer);
    // Do not count outages as model decisions or discard partial traces.
    return { ...request, costUsd, answer, ...result, ...(error && { error, pass: null }) };
  });
}

function total(rows) {
  return rows.some((r) => r.costUsd === null) ? null : rows.reduce((n, r) => n + r.costUsd, 0);
}

function counts(rows) {
  const decisions = rows.filter((r) => !r.error);
  const count = (key) => decisions.filter((r) => r[key]).length;
  const group = {
    samples: rows.length, errors: rows.length - decisions.length,
    passed: count("pass"), failed: decisions.length - count("pass"), costUsd: total(rows),
  };
  if (rows[0].axes) {
    group.falseBlocks = count("falseBlock");
    group.misses = count("miss");
    group.clarifications = decisions.filter((r) => r.verdict === "clarify").length;
    group.axesCorrect = Object.fromEntries(Object.keys(rows[0].axes).map((axis) =>
      [axis, decisions.filter((r) => r.axes[axis]).length]));
  }
  return group;
}

function comparison(rows) {
  const before = rows.filter((r) => r.arm === "before");
  const after = rows.filter((r) => r.arm === "after");
  const pairs = new Map(before.map((r) => [r.id + "/" + r.sample, r]));
  const result = { before: counts(before), after: counts(after), improved: 0, regressed: 0, incomplete: 0 };
  for (const current of after) {
    const old = pairs.get(current.id + "/" + current.sample);
    if (old.error || current.error) result.incomplete++;
    else if (old.pass && !current.pass) result.regressed++;
    else if (!old.pass && current.pass) result.improved++;
  }
  return result;
}

export function summarize(rows) {
  const groups = Object.groupBy(rows, (r) => r.id);
  return {
    costUsd: total(rows), ...comparison(rows),
    cases: Object.fromEntries(Object.entries(groups).map(([id, group]) => [id, comparison(group)])),
  };
}

export function run(all, grade, controls) {
  const { values } = parseArgs({
    options: Object.fromEntries(["out", "case", "model", "settings", "samples", "responses"]
      .map((key) => [key, { type: "string" }])),
  });
  const { out, model, responses, settings, samples } = values;
  if (!out || (model === undefined && [settings, samples, responses].some((v) => v !== undefined)))
    throw Error("Supply --out and use --model for paired trials");
  const ids = values.case?.split(",");
  const items = ids ? all.filter((item) => ids.includes(item.id)) : all;
  if (ids && items.length !== ids.length) throw Error("Unknown or duplicate case");
  function save(name, rows, summary) {
    mkdirSync(out, { mode: 0o700 });
    const write = (file, data) => writeFileSync(join(out, file), data + "\n", { flag: "wx", mode: 0o600 });
    write(name + ".jsonl", rows.map((row) => JSON.stringify(row)).join("\n"));
    write("summary.json", JSON.stringify(summary, null, 2));
  }
  if (model === undefined) {
    const rows = items.map((item) => {
      const { before, after } = controls(item);
      return {
        id: item.id, input: { ...item.input, brief: item.brief },
        before: { answer: before, ...grade(item, before) },
        after: { answer: after, ...grade(item, after) },
      };
    });
    const failures = rows.filter((r) => r.before.pass || !r.after.pass).map((r) => r.id);
    save("replay", rows, { mode: "scripted", cases: rows.length, failures, costUsd: 0 });
    if (failures.length) process.exitCode = 1;
    return;
  }
  const requests = trials(items, model, JSON.parse(settings ?? "{}"), Number(samples ?? "1"));
  if (responses === undefined) {
    save("trials", requests, { mode: "dry run", trials: requests.length, costUsd: 0 });
    return;
  }
  const lines = readFileSync(responses, "utf8").trim().split(/\r?\n/);
  const rows = score(requests, lines.map((line) => JSON.parse(line)), items, grade);
  const summary = summarize(rows);
  save("results", rows, { mode: "response file", ...summary });
  if (summary.incomplete || summary.after.failed) process.exitCode = 1;
}
