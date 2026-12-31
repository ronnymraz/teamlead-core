export const EFFORT_KEYS = [
  "reasoningEffort",
  "effort",
  "reasoning",
  "variant",
  "reasoning_effort",
  "thinking_level",
  "thought_level",
  "thinking",
];

const levels = new Set(["minimal", "low", "medium", "high", "xhigh", "max"]);
function efforts(options) {
  const pairs = Array.isArray(options)
    ? options.map((pair) => [pair?.id, pair?.value])
    : Object.entries(options ?? {});
  return pairs.filter(([id]) => EFFORT_KEYS.includes(id)).map(([, value]) => value);
}

// Keep T3's reported ID in evidence. Only Antigravity appends the selected
// thought level, and the suffix must agree with both the request and the run.
export function matchesModel(attempt, reported = attempt?.executedModel, actual = attempt?.actualOptions) {
  const { target, driverKind } = attempt ?? {};
  if (!target?.model || !reported) return false;
  if (reported === target.model) return true;
  if (driverKind !== "antigravity") return false;
  const requested = efforts(target.options);
  const [level] = requested;
  return levels.has(level) && reported === target.model + "-" + level &&
    requested.every((v) => v === level) && efforts(actual).every((v) => v === level);
}
