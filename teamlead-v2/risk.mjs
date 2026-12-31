import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual as same } from "node:util";
import * as nodeModule from "node:module";
import { devNull } from "node:os";
import { delimiter, isAbsolute, posix } from "node:path";
import { fileURLToPath } from "node:url";

const text = (s) => typeof s === "string" && s.trim() !== "";
const record = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const validPath = (s) =>
  text(s) &&
  !/[\\\x00-\x1f\ufffd]/.test(s) &&
  !s.split("/").some((part) => !part || part === "." || part === "..");
const tier = (n) => [1, 2, 3].includes(n);
const level = (n) => ["", "low", "standard", "high"][n];
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const js = /\.[cm]?[jt]s$/i;
const component = /\.(tsx|jsx|vue|svelte|mdx)$/i;
const importable = (path) => js.test(path) || component.test(path) || /\.json$/i.test(path);
const manifest = /(^|\/)package\.json$/i;
const testPath = /(^|\/)(__tests__|tests?|specs?|fixtures)(\/|$)|\.(test|spec)\./i;
const words = (s) => s.replace(/([a-z0-9])([A-Z])/g, "$1-$2");
const auth =
  /(^|[^a-z0-9])auth(n|z|enticat(e[ds]?|ing|ion|ors?)|oriz(e[ds]?|ing|ation|ers?))?(?=$|[^a-z0-9])/i;
const sensitive = (s) =>
  auth.test(s) ||
  /(^|[^a-z0-9])(oauth2?|permissions?|acl|rbac|billing|payments?|stripe|migrations?|orchestrat(or|ion)|public[-_]?api)(?=$|[^a-z0-9])/i.test(
    s,
  );

function inert(path) {
  const name = posix.basename(path);
  return (
    /^(readme|license|authors|contributing|changelog|notice)(\.txt)?$/i.test(name) ||
    /\.(md|markdown|rst|adoc)$/i.test(name) ||
    /(^|\/)(docs?|copy|locales?|i18n)\/.*\.(txt|po|properties)$/i.test(path) ||
    /^(\.editorconfig|\.prettier(ignore|rc))$/i.test(name)
  );
}

function pathTier(path) {
  const name = posix.basename(path);
  if (
    sensitive(words(path)) ||
    /(^|\/)(api|core|routes?|openapi|proto|\.github\/(workflows|actions)|\.circleci|\.buildkite|ci)(\/|\.|$)/i.test(
      path,
    ) ||
    /(^|\/)teamlead-v2\/([^/]+\.mjs|(SKILL|EVENTS)\.md)$/i.test(path) ||
    /(^|\/)(\.gitlab-ci\.ya?ml|jenkinsfile|azure-pipelines\.ya?ml|\.travis\.yml|action\.ya?ml|codeowners|\.npmrc|\.gitattributes|\.gitmodules|\.env(\..*)?)$/i.test(
      path,
    ) ||
    /(\.lock(b)?|[-.]lock\.(json|ya?ml)|npm-shrinkwrap\.json|go\.sum|\.proto|\.d\.ts)$/i.test(name)
  )
    return 3;
  if (
    testPath.test(path) ||
    manifest.test(path) ||
    inert(path) ||
    /(^|\/)(docs?|copy|locales?|i18n)\/.*\.(json|ya?ml)$/i.test(path) ||
    /^(\.prettierrc|\.markdownlint)\.json$/i.test(name) ||
    (js.test(path) &&
      /(^|\/)scripts\/(docs?|format|lint|test|dev|generate-docs)([./_-]|$)/i.test(path))
  )
    return 1;
  return 2;
}

const name = (n) => n?.name ?? n?.value ?? n?.property?.name ?? n?.property?.value;
const sensitiveName = (id) =>
  typeof id === "string" &&
  (sensitive(words(id)) || /^(verifyToken|checkPermission|requireRole|isAdmin|hasRole)$/.test(id));

function sensitiveNode(n, condition) {
  switch (n.type) {
    case "CallExpression":
    case "NewExpression": {
      const method = name(n.callee);
      const owner = name(n.callee.object);
      return (
        sensitiveName(method) ||
        sensitiveName(owner) ||
        /^(eval|execSync|spawnSync)$/.test(method) ||
        (/^(app|router|server|api)$/.test(owner) &&
          /^(get|put|post|patch|delete|all|use|route)$/.test(method))
      );
    }
    case "Identifier":
      return condition && sensitiveName(n.name);
    case "VariableDeclarator":
    case "FunctionDeclaration":
    case "FunctionExpression":
      return sensitiveName(name(n.id));
    case "Property":
    case "PropertyDefinition":
    case "MethodDefinition":
      return (
        sensitiveName(name(n.key)) ||
        /^(privileged|allowAnonymous|requireAuth|security|publicApi)$/.test(name(n.key))
      );
    case "AssignmentExpression":
      return sensitiveName(name(n.left));
    default:
      return false;
  }
}

function shape(n) {
  return JSON.stringify(n, (key, value) =>
    ["start", "end", "raw", "loc"].includes(key)
      ? undefined
      : typeof value === "bigint"
        ? String(value)
        : value,
  );
}

// Resolve exported identifiers after collecting all module bindings, including
// declarations following an export list. Visit each reachable binding once.
function contracts(program, header) {
  const bindings = new Map(),
    referenced = new Set(),
    surface = [];
  for (const node of program.body) {
    const d = node.declaration ?? node;
    if (d.id?.name) bindings.set(d.id.name, d);
    for (const v of d.declarations ?? []) if (v.id.name) bindings.set(v.id.name, v);
  }
  function signature(d) {
    if (!d) return null;
    const result = [d.type, d.name, d.id, d.params, d.async, d.generator];
    if (d.type === "Identifier") referenced.add(d.name);
    if (d.declarations) result.push(d.kind, d.declarations.map(signature));
    if (d.type === "VariableDeclarator") result.push(header(d, d.init), signature(d.init));
    if (d.params) result.push(header(d, d.body));
    if (d.type === "ClassDeclaration" || d.type === "ClassExpression")
      result.push(
        d.superClass,
        header(d, d.body.body[0] ?? d.body),
        d.body.body.map((m) => {
          const v = m.value;
          const method = m.type === "MethodDefinition";
          return [
            m.kind,
            m.key,
            m.static,
            header(m, method ? v.body : v),
            method ? [v.params, v.async, v.generator] : signature(v),
          ];
        }),
      );
    if (d.type === "ObjectExpression")
      result.push(d.properties.map((p) => [p.key, signature(p.value ?? p.argument)]));
    return result;
  }
  function record(n) {
    if (n.type.startsWith("Export")) {
      surface.push(shape([n.type, signature(n.declaration), n.specifiers, n.source]));
      if (!n.source) for (const s of n.specifiers ?? []) referenced.add(s.local.name);
    }
    if (n.type === "AssignmentExpression" && n.left.type === "MemberExpression") {
      const owner = n.left.object;
      if (
        owner.name === "exports" ||
        (owner.name === "module" && name(n.left) === "exports") ||
        (owner.object?.name === "module" && name(owner) === "exports")
      )
        surface.push(shape([n.left, signature(n.right)]));
    }
  }
  function finish() {
    for (const id of referenced)
      if (bindings.has(id)) surface.push(shape([id, signature(bindings.get(id))]));
    return surface;
  }
  return { record, finish };
}

// A transform rewrites offsets. Map declaration boundaries back to original
// lines using only the in-memory map emitted by Node, never a project map.
function originalPosition(source, original) {
  const data = source.slice(source.lastIndexOf("base64,") + 7);
  const map = new nodeModule.SourceMap(JSON.parse(Buffer.from(data, "base64").toString()));
  const lines = [0];
  for (const match of original.matchAll(/\r\n?|\n|\u2028|\u2029/g))
    lines.push(match.index + match[0].length);
  return ({ line, column }) => {
    const entry = map.findEntry(line - 1, column);
    if (entry.generatedLine !== line - 1 || entry.generatedColumn !== column) return null;
    const offset = lines[entry.originalLine] + entry.originalColumn;
    return Number.isInteger(offset) && offset <= original.length ? offset : null;
  };
}

function syntax(parse, original, typescript, context) {
  let source = original,
    transformed = false;
  if (typescript) {
    if (!nodeModule.stripTypeScriptTypes) return { error: "typescript-unavailable" };
    try {
      source = nodeModule.stripTypeScriptTypes(original);
    } catch {
      source = nodeModule.stripTypeScriptTypes(original, {
        mode: "transform",
        sourceMap: !context,
      });
      transformed = true;
    }
  }
  const program = parse(source, {
    ecmaVersion: "latest",
    sourceType: "module",
    allowHashBang: true,
    locations: transformed && !context,
  });
  const imports = new Set();
  // Preserve erased type imports. Context needs edges only, never type text.
  if (typescript && source !== original)
    for (const match of original.matchAll(/\bfrom\s+["']([^"']+)["']/g))
      if (transformed || !source.startsWith(match[0], match.index)) imports.add(match[1]);
  const position = transformed && !context && originalPosition(source, original);
  let unmapped = false;
  function header(node, end) {
    if (!typescript) return null;
    if (position) {
      const a = position(node.loc.start),
        b = position(end?.loc.start ?? node.loc.end);
      // Generated nodes may have no original boundary. Compare conservatively.
      if (a === null || b === null || b <= a) {
        unmapped = true;
        return null;
      }
      return original.slice(a, b).replace(/\s+/g, " ");
    }
    let stop = end?.start ?? node.end;
    // Acorn ends a semicolon-free, uninitialized field at the identifier.
    if (!end && node.type === "PropertyDefinition")
      while (stop < source.length && /\s/.test(source[stop])) stop++;
    const text = original.slice(node.start, stop);
    return text === source.slice(node.start, stop) ? null : text.replace(/\s+/g, " ");
  }
  const api = !context && contracts(program, header);
  const operations = new Map(),
    order = [];
  let dynamic = false,
    found = false;
  function visit(n, condition = false, statement, ordinal = 0, scope, parent) {
    if (!n?.type) return;
    if (
      n.type === "ImportExpression" ||
      n.type === "ImportDeclaration" ||
      (n.type.startsWith("Export") && n.source) ||
      (n.type === "CallExpression" && n.callee.name === "require")
    ) {
      const spec = n.source ?? n.arguments[0];
      if (typeof spec?.value === "string") imports.add(spec.value);
      else dynamic = true;
    }
    if (api) api.record(n);
    // Snapshot the outer statement and its position in the containing block.
    // This retains await, guards, branches and catches, but excludes siblings'
    // bodies. Entering a function starts a separate statement sequence.
    if (
      !statement &&
      (n.type.endsWith("Statement") || n.type === "VariableDeclaration") &&
      n.type !== "BlockStatement"
    )
      statement = n;
    if (sensitiveNode(n, condition)) {
      found = true;
      if (!context) operations.set(statement ?? n, [scope, ordinal]);
    }
    const fn =
      n.type === "FunctionDeclaration" ||
      n.type === "FunctionExpression" ||
      n.type === "ArrowFunctionExpression";
    for (const key in n) {
      const child = n[key];
      if (!child || typeof child !== "object") continue;
      const guard =
        condition ||
        key === "test" ||
        (n.type === "LogicalExpression" && key === "left") ||
        (n.type === "ReturnStatement" && key === "argument");
      if (Array.isArray(child)) {
        for (let i = 0; i < child.length; i++)
          visit(child[i], guard, statement, !statement && key === "body" ? i : ordinal, scope, n);
        if (!context && key === "body" && child.some((item) => operations.has(item))) {
          // Also detect a mutation crossing the guard while its index stays
          // fixed. Changes to arguments of unrelated calls carry no weight.
          let guards = 0;
          for (const item of child) {
            if (operations.has(item)) guards++;
            else {
              const expression = item.expression;
              const call =
                expression?.type === "AwaitExpression" ? expression.argument : expression;
              if (call?.type === "CallExpression")
                order.push([shape([scope, call.callee]), guards]);
            }
          }
        }
      } else if (fn && key === "body") {
        const owner = n.id?.name ?? name(parent?.key) ?? name(parent?.id);
        visit(child, false, child.type === "BlockStatement" ? undefined : child, 0, owner, n);
      } else visit(child, guard, statement, ordinal, scope, n);
    }
  }
  visit(program);
  if (context) return { imports: [...imports], sensitive: found, dynamic };
  const surface = api.finish();
  if (unmapped) surface.push(original);
  if (typescript && /\bexport\s+(type|interface|declare)\b/.test(original)) {
    // Strip mode preserves offsets. A transformed module has no corresponding
    // span for an erased declaration, so compare its original text.
    const erased = transformed
      ? original
      : original
          .split("")
          .map((ch, i) => (ch === source[i] ? " " : ch))
          .join("");
    if (/\bexport\s+(type|interface|declare)\b/.test(erased))
      surface.push(erased.replace(/\s+/g, " ").trim());
  }
  return {
    imports: [...imports].sort(),
    operations: [...operations].map(([node, i]) => shape([i, node])),
    order,
    surface: surface.sort(),
    dynamic,
  };
}

// Only Node's own bundled Acorn is eligible. Do not resolve parsers, config,
// imports, plugins or loaders from the inspected checkout.
if (process.argv[2] === "--parse-risk" && process.argv[1] === fileURLToPath(import.meta.url))
  runParser();

async function runParser() {
  const {
    default: { parse },
  } = await import("node:internal/deps/acorn/acorn/dist/acorn");
  const sources = JSON.parse(readFileSync(0, "utf8"));
  process.stdout.write(
    JSON.stringify(
      sources.map(([source, ts]) => {
        try {
          return syntax(parse, source, ts, process.argv[3] === "--context");
        } catch (error) {
          return { error: error instanceof RangeError ? "resource-limit" : "syntax" };
        }
      }),
    ),
  );
}

const limits = { timeout: 30000, maxBuffer: 64 * 1024 * 1024, stdio: ["pipe", "pipe", "ignore"] };
const resourceLimit = (error) =>
  ["ETIMEDOUT", "ENOBUFS", "ERR_BUFFER_TOO_LARGE", "ERR_STRING_TOO_LONG"].includes(error.code) ||
  !!error.signal;

// The byte budget only bounds process I/O. It never assigns a risk tier.
function* batches(items, cost) {
  let batch = [],
    bytes = 0;
  for (const item of items) {
    const size = cost(item);
    if (batch.length && bytes + size > 8 * 1024 * 1024) {
      yield batch;
      batch = [];
      bytes = 0;
    }
    batch.push(item);
    bytes += size;
  }
  if (batch.length) yield batch;
}

function parseSources(sources, context = false) {
  const results = [];
  for (const batch of batches(sources, ([source]) => Buffer.byteLength(source) + 64)) {
    try {
      const output = execFileSync(
        process.execPath,
        [
          "--expose-internals",
          fileURLToPath(import.meta.url),
          "--parse-risk",
          ...(context ? ["--context"] : []),
        ],
        {
          ...limits,
          cwd: import.meta.dirname,
          env: { SystemRoot: process.env.SystemRoot },
          input: JSON.stringify(batch),
          encoding: "utf8",
        },
      );
      for (const ast of JSON.parse(output)) results.push(ast);
    } catch (error) {
      const reason = resourceLimit(error) ? "resource-limit" : "parser";
      for (let i = 0; i < batch.length; i++) results.push({ error: reason });
    }
  }
  return results;
}

const configRisk =
  /^(auth|authentication|authorization|permissions?|security|privileged|allowAnonymous|requireAuth|billing|migrations?|publicApi|secrets?|policies|roles)$/i;
const packageRisk =
  /^(scripts|dependencies|optionalDependencies|peerDependencies|overrides|resolutions|bin|main|module|browser|imports|exports|types|typings|type|private|publishConfig|workspaces)$/;
const metadata = /^(description|keywords|homepage|author|contributors|bugs|funding)$/;

function jsonTier(path, before, after) {
  const parse = (s) => (s === null ? {} : JSON.parse(s));
  const a = parse(before),
    b = parse(after);
  if (manifest.test(path) && (!record(a) || !record(b))) throw Error("Invalid manifest");
  let result = 1;
  function walk(old, next, top) {
    if (same(old, next)) return;
    for (const key of new Set([...Object.keys(old ?? {}), ...Object.keys(next ?? {})])) {
      const x = old?.[key],
        y = next?.[key];
      if (same(x, y)) continue;
      if (configRisk.test(key) || (top && manifest.test(path) && packageRisk.test(key))) result = 3;
      if (top && manifest.test(path) && !metadata.test(key)) result = Math.max(result, 2);
      if (typeof x === "object" || typeof y === "object") walk(x, y, false);
    }
  }
  walk(a, b, true);
  return result;
}

function configure(overrides = {}) {
  if (!record(overrides)) throw Error("Invalid risk overrides");
  const { minimumTier = 1, paths = [] } = overrides;
  if (
    !tier(minimumTier) ||
    !Array.isArray(paths) ||
    Object.keys(overrides).some((k) => !["paths", "minimumTier"].includes(k)) ||
    [...paths].some(
      (p) =>
        !record(p) ||
        !validPath(p.path) ||
        !tier(p.tier) ||
        Object.keys(p).some((k) => !["path", "tier"].includes(k)),
    )
  )
    throw Error("Invalid risk overrides");
  return (path) =>
    paths.reduce(
      (n, rule) =>
        path === rule.path || path.startsWith(rule.path + "/") ? Math.max(n, rule.tier) : n,
      minimumTier,
    );
}

function evidence() {
  const reasons = [];
  let highest = 1,
    complete = true;
  function add(tier, signal, details = {}) {
    highest = Math.max(highest, tier);
    if (signal === "incomplete") complete = false;
    reasons.push({ tier, signal, ...details });
  }
  return {
    add,
    missing: (reason, path) => add(3, "incomplete", { reason, ...(path && { path }) }),
    result: () => ({
      tier: highest,
      level: level(highest),
      complete,
      reasons: reasons.sort(
        (a, b) => b.tier - a.tier || compare(JSON.stringify(a), JSON.stringify(b)),
      ),
    }),
  };
}

// Union the old and new edges from every task. A removed import or a later task
// editing a different file must not erase an earlier reason for a specialist.
function graph(files, context, dependencies, floor, report) {
  const edges = new Map(),
    sources = [],
    ids = new Map(),
    risks = new Map();
  const consumers = new Set(),
    gaps = new Map(),
    unparsed = new Map();
  for (const { path } of context) if (!files.has(path)) files.set(path, new Set());
  function edge(from, to) {
    if (!edges.has(from)) edges.set(from, new Set());
    edges.get(from).add(to);
  }
  if (!Array.isArray(dependencies)) report.missing("dependency-graph");
  else
    for (const dep of dependencies) {
      if (!validPath(dep?.from) || !validPath(dep?.to)) report.missing("dependency-edge");
      else edge(dep.from, dep.to);
    }
  function sourceId(path, source) {
    const ts = /ts$/i.test(path);
    const key = (ts ? "ts" : "js") + source;
    if (!ids.has(key)) ids.set(key, sources.push([source, ts]) - 1);
    return ids.get(key);
  }
  for (const [path, contents] of files) {
    if (js.test(path)) for (const source of contents) sourceId(path, source);
  }
  const parsed = parseSources(sources);
  const syntaxOf = (path, source) => (source === null ? null : parsed[sourceId(path, source)]);
  function link(path, spec) {
    const target = posix.join(posix.dirname(path), spec.split(/[?#]/)[0]);
    const base = target.replace(/\.[cm]?js$/, "");
    for (const p of new Set([target, base, posix.join(base, "index")])) {
      for (const ext of [
        "",
        ".js",
        ".ts",
        ".mjs",
        ".mts",
        ".cjs",
        ".cts",
        ".json",
        ".tsx",
        ".jsx",
        ".vue",
        ".svelte",
        ".mdx",
      ]) {
        if (files.has(p + ext)) edge(path, p + ext);
      }
    }
  }
  function entry(path, value) {
    if (typeof value === "string") {
      const root = posix.join(posix.dirname(path), value);
      if (root.includes("*")) {
        const [start, end] = root.split("*");
        for (const name of files.keys())
          if (name.startsWith(start) && name.endsWith(end)) risks.set(name, 3);
      } else {
        // Match extensionless package entry points as well.
        risks.set(root, 3);
        link(path, value);
      }
    } else if (record(value) || Array.isArray(value)) {
      for (const item of Object.values(value)) entry(path, item);
    }
  }
  function connect(path, ast) {
    if (!ast || ast.error || ast.dynamic) {
      const reason = ast?.error ?? (ast ? "dynamic-import" : "syntax");
      gaps.set(reason + ":" + path, { path, reason });
    }
    if ((ast?.sensitive || ast?.operations?.length) && !testPath.test(path)) consumers.add(path);
    for (const spec of ast?.imports ?? []) if (spec.startsWith(".")) link(path, spec);
    // Components are scanned only for static edges. A sensitive path already
    // establishes the maximum risk. Otherwise flag only matched dependencies.
    if (ast?.unparsed && pathTier(path) < 3)
      for (const target of edges.get(path) ?? []) {
        if (!unparsed.has(target)) unparsed.set(target, new Set());
        unparsed.get(target).add(path);
      }
  }
  function packageEntries(path, source) {
    try {
      const pkg = JSON.parse(source);
      if (!record(pkg)) throw Error("Invalid manifest");
      for (const key of ["exports", "main", "module", "types", "bin"]) entry(path, pkg[key]);
      for (const target of edges.get(path) ?? []) risks.set(target, 3);
    } catch {
      gaps.set("manifest:" + path, { path, reason: "manifest" });
    }
  }
  for (const [path, contents] of files) {
    for (const source of contents) {
      if (manifest.test(path)) packageEntries(path, source);
      if (js.test(path)) connect(path, syntaxOf(path, source));
    }
  }
  for (const { path, source, ast } of context) {
    if (source !== undefined) packageEntries(path, source);
    else connect(path, ast);
  }
  // Carry risk from each consumer down to its transitive dependencies, including cycles.
  const queue = [...edges.keys()];
  for (const from of queue) {
    const n = consumers.has(from) ? 3 : Math.max(pathTier(from), floor(from), risks.get(from) ?? 1);
    for (const to of edges.get(from) ?? []) {
      if (n <= (risks.get(to) ?? 1)) continue;
      risks.set(to, n);
      queue.push(to);
    }
  }
  return { risks, syntaxOf, gaps, unparsed };
}

function crossedGuard(before, after) {
  const positions = new Map();
  for (const [call, guards] of before) {
    if (!positions.has(call)) positions.set(call, new Set());
    positions.get(call).add(guards);
  }
  return after.some(([call, guards]) => positions.has(call) && !positions.get(call).has(guards));
}

function assessChange(change, { risks, syntaxOf, unparsed }, floor, report) {
  const { path, before, after } = change;
  const base = pathTier(path);
  report.add(base, "path", { path });
  if (change.modeChanged) report.add(2, "file-mode", { path });
  if (floor(path) > 1) report.add(floor(path), "override", { path });
  for (const consumer of unparsed.get(path) ?? []) report.missing("unparsed-consumer", consumer);
  if (risks.has(path)) report.add(risks.get(path), "dependency", { path });
  if (js.test(path)) {
    const a = syntaxOf(path, before),
      b = syntaxOf(path, after);
    if ((before !== null && !a) || (after !== null && !b)) return report.missing("syntax", path);
    if (a?.error || b?.error) return; // Already recorded in the graph gaps.
    if (
      !same(a?.operations ?? [], b?.operations ?? []) ||
      (a && b && crossedGuard(a.order, b.order)) ||
      (before !== after && auth.test(words(posix.basename(path))))
    )
      report.add(3, "sensitive-operation", { path });
    if (a && !same(a.surface, b?.surface ?? []) && !testPath.test(path))
      report.add(3, "export-contract", { path });
    const old = new Set(a?.imports),
      next = new Set(b?.imports);
    for (const spec of new Set([...old, ...next])) {
      if (old.has(spec) !== next.has(spec) && sensitive(words(spec)))
        report.add(3, "sensitive-import", { path });
    }
  } else if (/\.json$/i.test(path)) {
    try {
      report.add(jsonTier(path, before, after), "config", { path });
    } catch {
      report.missing("json", path);
    }
  } else if (/\.ya?ml$|\.toml$|\.ini$|\.env$/i.test(path)) {
    // Without a YAML/TOML loader, retain nested sensitive blocks conservatively.
    const key =
      /(?:^|[\s{,.\[])[\s"']*(auth\w*|permissions?|security|privileged|billing|roles|secrets?|scripts|dependencies)["']?\s*[:=\]]/i;
    if (before !== after && (key.test(before) || key.test(after)))
      report.add(3, "config", { path });
  } else if (!inert(path) || before?.startsWith("#!") || after?.startsWith("#!")) {
    report.missing("unsupported-syntax", path);
  }
}

function classify({ tasks, dependencies = [], overrides, complete = true }, context = []) {
  const floor = configure(overrides);
  const report = evidence(),
    byId = new Map(),
    files = new Map();
  if (complete !== true) report.missing("input");
  function collect(path, source) {
    if (!files.has(path)) files.set(path, new Set());
    if (source !== null) files.get(path).add(source);
  }
  if (!Array.isArray(tasks) || !tasks.length) report.missing("tasks");
  else
    for (const task of tasks) {
      if (!text(task?.id) || byId.has(task.id)) {
        report.missing("task-id");
        continue;
      }
      const local = evidence(),
        changes = [];
      const { id, deps = [] } = task;
      if (!Array.isArray(deps) || ![...deps].every(text)) local.missing("task-dependencies");
      byId.set(id, {
        id,
        local,
        changes,
        deps: Array.isArray(deps) ? deps.filter(text) : [],
        ...(task.base && task.head && { base: task.base, head: task.head }),
      });
      if (
        !Array.isArray(task.changes) ||
        !task.changes.length ||
        (task.complete !== undefined && task.complete !== true)
      ) {
        local.missing("changes");
        continue;
      }
      for (const change of task.changes) {
        const { path, before, after } = change ?? {};
        if (change?.error) {
          local.missing(change.error, path);
          continue;
        }
        if (
          !validPath(path) ||
          (before === null && after === null) ||
          (before === after && !change.modeChanged) ||
          ![before, after].every(
            (s) => s === null || (typeof s === "string" && !/[\x00\ufffd]/.test(s)),
          )
        ) {
          local.missing("file", validPath(path) ? path : undefined);
          continue;
        }
        collect(path, before);
        collect(path, after);
        changes.push(change);
      }
    }
  const analysis = graph(files, context, dependencies, floor, report);
  const graphComplete = report.result().complete;
  function resolve(task, visiting = new Set()) {
    if (task.result) return task.result;
    const { id, local, changes, deps, base, head } = task;
    visiting.add(id);
    if (!graphComplete) local.missing("context");
    if (changes.some(({ path }) => importable(path)))
      for (const { path, reason } of analysis.gaps.values()) local.missing(reason, path);
    for (const change of changes) assessChange(change, analysis, floor, local);
    for (const dep of [...new Set(deps)].sort()) {
      if (!byId.has(dep) || visiting.has(dep)) local.missing("task-dependency");
      else {
        const parent = resolve(byId.get(dep), visiting);
        if (!parent.complete) local.missing("task-dependency");
        local.add(parent.tier, "task-dependency", { task: dep });
      }
    }
    visiting.delete(id);
    task.result = { id, ...(base && head && { base, head }), ...local.result() };
    return task.result;
  }
  const results = [...byId.keys()].sort().map((id) => resolve(byId.get(id)));
  for (const task of results) {
    if (!task.complete) report.missing("task " + task.id);
    report.add(task.tier, "task", { task: task.id });
  }
  return { ...report.result(), tasks: results };
}

// Recompute over the full landing unit on every call. Supply all task deltas,
// including earlier tasks and corrections, as {id, deps?: [id], changes:
// [{path, before, after}]}. null denotes an absent side, never missing evidence.
// Supply additional {from: consumer, to: dependency} edges for unchanged code,
// path aliases and non-JS relationships. Mark partial input complete: false.
// Resolved project overrides {minimumTier, paths: [{path, tier}]} are floors
// on literal files or subtrees. This module never reads or persists settings.
// Route on the top-level tier (1 low, 2 standard, 3 high). Per-task results
// explain contributions and dependencies. Incomplete evidence always yields 3.
export function classifyRisk(input = {}) {
  return classify(input ?? {});
}

const sha = (s) => typeof s === "string" && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(s);
function git(root, args, input) {
  return execFileSync(
    "git",
    [
      "--no-optional-locks",
      "--no-replace-objects",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=" + devNull,
      ...args,
    ],
    {
      ...limits,
      cwd: root,
      input,
      env: {
        PATH: process.env.PATH?.split(delimiter).filter(isAbsolute).join(delimiter),
        SystemRoot: process.env.SystemRoot,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: devNull,
        GIT_GRAFT_FILE: devNull,
        GIT_ALLOW_PROTOCOL: "",
        GIT_NO_LAZY_FETCH: "1",
        GIT_TERMINAL_PROMPT: "0",
      },
    },
  );
}

function tree(root, commit) {
  if (
    !sha(commit) ||
    git(root, ["cat-file", "-t", commit]).toString() !== "commit\n" ||
    git(root, ["rev-parse", "--verify", commit]).toString() !== commit + "\n"
  )
    throw Error("Expected an immutable commit");
  const entries = new Map();
  for (const row of git(root, ["ls-tree", "-rzl", "--full-tree", commit]).toString().split("\0")) {
    if (!row) continue;
    const [, mode, oid, size, path] = /^(\d+) \w+ ([0-9a-f]+) +(\d+|-)\t(.+)$/.exec(row) ?? [];
    if (!validPath(path) || !sha(oid) || entries.has(path)) throw Error("Ambiguous tree entry");
    entries.set(path, { mode, oid, size: Number(size) });
  }
  return entries;
}

function blobs(root, ids) {
  const contents = new Map();
  if (!ids.size) return contents;
  const data = git(root, ["cat-file", "--batch"], [...ids].join("\n") + "\n");
  let offset = 0;
  for (const id of ids) {
    const start = data.indexOf(10, offset) + 1;
    const [, oid, length] = /^(\w+) blob (\d+)\n$/.exec(data.toString("utf8", offset, start)) ?? [];
    const end = start + Number(length);
    if (oid !== id || data[end] !== 10) throw Error("Missing blob");
    contents.set(id, data.toString("utf8", start, end));
    offset = end + 1;
  }
  return contents;
}

// Each batch owns its source strings only until the graph summary is built.
// Blob ids (never paths or rev expressions) are the only cat-file inputs.
function* readBatches(root, files) {
  for (const batch of batches(files, (file) => file.size + 96)) {
    const ids = new Set(batch.map((file) => file.oid));
    try {
      const contents = blobs(root, ids);
      yield batch.map((file) => ({ ...file, source: contents.get(file.oid) }));
    } catch (error) {
      yield batch.map((file) => ({
        ...file,
        error: resourceLimit(error) ? "resource-limit" : "git-blob",
      }));
    }
  }
}

function scanContext(root, files) {
  const context = [];
  for (const batch of readBatches(root, files)) {
    const inputs = [],
      modules = [];
    for (const { path, source, error } of batch) {
      if (error) {
        context.push({ path, ast: { error } });
      } else if (component.test(path) || (!nodeModule.stripTypeScriptTypes && /ts$/i.test(path))) {
        // Static relative ESM (including re-exports) and CommonJS references.
        // Older Node 22 can still discover edges in unchanged TS this way.
        const imports = [];
        for (const match of source.matchAll(
          /\b(?:from|import|require)\s*(?:\(\s*)?["'](\.[^"'\r\n]+)["']/g,
        ))
          imports.push(match[1]);
        context.push({ path, ast: { imports, unparsed: true } });
      } else if (/[\x00\ufffd]/.test(source)) {
        context.push({ path, ast: { error: "file" } });
      } else if (manifest.test(path)) {
        context.push({ path, source });
      } else {
        modules.push(path);
        inputs.push([source, /ts$/i.test(path)]);
      }
    }
    const parsed = parseSources(inputs, true);
    modules.forEach((path, i) => context.push({ path, ast: parsed[i] }));
  }
  return context;
}

// Compare tree entries directly: no worktree, rename heuristics, external diff,
// textconv, smudge filters or project executables. A move is a deletion plus an
// addition. Both names and both versions participate in the graph.
function capture(root, tasks) {
  if (!isAbsolute(root)) throw Error("Expected an absolute repository root");
  const trees = new Map(),
    changed = new Map(),
    seen = new Set();
  function snapshot(commit) {
    if (!trees.has(commit)) trees.set(commit, tree(root, commit));
    return trees.get(commit);
  }
  const ranges = tasks.map(({ id, base, head, deps }) => {
    const a = snapshot(base),
      b = snapshot(head);
    git(root, ["merge-base", "--is-ancestor", base, head]);
    const changes = [];
    for (const path of new Set([...a.keys(), ...b.keys()])) {
      const old = a.get(path),
        next = b.get(path);
      if (old?.oid === next?.oid && old?.mode === next?.mode) continue;
      for (const file of [old, next]) {
        if (!file) continue;
        if (!/^100(644|755)$/.test(file.mode)) throw Error("Unsupported tree entry");
        changed.set(file.oid, file);
        seen.add(file.oid + ":" + path);
      }
      changes.push({
        path,
        before: old?.oid,
        after: next?.oid,
        modeChanged: !!old && !!next && old.mode !== next.mode,
      });
    }
    return { id, base, head, deps, changes };
  });
  const contents = new Map();
  for (const batch of readBatches(root, changed.values()))
    for (const file of batch) contents.set(file.oid, file);
  let needsContext = false;
  for (const task of ranges)
    for (const change of task.changes) {
      if (importable(change.path)) needsContext = true;
      for (const side of ["before", "after"]) {
        const file = contents.get(change[side]);
        if (file?.error) change.error = file.error;
        change[side] = file?.source ?? null;
      }
    }

  function* unchanged() {
    for (const tree of trees.values()) {
      for (const [path, file] of tree) {
        if (testPath.test(path) || !(js.test(path) || component.test(path) || manifest.test(path)))
          continue;
        const key = file.oid + ":" + path;
        if (seen.has(key)) continue;
        seen.add(key);
        if (!/^100(644|755)$/.test(file.mode)) throw Error("Unsupported tree entry");
        yield { path, ...file };
      }
    }
  }
  return { ranges, context: needsContext ? scanContext(root, unchanged()) : [] };
}

// root is the trusted local repository. Each task supplies {id, base, head,
// deps?} with exact commit IDs. Caller-supplied changes are never used here.
export function classifyGitRisk({ root, tasks, dependencies, overrides } = {}) {
  let captured;
  try {
    captured = capture(root, tasks);
  } catch (error) {
    if (resourceLimit(error) && Array.isArray(tasks))
      return classify({
        tasks: tasks.map(({ id, base, head, deps }) => ({
          id,
          base,
          head,
          deps,
          changes: [{ error: "resource-limit" }],
        })),
        dependencies,
        overrides,
      });
    const report = evidence();
    report.missing("git");
    return { ...report.result(), tasks: [] };
  }
  return classify({ tasks: captured.ranges, dependencies, overrides }, captured.context);
}
