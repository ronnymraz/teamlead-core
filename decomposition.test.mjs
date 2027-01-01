import assert from "node:assert/strict";
import test from "node:test";
import {
  boundaryLines, boundaryOf, decompositionBrief, designInspectionBrief, missingBoundaries,
  validateBoundary, validateDecomposition,
} from "./teamlead-v2/decomposition.mjs";

const boundary = { purpose: "Export every row", acceptance: ["two rows export"], tests: ["src/export.test.js"] };
const coupling = { reason: "The writer and reader share one row format", inspection: "D" };
const base = "a".repeat(40);
const place = { base, host: "local", repository: "/repo" };
const design = { id: "D", role: "review", deps: [], ...place };
const work = { id: "W", role: "implementation", deps: ["D"], checks: ["node --test"], writePaths: ["src/"],
  boundary: { ...boundary, coupling }, ...place };

test("a boundary requires a purpose, acceptance criteria and tests or a reason for having none", () => {
  const { tests, ...untested } = boundary;
  for (const value of [boundary, { ...boundary, acceptance: "two rows export" }, { ...boundary, coupling },
    { ...untested, noTests: "Corrects a comment" }])
    assert.equal(validateBoundary(value), value);
  for (const value of [
    null, [], "export", {}, untested, { ...boundary, purpose: " " }, { ...boundary, acceptance: [] },
    { ...boundary, acceptance: [""] }, { ...boundary, tests: [] }, { ...boundary, noTests: "none" },
    { ...untested, noTests: "" }, { ...boundary, tests: "src/export.test.js" },
    ...[".", "../a.js", "/a.js", "src/*.js", "a//b", 1].map((path) => ({ ...boundary, tests: [path] })),
    { ...boundary, coupling: null }, { ...boundary, coupling: { reason: "shared" } },
    { ...boundary, coupling: { inspection: "D" } }, { ...boundary, coupling: { ...coupling, approved: true } },
  ]) assert.throws(() => validateBoundary(value), Error, JSON.stringify(value));
});

test("size is neither accepted nor used to divide or combine work", () => {
  for (const field of ["maxLines", "size", "maxFiles", "subtasks"])
    assert.throws(() => validateBoundary({ ...boundary, [field]: 200 }), /Use only/);
  const small = { ...work, deps: [], boundary };
  validateDecomposition([small]);
  validateDecomposition([{ ...small, boundary: { ...boundary, acceptance: Array(500).fill("row exports") } }]);
});

test("tests stay in the task that owns the behavior", () => {
  const owned = (writePaths, tests) =>
    validateDecomposition([{ ...work, deps: [], writePaths, boundary: { ...boundary, tests } }]);
  owned(undefined, ["test/export.js"]);
  owned(["."], ["test/export.js"]);
  owned(["src", "test/export.js"], ["src/a.test.js", "test/export.js"]);
  for (const path of ["test/export.js", "src-other/a.test.js", "sr"])
    assert.throws(() => owned(["src"], [path]), /own writePaths/);
});

test("coupled work depends on a read-only inspection of the same starting point", () => {
  validateDecomposition([design, work]);
  validateDecomposition([work], new Map([["D", design], ["W", work]]));
  validateDecomposition([{ ...design, host: "remote", repository: "/elsewhere" }, work]);
  assert.throws(() => validateDecomposition([work]), /design inspection as a review task/);
  assert.throws(() => validateDecomposition([design, { ...work, deps: [] }]), /in deps/);
  for (const role of ["implementation", "evaluation"])
    assert.throws(() => validateDecomposition([{ ...design, role }, work]), /review task/);
  assert.throws(() => validateDecomposition([{ ...design, writePaths: ["src"] }, work]), /read-only/);
  assert.throws(() => validateDecomposition([{ ...work, id: "P", boundary }, { ...design, deps: ["P"] }, work]),
    /does not review an implementation/);
  for (const change of [{ base: "b".repeat(40) }, { repository: "/other" }])
    assert.throws(() => validateDecomposition([{ ...design, ...change }, work]), /starting commit/);
});

test("the shared view reuses approved checks and dependencies without exposing mutable state", () => {
  const view = boundaryOf(work);
  assert.deepEqual(view, { ...boundary, verification: work.checks, noTests: null, deps: ["D"], coupling });
  view.tests.push("other");
  view.deps.push("other");
  assert.deepEqual([work.boundary.tests, work.deps], [boundary.tests, ["D"]]);
  assert.deepEqual(boundaryLines(work), [
    "Purpose: Export every row", "Acceptance: two rows export", "Tests: src/export.test.js",
    "Kept together: " + coupling.reason, "Design inspection before implementation: D",
  ]);
  assert.equal(boundaryLines({ ...work, boundary: { purpose: "a", acceptance: "b", noTests: "copy" } })[2],
    "No tests: copy");
  assert.equal(boundaryOf(design), null);
  assert.deepEqual(boundaryLines(undefined), []);
  assert.deepEqual(missingBoundaries([design, work, { id: "old", role: "implementation" }]), ["old"]);
});

test("briefs name the contract fields and keep the inspection separate from a verdict", () => {
  for (const field of ["purpose", "acceptance", "tests", "noTests", "checks", "deps", "boundary.coupling",
    "reason", "inspection", "writePaths"]) assert.ok(decompositionBrief().includes(field), field);
  assert.match(decompositionBrief(), /not a verdict/);
  assert.match(designInspectionBrief(), /before implementation/);
  assert.match(designInspectionBrief(), /Do not .*give a TeamLead verdict/);
});
