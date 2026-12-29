// Compare drivers only for review independence. Never rewrite a dispatch ID or revive legacy ACP.
export function reviewIdentity(driverKind) {
  if (!text(driverKind)) return null;
  const driver = driverKind.trim().toLowerCase();
  return /^(?:cursor|grok(?:[ _-]?build)?(?: \(legacy acp\))?)$/.test(driver) ? "cursor" : driver;
}

export function isGrokModel(id) {
  return text(id) && /^grok(?:$|[-_.]|\d)/i.test(id.slice(id.lastIndexOf("/") + 1));
}

const text = (value) => typeof value === "string" && value.trim().length > 0;
const list = (value) => (Array.isArray(value) ? value : []);
const valueType = (value) => text(value) || typeof value === "boolean";
const uniqueIds = (items) =>
  items.every((item) => text(item?.id)) &&
  new Set(items.map((item) => item.id)).size === items.length;

function advertised({ id, options = [] }) {
  if (!Array.isArray(options) || !uniqueIds(options)) return [];
  const descriptors = [];
  for (const option of options) {
    const values = list(option.values);
    if (!values.length || !values.every(valueType)) return [];
    descriptors.push({
      id: option.id,
      values: [...values],
      ...(values.includes(option.default) ? { default: option.default } : {}),
    });
  }
  return [{ id, options: descriptors }];
}

function optionProblem(model, options = {}) {
  if (!options || typeof options !== "object") return "Invalid target options.";
  const entries = Array.isArray(options)
    ? options
    : Object.entries(options).map(([id, value]) => ({ id, value }));
  if (!uniqueIds(entries)) return "Invalid or duplicate option ID.";
  for (const { id, value } of entries)
    if (!model.options.some((o) => o.id === id && o.values.includes(value)))
      return "Unsupported option for " + model.id + ": " + id;
}

// The catalog describes delegation, not successful execution, quota, skill loading or MCP trust.
export function grokReadiness({
  catalog,
  target,
  role = "implementation",
  implementationProvider,
} = {}) {
  const reports = [];
  const result = (ready, reason) => ({ ready, reason, role, providers: reports });
  if (!["lead", "implementation", "review", "evaluation"].includes(role))
    return result(false, "Unknown TeamLead role.");
  if (
    target !== undefined &&
    (role === "lead" ||
      !text(target?.providerInstanceId) ||
      !text(target?.model) ||
      Object.keys(target).some((key) => !["providerInstanceId", "model", "options"].includes(key)))
  )
    return result(
      false,
      "Use the inherited route for a lead or an exact instance, model and options for a child.",
    );
  const providers = list(catalog?.providers);
  if (!providers.length) return result(false, "Supply a fresh orchestrator_capabilities catalog.");
  const instances = Map.groupBy(providers, (p) => p?.providerInstanceId);
  const author = instances.get(implementationProvider);
  const authorDriver =
    text(implementationProvider) && author?.length === 1
      ? reviewIdentity(author[0].driverKind)
      : null;
  for (const provider of providers) {
    if (provider?.driverKind !== "cursor" || !text(provider.providerInstanceId)) continue;
    const { providerInstanceId, driverKind, displayName, omittedModels } = provider;
    if (target && target.providerInstanceId !== providerInstanceId) continue;
    const listed = list(provider.models).filter((m) => isGrokModel(m?.id));
    const groups = Map.groupBy(listed, (model) => model.id);
    const models = listed.filter((model) => groups.get(model.id).length === 1).flatMap(advertised);
    const constraints = list(provider.constraints).filter(text);
    const partial = Number.isSafeInteger(omittedModels) && omittedModels > 0;
    function problem() {
      if (instances.get(providerInstanceId).length !== 1)
        return "Ambiguous provider instance. Refresh orchestrator_capabilities.";
      if (catalog.features?.appOwnedSubagents === false) return "T3 delegation is disabled.";
      if (provider.enabled === false || constraints.length || provider.canRunChildTask !== true)
        return constraints.join(" ") || "Grok Build child delegation is unavailable.";
      if (
        role !== "lead" &&
        catalog.inheritedProviderInstanceId !== providerInstanceId &&
        provider.canRunCrossProviderChildTask !== true
      )
        return "Cross-provider delegation is unavailable or unconfirmed.";
      if (
        role === "lead" &&
        (catalog.inheritedProviderInstanceId !== providerInstanceId ||
          !text(catalog.parentThreadId) ||
          catalog.features?.appOwnedSubagents !== true)
      )
        return "Verify the current Grok Build lead thread and T3 delegation tools.";
      if (role === "review") {
        if (!authorDriver) return "Cannot verify the implementation provider in this catalog.";
        if (authorDriver === reviewIdentity(driverKind))
          return "The implementation uses the same provider. Choose an independent reviewer.";
      }
      const requested = role === "lead" ? catalog.inheritedModel : target?.model;
      if (role !== "lead" && !target && models.length) return;
      if (role === "lead" && !text(requested)) return "Missing inherited model for this lead.";
      if (requested && !isGrokModel(requested)) return "The selected target is not a Grok model.";
      const match = models.find((m) => m.id === requested);
      if (!match && (groups.has(requested) || (!requested && listed.length)))
        return "Ambiguous or invalid Grok model metadata. Refresh orchestrator_capabilities.";
      if (!match)
        return partial
          ? "Partial catalog. Search orchestrator_capabilities for the Grok model."
          : "No matching Grok model is advertised by this instance.";
      return optionProblem(match, role === "lead" ? catalog.inheritedOptions : target.options);
    }
    const reason = problem();
    reports.push({
      providerInstanceId,
      driverKind,
      displayName: text(displayName) ? displayName : null,
      canRunChildTask: provider.canRunChildTask === true,
      canRunCrossProviderChildTask: provider.canRunCrossProviderChildTask === true,
      models,
      ...(partial ? { omittedModels } : {}),
      ready: !reason,
      reason: reason ?? "Catalog requirements met.",
    });
  }
  if (!reports.length)
    return result(false, "Grok Build provider missing. Refresh orchestrator_capabilities.");
  if (!reports.some((p) => p.ready)) return result(false, reports.map((p) => p.reason).join(" "));
  return result(true, "Catalog requirements met. Execution and recovery remain unverified.");
}
