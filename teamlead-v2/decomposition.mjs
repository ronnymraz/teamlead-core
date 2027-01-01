import { requireThat as check } from "./files.mjs";

const text = (v) => typeof v === "string" && v.trim().length > 0;
const description = (v) => text(v) || (Array.isArray(v) && v.length > 0 && v.every(text));
const only = (value, keys) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).every((k) => keys.includes(k));

export const literalPath = (name) =>
  typeof name === "string" &&
  name.trim() === name &&
  !/[\\:*?\x00-\x1f]/.test(name) &&
  (name === "." || name.replace(/\/$/, "").split("/").every((p) => p && p !== "." && p !== ".."));
const covers = (parent, path) =>
  parent === "." || (path + "/").startsWith(parent.replace(/\/$/, "") + "/");

// A boundary states why the work is one task. Verification and dependencies stay
// in the assignment's own checks and deps, so neither has a second version.
// There is deliberately no size field.
export function validateBoundary(value) {
  check(only(value, ["purpose", "acceptance", "tests", "noTests", "coupling"]),
    "Use only purpose, acceptance, tests or noTests, and coupling in a boundary");
  const { purpose, acceptance, tests, noTests, coupling } = value;
  check(text(purpose) && description(acceptance), "State the purpose and acceptance criteria of the boundary");
  check((tests === undefined) !== (noTests === undefined),
    "Name the tests that accompany this behavior, or give the reason in noTests");
  if (tests === undefined) check(text(noTests), "Give the reason in noTests");
  else check(Array.isArray(tests) && tests.length && tests.every((p) => p !== "." && literalPath(p)),
    "Use literal repository-relative test paths");
  if (coupling !== undefined)
    check(only(coupling, ["reason", "inspection"]) && text(coupling.reason) && text(coupling.inspection),
      "State why the coupled changes stay together and name their design inspection task");
  return value;
}

// all maps each task ID to its assignment, including started tasks that an
// amendment omits. The inspection is an ordinary dependency, so the existing
// dispatch gate holds the implementation until the lead accepts the design.
export function validateDecomposition(tasks, all = new Map(tasks.map((a) => [a.id, a]))) {
  for (const a of tasks) {
    if (a.boundary === undefined) continue;
    const { tests = [], coupling } = a.boundary;
    check(!a.writePaths || tests.every((path) => a.writePaths.some((parent) => covers(parent, path))),
      a.id + " needs its tests inside its own writePaths.");
    if (!coupling) continue;
    const design = all.get(coupling.inspection);
    check(a.deps.includes(coupling.inspection) && design?.role === "review",
      a.id + " needs its design inspection as a review task in deps.");
    // A review of an implementation is a formal verdict on finished work.
    check(!design.deps.some((id) => all.get(id)?.role === "implementation") && !design.writePaths,
      coupling.inspection + " must be a read-only inspection that does not review an implementation.");
    check(design.base === a.base && (design.host !== a.host || design.repository === a.repository),
      coupling.inspection + " must inspect the repository and starting commit of " + a.id + ".");
  }
}

// One view of the full contract. Older assignments have no boundary and return null.
export function boundaryOf(assignment) {
  if (!assignment?.boundary) return null;
  const { purpose, acceptance, tests = [], noTests = null, coupling = null } = assignment.boundary;
  return structuredClone({ purpose, acceptance, verification: assignment.checks, tests, noTests,
    deps: assignment.deps, coupling });
}

export function boundaryLines(assignment) {
  const b = boundaryOf(assignment);
  if (!b) return [];
  const list = (v) => [v].flat().join("; ");
  return [
    "Purpose: " + b.purpose,
    "Acceptance: " + list(b.acceptance),
    b.noTests ? "No tests: " + b.noTests : "Tests: " + b.tests.join(", "),
    ...(b.coupling ? ["Kept together: " + b.coupling.reason,
      "Design inspection before implementation: " + b.coupling.inspection] : []),
  ];
}

// Advisory. Older clients can still propose implementations without a boundary.
export const missingBoundaries = (tasks) =>
  tasks.filter((a) => a.role === "implementation" && !a.boundary).map((a) => a.id);

export function decompositionBrief() {
  return `Give each implementation one coherent purpose that can be verified on its own. Keep naturally small work as one task. Split larger work only where each part has its own acceptance criteria and checks. Never split or combine work to reach a size.
Record boundary with purpose, acceptance (a string or list) and tests (literal repository-relative paths). Use checks for verification and deps for prerequisites. Keep tests in the task that changes the behavior they verify. When there is no behavior to test, give the reason in noTests instead of tests.
Keep changes together when a reviewer could not judge one without the other. For such a task set boundary.coupling with reason and inspection, the ID of a review task listed in its deps. That review task has no writePaths, uses the same repository and base, and does not depend on an implementation. Dispatch the implementation after accepting the inspection. The inspection is not a verdict on the implementation and does not replace its review workflow.`;
}

export function designInspectionBrief() {
  return `Briefly inspect the proposed design before implementation. Work read-only at the assigned base. Read the affected code and contracts, then check that the coupled changes belong together, that shared interfaces and data shapes are correct, that the acceptance criteria can be verified, and that the named tests would detect a failure. Report each design problem with its evidence and the change it requires, or state that you found none. List open questions separately. Return the inspected base as the commit. Do not edit files, review finished code or give a TeamLead verdict.`;
}
