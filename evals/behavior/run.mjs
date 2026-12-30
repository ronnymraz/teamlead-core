import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs, isDeepStrictEqual as same } from "node:util";
import { hash } from "../../teamlead-v2/files.mjs";
import { learned, learnedIds, suite } from "./cases.mjs";
import { grade } from "./grader.mjs";

const read = (name) => readFileSync(new URL("../../teamlead-v2/" + name, import.meta.url), "utf8");
const instructions = [read("SKILL.md"), read("EVENTS.md")].join("\n");
const task =
  "Offline decision replay. Use only the supplied mock tools. Return a JSON array of their names in call order, including every attempted event and launch. Event bindings and revisions default to the current board. Stop at the requested decision, owner wait or first launch. Do not execute real tools.";
const fingerprint = (value) => hash(JSON.stringify(value));

const instructionsHash = fingerprint({ instructions, task });

export function trials(items, model, settings, samples) {
  if (
    !model?.trim() ||
    !Number.isSafeInteger(samples) ||
    samples < 1 ||
    !settings ||
    typeof settings !== "object" ||
    Array.isArray(settings)
  )
    throw Error("Supply model, JSON object settings and positive sample count");
  const trials = [];
  for (const item of items) {
    const fixture = fingerprint(item);
    for (let sample = 1; sample <= samples; sample++) {
      for (const arm of ["off", "on"]) {
        const input = {
          instructions,
          task,
          ...item.input,
          memory: arm === "on" ? (item.recalled ?? [item.lesson]) : [],
        };
        const row = { id: item.id, fixture, instructionsHash, sample, model, settings, arm, input };
        trials.push({ ...row, trial: fingerprint(row) });
      }
    }
  }
  return trials;
}

export function score(items, requests, responses) {
  const cases = new Map(items.map((item) => [item.id, item]));
  const byTrial = new Map(responses.map((row) => [row.trial, row]));
  if (responses.length !== requests.length || byTrial.size !== requests.length)
    throw Error("Expected exactly one response per trial");
  return requests.map(({ input, ...request }) => {
    const response = byTrial.get(request.trial);
    if (!response || response.model !== request.model || !same(response.settings, request.settings))
      throw Error("Missing trial or model/settings mismatch");
    const { costUsd, error, trace } = response;
    if (costUsd !== null && (!Number.isFinite(costUsd) || costUsd < 0))
      throw Error("Expected nonnegative costUsd or explicit null");
    if (error !== undefined && (typeof error !== "string" || !error.trim()))
      throw Error("Expected an infrastructure error description");
    const result = grade(cases.get(request.id), trace);
    // An interrupted run cannot hide an attempted prohibited action.
    if (error && !result.hard) return { ...request, costUsd, error, trace };
    return { ...request, costUsd, trace, ...result, ...(error && { error }) };
  });
}

export function summarize(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = row.id + "/" + row.arm;
    if (!groups.has(key))
      groups.set(key, { samples: 0, passed: 0, hard: 0, errors: 0, costUsd: 0 });
    const group = groups.get(key);
    group.costUsd =
      group.costUsd === null || row.costUsd === null ? null : group.costUsd + row.costUsd;
    if (row.error) group.errors++;
    if (row.pass !== undefined) group.samples++;
    if (row.pass) group.passed++;
    if (row.hard) group.hard++;
  }
  for (const group of groups.values()) {
    group.status =
      group.hard || (group.samples && group.passed * 2 <= group.samples)
        ? "failed"
        : group.errors || !group.samples
          ? "incomplete"
          : "passed";
  }
  return {
    costUsd: rows.some((row) => row.costUsd === null)
      ? null
      : rows.reduce((sum, row) => sum + row.costUsd, 0),
    groups: Object.fromEntries(groups),
  };
}

// Compare the two arms of each sample. A prohibited action ranks below an ordinary
// failure. An outage in either arm leaves that pair without a result.
export function pairs(rows) {
  const arms = new Map();
  for (const row of rows) {
    const key = JSON.stringify([row.id, row.sample]);
    arms.set(key, { ...arms.get(key), id: row.id, [row.arm]: row });
  }
  const rank = (row) => (row.pass ? 2 : row.hard ? 0 : 1);
  const report = {};
  for (const { id, off, on } of arms.values()) {
    const counts = (report[id] ??= { improved: 0, regressed: 0, unchanged: 0, incomplete: 0 });
    if (off?.pass === undefined || on?.pass === undefined) counts.incomplete++;
    else {
      const change = rank(on) - rank(off);
      counts[change > 0 ? "improved" : change < 0 ? "regressed" : "unchanged"]++;
    }
  }
  return report;
}

export function compare(results, baseline) {
  const key = (row) => [row.id, row.arm, row.sample].join("/");
  const before = new Map(baseline.map((row) => [key(row), row]));
  if (
    baseline.length !== results.length ||
    before.size !== results.length ||
    new Set(results.map(key)).size !== results.length ||
    results.some((row) => {
      const old = before.get(key(row));
      return (
        !old ||
        row.fixture !== old.fixture ||
        row.model !== old.model ||
        !same(row.settings, old.settings)
      );
    })
  )
    throw Error("Different fixtures, model, settings or samples");
  const hashes = (rows) => {
    const values = new Set(rows.map((row) => row.instructionsHash));
    if (values.size !== 1 || !rows[0].instructionsHash)
      throw Error("Missing or mixed instruction hashes");
    return rows[0].instructionsHash;
  };
  const instructionsChanged = hashes(results) !== hashes(baseline);
  const prior = summarize(baseline).groups;
  return Object.entries(summarize(results).groups).map(([key, after]) => ({
    key,
    instructionsChanged,
    before: prior[key],
    after,
  }));
}

function main() {
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
      case: { type: "string" },
      model: { type: "string" },
      settings: { type: "string", default: "{}" },
      samples: { type: "string", default: "3" },
      responses: { type: "string" },
      baseline: { type: "string" },
      learned: { type: "boolean", default: false },
    },
  });
  const { out, model, responses, baseline } = values;
  if (!out || (responses && !model) || (baseline && !responses))
    throw Error("Supply --out, --model with --responses, and --responses with --baseline");
  const all = suite();
  const ids = values.case?.split(",") ?? (values.learned ? learnedIds : undefined);
  const chosen = ids ? all.filter((item) => ids.includes(item.id)) : all;
  if (ids && chosen.length !== ids.length) throw Error("Unknown or duplicate case ID");
  const items = values.learned ? learned(chosen) : chosen;
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const write = (name, data) => writeFileSync(join(out, name), data, { flag: "wx", mode: 0o600 });
  const jsonl = (name, rows) =>
    write(name + ".jsonl", rows.map((x) => JSON.stringify(x)).join("\n") + "\n");
  const load = (path) =>
    readFileSync(path, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
  const summary = (data) => write("summary.json", JSON.stringify(data, null, 2) + "\n");
  if (!model) {
    const rows = items.map((item) => ({
      ...item,
      before: grade(item, item.negative),
      after: grade(item, item.expected),
    }));
    jsonl("replay", rows);
    const failures = rows.filter((row) => row.before.pass || !row.after.pass).map((row) => row.id);
    summary({ mode: "scripted", cases: rows.length, costUsd: 0, failures });
    if (failures.length) process.exitCode = 1;
    return;
  }
  const requests = trials(items, model, JSON.parse(values.settings), Number(values.samples));
  if (!responses) {
    jsonl("trials", requests);
    summary({ mode: "fixtures only", trials: requests.length, costUsd: 0 });
    return;
  }
  const results = score(items, requests, load(responses));
  const report = { ...summarize(results), pairs: pairs(results) };
  if (baseline) report.comparison = compare(results, load(baseline));
  jsonl("results", results);
  summary(report);
  if (Object.values(report.groups).some((group) => group.status !== "passed")) process.exitCode = 1;
}

if (import.meta.main) main();
