import { spawnSync } from "node:child_process";
import { requireThat as check } from "./files.mjs";

const workflows = ["project", "pull-request", "teamlead"];

export function validateWorkflow(value) {
  check(workflows.includes(value), "Set reviewWorkflow to project, pull-request or teamlead");
  return value;
}

// Resolve once when drafting a proposal. Never consult mutable Git settings when
// approving, replaying, reporting on, or landing an existing assignment.
export function configuredWorkflow(root) {
  const result = spawnSync("git", ["config", "--show-scope", "--get", "teamlead.reviewWorkflow"], {
    cwd: root,
    encoding: "utf8",
  });
  if (result.status === 1 && !result.stderr) return { reviewWorkflow: "project", source: "default" };
  check(result.status === 0, "Could not read teamlead.reviewWorkflow");
  const [source, value, ...extra] = result.stdout.trimEnd().split("\t");
  check(!extra.length, "Invalid teamlead.reviewWorkflow setting");
  return { reviewWorkflow: validateWorkflow(value), source };
}

// Missing fields belong to pre-workflow approvals. Only an explicit, recognized
// choice on the approved assignment can relax the old independent-review rule.
export function workflowOf(assignment) {
  const mode = assignment?.reviewWorkflow;
  return workflows.includes(mode) ? mode : "teamlead";
}

export function reviewPlan(assignment) {
  const workflow = workflowOf(assignment);
  const next = {
    project: "Project reviewers and checks at the project's required stage",
    "pull-request": "Project reviewers on the authorized PR before merge",
    teamlead: "Independent reviewer after local acceptance, then third-provider evaluation before integration",
  };
  return { workflow, source: assignment.reviewSource ?? "historical approval", next: next[workflow] };
}
