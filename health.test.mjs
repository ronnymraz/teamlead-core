import test from "node:test";
import assert from "node:assert/strict";
import { memoryHealth } from "./teamlead-v2/health.mjs";

const note = (path, content) => ({ path, content, revision: content === null ? "new" : "private" });
const index = (content) => note("MEMORY.md", content);
const locations = (notes) =>
  memoryHealth(notes).findings.map(({ code, path, line }) => [code, path, line]);

test("missing reads and empty indexes need an index, without cascading pointer warnings", () => {
  for (const notes of [[], [index(null)], [index(" \n"), note("topics/a.md", "A")]]) {
    assert.deepEqual(locations(notes), [["missing-index", "MEMORY.md", undefined]]);
  }
});

test("the exact Core index and bullet byte limits are inclusive", () => {
  const bullet = "- " + "é".repeat(99);
  const full = bullet + "\n" + "x".repeat(5943);
  assert.deepEqual(locations([index(full)]), []);
  assert.deepEqual(locations([index(full + "\n* " + "é".repeat(100))]), [
    ["index-over-budget", "MEMORY.md", undefined],
    ["bullet-over-budget", "MEMORY.md", 3],
  ]);
});

test("a dated lesson with evidence and a reachable topic stays healthy", () => {
  const report = memoryHealth([
    index("- See `topics/build steps.md` for the release check."),
    note(
      "topics/build steps.md",
      [
        "Verified in 2001. See sessions/20010101-check.md.",
        '<!-- tl:lesson {"key":"release/check","value":"test","status":"active","evidence":"2001 run"} -->',
      ].join("\n"),
    ),
    note("sessions/20010101-check.md", "Use teamlead x recall MEMORY.md"),
  ]);
  assert.equal(report.counts.activeLessons, 1);
  assert.deepEqual(report.findings, []);
});

test("check concrete pointers and index coverage, including both session date formats", () => {
  const notes = [
    index(
      [
        "- More in topics/a.md: teamlead x recall topics/a.md",
        "- [Details](./topics/more%20info.md#rule)",
        "- .teamlead/memory/topics/gone.md and topics/gone.md",
        "- topics/<slug>.md sessions/YYYY-MM-DD-unique.md sessions/YYYYMMDD-id.md",
        "- https://example.org/topics/remote.md docs/topics/unrelated.md",
      ].join("\n"),
    ),
    note(
      "topics/a.md",
      [
        "[Old](../sessions/20010101-run.md) sessions/2001-01-02-run.md",
        "sessions/20010102-lost.md",
        "See [other](missing.md)",
        "archive/old.md",
      ].join("\n"),
    ),
    note("topics/gone.md", null),
    note("topics/more info.md", "Read `topics/a.md`"),
    note("topics/unlisted.md", "# Notes"),
    note("sessions/20010101-run.md", "Mandatory cross-provider APPROVE for local acceptance."),
    note("sessions/2001-01-02-run.md", "teamlead x curate MEMORY.md"),
    {
      path: "archive/old.md",
      get content() {
        throw Error("Do not read archived bodies");
      },
    },
  ];
  assert.deepEqual(locations(notes), [
    ["v1-guidance", "MEMORY.md", 1],
    ["missing-topic", "MEMORY.md", 3],
    ["dangling-reference", "topics/a.md", 2],
    ["missing-topic", "topics/a.md", 3],
    ["unindexed-topic", "topics/unlisted.md", undefined],
  ]);
  assert.deepEqual(memoryHealth(notes).counts, {
    notes: 7,
    topics: 3,
    sessions: 2,
    archives: 1,
    activeLessons: 0,
    findings: 5,
  });
});

test("flag current instructions, leave historical, negated and publication guidance alone", () => {
  const notes = [
    index(
      [
        "Read with `teamlead x recall topics/<slug>.md`.",
        "Write with teamlead x curate MEMORY.md",
        "Never use teamlead x recall MEMORY.md",
        "V1 used teamlead x curate MEMORY.md.",
        "Recall context and curate lessons.",
        "Local acceptance requires a cross-provider APPROVE.",
        "Mandatory cross-provider APPROVE for local acceptance.",
        "Cross-provider approval is no longer required for local acceptance.",
        "Cross-provider APPROVE is required to publish.",
        "Previously local acceptance required cross-provider APPROVE.",
        "Local acceptance doesn't require cross-provider approval.",
        "No cross-provider APPROVE is required for local acceptance.",
        "Cross-provider APPROVE was required for local acceptance.",
        "Cross-provider APPROVE is required for publication. Local acceptance is separate.",
        "~~Use teamlead x recall MEMORY.md~~",
        "Example <!-- teamlead x recall topics/example.md -->",
        "Land locally only after an APPROVE from a different provider.",
        "```example",
        "teamlead x recall topics/foo.md",
        "```",
        "<!-- Example:",
        "teamlead x curate MEMORY.md",
        "-->",
      ].join("\n"),
    ),
    note("REFERENCE.md", "Use scripts/tl-recall.sh MEMORY.md"),
  ];
  assert.deepEqual(locations(notes), [
    ["v1-guidance", "MEMORY.md", 1],
    ["v1-guidance", "MEMORY.md", 2],
    ["stale-review-policy", "MEMORY.md", 6],
    ["stale-review-policy", "MEMORY.md", 7],
    ["stale-review-policy", "MEMORY.md", 17],
    ["v1-guidance", "REFERENCE.md", 1],
  ]);
});

test("only declared active lessons conflict, without leaking claims, evidence or revisions", () => {
  const lesson = (fields) => `<!-- tl:lesson ${JSON.stringify({ key: "private", ...fields })} -->`;
  const notes = Object.freeze([
    note(
      "topics/b.md",
      [
        lesson({ value: "different-private", evidence: "  " }),
        lesson({ value: "private", evidence: "private" }),
        lesson({ value: "other", status: "superseded" }),
        "<!-- tl:lesson {private} -->",
      ].join("\n"),
    ),
    note(
      "topics/a.md",
      [
        "Historical prose with no evidence or status",
        lesson({ value: "private", evidence: "private" }),
        lesson({ key: "other", value: "private" }),
      ].join("\n"),
    ),
    index("topics/a.md topics/b.md"),
  ]);
  const report = memoryHealth(notes);
  assert.deepEqual(report, memoryHealth([...notes].reverse()));
  assert.deepEqual(report, JSON.parse(JSON.stringify(report)));
  assert.doesNotMatch(JSON.stringify(report), /private|Historical/);
  assert.equal(report.counts.activeLessons, 4);
  assert.deepEqual(locations(notes), [
    ["missing-evidence", "topics/a.md", 3],
    ["missing-evidence", "topics/b.md", 1],
    ["conflicting-lessons", "topics/b.md", 1],
    ["conflicting-lessons", "topics/b.md", 2],
    ["invalid-lesson", "topics/b.md", 4],
  ]);
  assert.deepEqual(report.findings[2].related, { path: "topics/a.md", line: 2 });
});

test("disjoint versions, providers and path segments do not conflict", () => {
  const rule = (value, scope) =>
    "<!-- tl:lesson " +
    JSON.stringify({
      key: "export",
      value,
      evidence: "check",
      scope: { taskType: "code", version: "2", paths: ["src/a"], provider: "one", ...scope },
    }) +
    " -->";
  const content = [
    rule("keep"),
    rule("drop", { paths: ["src/ab"] }),
    rule("drop", { version: "3" }),
    rule("drop", { provider: "two" }),
    rule("drop", { paths: ["src/a/index.ts"] }),
  ].join("\n");
  assert.deepEqual(locations([index("topics/rules.md"), note("topics/rules.md", content)]), [
    ["conflicting-lessons", "topics/rules.md", 5],
  ]);
});

test("a matching first scope cannot mask a conflict in a second scope", () => {
  const rules = [
    ["one", ["p1"]],
    ["two", ["p2"]],
    ["one", ["p1", "p2"]],
  ];
  const body = rules
    .map(
      ([value, paths]) =>
        "<!-- tl:lesson " +
        JSON.stringify({ key: "rule", value, scope: { paths }, evidence: "fixture" }) +
        " -->",
    )
    .join("\n");
  assert.deepEqual(locations([index(body)]), [["conflicting-lessons", "MEMORY.md", 3]]);
});

test("identical values do not conflict across overlapping scopes", () => {
  const marker = '<!-- tl:lesson {"key":"rule","value":"same","evidence":"local"} -->';
  assert.deepEqual(locations([index(marker + "\n" + marker)]), []);
});
