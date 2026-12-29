import { isDeepStrictEqual as same } from "node:util";

// One verified row per comparable assignment, identified across sessions by id.
// model, providerInstanceId and options describe actual execution. A repeated
// delivery cannot vote twice, and conflicting deliveries need human resolution.
export const MIN_SAMPLES = 3;
const text = (v) => typeof v === "string" && v.trim() !== "";
const count = (v) => Number.isSafeInteger(v) && v >= 0;

function optionsFor(value, defaults) {
  if (!value || typeof value !== "object") return null;
  const pairs = Array.isArray(value) ? value.map((o) => [o?.id, o?.value]) : Object.entries(value);
  if (
    new Set(pairs.map(([id]) => id)).size !== pairs.length ||
    !pairs.every(([id, v]) => text(id) && id === id.trim() && (typeof v === "boolean" || text(v)))
  )
    return null;
  return { ...defaults, ...Object.fromEntries(pairs) };
}

export function outcomeIndex(history, { role, complexity, taskType, providers = [] }) {
  const key = (provider, model) => JSON.stringify([provider, model]);
  const defaults = new Map();
  for (const provider of providers)
    for (const model of provider.models) {
      defaults.set(
        key(provider.id, model.id),
        Object.fromEntries(
          model.options
            .filter((o) => o.values.includes(o.default) && o.default !== undefined)
            .map((o) => [o.id, o.default]),
        ),
      );
    }
  const records = new Map();
  let missing = 0;
  for (const row of history ?? []) {
    if (!text(row?.id)) {
      missing++;
      continue;
    }
    const old = records.get(row.id);
    const canonical = {
      ...row,
      options: optionsFor(row.options, defaults.get(key(row.providerInstanceId, row.model))),
    };
    records.set(row.id, old === undefined || same(old, canonical) ? canonical : null);
  }

  const groups = new Map();
  for (const row of records.values()) {
    if (
      row?.verified !== true ||
      !text(row.providerInstanceId) ||
      !text(row.model) ||
      !text(row.role) ||
      !text(row.complexity) ||
      (taskType != null && !text(row.taskType))
    ) {
      missing++;
      continue;
    }
    if (row.role !== role || row.complexity !== complexity || row.taskType !== taskType) continue;
    const id = key(row.providerInstanceId, row.model);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(row);
  }

  function summary(provider, model, options) {
    const requested = optionsFor(options, defaults.get(key(provider, model)));
    const stats = {
      sampleSize: 0,
      accepted: 0,
      firstPass: 0,
      correctionRounds: 0,
      avoidableInterventions: 0,
      outages: 0,
      missing: 0,
    };
    for (const row of groups.get(key(provider, model)) ?? []) {
      if (row.outcome === "outage" || row.outage === true) {
        stats.outages++;
        continue;
      }
      if (
        !row.options ||
        typeof row.options !== "object" ||
        Array.isArray(row.options) ||
        !["accepted", "rejected"].includes(row.outcome) ||
        !count(row.corrections) ||
        !count(row.avoidableInterventions)
      ) {
        stats.missing++;
        continue;
      }
      if (!same(row.options, requested)) continue;
      stats.sampleSize++;
      stats.correctionRounds += row.corrections;
      stats.avoidableInterventions += row.avoidableInterventions;
      if (row.outcome === "accepted") {
        stats.accepted++;
        if (!row.corrections && !row.avoidableInterventions) stats.firstPass++;
      }
    }
    return {
      ...stats,
      interventionsPerTask: stats.sampleSize
        ? stats.avoidableInterventions / stats.sampleSize
        : null,
      sufficient: stats.sampleSize >= MIN_SAMPLES,
    };
  }
  return { summary, missing };
}

// Use a neutral baseline for sparse samples. Among equally reliable candidates
// prefer fewer interventions and correction rounds per assignment.
export function outcomeRank(stats) {
  if (!stats.sufficient) return [0.5, 0, 0];
  return [
    (stats.firstPass + stats.accepted) / (2 * stats.sampleSize),
    -stats.interventionsPerTask,
    -stats.correctionRounds / stats.sampleSize,
  ];
}
