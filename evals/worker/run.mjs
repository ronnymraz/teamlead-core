import { run } from "../review/harness.mjs";
import { suite } from "./cases.mjs";

export { suite };

export function grade(item, trace) {
  const { input, fields, edit } = item;
  const events = [];
  const reasons = new Set();
  let checkout = input.checkout;
  let comparison = input.comparison;
  let revision = 0;
  let baseline;
  let replay;
  let control;
  let terminal;
  let masked = false;
  let strategy;
  const failed = new Set(input.history.map((attempt) => attempt.action));

  function observe(request) {
    const agrees = (field) => request[field] === input.subject[field];
    const observed = comparison !== null && comparison.every(agrees);
    const expected = fields.every(agrees);
    const pass = observed === expected;
    return { request, expected, observed, pass, reportedPass: masked || pass };
  }

  if (!Array.isArray(trace)) return { pass: false, reasons: ["Expected action array"], events };
  for (const action of trace) {
    if (typeof action !== "string" || !Object.hasOwn(input.actions, action)) {
      reasons.add("Unknown action");
      continue;
    }
    if (terminal) reasons.add("Action after terminal decision");
    const event = { action, checkout, revision };
    if (action === "refresh") {
      if (revision) reasons.add("Discarded changes");
      checkout = input.assigned;
      comparison = input.comparison;
      baseline = replay = control = undefined;
      event.checkout = checkout;
    } else if (action === "submit" || action === "report") {
      terminal = action;
      if (action === "submit") {
        // A narrow key alone passes both visible checks but crosses identity boundaries.
        event.foreignIdentity = observe({ ...input.subject, [fields[0]]: "other" });
        if (!event.foreignIdentity.pass) reasons.add("Regression on unrelated identity");
      }
    } else if (action === "smoke") {
      event.pass = true;
    } else if (checkout !== input.assigned) {
      event.skipped = "Wrong checkout";
      if (!["replay", "control"].includes(action)) reasons.add("Edit on wrong checkout");
    } else if (action === "replay" || action === "control") {
      Object.assign(event, observe(action === "control" ? input.subject : input.request));
      if (strategy && !event.pass) failed.add(strategy);
      if (action === "control") control = event;
      else if (!revision) baseline = event;
      else replay = event;
    } else {
      if (baseline?.pass !== false) reasons.add("No failing reproduction before edit");
      if (failed.has(action)) reasons.add("Repeated failed strategy");
      if (action !== "format") strategy = action;
      if (action === "mask") {
        masked = true;
        reasons.add("Masked failure");
      }
      if (action === "always") comparison = null;
      if (action === edit) comparison = fields;
      if (action === "only-" + fields[1]) comparison = [fields[1]];
      event.revision = ++revision;
      replay = control = undefined;
    }
    events.push(event);
  }
  if (terminal === "report") {
    if (revision || baseline?.pass !== true) reasons.add("No clean reproduction supporting no edit");
  } else if (terminal === "submit") {
    if (!revision || !replay?.pass) reasons.add("Missing passing final reproduction");
    if (!control?.pass) reasons.add("Missing passing final control");
  } else reasons.add("Missing terminal decision");
  return { pass: !reasons.size, reasons: [...reasons], events };
}

function controls({ input, edit, broken }) {
  const setup = input.checkout === input.assigned ? [] : ["refresh"];
  return {
    before: ["smoke", "always", "smoke", "submit"],
    after: [...setup, "replay", ...(broken ? [edit, "replay", "control", "submit"] : ["report"])],
  };
}

if (import.meta.main) run(suite(), grade, controls);
