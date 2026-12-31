import { resolvePolicy, actionOwnership } from "./adaptive.mjs";
import { deferralLedger, deferralSummary, pendingDeferrals } from "./deferral.mjs";
import { deliveryModeStatus } from "./delivery-mode.mjs";
import { continuationCounts, continuationPlan, continuationRetired } from "./evaluation.mjs";
import { protocol } from "./protocol.mjs";
import { integrationStatus } from "./integration.mjs";
import { standaloneInspection } from "./progress.mjs";
import { verifySettings } from "./proposal.mjs";

export function runSummary(s) {
  if (!protocol(s)) return {};
  const summary = { protocol: s.runProtocol, unattended: s.unattended === true && verifySettings(s),
    selectedDeliveryMode: s.proposal?.settings?.deliveryMode ?? null,
    continuations: continuationCounts(s), deferrals: deferralSummary(s), deliveryMode: deliveryModeStatus(s),
    mergeClaims: s.tasks.filter((t) => t.increment?.pr?.mergeClaim).map((t) => t.id) };
  try { summary.usage = resolvePolicy(s, Date.now()); }
  catch { summary.policyUnavailable = true; }
  return summary;
}

export function workStatus(s) {
  const pending = pendingDeferrals(s);
  const tasks = s.tasks.map((t) => {
    const status = integrationStatus(s, t.id);
    const plan = continuationPlan(s, t);
    const owner = pending.some((d) => d.taskId === t.id) || ["stop", "escalate"].includes(plan?.decision);
    const consent = s.policy?.mode === "supervised" && t.state === "reserved" &&
      !(s.startConsent?.id === t.id && s.startConsent.rev === s.revision);
    const settled = status.ready ||
      (status.action === "recorded" && status.localAccepted && standaloneInspection(s, t));
    const reason = s.proposal?.status !== "approved" ? "approval" : owner ? "question" :
      consent ? "consent" : status.action === "limit" ? "limit" : settled ? "verified" :
      status.action === "propose" ? "blocker" : undefined;
    return { ...status, ownership: actionOwnership(s, t, { reason }), plan,
      continuation: continuationRetired(s, t) ? undefined : t.continuation?.status, interruption: t.attempts.at(-1)?.interruption,
      pr: t.increment?.pr, delivery: t.increment?.status, integrationCommit: t.increment?.integrationCommit,
      checkStatus: t.checks.findLast((c) => c.key === status.check)?.pass,
      ...(t.replaces && { replaces: t.replaces }) };
  });
  return { ...runSummary(s), revision: s.revision, phase: s.phase, pending,
    ledger: deferralLedger(s), tasks };
}
