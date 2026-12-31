import test from "node:test";
import assert from "node:assert/strict";
import { classifyRisk } from "./teamlead-v2/risk.mjs";

const change = (path, after, before = null) => ({ path, before, after });
const task = (id, ...changes) => ({ id, changes });
const classify = (...changes) => classifyRisk({ tasks: [task("a", ...changes)] });
const readme = change("README.md", "New copy");
const feature = change("src/search.js", "export const search = (s) => s.trim()");
const lock = change("pnpm-lock.yaml", "version: 9");

test("seeded tier examples, without a changed-line or file-count rule", () => {
  const seeds = [
    [
      1,
      readme,
      change("docs/manual.md", "word\n".repeat(50000)),
      change("test/formatter.test.js", "assert.equal(format(0), '0')"),
      change("copy/en.json", '{"welcome":"Hello"}'),
      change(".editorconfig", "indent_size=2"),
      change("scripts/docs.mjs", "writeDocs()"),
    ],
    [
      2,
      feature,
      change("src/search.ts", "const n: number = 0"),
      change("tools/indexer.mjs", "indexFiles()"),
      change("config/app.json", '{"theme":"light"}'),
    ],
    [
      3,
      lock,
      change("teamlead-v2/scheduling.mjs", "schedule()"),
      change("src/auth/session.js", "refresh()"),
      change("src/billing.ts", "charge()"),
      change("db/migrations/001.sql", "ALTER TABLE items ADD active BOOL"),
      change("src/api/v1/lookup.ts", "export const lookup = 1"),
      change("package-lock.json", "{}"),
      change(".github/workflows/check.yml", "on: push"),
    ],
  ];
  const tasks = seeds.flatMap(([expected, ...changes]) =>
    changes.map((file) => task(expected + "/" + file.path, file)),
  );
  const result = classifyRisk({ tasks });
  assert.equal(result.complete, true);
  for (const { id, tier } of result.tasks) assert.equal(tier, Number(id[0]), id);
  assert.equal(result.tier, 3);
  assert.equal(
    classify(...Array.from({ length: 500 }, (_, i) => change("docs/" + i + ".md", "text"))).tier,
    1,
  );
});

test("AST compares removed and changed operations, ignores comments and strings", () => {
  const deleted = change("src/x.js", "run()", "authorize(user); run()");
  const changed = change(
    "src/y.ts",
    "router.post('/x', action)",
    "router.post('/x', gate, action)",
  );
  const disguised = change("lib/util.mjs", "client['authenticate'](request)");
  const benign = change("lib/example.js", "/* authorize(user) */ log('router.get()')");
  const untouched = change("lib/other.js", "authorize( user ); run(2)", "authorize(user); run(1)");
  const contract = change("lib/f.js", "export function f(a,b) {}", "export function f(a) {}");
  const body = change("lib/g.js", "export function g(x){return x}", "export function g(x){}");
  const result = classifyRisk({
    tasks: [
      task("deleted", deleted),
      task("changed", changed),
      task("computed", disguised),
      task("benign", benign, untouched, body),
      task("contract", contract),
    ],
  });
  assert.equal(result.complete, true);
  assert.deepEqual(
    result.tasks.map(({ id, tier }) => [id, tier]),
    [
      ["benign", 2],
      ["changed", 3],
      ["computed", 3],
      ["contract", 3],
      ["deleted", 3],
    ],
  );
  for (const item of result.tasks.filter((t) => t.tier === 3))
    assert.ok(
      item.reasons.some((r) => ["sensitive-operation", "export-contract"].includes(r.signal)),
    );
});

test("manifest and configuration diff distinguishes metadata from release and runtime settings", () => {
  const pkg = (next, prev) =>
    classify(change("package.json", JSON.stringify(next), JSON.stringify(prev)));
  const prev = { scripts: { start: "run" }, description: "before" };
  assert.equal(pkg({ ...prev, description: "after" }, prev).tier, 1);
  assert.equal(pkg({ ...prev, devDependencies: { formatter: "1" } }, prev).tier, 2);
  for (const next of [
    {},
    { ...prev, scripts: { postinstall: "setup" } },
    { ...prev, exports: "./src/entry.js" },
    { ...prev, dependencies: { library: "2" } },
  ])
    assert.equal(pkg(next, prev).tier, 3);
  assert.equal(classify(change("settings.json", '{"ui":{"permissions":[]}}', '{"ui":{}}')).tier, 3);
  assert.equal(classify(change("config.yml", "public: true", "auth: required")).tier, 3);
  assert.equal(
    classify(change("config.yml", "permissions:\n  read: true", "permissions:\n  read: false"))
      .tier,
    3,
  );
  assert.equal(classify(change("auth/package.json", '{"description":"new"}')).tier, 3);
});

test("authorization guard polarity, CommonJS, arrow and typed export contracts", () => {
  const changes = [
    change("src/guard.js", "if (!authorize(x)) run()", "if (authorize(x)) run()"),
    change(
      "src/handler.ts",
      "export function read(x: number) {}",
      "export function read(x: string) {}",
    ),
    change("src/index.cjs", "module.exports = { save }", "module.exports = { read }"),
    change(
      "src/model.ts",
      "export interface X { id: number }",
      "export interface X { id: string }",
    ),
    change("src/write.js", "export const f = (x,y)=>x+y", "export const f = (x)=>x"),
  ];
  const result = classifyRisk({ tasks: changes.map((file) => task(file.path, file)) });
  assert.equal(result.complete, true);
  for (const item of result.tasks) assert.equal(item.tier, 3, item.id);
});

test("highest risk accumulates across independent, dependent and reverted tasks, order invariant", () => {
  const a = task("A", readme);
  const b = task("B", feature);
  const c = task("C", lock);
  const d = { ...task("D", change(lock.path, null, lock.after)), deps: ["C"] };
  const e = { ...task("E", readme), deps: ["D"] };
  assert.equal(classifyRisk({ tasks: [a] }).tier, 1);
  assert.equal(classifyRisk({ tasks: [a, b] }).tier, 2);
  const tasks = [a, b, c, d, e];
  const result = classifyRisk({ tasks });
  assert.equal(result.tier, 3);
  assert.deepEqual(
    result.tasks.map((t) => t.tier),
    [1, 2, 3, 3, 3],
  );
  assert.deepEqual(classifyRisk({ tasks: tasks.toReversed() }), result);
  assert.equal(classifyRisk({ tasks: [a] }).tier, 1);
});

test("consumer risk crosses task boundaries, unchanged supplied edges and module cycles", () => {
  const tasks = [
    task("A", change("src/auth.js", "export * from './middle.js'")),
    task("B", change("src/middle.js", "const m = require('./util')")),
    task("C", change("src/util.ts", "import './middle.js'")),
    task("D", change("locales/en.json", "{}")),
    task("E", readme),
  ];
  const dependencies = [{ from: "src/util.ts", to: "locales/en.json" }];
  const result = classifyRisk({ tasks, dependencies });
  assert.equal(result.complete, true);
  assert.deepEqual(
    result.tasks.map((t) => t.tier),
    [3, 3, 3, 3, 1],
  );
  assert.ok(result.tasks[3].reasons.some((r) => r.signal === "dependency"));
});

test("type-only imports from a sensitive consumer still reach the changed dependency", () => {
  const result = classifyRisk({
    tasks: [
      task("A", change("src/billing.ts", "import type { X } from './model'")),
      task("B", change("src/model.ts", "export interface X { amount: number }")),
    ],
  });
  assert.equal(result.complete, true);
  assert.ok(result.tasks[1].reasons.some((r) => r.signal === "dependency" && r.tier === 3));
});

test("resolved overrides only raise risk, are literal, order independent and isolated", () => {
  const tasks = [
    task("a", readme),
    task("b", change("docs/apiary.md", "text")),
    task("c", change("docs2/guide.md", "text")),
    task("d", lock),
  ];
  const paths = [
    { path: "docs", tier: 3 },
    { path: "docs/apiary.md", tier: 2 },
    { path: lock.path, tier: 1 },
  ];
  const result = classifyRisk({ tasks, overrides: { paths } });
  assert.deepEqual(
    result.tasks.map((t) => t.tier),
    [1, 3, 1, 3],
  );
  assert.deepEqual(result, classifyRisk({ tasks, overrides: { paths: paths.toReversed() } }));
  assert.equal(classifyRisk({ tasks: tasks.slice(0, 3), overrides: { minimumTier: 2 } }).tier, 2);
  assert.equal(classifyRisk({ tasks: tasks.slice(0, 3) }).tier, 1);
  for (const overrides of [
    { minimumTier: 0 },
    { paths: [{ path: "../docs", tier: 1 }] },
    { nope: 2 },
  ])
    assert.throws(() => classifyRisk({ tasks, overrides }), /overrides/);
});

test("no low-risk verdict from partial, malformed, binary, unparseable or cyclic evidence", () => {
  const a = task("a", readme);
  for (const partial of [{ complete: false }, { dependencies: [{ from: "missing" }] }]) {
    const result = classifyRisk({ tasks: [a], ...partial });
    assert.equal(result.complete, false);
    assert.equal(result.tasks[0].tier, 3);
  }
  for (const tasks of [
    undefined,
    [],
    [a, a],
    [{ ...a, complete: false }],
    [{ id: "a" }],
    [task("a", change("README.md", "unchanged", "unchanged"))],
    [task("a", { path: "README.md", after: "missing before" })],
    [task("a", change("../docs.md", "text"))],
    [task("a", change("a.md", "\0"))],
    [task("a", change("tools.js", "function ("))],
    [task("a", change("test.js", "import(name)"))],
    [task("a", change("package.json", "{"))],
    [{ ...a, deps: ["missing"] }],
    [
      { ...a, deps: ["b"] },
      { ...a, id: "b", deps: ["a"] },
    ],
  ]) {
    const result = classifyRisk({ tasks });
    assert.equal(result.complete, false);
    assert.equal(result.tier, 3);
    assert.ok(result.reasons.some((r) => r.signal === "incomplete"));
  }
});
