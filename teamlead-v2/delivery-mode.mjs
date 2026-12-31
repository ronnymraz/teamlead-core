import { realpathSync } from "node:fs";
import { isDeepStrictEqual as same } from "node:util";
import { deferralGate } from "./deferral.mjs";
import { continuationGate, evaluationGate } from "./evaluation.mjs";
import { hash, requireThat as check } from "./files.mjs";
import { planIncrements } from "./increments.mjs";
import { integrationStatus } from "./integration.mjs";
import { workflowOf } from "./workflow.mjs";

export const DELIVERY_MODES = ["local", "pr-only", "iterative-reviewed-pr-landing"];
export const DELIVERY_PERMISSIONS = ["open-pr", "merge-pr"];
export const REVOCATION_SCOPES = ["all", "open-pr", "merge-pr"];

const text = (v) => typeof v === "string" && v.trim().length > 0;
const PLACEHOLDER =
  /^(?:n\/?a|none|unknown|tbd|todo|not (?:run|tested|checked|available)|[^\p{L}\p{N}]+)\.?$/iu;
const stated = (v) => text(v) && !PLACEHOLDER.test(v.trim());
const record = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const sha = (v) => typeof v === "string" && /^[0-9a-f]{40}$/.test(v);

function sameRepositoryPath(a, b) {
  if (!text(a) || !text(b)) return false;
  if (a === b) return true;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

function approvedProposal(board) {
  const p = board?.proposal;
  check(
    p?.status === "approved" &&
      text(p.key) &&
      text(p.decisionKey) &&
      Array.isArray(p.tasks) &&
      p.digest === hash(JSON.stringify(p.tasks)),
    "Need a current approved proposal before configuring delivery policy.",
  );
  return p;
}

function normalizeDestination(destination) {
  check(
    record(destination) &&
      Object.keys(destination).every((k) => ["repository", "branch", "remote"].includes(k)) &&
      text(destination.repository) &&
      text(destination.branch) &&
      (destination.remote === undefined || text(destination.remote)),
    "Supply destination with repository, branch, and optional remote.",
  );
  return {
    repository: destination.repository.trim(),
    branch: destination.branch.trim(),
    ...(destination.remote !== undefined && { remote: destination.remote.trim() }),
  };
}

function normalizeTarget(proposal, destination, target) {
  const impls = (proposal.tasks ?? []).filter((t) => t.role === "implementation");
  check(impls.length > 0, "Approved proposal has no implementation tasks to deliver.");
  check(record(target) && ["proposal", "subset"].includes(target.scope), "Supply target scope proposal or subset.");

  if (target.scope === "proposal") {
    check(
      Object.keys(target).every((k) => k === "scope"),
      "Proposal target scope cannot include extra fields.",
    );
    const matching = impls.filter(
      (t) =>
        sameRepositoryPath(t.repository, destination.repository) &&
        t.branch === destination.branch,
    );
    check(matching.length > 0, "No approved implementation targets this destination.");
    return { scope: "proposal" };
  }

  check(
    Object.keys(target).every((k) => ["scope", "tasks", "groups"].includes(k)),
    "Subset target accepts only scope, tasks and groups.",
  );
  const rawTasks = target.tasks ?? [];
  const rawGroups = target.groups ?? [];
  check(
    Array.isArray(rawTasks) &&
      Array.isArray(rawGroups) &&
      rawTasks.every(text) &&
      rawGroups.every(text) &&
      (rawTasks.length > 0 || rawGroups.length > 0),
    "Subset target must name at least one approved task or deliveryGroup.",
  );
  const tasks = [...new Set(rawTasks)].sort();
  const groups = [...new Set(rawGroups)].sort();
  check(
    tasks.length === rawTasks.length && groups.length === rawGroups.length,
    "Remove duplicate task or group IDs from delivery target.",
  );
  const byId = new Map(impls.map((t) => [t.id, t]));
  const byGroup = new Map();
  for (const t of impls) {
    if (!t.deliveryGroup) continue;
    const list = byGroup.get(t.deliveryGroup) ?? [];
    list.push(t);
    byGroup.set(t.deliveryGroup, list);
  }
  for (const id of tasks) {
    const t = byId.get(id);
    check(t, "Target task " + id + " is not an approved implementation.");
    check(
      sameRepositoryPath(t.repository, destination.repository) && t.branch === destination.branch,
      "Target task " + id + " destination differs from policy destination.",
    );
    if (t.deliveryGroup && !groups.includes(t.deliveryGroup)) {
      const members = byGroup.get(t.deliveryGroup);
      check(
        members.every((m) => tasks.includes(m.id)),
        "Target cannot split atomic deliveryGroup " + t.deliveryGroup + ".",
      );
    }
  }
  for (const g of groups) {
    const members = byGroup.get(g);
    check(members?.length > 0, "Target deliveryGroup " + g + " is not in the approved proposal.");
    check(
      members.every(
        (m) =>
          sameRepositoryPath(m.repository, destination.repository) &&
          m.branch === destination.branch,
      ),
      "Target deliveryGroup " + g + " destination differs from policy destination.",
    );
  }
  return {
    scope: "subset",
    ...(tasks.length && { tasks }),
    ...(groups.length && { groups }),
  };
}

export function deliveryPolicyDigest(board, { proposal, proposalDigest, mode, destination, target }) {
  const session = board.history?.[0]?.at;
  check(
    [board.environment, board.project, board.lead, session, proposal, proposalDigest].every(text),
    "Missing session or proposal context for delivery policy digest.",
  );
  return hash(
    JSON.stringify([
      board.environment,
      board.project,
      board.lead,
      session,
      proposal,
      proposalDigest,
      mode,
      destination,
      target,
    ]),
  );
}

export function deliveryPermissionDigest(policy, permission) {
  return hash(
    JSON.stringify([
      policy.key,
      policy.policyDigest,
      policy.session,
      policy.proposal,
      policy.proposalDigest,
      policy.mode,
      policy.destination,
      policy.target,
      permission,
    ]),
  );
}

function policyIntegrity(policy) {
  return hash(
    JSON.stringify([
      policy.key,
      policy.rev,
      policy.environment,
      policy.project,
      policy.lead,
      policy.session,
      policy.proposal,
      policy.proposalDigest,
      policy.mode,
      policy.destination,
      policy.target,
      policy.policyDigest,
      policy.authority,
      policy.reason,
      policy.status,
      policy.revocation ?? null,
    ]),
  );
}

function permissionIntegrity(grant) {
  return hash(
    JSON.stringify([
      grant.key,
      grant.rev,
      grant.policyKey,
      grant.policyDigest,
      grant.permission,
      grant.permissionDigest,
      grant.authority,
      grant.reason,
      grant.status,
      grant.revocation ?? null,
    ]),
  );
}

function modeAllowsPermission(mode, permission) {
  if (mode === "local") return false;
  if (mode === "pr-only") return permission === "open-pr";
  if (mode === "iterative-reviewed-pr-landing") return DELIVERY_PERMISSIONS.includes(permission);
  return false;
}

// Explicit helper to ensure preferences / Git config / memory hints are NEVER treated as authority.
export function preferenceOnly(preference) {
  const mode = DELIVERY_MODES.includes(preference?.mode) ? preference.mode : null;
  return {
    advisory: true,
    authorized: false,
    mode,
    openPr: false,
    mergePr: false,
    source: text(preference?.source) ? preference.source : "preference",
    reason:
      "Preferences are advisory only and never grant standing delivery, PR open, or PR merge permission.",
  };
}

// Builds the exact standing delivery policy request to show the owner before approval.
export function deliveryPolicyRequest(board, { mode, destination, target }) {
  check(board?.phase === "open", "Resume before configuring standing delivery policy.");
  check(
    DELIVERY_MODES.includes(mode),
    "Choose delivery mode: " + DELIVERY_MODES.join(", "),
  );
  const proposal = approvedProposal(board);
  check(!proposal.settings?.deliveryMode || mode === proposal.settings.deliveryMode,
    "Amend the approved delivery choice before changing modes.");
  const dest = normalizeDestination(destination);
  const normTarget = normalizeTarget(proposal, dest, target);
  const session = board.history?.[0]?.at;
  check(
    [board.environment, board.project, board.lead, session].every(text) &&
      Number.isSafeInteger(board.revision),
    "Need an initialized open session.",
  );
  const policyDigest = deliveryPolicyDigest(board, {
    proposal: proposal.key,
    proposalDigest: proposal.digest,
    mode,
    destination: dest,
    target: normTarget,
  });
  return {
    op: "approve-delivery-policy",
    environment: board.environment,
    project: board.project,
    lead: board.lead,
    session,
    rev: board.revision,
    proposal: proposal.key,
    proposalDigest: proposal.digest,
    mode,
    destination: dest,
    target: normTarget,
    policyDigest,
  };
}

const POLICY_EVENT_KEYS = new Set([
  "op",
  "key",
  "rev",
  "session",
  "environment",
  "project",
  "lead",
  "proposal",
  "proposalDigest",
  "mode",
  "destination",
  "target",
  "policyDigest",
  "authority",
  "reason",
]);

function buildPolicyRecord(event) {
  const rec = {
    key: event.key,
    rev: event.rev,
    environment: event.environment,
    project: event.project,
    lead: event.lead,
    session: event.session,
    proposal: event.proposal,
    proposalDigest: event.proposalDigest,
    mode: event.mode,
    destination: structuredClone(event.destination),
    target: structuredClone(event.target),
    policyDigest: event.policyDigest,
    authority: event.authority,
    reason: event.reason,
    status: "active",
    revocation: null,
    permissions: { "open-pr": null, "merge-pr": null },
  };
  rec.integrityDigest = policyIntegrity(rec);
  return rec;
}

export function validateDeliveryPolicyApproval(board, event) {
  check(record(event), "Supply a delivery policy approval event.");
  check(
    Object.keys(event).every((k) => POLICY_EVENT_KEYS.has(k)),
    "Unexpected field in delivery policy approval. Grant open-pr and merge-pr permissions separately.",
  );
  check(
    event.op === "approve-delivery-policy" && text(event.key),
    "Supply op approve-delivery-policy and a unique key.",
  );
  check(
    event.authority === "owner",
    "Standing delivery policy requires explicit owner authority; never infer permission from preferences.",
  );
  check(stated(event.reason), "Supply a concrete owner rationale for standing delivery policy.");
  const all = [board?.deliveryPolicy, ...(board?.deliveryPolicyHistory ?? [])].filter(Boolean);
  const prior = all.find((p) => p.key === event.key);
  if (prior) {
    const candidate = buildPolicyRecord(event);
    const { status: _s, revocation: _r, permissions: _p, integrityDigest: _i, ...priorCore } = prior;
    const { status: _s2, revocation: _r2, permissions: _p2, integrityDigest: _i2, ...candCore } =
      candidate;
    check(same(priorCore, candCore), "Delivery policy approval key already used.");
    return { replay: true, policy: prior };
  }
  const expected = deliveryPolicyRequest(board, {
    mode: event.mode,
    destination: event.destination,
    target: event.target,
  });
  const submitted = {
    op: event.op,
    environment: event.environment,
    project: event.project,
    lead: event.lead,
    session: event.session,
    rev: event.rev,
    proposal: event.proposal,
    proposalDigest: event.proposalDigest,
    mode: event.mode,
    destination: event.destination,
    target: event.target,
    policyDigest: event.policyDigest,
  };
  check(same(submitted, expected), "Stale or mismatched delivery policy approval.");
  return { replay: false, policy: buildPolicyRecord(event) };
}

export function applyDeliveryPolicy(board, event) {
  const { replay, policy } = validateDeliveryPolicyApproval(board, event);
  if (replay) return false;
  if (board.deliveryPolicy) {
    (board.deliveryPolicyHistory ??= []).push(structuredClone(board.deliveryPolicy));
  }
  board.deliveryPolicy = policy;
  return policy;
}

// Re-verifies every binding and digest from scratch (restart-safe, fail-closed).
export function verifyDeliveryPolicy(board) {
  const policy = board?.deliveryPolicy;
  const emptyPermissions = {
    "open-pr": { status: "none", grant: null },
    "merge-pr": { status: "none", grant: null },
  };
  if (!policy) {
    return {
      valid: false,
      status: "none",
      reason: "No owner-approved standing delivery policy recorded.",
      policy: null,
      permissions: emptyPermissions,
    };
  }
  const fail = (status, reason) => ({
    valid: false,
    status,
    reason,
    policy: null,
    permissions: emptyPermissions,
  });
  if (!record(policy) || !DELIVERY_MODES.includes(policy.mode) || policy.authority !== "owner") {
    return fail("invalid", "Delivery policy record is malformed or lacks owner authority.");
  }
  if (!["active", "revoked"].includes(policy.status) || !stated(policy.reason)) {
    return fail("invalid", "Delivery policy status or reason is invalid.");
  }
  if (policy.integrityDigest !== policyIntegrity(policy)) {
    return fail("tampered", "Delivery policy integrity check failed.");
  }
  const session = board.history?.[0]?.at;
  if (
    policy.environment !== board.environment ||
    policy.project !== board.project ||
    policy.lead !== board.lead ||
    policy.session !== session
  ) {
    return fail("stale", "Delivery policy belongs to a different session, lead or environment.");
  }
  let proposal;
  try {
    proposal = approvedProposal(board);
  } catch (error) {
    return fail("stale", error.message);
  }
  if (policy.proposal !== proposal.key || policy.proposalDigest !== proposal.digest) {
    return fail("stale", "Approved proposal changed. Re-approve standing delivery policy.");
  }
  let expectedDigest;
  try {
    const dest = normalizeDestination(policy.destination);
    const normTarget = normalizeTarget(proposal, dest, policy.target);
    if (!same(dest, policy.destination) || !same(normTarget, policy.target))
      return fail("tampered", "Delivery policy destination or target was modified.");
    expectedDigest = deliveryPolicyDigest(board, {
      proposal: proposal.key,
      proposalDigest: proposal.digest,
      mode: policy.mode,
      destination: dest,
      target: normTarget,
    });
  } catch (error) {
    return fail("stale", error.message);
  }
  if (policy.policyDigest !== expectedDigest) {
    return fail("tampered", "Delivery policy digest mismatch.");
  }
  if (policy.status === "revoked") {
    if (
      !record(policy.revocation) ||
      policy.revocation.authority !== "owner" ||
      !text(policy.revocation.key) ||
      !stated(policy.revocation.reason)
    ) {
      return fail("tampered", "Invalid delivery policy revocation record.");
    }
    return {
      valid: false,
      status: "revoked",
      reason: "Standing delivery policy was revoked: " + policy.revocation.reason,
      policy,
      permissions: {
        "open-pr": { status: "revoked", grant: null },
        "merge-pr": { status: "revoked", grant: null },
      },
    };
  }
  if (!record(policy.permissions)) {
    return fail("tampered", "Delivery policy permissions map is missing.");
  }
  const permissions = {};
  for (const perm of DELIVERY_PERMISSIONS) {
    if (!modeAllowsPermission(policy.mode, perm)) {
      if (policy.permissions[perm] != null) {
        return fail("tampered", "Mode " + policy.mode + " forbids permission " + perm + ".");
      }
      permissions[perm] = { status: "forbidden", grant: null };
      continue;
    }
    const grant = policy.permissions[perm];
    if (grant == null) {
      permissions[perm] = { status: "none", grant: null };
      continue;
    }
    const expectedPermDigest = deliveryPermissionDigest(policy, perm);
    const intact =
      record(grant) &&
      text(grant.key) &&
      Number.isSafeInteger(grant.rev) &&
      grant.policyKey === policy.key &&
      grant.policyDigest === policy.policyDigest &&
      grant.permission === perm &&
      grant.permissionDigest === expectedPermDigest &&
      grant.authority === "owner" &&
      stated(grant.reason) &&
      ["granted", "revoked"].includes(grant.status) &&
      grant.integrityDigest === permissionIntegrity(grant) &&
      (grant.status === "granted"
        ? grant.revocation === null
        : record(grant.revocation) &&
          grant.revocation.authority === "owner" &&
          text(grant.revocation.key) &&
          stated(grant.revocation.reason));
    if (!intact) {
      return fail("tampered", "Delivery permission " + perm + " failed integrity verification.");
    }
    permissions[perm] = {
      status: grant.status,
      grant: grant.status === "granted" ? grant : null,
    };
  }
  if (board.phase === "closed") {
    return fail("closed", "Session closed.");
  }
  if (board.phase !== "open") {
    return {
      valid: false,
      status: "suspended",
      revocable: board.phase === "pause" || board.phase === "halt",
      reason: "Standing delivery policy is suspended while board is " + board.phase + ".",
      policy,
      permissions,
    };
  }
  return {
    valid: true,
    status: "active",
    reason: null,
    policy,
    permissions,
  };
}

// Builds a separate approval request for a single permission ("open-pr" OR "merge-pr").
export function deliveryPermissionRequest(board, { permission }) {
  check(
    DELIVERY_PERMISSIONS.includes(permission),
    "Choose permission open-pr or merge-pr separately.",
  );
  const verified = verifyDeliveryPolicy(board);
  check(verified.valid, verified.reason);
  const { policy } = verified;
  check(
    modeAllowsPermission(policy.mode, permission),
    "Delivery mode " + policy.mode + " does not allow " + permission + " permission.",
  );
  return {
    op: "approve-delivery-permission",
    environment: board.environment,
    project: board.project,
    lead: board.lead,
    session: policy.session,
    rev: board.revision,
    proposal: policy.proposal,
    proposalDigest: policy.proposalDigest,
    policyKey: policy.key,
    policyDigest: policy.policyDigest,
    mode: policy.mode,
    destination: structuredClone(policy.destination),
    target: structuredClone(policy.target),
    permission,
    permissionDigest: deliveryPermissionDigest(policy, permission),
  };
}

const PERMISSION_EVENT_KEYS = new Set([
  "op",
  "key",
  "rev",
  "session",
  "environment",
  "project",
  "lead",
  "proposal",
  "proposalDigest",
  "policyKey",
  "policyDigest",
  "mode",
  "destination",
  "target",
  "permission",
  "permissionDigest",
  "authority",
  "reason",
]);

function buildPermissionGrant(event) {
  const grant = {
    key: event.key,
    rev: event.rev,
    policyKey: event.policyKey,
    policyDigest: event.policyDigest,
    permission: event.permission,
    permissionDigest: event.permissionDigest,
    authority: event.authority,
    reason: event.reason,
    status: "granted",
    revocation: null,
  };
  grant.integrityDigest = permissionIntegrity(grant);
  return grant;
}

export function validateDeliveryPermissionApproval(board, event) {
  check(record(event), "Supply a delivery permission approval event.");
  check(
    Object.keys(event).every((k) => PERMISSION_EVENT_KEYS.has(k)),
    "Unexpected field in delivery permission approval.",
  );
  check(
    event.op === "approve-delivery-permission" && text(event.key),
    "Supply op approve-delivery-permission and a unique key.",
  );
  check(
    event.authority === "owner",
    "Delivery permissions require explicit owner authority; never infer permission from preferences.",
  );
  check(stated(event.reason), "Supply a concrete owner rationale for this permission.");
  const verified = verifyDeliveryPolicy(board);
  check(verified.valid, verified.reason);
  const { policy } = verified;
  const current = policy.permissions[event.permission];
  if (current?.key === event.key) {
    const candidate = buildPermissionGrant(event);
    const { status: _s, revocation: _r, integrityDigest: _i, ...curCore } = current;
    const { status: _s2, revocation: _r2, integrityDigest: _i2, ...candCore } = candidate;
    check(same(curCore, candCore), "Delivery permission approval key already used.");
    return { replay: true, grant: current };
  }
  const expected = deliveryPermissionRequest(board, { permission: event.permission });
  const submitted = {
    op: event.op,
    environment: event.environment,
    project: event.project,
    lead: event.lead,
    session: event.session,
    rev: event.rev,
    proposal: event.proposal,
    proposalDigest: event.proposalDigest,
    policyKey: event.policyKey,
    policyDigest: event.policyDigest,
    mode: event.mode,
    destination: event.destination,
    target: event.target,
    permission: event.permission,
    permissionDigest: event.permissionDigest,
  };
  check(same(submitted, expected), "Stale or mismatched delivery permission approval.");
  check(
    current?.status !== "granted",
    "Permission " + event.permission + " is already active on this standing policy.",
  );
  return { replay: false, grant: buildPermissionGrant(event) };
}

export function applyDeliveryPermission(board, event) {
  const { replay, grant } = validateDeliveryPermissionApproval(board, event);
  if (replay) return false;
  const prior = board.deliveryPolicy.permissions[grant.permission];
  if (prior) (board.deliveryPolicy.permissionHistory ??= []).push(structuredClone(prior));
  board.deliveryPolicy.permissions[grant.permission] = grant;
  return grant;
}

const REVOCATION_EVENT_KEYS = new Set([
  "op",
  "key",
  "rev",
  "session",
  "environment",
  "project",
  "lead",
  "policyKey",
  "policyDigest",
  "scope",
  "authority",
  "reason",
]);

export function validateDeliveryRevocation(board, event) {
  check(record(event), "Supply a delivery revocation event.");
  check(
    Object.keys(event).every((k) => REVOCATION_EVENT_KEYS.has(k)),
    "Unexpected field in delivery revocation event.",
  );
  check(
    event.op === "revoke-delivery-policy" && text(event.key),
    "Supply op revoke-delivery-policy and a unique key.",
  );
  check(
    event.authority === "owner",
    "Revocation requires explicit owner authority.",
  );
  check(
    REVOCATION_SCOPES.includes(event.scope),
    "Choose revocation scope: " + REVOCATION_SCOPES.join(", "),
  );
  check(stated(event.reason), "Supply a concrete reason for revoking delivery permission.");
  const policy = board?.deliveryPolicy;
  check(policy, "No standing delivery policy to revoke.");
  // Check exact idempotent replay first.
  const revRecord = {
    key: event.key,
    rev: event.rev,
    authority: event.authority,
    reason: event.reason,
  };
  const bindingMatches =
    event.environment === board.environment &&
    event.project === board.project &&
    event.lead === board.lead &&
    event.session === policy.session &&
    event.policyKey === policy.key &&
    event.policyDigest === policy.policyDigest;
  if (event.scope === "all" && policy.revocation?.key === event.key) {
    check(bindingMatches && same(policy.revocation, revRecord), "Revocation key already used.");
    return { replay: true };
  }
  if (event.scope !== "all" && policy.permissions?.[event.scope]?.revocation?.key === event.key) {
    check(
      bindingMatches && same(policy.permissions[event.scope].revocation, revRecord),
      "Revocation key already used.",
    );
    return { replay: true };
  }
  const verified = verifyDeliveryPolicy(board);
  const canRevoke =
    verified.valid ||
    (verified.status === "suspended" &&
      verified.revocable === true &&
      (board.phase === "pause" || board.phase === "halt"));
  check(canRevoke, verified.reason);
  check(
    bindingMatches && event.rev === board.revision,
    "Stale or mismatched delivery revocation context.",
  );
  if (event.scope !== "all") {
    const grant = verified.permissions[event.scope];
    check(
      grant?.status === "granted",
      "Permission " + event.scope + " is not currently active.",
    );
  }
  return { replay: false, revRecord };
}

export function revokeDeliveryPolicy(board, event) {
  const { replay, revRecord } = validateDeliveryRevocation(board, event);
  if (replay) return false;
  const policy = board.deliveryPolicy;
  if (event.scope === "all") {
    policy.status = "revoked";
    policy.revocation = revRecord;
    policy.integrityDigest = policyIntegrity(policy);
    for (const perm of DELIVERY_PERMISSIONS) {
      const grant = policy.permissions[perm];
      if (grant?.status === "granted") {
        grant.status = "revoked";
        grant.revocation = structuredClone(revRecord);
        grant.integrityDigest = permissionIntegrity(grant);
      }
    }
    return { scope: "all", status: "revoked", key: event.key };
  }
  const grant = policy.permissions[event.scope];
  grant.status = "revoked";
  grant.revocation = revRecord;
  grant.integrityDigest = permissionIntegrity(grant);
  return { scope: event.scope, status: "revoked", key: event.key };
}

function targetCovers(policy, row, members) {
  if (policy.target.scope === "proposal") return true;
  const groups = policy.target.groups ?? [];
  const tasks = policy.target.tasks ?? [];
  if (row.group && groups.includes(row.group)) return true;
  return members.every((m) => tasks.includes(m.id));
}

function destinationMatches(board, policy, checkout, members) {
  if (!record(checkout) || checkout.dirty === true || !sha(checkout.head)) return false;
  if (checkout.branch !== policy.destination.branch) return false;
  const membersMatchPolicy = members.every(
    (m) =>
      m.assignment.branch === policy.destination.branch &&
      sameRepositoryPath(m.assignment.repository, policy.destination.repository),
  );
  if (!membersMatchPolicy) return false;
  if (typeof checkout.matchesRepository === "function") {
    const allMembersMatch = members.every(
      (m) => checkout.matchesRepository(m, board.environment) === true,
    );
    if (!allMembersMatch) return false;
    const probe = members[0];
    return (
      checkout.matchesRepository(
        {
          ...probe,
          assignment: { ...probe.assignment, repository: policy.destination.repository },
        },
        board.environment,
      ) === true
    );
  }
  if (
    checkout.repository !== undefined &&
    !sameRepositoryPath(checkout.repository, policy.destination.repository)
  )
    return false;
  return true;
}

function requiresTeamleadReview(board, member) {
  return (
    workflowOf(member.assignment) === "teamlead" ||
    board.tasks.some((r) => r.assignment?.role === "review" && r.deps?.includes(member.id))
  );
}

// Checks whether headMember transitively pins every other member's exact current commit.
function pinsAllMembers(board, headMember, members) {
  const byId = new Map(board.tasks.map((t) => [t.id, t]));
  const pinned = new Map([[headMember.id, headMember.commit]]);
  const queue = [headMember];
  while (queue.length) {
    const cur = queue.shift();
    for (const depId of cur.deps ?? []) {
      const pin = cur.pins?.[depId];
      const dep = byId.get(depId);
      if (!dep || !sha(pin) || pin !== dep.commit) continue;
      if (!pinned.has(depId)) {
        pinned.set(depId, pin);
        queue.push(dep);
      }
    }
  }
  return members.every((m) => pinned.get(m.id) === m.commit);
}

function verifyMergeEvidence(board, row, members, statuses, { prEvidence, prChecksPassed, prReviewed }) {
  if (prReviewed === false || prEvidence?.reviewBlocked === true || prEvidence?.conflict === true ||
      prEvidence?.mergeable === false || prEvidence?.review?.changesRequested === true)
    return "Project PR review is not approved or has conflicting host evidence.";
  if (prChecksPassed === false || prEvidence?.checksFailed === true) {
    return "PR checks did not pass for " + row.prHead + ".";
  }
  if (!record(prEvidence)) {
    return "Merge requires head-bound prEvidence tied to the exact PR URL and head commit.";
  }
  if (prEvidence.prUrl !== row.prUrl || prEvidence.prHead !== row.prHead) {
    return "PR merge evidence does not match the current PR URL and head commit.";
  }
  if (
    !record(prEvidence.checks) ||
    prEvidence.checks.passed !== true ||
    prEvidence.checks.head !== row.prHead ||
    !stated(prEvidence.checks.proof)
  ) {
    return "Verify passing PR checks bound to current PR head " + row.prHead + " before merging.";
  }

  const anyTeamleadReview = members.some((m) => requiresTeamleadReview(board, m));

  // Verify exact correspondence between row.prHead and reviewed member results before merge.
  if (members.length === 1) {
    const only = members[0];
    if (row.prHead !== only.commit) {
      return "PR head does not match the current reviewed commit for " + only.id + ".";
    }
    if (anyTeamleadReview && !statuses.get(only.id).review) {
      return "Missing verified independent review for " + only.id + " at PR head " + row.prHead + ".";
    }
  } else {
    const verifiedLeadIntegration = board.tasks.find(
      (candidate) =>
        candidate.assignment?.leadIntegration === true &&
        candidate.commit === row.prHead &&
        members.every(
          (m) => candidate.deps?.includes(m.id) && candidate.pins?.[m.id] === m.commit,
        ) &&
        integrationStatus(board, candidate.id).ready === true &&
        !evaluationGate(board, candidate) &&
        !deferralGate(board, candidate),
    );
    const headMember = members.find((m) => m.commit === row.prHead);
    if (!verifiedLeadIntegration && !headMember) {
      return (
        "Grouped PR head " +
        row.prHead +
        " does not match any reviewed member commit or verified lead integration."
      );
    }
    if (verifiedLeadIntegration) {
      if (anyTeamleadReview && !integrationStatus(board, verifiedLeadIntegration.id).review) {
        return "Grouped lead integration head " + row.prHead + " requires verified independent review.";
      }
    } else {
      if (anyTeamleadReview) {
        if (!statuses.get(headMember.id).review) {
          return "Grouped PR head member " + headMember.id + " lacks verified independent review.";
        }
        for (const member of members) {
          if (requiresTeamleadReview(board, member) && !statuses.get(member.id).review) {
            return "Group member " + member.id + " lacks verified independent review.";
          }
        }
      }
      if (!pinsAllMembers(board, headMember, members)) {
        const corr = prEvidence.correspondence;
        if (
          !record(corr) ||
          corr.verified !== true ||
          corr.prHead !== row.prHead ||
          !same(corr.members, row.members) ||
          !stated(corr.proof)
        ) {
          return (
            "Verify exact correspondence of grouped PR head " +
            row.prHead +
            " to all reviewed member commits before merging."
          );
        }
      }
    }
  }

  // Verify applicable review bound to row.prHead.
  const needsPrReview = members.some((member) => {
    const wf = workflowOf(member.assignment);
    if (wf === "pull-request") return true;
    return wf === "project" && !statuses.get(member.id).review;
  });
  if (needsPrReview) {
    if (
      !record(prEvidence.review) ||
      prEvidence.review.approved !== true ||
      prEvidence.review.head !== row.prHead ||
      !stated(prEvidence.review.proof)
    ) {
      return "Verify project PR review approval bound to current PR head " + row.prHead + " before merging.";
    }
  } else if (prEvidence.review !== undefined) {
    if (
      !record(prEvidence.review) ||
      prEvidence.review.approved !== true ||
      prEvidence.review.head !== row.prHead ||
      !stated(prEvidence.review.proof)
    ) {
      return "Recorded PR review evidence is unapproved or stale for PR head " + row.prHead + ".";
    }
  }
  return null;
}

// Reuses planIncrements (existing incremental delivery & atomic groups) and verifies
// standing policy, separate approval-bound open/merge permissions, destination, session,
// target, deferrals, evaluations, head-bound checks, applicable review, and reviewed-result
// correspondence.
export function authorizeDeliveryAction(
  board,
  { action, id, checkout, prEvidence, prChecksPassed, prReviewed, now = Date.now() },
) {
  const deny = (reason, extra = {}) => ({ allowed: false, action, id, reason, ...extra });
  if (!["local-land", "open-pr", "merge-pr"].includes(action))
    return deny("Unknown delivery action. Use local-land, open-pr, or merge-pr.");
  const verified = verifyDeliveryPolicy(board);
  if (!verified.valid) return deny(verified.reason, { policyStatus: verified.status });
  const { policy, permissions } = verified;

  const plan = planIncrements(board, checkout);
  const row = plan.tasks.find((r) => r.id === id);
  if (!row) return deny("Unknown implementation task.");
  if (row.members[0].id !== id) {
    return deny(
      "Use the first implementation (" +
        row.members[0].id +
        ") for atomic deliveryGroup " +
        row.group +
        ".",
    );
  }
  const members = row.members.map((m) => board.tasks.find((t) => t.id === m.id));
  if (!destinationMatches(board, policy, checkout, members)) {
    return deny("Checkout destination does not match the approved standing delivery destination.");
  }
  if (!targetCovers(policy, row, members)) {
    return deny("Task or deliveryGroup is outside the approved standing delivery target.");
  }

  for (const member of members) {
    const evalBlocked = evaluationGate(board, member);
    if (evalBlocked) return deny(evalBlocked);
    const contBlocked = continuationGate(board, member, { now });
    if (contBlocked) return deny(contBlocked);
    const defBlocked = deferralGate(board, member);
    if (defBlocked) return deny(defBlocked);
  }

  if (action === "local-land") {
    if (policy.mode !== "local") {
      return deny(
        "Standing delivery mode " + policy.mode + " does not permit local landing.",
      );
    }
    return deny(
      "Local standing mode still requires an explicit one-use approve-landing decision.",
      { mode: policy.mode, requiresOneUseApproval: true },
    );
  }

  if (action === "open-pr") {
    if (!modeAllowsPermission(policy.mode, "open-pr")) {
      return deny("Delivery mode " + policy.mode + " does not permit opening PRs.");
    }
    const openGrant = permissions["open-pr"];
    if (openGrant.status !== "granted") {
      return deny(
        openGrant.status === "revoked"
          ? "Standing open-pr permission was revoked."
          : "Missing explicit owner-approved open-pr permission.",
      );
    }
    if (!row.ready) {
      return deny(row.reason, { incrementStatus: row.status });
    }
    return {
      allowed: true,
      action,
      id,
      mode: policy.mode,
      policyKey: policy.key,
      policyDigest: policy.policyDigest,
      permissionKey: openGrant.grant.key,
      permissionDigest: openGrant.grant.permissionDigest,
      destination: structuredClone(policy.destination),
      group: row.group,
      members: row.members,
      nextStep: "record-increment-intent",
    };
  }

  // action === "merge-pr"
  if (!modeAllowsPermission(policy.mode, "merge-pr")) {
    return deny(
      "Delivery mode " +
        policy.mode +
        " does not permit merging PRs. Iterative reviewed PR landing requires iterative-reviewed-pr-landing mode.",
    );
  }
  const mergeGrant = permissions["merge-pr"];
  if (mergeGrant.status !== "granted") {
    return deny(
      mergeGrant.status === "revoked"
        ? "Standing merge-pr permission was revoked."
        : "Missing explicit owner-approved merge-pr permission (open-pr never implies merge-pr).",
    );
  }
  if (row.status !== "pr-open" || !text(row.prUrl) || !sha(row.prHead)) {
    return deny(
      "Merge requires a confirmed open PR bound to the exact current increment results.",
      { incrementStatus: row.status },
    );
  }
  if (row.mergeClaim) return deny("Merge already claimed. Reconcile the host result before retrying.");
  if (row.blocked) return deny(row.blocked);
  if (row.needsRecheck) return deny("Recheck this PR against the current destination HEAD before merging.");
  const statuses = new Map();
  for (const member of members) {
    const status = integrationStatus(board, member.id);
    if (!status.ready) return deny(member.id + ": " + status.next);
    statuses.set(member.id, status);
  }
  const evidenceError = verifyMergeEvidence(board, row, members, statuses, {
    prEvidence,
    prChecksPassed,
    prReviewed,
  });
  if (evidenceError) return deny(evidenceError);
  return {
    allowed: true,
    action,
    id,
    mode: policy.mode,
    policyKey: policy.key,
    policyDigest: policy.policyDigest,
    permissionKey: mergeGrant.grant.key,
    permissionDigest: mergeGrant.grant.permissionDigest,
    destination: structuredClone(policy.destination),
    group: row.group,
    members: row.members,
    prUrl: row.prUrl,
    prHead: row.prHead,
    nextStep: "record-merge-intent",
  };
}

export function deliveryModeStatus(board, checkout, { prEvidence } = {}) {
  const verified = verifyDeliveryPolicy(board);
  const base = {
    status: verified.status,
    valid: verified.valid,
    mode: verified.policy?.mode ?? null,
    policyKey: verified.policy?.key ?? null,
    destination: verified.policy ? structuredClone(verified.policy.destination) : null,
    target: verified.policy ? structuredClone(verified.policy.target) : null,
    permissions: {
      openPr: verified.permissions["open-pr"].status,
      mergePr: verified.permissions["merge-pr"].status,
    },
    ...(verified.reason && { reason: verified.reason }),
  };
  if (!checkout) return base;
  const plan = planIncrements(board, checkout);
  const seen = new Set();
  const increments = [];
  for (const row of plan.tasks) {
    const rep = row.members[0].id;
    if (seen.has(rep)) continue;
    seen.add(rep);
    increments.push({
      id: rep,
      group: row.group,
      status: row.status,
      openPr: authorizeDeliveryAction(board, { action: "open-pr", id: rep, checkout }).allowed,
      mergePr: authorizeDeliveryAction(board, {
        action: "merge-pr",
        id: rep,
        checkout,
        prEvidence: prEvidence?.[rep],
      }).allowed,
    });
  }
  return { ...base, increments };
}

// Support canonical HTTPS and SSH Git remotes. An alias alone cannot
// establish a forge identity. Never take credentials from a URL.
export function matchesPrDestination(url, remote) {
  if (!text(remote) || !text(url)) return false;
  const origin = URL.parse(remote.replace(/^git@([^:]+):/, "https://$1/"));
  if (!origin || !["https:", "ssh:"].includes(origin.protocol) || origin.password ||
      (origin.username && !(origin.protocol === "ssh:" && origin.username === "git")) ||
      origin.search || origin.hash) return false;
  const repo = origin.pathname.replace(/\/?$/, "").replace(/\.git$/, "");
  const prefix = "https://" + origin.host + repo + "/";
  return repo.length > 1 && url.startsWith(prefix) &&
    /^(pull|pulls|-(?:\/merge_requests))\/[1-9]\d*$/.test(url.slice(prefix.length));
}

// Opening still uses the existing increment intent. A merge is a separate,
// single-use claim on the confirmed PR, shared by every atomic member.
export function standingAction(board, checkout, e) {
  const opening = e.status === "intent";
  const action = opening ? "open-pr" : "merge-pr";
  const decision = authorizeDeliveryAction(board, { ...e, action, checkout });
  check(decision.allowed, decision.reason);
  const { policyKey, permissionKey, destination } = decision;
  check(e.policyKey === policyKey && e.permissionKey === permissionKey &&
    e.authority === action, "Confirm the current delivery policy and specific permission.");
  const host = e.hostEvidence;
  if (!opening) check(matchesPrDestination(e.prUrl, destination.remote),
    "Verify the PR URL against the approved destination.");
  check(host && host.branch === destination.branch && host.repository === destination.remote &&
    host.base === checkout.head && host.base === e.expectedHead && host.head === e.prHead &&
    host.pending !== true && host.reviewBlocked !== true && host.checksFailed !== true &&
    host.mergeable !== false && host.prReviewed !== false && host.prChecksPassed !== false &&
    host.conflict === false && host.protectedChecksSatisfied === true && stated(host.proof) &&
    (opening ? host.existingPr === false : host.state === "open" && host.prUrl === e.prUrl &&
      host.mergeable === true && host.reviewBlocked === false && host.checksFailed === false),
    "Refresh host evidence for this destination and head. Reconcile any prior request or conflict.");
  check(typeof checkout.verifyRemote === "function", "Verify live origin and the exact head.");
  checkout.verifyRemote(destination, e.prHead, decision.members);
  return { policyKey, permissionKey, destination };
}
