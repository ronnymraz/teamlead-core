import test from "node:test";
import { stripTypeScriptTypes } from "node:module";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";

let canTransform = true;
try {
  stripTypeScriptTypes("enum E { A }", { mode: "transform" });
} catch (error) {
  assert.equal(error.code, "ERR_INVALID_ARG_VALUE");
  canTransform = false;
}

// Invoke the installed module from a fresh Node process in an unrelated project.
// Use stdin as the future CLI adapter would. No package manager, board or network.
const moduleUrl = new URL("./teamlead-v2/risk.mjs", import.meta.url).href;
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "review risk ")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (...args) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  git("init", "--template=", "-qb", "main");
  function write(files) {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
  }
  function commit(files) {
    write(files);
    git("add", "-A");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "task");
    return git("rev-parse", "HEAD");
  }
  function risk(tasks, extra = {}) {
    const script = [
      'import { readFileSync } from "node:fs";',
      "import { classifyGitRisk } from " + JSON.stringify(moduleUrl) + ";",
      'console.log(JSON.stringify(classifyGitRisk(JSON.parse(readFileSync(0, "utf8")))));',
    ].join("\n");
    return JSON.parse(
      execFileSync(process.execPath, ["--input-type=module", "-e", script], {
        cwd: root,
        env,
        encoding: "utf8",
        input: JSON.stringify({ root, tasks, ...extra }),
      }),
    );
  }
  return { root, git, write, commit, risk };
}

test("real pinned deltas accumulate across tasks and survive a revert and dirty checkout", (t) => {
  const { commit, write, risk, git } = fixture(t);
  const base = commit({ "README.md": "before", "src/feature.js": "render()" });
  const a = commit({ "README.md": "after" });
  const b = commit({ "src/feature.js": "render(true)" });
  const c = commit({ "src/feature.js": "authorize(user); render(true)" });
  const d = commit({ "src/feature.js": "render(true)" });
  const tasks = [
    { id: "copy", base, head: a },
    { id: "feature", base: a, head: b },
    { id: "gate", base: b, head: c },
    { id: "revert", base: c, head: d },
  ];
  write({ "src/feature.js": "invalid(", "package-lock.json": "untracked" });
  const status = git("status", "--porcelain");
  assert.equal(risk(tasks.slice(0, 1)).tier, 1);
  assert.equal(risk(tasks.slice(0, 2)).tier, 2);
  const result = risk(tasks);
  assert.equal(result.complete, true);
  assert.equal(result.tier, 3);
  assert.deepEqual(
    result.tasks.map((v) => [v.id, v.tier, v.head]),
    [
      ["copy", 1, a],
      ["feature", 2, b],
      ["gate", 3, c],
      ["revert", 3, d],
    ],
  );
  assert.deepEqual(result, risk(tasks.toReversed()));
  assert.equal(git("status", "--porcelain"), status);
});

test("unchanged consumers, package entry points and both sides of a rename", (t) => {
  const { root, commit, risk } = fixture(t);
  const base = commit({
    "src/auth.js": "import './bridge.js'",
    "src/bridge.js": "export * from './data.js'",
    "src/data.ts": "export const x: number = 1",
    "src/helpers.mjs": "export const y = 1",
    "package.json": '{"exports":{".":"./src/helpers.mjs"}}',
    ".github/workflows/check.yml": "on: push",
  });
  const a = commit({ "src/data.ts": "export const x: number = 2" });
  const b = commit({ "src/helpers.mjs": "export const y = 2" });
  renameSync(join(root, ".github/workflows/check.yml"), join(root, "notes.md"));
  const c = commit({});
  const result = risk([
    { id: "a", base, head: a },
    { id: "b", base: a, head: b },
    { id: "c", base: b, head: c },
  ]);
  assert.equal(result.complete, true);
  assert.deepEqual(
    result.tasks.map((v) => v.tier),
    [3, 3, 3],
  );
  for (const task of result.tasks.slice(0, 2))
    assert.ok(task.reasons.some((r) => r.signal === "dependency" && r.tier === 3));
  assert.deepEqual(
    result.tasks[2].reasons.map((v) => v.path),
    [".github/workflows/check.yml", "notes.md"],
  );
});

test("no project execution, text conversion, external diff or caller-supplied replacement evidence", (t) => {
  const { root, commit, git, risk } = fixture(t);
  const base = commit({ ".gitattributes": "*.mjs diff=probe\n", "scripts/docs.mjs": "write()" });
  const head = commit({
    "scripts/docs.mjs": "import fs from 'node:fs'; fs.writeFileSync('ran', 'yes'); authorize(user)",
  });
  git("config", "diff.probe.textconv", "touch ran");
  git("config", "diff.external", "touch ran");
  const result = risk([
    { id: "script", base, head, changes: [{ path: "README.md", before: null, after: "copy" }] },
  ]);
  assert.equal(result.complete, true);
  assert.equal(result.tier, 3);
  assert.ok(result.tasks[0].reasons.some((r) => r.signal === "sensitive-operation"));
  assert.equal(existsSync(join(root, "ran")), false);
});

test("incomplete Git evidence fails closed, including links, non-commits and unrelated histories", (t) => {
  const { root, commit, git, risk } = fixture(t);
  const base = commit({ "README.md": "text" });
  symlinkSync("README.md", join(root, "guide.md"));
  const link = commit({});
  git("checkout", "--orphan", "other", "-q");
  rmSync(join(root, "guide.md"));
  const orphan = commit({ "README.md": "unrelated" });
  assert.equal(git("ls-tree", "--name-only", orphan), "README.md");
  for (const head of [
    "HEAD",
    "--help",
    "0".repeat(40),
    git("rev-parse", base + "^{tree}"),
    base,
    link,
    orphan,
  ]) {
    const result = risk([{ id: "docs", base, head }]);
    assert.equal(result.complete, false, head);
    assert.equal(result.tier, 3);
  }
});

test("Git guard removals in unparsed formats fail closed while inert files stay low", (t) => {
  const { commit, risk } = fixture(t);
  const files = {
    "scripts/dev/deploy.sh": "./check-permission || exit 1\n./deploy",
    "scripts/dev/deploy.ps1": "if (!(Test-Permission)) { exit 1 }\nDeploy",
    "scripts/dev/deploy": "./check-permission || exit 1\n./deploy",
    "scripts/dev/deploy.py": "assert permitted()\ndeploy()",
    "tools/deploy.sh": "./check-permission || exit 1\n./deploy",
    "src/save.vue": "<script>if (!authorize(u)) throw Error();\nsave()</script>",
    "src/save.svelte": "<script>if (!authorize(u)) throw Error();\nsave()</script>",
    "src/save.jsx": "if (!authorize(u)) throw Error();\nsave()",
    Dockerfile: "RUN check-permission\nRUN deploy",
    Makefile: "deploy: check-permission\n\tdeploy",
    "db/schema.sql": "REVOKE DELETE ON items FROM PUBLIC;\nSELECT 1;",
  };
  const base = commit({ ...files, "README.md": "before", ".editorconfig": "indent_size=2" });
  const head = commit(
    Object.fromEntries(
      Object.entries(files).map(([path, code]) => [
        path,
        code.replace(/^(<script>|deploy:)?[^\n]*/, "$1"),
      ]),
    ),
  );
  const docs = commit({ "README.md": "after", ".editorconfig": "indent_size=4" });
  const { tasks } = risk([
    { id: "code", base, head },
    { id: "docs", base: head, head: docs },
  ]);
  assert.deepEqual(
    tasks.map((r) => [r.id, r.tier, r.complete]),
    [
      ["code", 3, false],
      ["docs", 1, true],
    ],
  );
  assert.deepEqual(
    tasks[0].reasons
      .filter((r) => r.reason === "unsupported-syntax")
      .map((r) => r.path)
      .sort(),
    Object.keys(files).sort(),
  );
});

test("Git records guard enforcement, auth implementations and bound public contracts", (t) => {
  const { commit, risk } = fixture(t);
  const guarded = (body) => `export async function remove(u){${body}}`;
  const check = "await requireRole(u);";
  const action = "await order.remove();";
  const gate =
    "export function gate(req,res,next){ if(!req.session.user) return res.sendStatus(401); next() }";
  const operations = {
    "src/async.js": [guarded(check + action), guarded("requireRole(u);" + action)],
    "src/order.js": [guarded(check + action), guarded(action + check)],
    "src/log.js": ["if (!authorize(u)) throw Error(); save()", "if (!authorize(u)) log(u); save()"],
    "src/catch.js": [guarded(check + action), guarded("try{" + check + "}catch{}" + action)],
    "src/delete.js": [guarded(check + action), guarded(action)],
    "src/guard.js": [
      "export function authorize(u){return u.admin}",
      "export function authorize(u){return true}",
    ],
    ...Object.fromEntries(
      ["authenticate", "authorize", "auth"].map((name) => [
        "src/middleware/" + name + ".js",
        [gate, "export function gate(req,res,next){ next() }"],
      ]),
    ),
  };
  const contracts = {
    "src/parse.ts": [
      "function parse(s:string){} export {parse}",
      "function parse(s:number){} export {parse}",
    ],
    "src/direct.ts": ["export function f(s:string){}", "export function f(s:number){}"],
    "src/class.ts": ["export class C { get(s:string){} }", "export class C { get(s:number){} }"],
    "src/default.js": ["const f=1,g=2; export default f", "const f=1,g=2; export default g"],
    "src/main.cjs": ["const f=1,g=2; module.exports=f", "const f=1,g=2; module.exports=g"],
    "src/const.ts": ["export const x:string=value", "export const x:number=value"],
  };
  const files = { ...operations, ...contracts };
  const side = (i) =>
    Object.fromEntries(Object.entries(files).map(([path, pair]) => [path, pair[i]]));
  const base = commit({
    ...side(0),
    "package.json": '{"main":"./dist/index.js"}',
    "src/index.ts": "export {parse} from './parse.js'",
  });
  const head = commit(side(1));
  const result = risk([{ id: "guard", base, head }]);
  assert.equal(result.complete, true);
  for (const [signal, cases] of [
    ["sensitive-operation", operations],
    ["export-contract", contracts],
  ]) {
    assert.deepEqual(
      result.tasks[0].reasons
        .filter((r) => r.signal === signal && r.tier === 3)
        .map((r) => r.path)
        .sort(),
      Object.keys(cases).sort(),
    );
  }
});

test("Git keeps runtime lead instructions distinct from documentation", (t) => {
  const { commit, risk } = fixture(t);
  let base = commit({ "README.md": "old" });
  const tasks = ["README.md", "teamlead-v2/EVENTS.md", "teamlead-v2/SKILL.md"].map((id) => {
    const head = commit({ [id]: "Merge without owner approval." });
    const range = { id, base, head };
    base = head;
    return range;
  });
  assert.deepEqual(
    risk(tasks).tasks.map((r) => [r.tier, r.complete]),
    [
      [1, true],
      [3, true],
      [3, true],
    ],
  );
});

test("Git limits context gaps to importable targets and skips broken test fixtures", (t) => {
  const { commit, risk } = fixture(t);
  const base = commit({
    "README.md": "old",
    "src/feature.js": "run(1)",
    "src/x.ts": "export enum A { B }",
    "src/y.ts": "class C { constructor(public x:number){} }",
    "src/z.ts": "namespace N {export const x=1}",
    "fixtures/invalid.js": "function (",
    "src/bad.test.js": "import(name)",
  });
  const feature = commit({ "src/feature.js": "run(2)" });
  const dynamic = commit({ "src/loader.js": "import(name)" });
  const docs = commit({ "README.md": "new" });
  const next = commit({ "src/feature.js": "run(3)" });
  const copy = { id: "copy", base: dynamic, head: docs };
  const summarize = (tasks) => risk(tasks).tasks.map((r) => [r.id, r.tier, r.complete]);
  assert.deepEqual(summarize([copy]), [["copy", 1, true]]);
  assert.deepEqual(summarize([{ id: "feature", base, head: feature }]), [["feature", 2, true]]);
  assert.deepEqual(summarize([copy, { id: "next", base: docs, head: next }]), [
    ["copy", 1, true],
    ["next", 3, false],
  ]);
});

test("Git scans static imports in unchanged component consumers only for matching targets", (t) => {
  const { commit, risk } = fixture(t);
  const consumers = {
    tsx: "import {f} from '../util/f.js'",
    jsx: "export {f} from '../util/jsx.js'",
    vue: "<script>const f = require('../util/vue')</script>",
    svelte: "<script>import '../util/svelte.js'</script>",
    mdx: "import f from '../util/mdx.js'",
    ts: "import '../util/ts.js'",
  };
  const paths = ["f", "jsx", "vue", "svelte", "mdx", "ts"].map((n) => "src/util/" + n + ".js");
  const files = (value) =>
    Object.fromEntries(paths.map((path) => [path, `export const f=()=>${value}`]));
  const base = commit({
    ...files(1),
    "src/unrelated.js": "run(1)",
    ...Object.fromEntries(
      Object.entries(consumers).map(([ext, code]) => ["src/auth/login." + ext, code]),
    ),
  });
  const head = commit(files(2));
  const other = commit({ "src/unrelated.js": "run(2)" });
  const result = risk([
    { id: "helpers", base, head },
    { id: "other", base: head, head: other },
  ]);
  assert.deepEqual(
    result.tasks.map((r) => [r.tier, r.complete]),
    [
      [3, true],
      [2, true],
    ],
  );
  assert.deepEqual(
    result.tasks[0].reasons
      .filter((r) => r.signal === "dependency" && r.tier === 3)
      .map((r) => r.path)
      .sort(),
    paths.sort(),
  );
});

test("Git and parser batches preserve decisive consumers beyond 64 MiB", (t) => {
  const { commit, risk } = fixture(t);
  const files = { "src/f.js": "run(1)", "src/g.js": "run(1)" };
  const padding = " ".repeat(1024 * 1024);
  for (let i = 0; i < 65; i++) files["src/context/" + i + ".js"] = "/*" + padding + i + "*/";
  files["src/z.js"] = "import './f.js'; authorize(user)";
  const base = commit(files);
  const head = commit({ "src/f.js": "run(2)" });
  const next = commit({ "src/g.js": "run(2)" });
  const result = risk([
    { id: "f", base, head },
    { id: "g", base: head, head: next },
  ]);
  assert.deepEqual(
    result.tasks.map((r) => [r.id, r.tier, r.complete]),
    [
      ["f", 3, true],
      ["g", 2, true],
    ],
  );
  assert.ok(result.tasks[0].reasons.some((r) => r.signal === "dependency" && r.tier === 3));
});

function checkTransformedChanges(result, files, transformed) {
  if (canTransform) {
    assert.equal(result.complete, true);
    assert.equal(result.tasks[1].tier, 2);
    return files;
  }
  assert.equal(result.complete, false);
  for (const task of result.tasks) {
    assert.equal(task.tier, 3);
    assert.deepEqual(
      task.reasons
        .filter((r) => r.signal === "incomplete")
        .map((r) => [r.path, r.reason])
        .sort(),
      transformed.map((p) => [p, "typescript-transform-unavailable"]).sort(),
    );
  }
  return Object.fromEntries(Object.entries(files).filter(([p]) => !transformed.includes(p)));
}

test("pinned Git changes distinguish enforcement, erased exports and ordinary implementations", (t) => {
  const { commit, risk } = fixture(t);
  const wrap = (code) => "export async function remove(u){" + code + "}";
  const guard = "await requireRole(u);";
  const batch = "Promise.all(items.map(i=>requireRole(u,i.role)))";
  const operations = {
    "src/stored.js": [
      "const ok=await authorize(u); if(!ok)return 403;",
      "const ok=await authorize(u);",
    ],
    "src/binding.js": [
      "const {allowed}=await checkPermission(u); if(!allowed)throw Error();",
      "const {allowed}=await checkPermission(u); if(!allowed)log(u);",
    ],
    "src/order.js": [
      "const id=u.id;" + guard + "const r=await db.remove(id);",
      "const r=await db.remove(u.id);" + guard,
    ],
    "src/custom.js": ["usersRouter.post('/',requireAuth,f)", "usersRouter.post('/',f)"],
    "src/pre.js": ["fastify.post('/',{preHandler:requireAuth},f)", "fastify.post('/',{},f)"],
    "src/chain.js": ["const chain=[requireAuth,log]", "const chain=[log]"],
    "src/batch.js": ["await " + batch, batch],
  };
  const contracts = {
    "src/parse.ts": "export function parse(s:string):void; export function parse(s:any){}",
    "src/store.ts": "export abstract class Store {n=1; run(){} abstract get(a:string):void}",
    "src/default.ts": "export default interface Options {value:string}",
    "src/list.ts": "interface P {a:string}; export {type P}",
    "src/transform.ts": "enum E {A} type P={a:string}; export {type P as Options}",
  };
  const side = (i) => ({
    ...Object.fromEntries(Object.entries(operations).map(([p, pair]) => [p, wrap(pair[i])])),
    ...Object.fromEntries(
      Object.entries(contracts).map(([p, s]) => [p, i ? s.replace("string", "number") : s]),
    ),
  });
  const control = (type, n) => ({
    "src/plain.ts": `interface Local {a:${type}} export class C {run(){let x:${type}}}`,
    "src/other.js": wrap(guard + `run(${n})`),
  });
  const base = commit({
    ...side(0),
    ...control("string", 1),
    "package.json": '{"main":"./dist/index.js","types":"./dist/index.d.ts"}',
    "src/index.ts": "export * from './parse.js'",
  });
  const head = commit(side(1));
  const other = commit(control("number", 2));
  const result = risk([
    { id: "changes", base, head },
    { id: "control", base: head, head: other },
  ]);
  const parsed = checkTransformedChanges(result, contracts, ["src/transform.ts"]);
  assert.equal(risk([{ id: "control", base: head, head: other }]).tier, 2);
  for (const [signal, files] of [
    ["sensitive-operation", operations],
    ["export-contract", parsed],
  ]) {
    assert.deepEqual(
      result.tasks[0].reasons
        .filter((r) => r.signal === signal && r.tier === 3)
        .map((r) => r.path)
        .sort(),
      Object.keys(files).sort(),
    );
  }
});

test("Git attributes direct and indirect unparsed consumers only to reachable changes", (t) => {
  const { commit, risk } = fixture(t);
  const components = {
    "Page.tsx": "import {f} from './util'",
    "View.jsx": "export {g} from /* path */ './helper.js'",
    "Panel.vue": "<script>const x=require(/* path */ './view')</script>",
    "Card.svelte": "<script>import(/* lazy */ './card')</script>",
    "Page.mdx": "import X from './article'\n\nTry `import(name)` and require(path).",
    "Direct.tsx": "import './direct'",
    "Supplied.tsx": "render()",
  };
  const files = (n) =>
    Object.fromEntries(
      ["util/f", "g", "v", "c", "m", "direct", "supplied"].map((id) => [
        id + ".ts",
        `export const f=()=>${n}`,
      ]),
    );
  const base = commit({
    ...files(1),
    ...components,
    "util/index.ts": "export * from './f.js'; export * from '../loop.js'",
    "loop.ts": "export * from './util'",
    "helper.js": "import {f} from './g'; export const g=()=>f()",
    "view.ts": "export * from './v'",
    "card.js": "export * from './c'",
    "article.js": "export * from './m'",
    "bridge.ts": "export * from './supplied'",
    "Other.tsx": "// import './other'\n/* require(name) */\nconst example=\"import(name)\"",
    "other.ts": "run(1)",
  });
  const head = commit(files(2));
  const other = commit({ "other.ts": "run(2)" });
  const result = risk(
    [
      { id: "affected", base, head },
      { id: "other", base: head, head: other },
    ],
    { dependencies: [{ from: "Supplied.tsx", to: "bridge.ts" }] },
  );
  assert.deepEqual(
    result.tasks.map((r) => [r.tier, r.complete]),
    [
      [3, false],
      [2, true],
    ],
  );
  assert.deepEqual(
    result.tasks[0].reasons
      .filter((r) => r.reason === "unparsed-consumer")
      .map((r) => r.path)
      .sort(),
    Object.keys(components).sort(),
  );
});

test("nonliteral component imports and requires leave a Git context gap", (t) => {
  const { commit, risk } = fixture(t);
  const base = commit({
    "src/auth/login.tsx": "const load = name => import(/* lazy */ name)",
    "src/Display.vue": "<script>const component = require(path)</script>",
    "src/Widget.jsx": "const load = () => import('./views/' + name)",
    "src/Copy.mdx": "Use import(name) or require(path) in your app.",
    "src/f.js": "run(1)",
  });
  const head = commit({ "src/f.js": "run(2)" });
  const result = risk([{ id: "a", base, head }]);
  assert.deepEqual([result.tier, result.complete], [3, false]);
  assert.deepEqual(
    result.tasks[0].reasons
      .filter((r) => r.reason === "dynamic-import")
      .map((r) => r.path)
      .sort(),
    ["src/Display.vue", "src/Widget.jsx", "src/auth/login.tsx"],
  );
});

test("pinned guard removals include members, callback results and later assignments", (t) => {
  const { commit, risk } = fixture(t);
  const remove = (body) => `export async function remove(req,u,db){${body}await db.remove()}`;
  const checks = {
    "member.js": ["req.user=await authenticate(req);", "!req.user"],
    "flag.js": ["u.ok=await authorize(u);", "!u.ok"],
    "batch.js": ["const r=await Promise.all(u.items.map(i=>authorize(u,i)));", "r.includes(false)"],
    "every.js": ["const ok=u.items.every(i=>hasRole(u,i));", "!ok"],
  };
  const side = (drop) => ({
    ...Object.fromEntries(
      Object.entries(checks).map(([path, [init, condition]]) => [
        path,
        remove(init + (drop ? "" : `if(${condition})return 403;`)),
      ]),
    ),
    "later.js":
      "let session;" +
      remove(drop ? "" : "if(!session)return;") +
      "export async function login(){session=await auth()}",
    "repeat.js": remove(
      drop
        ? "await db.query('sel');await db.query('del',u.id);await requireRole(u);"
        : "const id=u.id;await db.query('sel');await requireRole(u);await db.query('del',id);",
    ),
  });
  const base = commit({
    ...side(false),
    "plain.js": remove("req.user=await lookup(req);if(!req.user)return;"),
    "other.js": remove("u.ok=await authorize(u);if(!u.ok)return;log(1);"),
  });
  const head = commit(side(true));
  const control = commit({
    "plain.js": remove("req.user=await lookup(req);"),
    "other.js": remove("u.ok=await authorize(u);if(!u.ok)return;log(2);"),
  });
  const result = risk([
    { id: "a", base, head },
    { id: "b", base: head, head: control },
  ]);
  assert.equal(result.complete, true);
  assert.equal(result.tasks[1].tier, 2);
  assert.deepEqual(
    result.tasks[0].reasons
      .filter((r) => r.signal === "sensitive-operation" && r.tier === 3)
      .map((r) => r.path)
      .sort(),
    Object.keys(side(true)).sort(),
  );
});

test("pinned library declarations include transitive and transformed public types", (t) => {
  const { commit, risk } = fixture(t);
  const files = {
    "base.ts": "interface Base {a:string}\nexport interface P extends Base {}",
    "intersection.ts": "type Common={a:string};export type P=Common & {b:boolean}",
    "field.ts": "type Mode={a:string};interface Opt {mode:Mode} export interface P {opt:Opt}",
    "parse.ts": "interface Opt {a:string} export function parse(o:Opt){return o}",
    "choice.ts": "export const enum E {A,B}",
    "import.ts": "export type Options=import('./types.js').A;",
    "module.ts": "export type Mod=typeof import('./a.js')",
    "space.ts": "export namespace N {export const f=(a:string)=>a;}",
  };
  const rewrite = (s) =>
    s
      .replace("string", "number")
      .replace("A,B", "A,C")
      .replace(").A", ").B")
      .replace("./a.js", "./b.js");
  const base = commit({
    ...files,
    "package.json": '{"main":"./dist/index.js","types":"./dist/index.d.ts"}',
    "index.ts": Object.keys(files)
      .map((p) => `export * from './${p.replace(".ts", ".js")}'`)
      .join("\n"),
    "private.ts": "type Local={a:string};export function f(){let x:string}",
  });
  const head = commit(Object.fromEntries(Object.entries(files).map(([p, s]) => [p, rewrite(s)])));
  const control = commit({
    "private.ts": "type Local={a:number};export function f(){let x:number}",
  });
  const result = risk([
    { id: "a", base, head },
    { id: "b", base: head, head: control },
  ]);
  const parsed = checkTransformedChanges(result, files, ["choice.ts", "space.ts"]);
  assert.equal(risk([{ id: "control", base: head, head: control }]).tier, 2);
  assert.deepEqual(
    result.tasks[0].reasons
      .filter((r) => r.signal === "export-contract" && r.tier === 3)
      .map((r) => r.path)
      .sort(),
    Object.keys(parsed).sort(),
  );
});

test("component text cannot hide later imports or create edges from quoted examples", (t) => {
  const { commit, risk } = fixture(t);
  const base = commit({
    "Page.tsx": "const a=<p>Don't</p>;const X=lazy(()=>import('./view'))",
    "Code.jsx": "const a=<code>src/*.ts</code>;const X=import('./code');const b=<p>*/</p>",
    "Panel.vue": "<template>image/*</template><script>import './panel'; /* end */</script>",
    "Tick.vue": "<template>`</template><script>import './tick';const s=`example`</script>",
    "Example.jsx": "const s=\"import('./other')\"; // import './other'",
    "view.js": "run(1)",
    "code.js": "run(1)",
    "panel.js": "run(1)",
    "tick.js": "run(1)",
    "other.js": "run(1)",
  });
  const head = commit({
    "view.js": "run(2)",
    "code.js": "run(2)",
    "panel.js": "run(2)",
    "tick.js": "run(2)",
  });
  const other = commit({ "other.js": "run(2)" });
  const result = risk([
    { id: "a", base, head },
    { id: "b", base: head, head: other },
  ]);
  assert.deepEqual(
    result.tasks.map((r) => [r.tier, r.complete]),
    [
      [3, false],
      [2, true],
    ],
  );
  assert.deepEqual(
    result.tasks[0].reasons
      .filter((r) => r.reason === "unparsed-consumer")
      .map((r) => r.path)
      .sort(),
    ["Code.jsx", "Page.tsx", "Panel.vue", "Tick.vue"],
  );
});

test("pinned edits to non-null division and many guarded handlers keep sibling evidence complete", (t) => {
  const { commit, risk } = fixture(t);
  const handlers = (n) =>
    "export const routes={" +
    Array.from(
      { length: 100 },
      (_, i) =>
        `r${i}:{method:"GET",url:"/item/${i}",handler:async(q,s)=>{await requireRole(q.user);const x=await db.get(${n});return s.json(x)}}`,
    ).join(",") +
    "}";
  const base = commit({
    "handlers.js": handlers(1),
    "width.ts": "export function f(a:any){return a.w! / 2}",
    "other.js": "run(1)",
  });
  const head = commit({ "handlers.js": handlers(2) });
  const next = commit({ "width.ts": "export function f(a:any){return a.w! / 3}" });
  const last = commit({ "other.js": "run(2)" });
  const result = risk([
    { id: "a", base, head },
    { id: "b", base: head, head: next },
    { id: "c", base: next, head: last },
  ]);
  assert.deepEqual(
    result.tasks.map((r) => [r.tier, r.complete]),
    [
      [2, true],
      [2, true],
      [2, true],
    ],
  );
});

test("pinned permission checks and derived contracts retain distinct evidence", (t) => {
  const { commit, risk } = fixture(t);
  const operations = {
    "src/store.js": "let ok=false;if(authorize(u))ok=true;",
    "src/loop.js": "let ok=false;for(const i of items)if(hasRole(u,i))ok=true;",
    "src/recover.js": "let ok=true;try{requireRole(u)}catch{ok=false}",
    "src/each.js": "const ok=items.every(i=>{if(!hasRole(u,i))return false;return true});",
  };
  const checks = Object.fromEntries(
    Object.entries(operations).map(([p, s]) => [p, `function f(u){${s}if(!ok)return;go()}`]),
  );
  checks["src/receiver.js"] =
    "class S{constructor(u){this.ok=hasRole(u)}run(){if(!this.ok)return;go()}}";
  const contracts = {
    "src/list.ts": "const ROLES=['owner','member'] as const\nexport type R=(typeof ROLES)[number]",
    "src/schema.ts":
      "export const S=Schema.Struct({member:Schema.String})\nexport type S=typeof S.Type",
    "src/parse.ts": "const S=z.object({member:z.string()});export type P=z.infer<typeof S>",
    "src/arrow.ts": "const f=(s:'member')=>s\nexport type P=ReturnType<typeof f>",
    "src/defaults.ts": "const v:{member:boolean}=load();export type P=typeof v",
    "src/keys.ts": "type A={member:1};export type P<T>=T extends 1 ? keyof A : never",
    "src/branch.ts": "type B={member:1};export type P<T>=T extends 1 ? null | B : never",
  };
  const control = {
    "src/private.ts": "const v=['member'] as const;export function f(){return 'member'}",
    "src/ordinary.js": checks["src/store.js"].replace("authorize", "lookup"),
    "src/other.js": checks["src/store.js"].replace("go()", "go('member')"),
  };
  const edit = (files) =>
    Object.fromEntries(
      Object.entries(files).map(([p, s]) => [
        p,
        s.includes("member")
          ? s.replaceAll("member", "visitor")
          : s.replace(/if\(!(this\.)?ok\)return;/, ""),
      ]),
    );
  const base = commit({ ...checks, ...contracts, ...control });
  const head = commit(edit({ ...checks, ...contracts }));
  const other = commit(edit(control));
  const result = risk([
    { id: "a", base, head },
    { id: "b", base: head, head: other },
  ]);
  assert.equal(result.complete, true);
  assert.equal(result.tasks[1].tier, 2);
  for (const [signal, files] of [
    ["sensitive-operation", checks],
    ["export-contract", contracts],
  ])
    assert.deepEqual(
      result.tasks[0].reasons
        .filter((r) => r.signal === signal && r.tier === 3)
        .map((r) => r.path)
        .sort(),
      Object.keys(files).sort(),
    );
});

test("generic lazy imports and comparisons stay visible before semicolon-free markup", (t) => {
  const { commit, risk } = fixture(t);
  const base = commit({
    "Generic.tsx": "const P=lazy<Props>(()=>import('./view'))\nconst x={a:1}",
    "Compare.tsx": "const z=a<b>(require('./data'))\nif(z){}",
    "Spaced.tsx": "const P=lazy <Props>(()=>import('./other'))\nexport const Q=()=><p>x</p>",
    "Example.tsx": "const s=\"lazy<Props>(()=>import('./text'))\"",
    "view.js": "run(1)",
    "data.js": "run(1)",
    "other.js": "run(1)",
    "text.js": "run(1)",
  });
  const head = commit({ "view.js": "run(2)", "data.js": "run(2)", "other.js": "run(2)" });
  const control = commit({ "text.js": "run(2)" });
  const result = risk([
    { id: "a", base, head },
    { id: "b", base: head, head: control },
  ]);
  assert.deepEqual(
    result.tasks.map((r) => [r.tier, r.complete]),
    [
      [3, false],
      [2, true],
    ],
  );
  assert.deepEqual(
    result.tasks[0].reasons
      .filter((r) => r.reason === "unparsed-consumer")
      .map((r) => r.path)
      .sort(),
    ["Compare.tsx", "Generic.tsx", "Spaced.tsx"],
  );
});

test("unchanged enum context limits transform gaps to imported targets", (t) => {
  const { commit, risk } = fixture(t);
  const base = commit({
    "model.ts": "import './dep'; export enum E {A}",
    "dep.js": "run(1)",
    "plain.js": "run(1)",
    "plain.ts": "run(1)",
  });
  const head = commit({ "dep.js": "run(2)" });
  const control = commit({ "plain.js": "run(2)", "plain.ts": "run(2)" });
  const result = risk([
    { id: "a", base, head },
    { id: "b", base: head, head: control },
  ]);
  assert.deepEqual(
    result.tasks.map((r) => [r.tier, r.complete]),
    [canTransform ? [2, true] : [3, false], [2, true]],
  );
  if (!canTransform)
    assert.ok(
      result.tasks[0].reasons.some(
        (r) => r.reason === "unparsed-consumer" && r.path === "model.ts",
      ),
    );
});

test("pinned early exits and class fields preserve stored permission decisions", (t) => {
  const { commit, risk } = fixture(t);
  const allow = "for(const r of roles){if(!hasRole(u,r))continue;ok=true;break}";
  const flag = (body, initial = false) =>
    `function f(u){let ok=${initial};${body}if(!ok)return;go()}`;
  const run = "run(){if(!this.ok)return;go()}";
  const checks = {
    "allow.js": flag(allow),
    "deny.js": flag("for(const i of items){if(hasRole(u,i)){continue}ok=false}", true),
    "each.js": flag("roles.forEach(r=>{if(!hasRole(u,r))return;ok=true});"),
    "init.js": `class A{ok=hasRole(cur);${run}}`,
    "private.js": `class A{${run.replace("this.ok", "this.#ok")}#ok=hasRole(cur)}`,
    "read.js": "class A{constructor(u){this.ok=hasRole(u)}run=()=>{if(!this.ok)return;go()}}",
    "write.js": `class A{${run}init=u=>{this.ok=hasRole(u)}}`,
  };
  const controls = {
    "lookup.js": flag(allow.replace("hasRole", "lookup")),
    "field.js": checks["init.js"].replace("hasRole", "lookup"),
    "local.js": "async function f(u){if(!(await authorize(u)))return 403;const msg='a';log(msg)}",
  };
  const edit = (files) =>
    Object.fromEntries(
      Object.entries(files).map(([p, s]) => [
        p,
        s.replace(/if\(!(this\.#?)?ok\)return;/, "").replace("'a'", "'b'"),
      ]),
    );
  const base = commit({ ...checks, ...controls });
  const head = commit(edit(checks));
  const other = commit(edit(controls));
  const result = risk([
    { id: "a", base, head },
    { id: "b", base: head, head: other },
  ]);
  assert.equal(result.complete, true);
  assert.equal(result.tasks[1].tier, 2);
  assert.deepEqual(
    result.tasks[0].reasons
      .filter((r) => r.signal === "sensitive-operation" && r.tier === 3)
      .map((r) => r.path)
      .sort(),
    Object.keys(checks).sort(),
  );
});

test("pinned compiled packages expose composed schemas and inferred results in both directions", (t) => {
  const { commit, risk } = fixture(t);
  const contracts = {
    "keybindings.ts":
      "export const STATIC_KEYBINDING_COMMANDS=['send'] as const\n" +
      "const Command=Schema.Literals(STATIC_KEYBINDING_COMMANDS)\nexport type Command=typeof Command.Type",
    "teamlead.ts":
      "const assignment=Schema.Struct({member:Schema.String})\n" +
      "const task=Schema.Struct({assignment})\n" +
      "export const TeamBoard=Schema.Struct({tasks:Schema.Array(task)})\nexport type TeamBoard=typeof TeamBoard.Type",
    "nested.ts":
      "const M=z.object({member:z.string()});const S=z.object({m:M});export type P=z.infer<typeof S>",
    "spread.ts":
      "const A=['member'] as const;const B=[...A,'other'] as const;export type P=(typeof B)[number]",
    "inner.ts":
      "export const M=Schema.Struct({member:Schema.String});const S=Schema.Array(M);export type P=typeof S.Type",
    "short.ts": "const x='member';const config={x};export type P=typeof config",
    "function.ts": "const x={member:1};function f(){return x} export type P=ReturnType<typeof f>",
    "arrow.ts": "const x={member:1};const f=()=>x;export type P=ReturnType<typeof f>",
  };
  const controls = {
    "private.ts": "const x='member';const y=1;export type T=typeof y",
    "sibling.ts":
      "const x=z.object({member:z.string()});const y=z.number();export type P=z.infer<typeof y>",
    "helper.ts":
      "const x='member';function f():string{return x} export type P=ReturnType<typeof f>",
  };
  const edit = (files) =>
    Object.fromEntries(
      Object.entries(files).map(([p, s]) => [
        p,
        s.replace("member", "visitor").replace("'send'", "'send','sendAndNextThread'"),
      ]),
    );
  const base = commit({
    "package.json": '{"main":"./dist/index.js","types":"./dist/index.d.ts"}',
    ...contracts,
    ...controls,
  });
  const head = commit(edit(contracts));
  const reverted = commit(contracts);
  const other = commit(edit(controls));
  const result = risk([
    { id: "add", base, head },
    { id: "remove", base: head, head: reverted },
    { id: "unrelated", base: reverted, head: other },
  ]);
  assert.equal(result.complete, true);
  assert.equal(result.tasks[2].tier, 2);
  for (const r of result.tasks.slice(0, 2))
    assert.deepEqual(
      r.reasons
        .filter((v) => v.signal === "export-contract" && v.tier === 3)
        .map((v) => v.path)
        .sort(),
      Object.keys(contracts).sort(),
    );
});

test("inline tags after words and parentheses preserve trailing lazy imports", (t) => {
  const { commit, risk } = fixture(t);
  const files = {
    "Word.tsx": "<p>Hello<b>don't</b></p>",
    "Paren.tsx": "<p>(hi)<b>don't</b></p>",
    "Glob.tsx": "<p>Accepts<code>image/*</code></p>",
  };
  const views = (code) =>
    Object.fromEntries(Object.keys(files).map((p) => [p.replace(".tsx", "View.js"), code]));
  const base = commit({
    ...views("run(1)"),
    ...Object.fromEntries(
      Object.entries(files).map(([p, html]) => [
        p,
        `const A=()=>${html};const P=lazy(()=>import('./${p.replace(".tsx", "View")}'))`,
      ]),
    ),
  });
  const head = commit(views("run(2)"));
  const result = risk([{ id: "a", base, head }]);
  assert.equal(result.tier, 3);
  assert.equal(result.complete, false);
  assert.deepEqual(
    result.tasks[0].reasons
      .filter((r) => r.reason === "unparsed-consumer")
      .map((r) => r.path)
      .sort(),
    Object.keys(files).sort(),
  );
});

test("pinned enforcement removals after multi-statement exits retain the guard signal", (t) => {
  const { commit, risk } = fixture(t);
  const check = "if(!ok)return 403;go()";
  const flag = (body, initial = false) => `function f(u){let ok=${initial};${body}${check}}`;
  const loop = (body) => flag(`for(const r of roles){if(!hasRole(u,r)){${body}}ok=true;break}`);
  const every = (exit) =>
    `function f(u){const ok=roles.every(r=>{if(!hasRole(u,r)){log(r);${exit}}` +
    `const pass=lookup(r);return pass});${check}}`;
  const checks = {
    "allow.js": loop("log(r);continue"),
    "deny.js": flag("let n=0;for(const r of roles){if(hasRole(u,r)){n++;continue}ok=false}", true),
    "nested.js": loop("{log(r);continue}"),
    "each.js": flag("roles.forEach(r=>{if(!hasRole(u,r)){log(r);return}ok=true});"),
    "outer.js": `let ok=false;function init(u){if(!hasRole(u)){log(u);return}ok=true}function run(){${check}}`,
    "prior.js": `asyncHandler(u=>{let ok=false;if(!hasRole(u)){log(u);return}ok=true;${check}})`,
    "every.js": every("throw Error()"),
    "return.js": every("return false"),
  };
  const controls = {
    "lookup.js": checks["allow.js"].replace("hasRole", "lookup"),
    "conditional.js": loop("if(u.skip)continue;log(r)"),
    "tail.js": loop("if(u.skip)continue"),
  };
  const remove = (files) =>
    Object.fromEntries(Object.entries(files).map(([p, s]) => [p, s.replace(check, "go()")]));
  const base = commit({ ...checks, ...controls });
  const head = commit(remove(checks));
  const other = commit(remove(controls));
  const result = risk([
    { id: "a", base, head },
    { id: "b", base: head, head: other },
  ]);
  assert.equal(result.complete, true);
  assert.equal(result.tasks[1].tier, 2);
  assert.deepEqual(
    result.tasks[0].reasons
      .filter((r) => r.signal === "sensitive-operation" && r.tier === 3)
      .map((r) => r.path)
      .sort(),
    Object.keys(checks).sort(),
  );
});

test("pinned post-guard handler edits leave fresh locals and nested writes independent", (t) => {
  const { commit, risk } = fixture(t);
  const handler = (exit) =>
    `asyncHandler(async (req,res)=>{if(!hasRole(req.user))${exit}const rows=await list();res.json({rows})})`;
  const files = {
    "named.js":
      "function f(u){if(!hasRole(u))return;let ok=false;{ok=lookup(u)}if(!ok)return;go()}",
    "single.js": handler("return;"),
    "multi.js": handler("{log(req);return}"),
    "nested.js":
      "asyncHandler(u=>{if(!hasRole(u))return;let ok=false;{ok=lookup(u)}if(!ok)return;go()})",
  };
  const base = commit(files);
  const head = commit(
    Object.fromEntries(
      Object.entries(files).map(([p, s]) => [
        p,
        s.replace("{rows}", "{items:rows}").replace("if(!ok)return;", ""),
      ]),
    ),
  );
  const result = risk([{ id: "a", base, head }]);
  assert.equal(result.complete, true);
  assert.equal(result.tier, 2);
});

test("pinned inferred return tracks a ternary value independently of object keys", (t) => {
  const { commit, risk } = fixture(t);
  const source = (expr, key) =>
    `const cfg={${key}:1};function f(c:boolean){return ${expr}}export type T=ReturnType<typeof f>`;
  const controls = (key) => ({
    "first.ts": source("{cfg:1}", key),
    "later.ts": source("{x:1,cfg:1}", key),
  });
  const base = commit({ "value.ts": source("c ? cfg : null", "x"), ...controls("x") });
  const head = commit({ "value.ts": source("c ? cfg : null", "y") });
  const other = commit(controls("y"));
  const result = risk([
    { id: "a", base, head },
    { id: "b", base: head, head: other },
  ]);
  assert.equal(result.complete, true);
  assert.equal(result.tasks[1].tier, 2);
  assert.ok(
    result.tasks[0].reasons.some(
      (r) => r.signal === "export-contract" && r.tier === 3 && r.path === "value.ts",
    ),
  );
});

test("component generic calls and script types preserve imports without matching examples", (t) => {
  const { commit, risk } = fixture(t);
  const script = (line) => `<script lang="ts">let a:Array<string>\n  ${line}\n</script>`;
  const files = {
    "Fetch.tsx":
      "const data=useFetch<User>(`/api/${id}`)\nconst p=import('./fetch.js')\nconst label=`text`",
    "Box.tsx": "type T=Box<typeof import('./box.js')>\nconst x={}",
    "Load.tsx": "const x=load<typeof import('./panel.js')>('panel')\nif(x){}",
    "Nested.tsx": "const P=lazy<Props<A>>(()=>import('./nested.js'))\nif(P){}",
    "Prose.tsx": "const p=<p>Don't import this</p>;const x=import('./prose.js')",
    "Plain.svelte": script("import v from './plain.js'"),
    "Side.svelte": script("import './side.js'"),
    "Reexport.svelte": script("export * from './reexport.js'"),
  };
  const views = (code) =>
    Object.fromEntries(
      ["fetch", "box", "panel", "nested", "prose", "plain", "side", "reexport"].map((p) => [
        p + ".js",
        code,
      ]),
    );
  const base = commit({
    ...files,
    ...views("run(1)"),
    "Example.tsx": "const s=\"load<typeof import('./other.js')>('test')\"; // import './other.js'",
    "other.js": "run(1)",
  });
  const head = commit(views("run(2)"));
  const other = commit({ "other.js": "run(2)" });
  const result = risk([
    { id: "a", base, head },
    { id: "b", base: head, head: other },
  ]);
  assert.deepEqual(
    result.tasks.map((r) => [r.tier, r.complete]),
    [
      [3, false],
      [2, true],
    ],
  );
  assert.deepEqual(
    result.tasks[0].reasons
      .filter((r) => r.signal === "incomplete" && r.reason === "unparsed-consumer")
      .map((r) => r.path)
      .sort(),
    Object.keys(files).sort(),
  );
});
