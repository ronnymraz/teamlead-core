// Proposes a delegate target from a raw orchestrator_capabilities result. It never dispatches,
// and a proposal is not permission to start work or evidence of a review.
//
// preferred (explicit owner choices, all optional; null when there are none):
//   { providerInstanceId, model, effort, options }
//   effort is matched to the model's advertised effort key. options is {id: value} or
//   [{id, value}] with exact advertised ids.
// history (comparable means same role and complexity; pass only outcomes still worth weighing):
//   [{ providerInstanceId?, model, role, complexity, outcome }]
//   model is the executed model. Only "accepted" and "rejected" count toward its record.
// capacity (anything omitted is unknown, not full):
//   { freeSlots?, providers?: { [providerInstanceId]: { available?, remaining?, reason? } } }
//   remaining is the unused fraction of the provider's usage limit, from 0 to 1.

const ROLES = ["implementation", "review"];
const COMPLEXITIES = ["low", "medium", "high"];
const EFFORT_KEYS = [
  "reasoningEffort",
  "effort",
  "reasoning",
  "variant",
  "reasoning_effort",
  "thinking_level",
  "thought_level",
  "thinking",
];
const LOW_CAPACITY = 0.1;
const MAX_ALTERNATIVES = 3;

const check = (ok, reason) => {
  if (!ok) throw Error(reason);
};
const list = (x) => (Array.isArray(x) ? x : []);
const isObject = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const isText = (x) => typeof x === "string" && x.trim() !== "";
const sentence = (text) => (/[.!?]$/.test(text) ? text : text + ".");
const setting = ([key, value]) => key + "=" + JSON.stringify(value);

function readPreferred(preferred) {
  const input = preferred ?? {};
  check(isObject(input), "preferred must be an object or null");
  const { providerInstanceId = null, model = null, effort = null, options, ...unknown } = input;
  check(!Object.keys(unknown).length, "Unknown preferred field: " + Object.keys(unknown)[0]);
  for (const [key, value] of Object.entries({ providerInstanceId, model, effort }))
    check(value === null || isText(value), "preferred." + key + " must be a non-empty string");
  check(options == null || typeof options === "object", "preferred.options must be an object");
  const entries = Array.isArray(options)
    ? options.map((o) => [o?.id, o?.value])
    : Object.entries(options ?? {});
  check(
    entries.every(([key]) => isText(key)) &&
      new Set(entries.map(([key]) => key)).size === entries.length,
    "preferred.options needs one value per option id",
  );
  return { providerInstanceId, model, effort, options: entries };
}

function readCapacity(capacity) {
  check(capacity == null || isObject(capacity), "capacity must be an object or null");
  const { freeSlots = null, providers } = capacity ?? {};
  check(
    freeSlots === null || (Number.isSafeInteger(freeSlots) && freeSlots >= 0),
    "capacity.freeSlots must be a non-negative integer",
  );
  check(providers == null || isObject(providers), "capacity.providers must be keyed by provider");
  const limits = new Map(Object.entries(providers ?? {}));
  for (const [id, limit] of limits)
    check(
      isObject(limit) &&
        (limit.available == null || typeof limit.available === "boolean") &&
        (limit.remaining == null ||
          (typeof limit.remaining === "number" && limit.remaining >= 0 && limit.remaining <= 1)),
      "Invalid capacity for " + id,
    );
  return { freeSlots, limits };
}

function blocked(catalog, provider, limit) {
  const constraints = list(provider.constraints).filter(isText).join(" ");
  if (provider.canRunChildTask !== true)
    return constraints || "The catalog does not report that it can run child tasks.";
  if (
    provider.canRunCrossProviderChildTask === false &&
    provider.providerInstanceId !== catalog.inheritedProviderInstanceId
  )
    return constraints || "It cannot run child tasks for a lead on another provider.";
  if (limit?.available === false || limit?.remaining === 0)
    return sentence(isText(limit.reason) ? limit.reason : "No provider capacity is left.");
  return null;
}

function readProviders(catalog, limits) {
  const seen = new Set();
  return list(catalog?.providers).flatMap((provider) => {
    const id = provider?.providerInstanceId;
    if (!isText(id) || seen.has(id)) return [];
    seen.add(id);
    const models = new Map();
    for (const model of list(provider.models)) {
      if (!isText(model?.id) || models.has(model.id)) continue;
      const options = list(model.options).filter((o) => isText(o?.id) && Array.isArray(o.values));
      models.set(model.id, { id: model.id, favorite: model.favorite === true, options });
    }
    const limit = limits.get(id);
    return {
      id,
      driver: isText(provider.driverKind) ? provider.driverKind : null,
      models: [...models.values()],
      omitted: provider.omittedModels > 0 ? provider.omittedModels : 0,
      blocked: blocked(catalog, provider, limit),
      low: limit?.remaining != null && limit.remaining <= LOW_CAPACITY,
    };
  });
}

// Same words in any order are one family, so claude-opus-5-6 follows claude-opus-5-5 and
// anthropic/claude-opus-5.5. Release dates are not versions.
function lineage(model) {
  const tokens = model
    .slice(model.lastIndexOf("/") + 1)
    .toLowerCase()
    .replace(/(?<!\d)20\d{2}-?\d{2}-?\d{2}(?!\d)/g, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const isNumber = (token) => /^\d+$/.test(token);
  return {
    family: tokens
      .filter((t) => !isNumber(t))
      .sort()
      .join(" "),
    version: tokens.filter(isNumber).map(Number),
  };
}
function isNewer(a, b) {
  const [left, right] = [lineage(a), lineage(b)];
  if (left.family !== right.family || !left.version.length || !right.version.length) return false;
  for (let i = 0; i < Math.max(left.version.length, right.version.length); i++) {
    const difference = (left.version[i] ?? 0) - (right.version[i] ?? 0);
    if (difference) return difference > 0;
  }
  return false;
}

function fitOptions(model, preferred, complexity) {
  const accepts = (key, value) =>
    model.options.some((o) => o.id === key && o.values.includes(value));
  const options = new Map(preferred.options.filter(([key, value]) => accepts(key, value)));
  const unmet = preferred.options.filter(([key, value]) => !accepts(key, value)).map(setting);
  const dial = EFFORT_KEYS.map((key) =>
    model.options.find((o) => o.id === key && o.values.some(isText)),
  ).find(Boolean);
  let effortNote = "";
  if (preferred.effort !== null) {
    const conflict = options.has(dial?.id) && options.get(dial.id) !== preferred.effort;
    if (!conflict && dial?.values.includes(preferred.effort))
      options.set(dial.id, preferred.effort);
    else unmet.push(setting(["effort", preferred.effort]));
  } else if (unmet.length) effortNote = "";
  else if (!dial) effortNote = "No effort setting is advertised, so none is set.";
  else if (!options.has(dial.id)) {
    if (dial.values.includes(complexity)) {
      options.set(dial.id, complexity);
      effortNote = setting([dial.id, complexity]) + " matches the task complexity.";
    } else
      effortNote =
        dial.id + ' does not offer "' + complexity + '", so the provider default applies.';
  }
  return { options: Object.fromEntries(options), unmet, effortNote };
}

function compareRanks(a, b) {
  const i = a.rank.findIndex((value, index) => value !== b.rank[index]);
  return i === -1 ? 0 : b.rank[i] - a.rank[i];
}

function partialNote(providers) {
  const partial = providers.filter((p) => !p.blocked && p.omitted);
  return partial.length
    ? "Partial catalog: " + partial.map((p) => p.id + " omits " + p.omitted).join(", ") + " models."
    : "";
}

function explainMissing(preferred, providers, ranked) {
  const { providerInstanceId, model } = preferred;
  const scope = providers.filter((p) => providerInstanceId === null || p.id === providerInstanceId);
  const refresh = "Refresh orchestrator_capabilities.";
  const reasons = (some) => some.map((p) => p.id + ": " + sentence(p.blocked)).join(" ");
  if (!scope.length)
    return providerInstanceId === null
      ? "The catalog lists no providers. " + refresh
      : 'Provider "' + providerInstanceId + '" is not in the catalog. ' + refresh;
  if (scope.every((p) => p.blocked)) return "No matching provider can run this. " + reasons(scope);

  const partial = partialNote(scope);
  const search = (term) =>
    partial && partial + " Search orchestrator_capabilities for " + term + " and retry.";
  const matches = ranked.filter(
    (c) => scope.includes(c.provider) && (model === null || c.model.id === model),
  );
  if (!matches.length && model === null)
    return ["No available provider lists a model.", search("a model") || refresh].join(" ");
  if (!matches.length) {
    const elsewhere = scope.filter((p) => p.blocked && p.models.some((m) => m.id === model));
    return [
      'Model "' + model + '" is not listed by an available matching provider.',
      reasons(elsewhere),
      search('"' + model + '"') || (elsewhere.length ? "" : refresh),
    ]
      .filter(Boolean)
      .join(" ");
  }
  const [{ provider, model: nearest, unmet }] = matches;
  const advertised = nearest.options.map((o) => o.id + ": " + o.values.join(", ")).join("; ");
  return [
    nearest.id + " on " + provider.id + " does not support " + unmet.join(", ") + ".",
    advertised ? "It advertises " + advertised + "." : "It advertises no options.",
    model === null ? search("another model") : "",
  ]
    .filter(Boolean)
    .join(" ");
}

export function selectModel({
  catalog,
  role,
  complexity,
  preferred = null,
  exclude = {},
  history = null,
  capacity = null,
  implementationProvider = null,
}) {
  check(ROLES.includes(role), "role must be implementation or review");
  check(COMPLEXITIES.includes(complexity), "complexity must be low, medium or high");
  check(history == null || Array.isArray(history), "history must be an array or null");
  check(
    implementationProvider == null || isText(implementationProvider),
    "implementationProvider must be a provider instance id",
  );
  const wanted = readPreferred(preferred);
  const { freeSlots, limits } = readCapacity(capacity);
  check(isObject(exclude), "Supply exclude as an object");
  const { providers: omitProviders = [], models: omitModels = [] } = exclude;
  check(
    Object.keys(exclude).every((k) => ["providers", "models"].includes(k)) &&
      [omitProviders, omitModels].every((xs) => Array.isArray(xs) && xs.every(isText)),
    "Supply exclude.providers and exclude.models as lists of IDs",
  );
  const providers = readProviders(catalog, limits);
  for (const p of providers) {
    if (omitProviders.includes(p.id)) p.blocked = "Excluded by the owner.";
    p.models = p.models.filter((m) => !omitModels.includes(m.id));
  }
  const outcomes = list(history).filter((h) => isText(h?.model));

  const author = role === "review" ? (implementationProvider ?? null) : null;
  const authorDriver =
    providers.find((p) => p.id === author)?.driver ??
    providers.find((p) => p.driver === author)?.driver ??
    null;
  // 1 is a different provider, 0 the same one, 0.5 means the catalog cannot tell.
  const independence = (provider) => {
    if (author === null) return 0;
    if (provider.id === author) return 0;
    if (provider.driver === null || authorDriver === null) return 0.5;
    return provider.driver === authorDriver ? 0 : 1;
  };

  const ranked = providers
    .filter((provider) => !provider.blocked)
    .flatMap((provider) =>
      provider.models.map((model) => {
        const comparable = outcomes.filter(
          (h) =>
            h.model === model.id &&
            (h.providerInstanceId ?? provider.id) === provider.id &&
            h.role === role &&
            h.complexity === complexity,
        );
        const accepted = comparable.filter((h) => h.outcome === "accepted").length;
        const total = accepted + comparable.filter((h) => h.outcome === "rejected").length;
        const corrections = comparable.filter(
          (h) => h.outcome === "accepted" && h.corrections > 0,
        ).length;
        const inherited =
          provider.id === catalog.inheritedProviderInstanceId &&
          model.id === catalog.inheritedModel;
        return {
          provider,
          model,
          total,
          accepted,
          corrections,
          ...fitOptions(model, wanted, complexity),
          rank: [
            independence(provider),
            provider.low ? 0 : 1,
            // One result moves an untried model's 1/2 only part way, so it is not treated as proof.
            (accepted + 1 - corrections * 0.5) / (total + 2),
            model.favorite ? 1 : 0,
            inherited ? 1 : 0,
          ],
        };
      }),
    )
    .sort(compareRanks);

  const differs = (c) =>
    [
      wanted.providerInstanceId !== null && c.provider.id !== wanted.providerInstanceId
        ? "provider"
        : "",
      wanted.model !== null && c.model.id !== wanted.model ? "model" : "",
    ].filter(Boolean);
  const chosen = ranked.find((c) => !differs(c).length && !c.unmet.length);

  const used = [wanted.model, chosen?.model.id, ...outcomes.map((h) => h.model)].filter(Boolean);
  const predecessor = (c) => {
    if (c.provider.models.some((m) => isNewer(m.id, c.model.id))) return null;
    return used
      .filter((id) => isNewer(c.model.id, id))
      .reduce((best, id) => (best === null || isNewer(id, best) ? id : best), null);
  };
  const facts = (c) => {
    const older = predecessor(c);
    return [
      older ? "Newer version of " + older + "." : "",
      c.total
        ? c.accepted + " of " + c.total + " comparable outcomes accepted."
        : "No comparable outcomes recorded.",
      c.corrections ? c.corrections + " accepted after corrections." : "",
      c.provider.low ? "Provider capacity is low." : "",
    ];
  };
  const propose = (c) => ({
    providerInstanceId: c.provider.id,
    model: c.model.id,
    options: { ...c.options },
  });

  const waiting = freeSlots === 0;
  const priority = (c) => {
    if (c === chosen) return 0;
    if (!chosen && c.model.id === wanted.model) return 1;
    // An upgrade does not lead when it would cost a review its independence.
    const keepsIndependence = independence(c.provider) >= independence((chosen ?? c).provider);
    if (!keepsIndependence || !predecessor(c)) return 3;
    const reference = wanted.model ?? chosen?.model.id;
    return reference && isNewer(c.model.id, reference) ? 1 : 2;
  };
  const alternatives = ranked
    .filter((c) => waiting || c !== chosen)
    .sort((a, b) => priority(a) - priority(b))
    .slice(0, MAX_ALTERNATIVES)
    .map((c) => ({
      target: propose(c),
      why: [
        ...facts(c),
        author !== null && independence(c.provider) === 0
          ? "Same provider as the implementation."
          : "",
        differs(c).length ? "Differs from the request: " + differs(c).join(", ") + "." : "",
        c.unmet.length ? "Does not support requested " + c.unmet.join(", ") + "." : "",
      ]
        .filter(Boolean)
        .join(" "),
    }));

  if (!chosen)
    return {
      target: null,
      why:
        omitModels.includes(wanted.model) || omitProviders.includes(wanted.providerInstanceId)
          ? "The requested target is excluded by the owner."
          : explainMissing(wanted, providers, ranked),
      alternatives,
    };
  if (waiting)
    return { target: null, why: "No free team slot. Queue until one frees.", alternatives };

  const reviewNote = () => {
    if (role !== "review") return "";
    if (author === null) return "The implementation provider was not given, so check it differs.";
    const level = independence(chosen.provider);
    if (level === 1) return "Different provider from the implementation (" + author + ").";
    if (level === 0.5) return "The catalog cannot confirm this differs from " + author + ".";
    return ranked.some((c) => independence(c.provider) > 0)
      ? "Same provider as the implementation (" + author + ") because of the explicit choice."
      : "Same provider as the implementation (" + author + "). No different one is available.";
  };
  const explicit = [
    ...(wanted.providerInstanceId ? ["provider"] : []),
    ...(wanted.model ? ["model"] : []),
    ...(wanted.effort ? ["effort"] : []),
    ...(wanted.options.length ? ["options"] : []),
  ];
  return {
    target: propose(chosen),
    why: [
      explicit.length ? "Uses the requested " + explicit.join(", ") + "." : "",
      reviewNote(),
      ...facts(chosen),
      chosen.effortNote,
      wanted.model === null
        ? partialNote(providers.filter((p) => [null, p.id].includes(wanted.providerInstanceId)))
        : "",
    ]
      .filter(Boolean)
      .join(" "),
    alternatives,
  };
}
