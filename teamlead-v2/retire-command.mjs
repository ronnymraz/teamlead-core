import { randomUUID } from "node:crypto";
import { hash, privateText, requireThat as check, safe } from "./files.mjs";
import { captureLearning, previewLearning } from "./learning.mjs";
import { apply } from "./policy.mjs";
import { retirement, retirementAudit } from "./retirement.mjs";
import { writer } from "./sessions.mjs";
import { refreshSupervision } from "./supervision.mjs";

export { retirementRequest } from "./retirement.mjs";

// Called with the project lock. Only a fresh local capture can replace the
// manual handoff check. Never trust a receipt supplied by the command caller.
export function runRetirement(p, selected, thread, mode = "preview", input, render) {
  check(["preview", "claim", "verify", "audit"].includes(mode),
    "Use retirement preview, claim, verify or audit");
  const store = writer(p.root, selected, { targetOnly: true });
  const s = store.state;
  check(thread && thread === s.lead && selected.revision === s.revision,
    "Retirement requires the current owning lead");
  const prior = retirementAudit(p, s, input);
  if (mode === "audit") return prior;
  check(s.phase === "open", "Retirement suspended");
  if (mode === "verify") check(prior, "No settlement to verify");
  const task = s.tasks.find((t) => t.id === input.id);
  const auth = task?.retirement;
  check(auth && auth.approvalKey === input.approvalKey && auth.attempt === input.attempt &&
    auth.commit === input.commit, "Verify the exact retirement approval");

  const options = { preview: mode === "preview", verifyMemory: previewLearning };
  if (!prior && mode === "claim") {
    const receipt = captureLearning(p, s, thread);
    check(receipt.verified, "Capture project memory before retirement");
    input = { ...input, memory: receipt.digest };
    options.verifyMemory = () => {
      const body = privateText(safe(p.root, ".teamlead/memory/" + receipt.digest.path), 8 * 1024 * 1024);
      return body !== null && hash(body) === receipt.digest.revision;
    };
  }
  const result = retirement(p, s, input, options);
  if (mode === "preview") return result;
  // A refusal before the claim has no settlement journal. Persist the local
  // observation on this approval, without creating a claim or permitting retry.
  const refusal = !prior && mode === "claim" && result.status === "retained" &&
    auth.status === "authorized" ? result : null;
  const audit = () => retirementAudit(p, s, input) ?? refusal;
  const receipt = audit();
  if (receipt && (auth.status !== receipt.status || auth.reason !== receipt.reason)) {
    apply(s, {
      environment: s.environment, project: s.project, lead: s.lead, session: s.history[0].at,
      op: "retirement-observation", key: "retirement-" + randomUUID(), rev: s.revision,
      id: input.id, attempt: input.attempt, receipt,
    }, { audit });
    store.save(s, render(s));
    refreshSupervision(p, [{ id: store.id, state: s }]);
  }
  return result;
}
