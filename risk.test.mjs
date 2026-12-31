import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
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

test("migration policy is high independently of missing SQL analysis", () => {
  const migration = change("db/migrations/001.sql", "ALTER TABLE items ADD active BOOL");
  const result = classify(migration);
  assert.equal(result.tier, 3);
  assert.equal(result.complete, false);
  assert.ok(result.tasks[0].reasons.some((r) => r.signal === "path" && r.tier === 3));
  assert.ok(result.tasks[0].reasons.some((r) => r.reason === "unsupported-syntax"));
});

function checkPairs(signal, pairs, controls) {
  const tasks = [...pairs, ...controls].map(([path, before, after]) =>
    task(path, change(path, after, before)),
  );
  const result = classifyRisk({ tasks });
  assert.equal(result.complete, true);
  assert.deepEqual(
    result.tasks
      .filter((r) => r.reasons.some((v) => v.signal === signal && v.tier === 3))
      .map((r) => r.id),
    pairs.map(([path]) => path).sort(),
  );
  assert.deepEqual(
    result.tasks.filter((r) => r.tier === 2).map((r) => r.id),
    controls.map(([path]) => path).sort(),
  );
}

test("sensitive statements retain order, control flow and definition bodies", () => {
  const wrap = (s) => "async function save(u){" + s + "}";
  const guard = "await requireRole(u);";
  const action = "remove();";
  const body = wrap(guard + action);
  checkPairs(
    "sensitive-operation",
    [
      ["early.js", body, wrap("if(debug)return;" + guard + action)],
      ["nested.js", body, wrap("if(debug){" + guard + "}" + action)],
      ["ignore.js", "if(!authorize(u))returnEarly();", "authorize(u);"],
      ["admin.js", "if(isAdmin)run()", "if(isAdmin)log()"],
      ["prop.js", "const cfg={requireAuth:true}", "const cfg={requireAuth:false}"],
      ["method.js", "class C{verifyToken(){return ok}}", "class C{verifyToken(){return true}}"],
      ["arrow.js", "const checkPermission=u=>u.admin", "const checkPermission=u=>true"],
      ["object.js", "const c={requireRole(){return ok}}", "const c={requireRole(){return true}}"],
      [
        "definition.js",
        "function authenticate(){return ok}",
        "function authenticate(){return true}",
      ],
    ],
    [
      ["body.js", wrap(guard + "run(1)"), wrap(guard + "run(2)")],
      ["separate.js", body + "function f(){}", body + "function f(){run()}"],
    ],
  );
});

test("public contracts resolve aliases, CJS properties, class fields and erased types", () => {
  const typed = (path, code) => [path, code, code.replace("string", "number")];
  checkPairs(
    "export-contract",
    [
      typed("alias.ts", "export {f as g}; function f(a:string){}"),
      typed("default.ts", "function f():string{return v} export default f"),
      typed("arrow.ts", "export const f=(v):string=>v"),
      typed("prop.ts", "export class C { field:string = value }"),
      typed("getter.ts", "export class C { get name():string{return v} }"),
      typed("transform.ts", "enum E {A} export class C { get(x:string){} }"),
      ["member.cjs", "function f(x){} exports.read=f", "function f(x,y){} exports.read=f"],
      ["object.cjs", "function f(x){} module.exports={f}", "function f(x,y){} module.exports={f}"],
    ],
    [
      [
        "private.ts",
        "function f(s:string){} export const x=1",
        "function f(s:number){} export const x=1",
      ],
      [
        "method.ts",
        "export class C { get():string{return a} }",
        "export class C { get():string{return b} }",
      ],
      ["value.ts", "export const x:number=1", "export const x:number=2"],
    ],
  );
});

test("ordinary-path consumers propagate operations and project floors", () => {
  const tasks = [
    task("guard", change("src/save.js", "import './a'; authorize(user)")),
    task("floor", change("src/load.js", "import './b'")),
    task("a", change("src/a.js", "run()")),
    task("b", change("src/b.js", "run()")),
    task("c", change("src/c.js", "run()")),
  ];
  const overrides = { paths: [{ path: "src/load.js", tier: 3 }] };
  const result = classifyRisk({ tasks, overrides });
  assert.deepEqual(
    result.tasks.map((r) => r.tier),
    [3, 3, 2, 3, 3],
  );
  for (const item of result.tasks.slice(0, 2))
    assert.ok(item.reasons.some((r) => r.signal === "dependency" && r.tier === 3));
});

test("parser entry works without import.meta.main", () => {
  const url = new URL("./teamlead-v2/risk.mjs", import.meta.url);
  // Simulate older Node 22 without writing a copy or installing a loader.
  const source = readFileSync(url, "utf8")
    .replaceAll("import.meta.main", "undefined")
    .replaceAll("import.meta.url", JSON.stringify(url.href));
  const output = execFileSync(
    process.execPath,
    ["--expose-internals", "--input-type=module", "-e", source, fileURLToPath(url), "--parse-risk"],
    { input: JSON.stringify([["import './f.js'; authorize(user)", false]]), encoding: "utf8" },
  );
  const [result] = JSON.parse(output);
  assert.deepEqual(result.imports, ["./f.js"]);
  assert.ok(result.operations.length);
});

test("auth verbs and inflections have a path floor even without recognizable guards", () => {
  for (const name of [
    "authenticate",
    "authorize",
    "authenticating",
    "authenticated",
    "authorizer",
    "authService",
  ]) {
    const result = classify(change("src/" + name + ".js", "next()", "check(); next()"));
    assert.equal(result.complete, true);
    assert.ok(
      result.tasks[0].reasons.some((r) => r.signal === "path" && r.tier === 3),
      name,
    );
  }
});

test("unsupported scripts and components fail closed individually, even under a path floor", () => {
  for (const path of [
    "scripts/dev/deploy",
    "scripts/dev/deploy.sh",
    "scripts/dev/deploy.ps1",
    "src/save.vue",
    "src/save.svelte",
    "db/schema.sql",
    "Dockerfile",
    "Makefile",
  ]) {
    const file = change(path, "deploy", "check && deploy");
    for (const overrides of [{}, { minimumTier: 3 }]) {
      const result = classifyRisk({ tasks: [task("a", file)], overrides });
      assert.deepEqual([result.tier, result.complete], [3, false], path);
      assert.ok(
        result.tasks[0].reasons.some((r) => r.reason === "unsupported-syntax"),
        path,
      );
    }
  }
});

test("stored decisions retain enforcement, aliases, destructuring and reassignment in scope", () => {
  const pair = (path, setup, before, after) => {
    const wrap = (body) => `async function remove(u){${setup}${body} await db.remove()}`;
    return [path, wrap(before), wrap(after)];
  };
  const check = "const ok=await checkPermission(u);";
  const branch = "if(!ok) throw Error();";
  checkPairs(
    "sensitive-operation",
    [
      pair("drop.js", check, branch, ""),
      pair("invert.js", check, branch, "if(ok) throw Error();"),
      pair("log.js", check, branch, "if(!ok) log(u);"),
      pair("session.js", "const session=await auth();", "if(!session)return;", "if(false)return;"),
      pair("user.js", "const user=await authenticate(u);", "if(!user)return;", ""),
      pair("object.js", "const {allowed: ok}=await authorize(u);", branch, ""),
      pair("array.js", "let ok; [ok]=await authorize(u);", branch, ""),
      pair("assigned.js", "let ok; ok=await authorize(u);", branch, ""),
      pair("overwrite.js", "let ok=await authorize(u);", branch, "ok=true;" + branch),
      pair("alias.js", check + "const valid=ok;", "if(!valid)return;", ""),
      pair("return.js", check, "return ok;", "return true;"),
      pair("logical.js", check, "ok && run();", "run();"),
    ],
    [
      pair("plain.js", "const ok=await lookup(u);", branch, ""),
      pair("shadow.js", check, "{let ok=true; if(ok)run()}", "{let ok=true; if(ok)skip()}"),
      pair("local.js", check, "function f(ok){return ok}", "function f(ok){return false}"),
      pair("after.js", check + branch, "run(1);", "run(2);"),
    ],
  );
});

test("a call crossing a fixed-position guard changes risk even when its arguments change", () => {
  const guard = "await requireRole(u);";
  const wrap = (s) => "async function remove(u,db){" + s + "}";
  const cross = (path, action) => [
    path,
    wrap("const id=u.id;" + guard + action),
    wrap(action.replace("id", "u.id") + guard),
  ];
  checkPairs(
    "sensitive-operation",
    [
      cross("simple.js", "remove();"),
      cross("bound.js", "const result=await db.remove(id);"),
      cross("assigned.js", "result=await db.remove(id);"),
      cross("new.js", "const result=new Job(id);"),
      cross("return.js", "return await db.remove(id);"),
      cross("construct.js", "return new Job(id);"),
    ],
    [
      [
        "args.js",
        wrap(guard + "const r=await db.remove(1)"),
        wrap(guard + "const r=await db.remove(2)"),
      ],
      ["same.js", wrap(guard + "a();b()"), wrap(guard + "b();a()")],
    ],
  );
});

test("sensitive values and callback wrappers retain middleware and batch enforcement", () => {
  const batch = "Promise.all(items.map(i=>requireRole(user,i.role)))";
  const block = "Promise.all(items.map(function(i){requireRole(user,i.role); log(1)}))";
  const middleware = "import {requireAuth} from './mw.js';";
  checkPairs(
    "sensitive-operation",
    [
      [
        "custom.js",
        middleware + "usersRouter.post('/',requireAuth,f)",
        middleware + "usersRouter.post('/',f)",
      ],
      ["handler.js", "fastify.post('/',{preHandler:requireAuth},f)", "fastify.post('/',{},f)"],
      ["array.js", "export const chain=[requireAuth,log]", "export const chain=[log]"],
      ["value.js", "const gate=requireAuth", "const gate=noop"],
      ["returned.js", "function f(){return requireAuth}", "function f(){return noop}"],
      ["batch.js", "await " + batch, batch],
      ["catch.js", "await " + block, "try{await " + block + "}catch{}"],
      ["condition.js", "if(active)await " + batch, "if(false)await " + batch],
    ],
    [
      ["ordinary.js", "await " + batch + "; log(1)", "await " + batch + "; log(2)"],
      ["inside.js", "await " + block, "await " + block.replace("log(1)", "log(2)")],
      ["unused.js", middleware + "run()", "run()"],
      [
        "bare.js",
        "export {requireAuth} from './mw.js';run(1)",
        "export {requireAuth} from './mw.js';run(2)",
      ],
    ],
  );
});

test("erased public TypeScript contracts exclude private declarations and implementation bodies", () => {
  const cases = [
    "export function parse(s:string):void; export function parse(s:any){}",
    "export default interface P {a:string}",
    "export abstract class C {abstract get(a:string):void}",
    "export abstract class C {x=1; abstract get(a:string):void}",
    "export abstract class C {run(){} abstract get(a:string):void}",
    "export class C {run(){} get(a:string):void; get(a:any){}}",
    "type P={a:string}; export {type P}",
    "export {type P as Options}; interface P {a:string}",
    "interface P {a:string}; const x=1; export {x, type P}",
    "export type {P}; type P={a:string}",
    "export interface P {a:string}",
  ];
  const controls = [
    "interface P {a:string}; export const x=1",
    "type Private={a:string}; export interface Public {a:boolean}",
    "export interface P {a:boolean}; export function f(){let x:string}",
    "export default interface P {a:boolean}; export const f=()=>{let x:string}",
    "export abstract class C {run(){let x:string} abstract get(a:boolean):void}",
    "export class C {constructor(public n:number){} run(){let x:string}}",
    "export function f(){type Local={a:string}; return 1}",
    "function f(x:string){} export const x=1",
  ];
  const pairs = (label, list) =>
    list.flatMap((code, i) =>
      ["", "enum E {A} "].map((prefix, j) => [
        label + i + "-" + j + ".ts",
        prefix + code,
        prefix + code.replace("string", "number"),
      ]),
    );
  checkPairs("export-contract", pairs("public", cases), pairs("private", controls));
});

test("caller component edges propagate incomplete evidence through cycles once per target", () => {
  const dependencies = [
    { from: "Page.tsx", to: "index.ts" },
    { from: "index.ts", to: "helper.js" },
    { from: "helper.js", to: "index.ts" },
    { from: "helper.js", to: "util.js" },
    { from: "auth/login.vue", to: "other.js" },
  ];
  const tasks = ["util.js", "other.js", "unrelated.js"].map((path) =>
    task(path, change(path, "run(2)", "run(1)")),
  );
  const result = classifyRisk({ tasks, dependencies });
  assert.deepEqual(
    result.tasks.map((t) => [t.id, t.tier, t.complete]),
    [
      ["other.js", 3, true],
      ["unrelated.js", 2, true],
      ["util.js", 3, false],
    ],
  );
  assert.deepEqual(
    result.tasks[2].reasons.filter((r) => r.reason === "unparsed-consumer"),
    [{ tier: 3, signal: "incomplete", reason: "unparsed-consumer", path: "Page.tsx" }],
  );
  assert.deepEqual(classifyRisk({ tasks, dependencies: dependencies.toReversed() }), result);
});

test("member guards respect the exact path and its declaring scope", () => {
  const pair = (file, target, read, init = "authenticate(req)", replacement = "") => {
    const wrap = (s) => `async function f(req,u,res){${target}=await ${init};${s}remove()}`;
    return [file, wrap(`if(!${read})return;`), wrap(replacement)];
  };
  checkPairs(
    "sensitive-operation",
    [
      pair("member.js", "req.user", "req.user", "authenticate(req)", "if(req.user)return;"),
      pair("nested.js", "res.locals.user", "res.locals.user"),
      pair("receiver.js", "this.session", "this.session"),
      pair("flag.js", "u.ok", "u.ok", "authorize(u)"),
      pair("optional.js", "req.user", "req?.user"),
    ],
    [
      pair("plain.js", "req.user", "req.user", "lookup(req)"),
      pair("sibling.js", "req.user", "req.data"),
      pair("owner.js", "req.user", "u.user"),
      ...["function g(req){if(!req.user)return;}", "{let req={};if(!req.user)return;}"].map(
        (s, i) => {
          const before = `async function f(req){req.user=await authenticate(req);${s}}`;
          return [`shadow${i}.js`, before, before.replace("if(!req.user)return;", "")];
        },
      ),
    ],
  );
});

test("only callback results propagate to the stored decision", () => {
  const pair = (file, setup, check = "!ok") => {
    const before = `async function f(u){${setup};if(${check})return;remove()}`;
    return [file, before, before.replace(`if(${check})return;`, "")];
  };
  const batch = "const ok=await Promise.all(u.items.map(i=>authorize(u,i)))";
  const block = "const ok=u.items.every(i=>{log(1);return hasRole(u,i)})";
  checkPairs(
    "sensitive-operation",
    [
      pair("batch.js", batch, "ok.includes(false)"),
      pair("every.js", "const ok=u.items.every(i=>hasRole(u,i))"),
      pair("block.js", block),
      pair("alias.js", "const ok=u.items.every(i=>{const yes=hasRole(u,i);return yes})"),
      pair("property.js", "u.ok=u.items.every(i=>hasRole(u,i))", "!u.ok"),
    ],
    [
      pair("plain.js", "const ok=u.items.every(i=>lookup(i))"),
      pair("side.js", "const ok=u.items.every(i=>{authorize(u,i);return i.ready})"),
      pair(
        "nested.js",
        "const ok=u.items.every(i=>{function g(){return hasRole(u,i)}return i.ready})",
      ),
      pair("different.js", batch, "!u.ready"),
      ["inside.js", block, block.replace("log(1)", "log(2)")],
    ],
  );
});

test("module assignments protect earlier and later reads without leaking across scopes", () => {
  const pair = (file, init, earlier = false, params = "") => {
    const read = `function remove(${params}){if(!session)return;run()}`;
    const write = `async function login(){${init}}`;
    const before = "let session;" + (earlier ? write + read : read + write);
    return [file, before, before.replace("if(!session)return;", "")];
  };
  checkPairs(
    "sensitive-operation",
    [pair("later.js", "session=await auth()"), pair("earlier.js", "session=await auth()", true)],
    [
      pair("lookup.js", "session=await lookup()"),
      pair("param.js", "session=await auth()", false, "session"),
      pair("local.js", "const session=await auth()"),
    ],
  );
});

test("repeated calls crossing a guard are counted by position", () => {
  const before = "const id=u.id;db.query('sel');requireRole(u);db.query('del',id)";
  const after = "db.query('sel');db.query('del',u.id);requireRole(u)";
  checkPairs(
    "sensitive-operation",
    [
      ["repeat.js", before, after],
      ["reverse.js", after, before],
    ],
    [
      ["args.js", before, before.replace("id)", "u.id)")],
      ["extra.js", before, before + ";db.query('other')"],
    ],
  );
});

test("reachable type declarations include cycles, export lists and runtime headers", () => {
  const cases = [
    "interface Base {a:string}\nexport interface P extends Base {}",
    "type Base={a:string};export type P=Base & {b:boolean}",
    "type V={a:string};interface Link{v:V;next?:Link} export interface P {item:Link}",
    "export {type P as Options};type P=V|null;interface V{a:string}",
    "type V={a:string};export function parse(v:V){return v}",
    "type V={a:string};export const parse=(v:V)=>v",
    "type V={a:string};function parse(v:V){} export {parse}",
    "type V={a:string};export class C {run(v:V){}}",
    "class C {run(v:string){}} export interface P {c:C}",
    "declare const config:{a:string}; export type P=typeof config",
    "function f(v:string){} export type P=typeof f",
    "export type P=import('./x').Q<string>",
    "export namespace N {export function f(v:string){return 1}}",
  ];
  const controls = [
    "type V={a:string};export function f(){let x:V}",
    "type V={a:string};export const f=()=>{let x:V}",
    "type V={a:string};export interface P{b:boolean}",
    "type V={a:string};export interface P{V:boolean}",
    "export namespace N {export function f(){let x:string}}",
    "export type P=import('./x').Q\ntype Local={a:string}",
  ];
  const pairs = (name, list) =>
    list.flatMap((code, i) =>
      ["", "enum Other{A} "].map((prefix, j) => [
        `${name}${i}-${j}.ts`,
        prefix + code,
        prefix + code.replace("string", "number"),
      ]),
    );
  checkPairs(
    "export-contract",
    [
      ...pairs("used", cases),
      ["enum.ts", "export const enum E {A,B}", "export const enum E {B,A}"],
      ["import.ts", "export type T=import('./x').A", "export type T=import('./x').B"],
      ["typeof.ts", "export type T=typeof import('./x')", "export type T=typeof import('./y')"],
    ],
    pairs("unused", controls),
  );
});

test("a TypeScript postfix assertion before division is not a regexp opener", () => {
  checkPairs(
    "export-contract",
    [],
    [
      [
        "width.ts",
        "export function f(a:any){return a.w! / 2}",
        "export function f(a:any){return a.w! / 3}",
      ],
      [
        "regex.ts",
        "function f(a:string){return ! /x/.test(a)}",
        "function f(a:string){return ! /y/.test(a)}",
      ],
    ],
  );
});
