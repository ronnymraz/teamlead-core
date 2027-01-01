import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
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

function sensitiveNode(n) {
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
    case "MemberExpression":
      return sensitiveName(name(n.property));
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

const isFunction = (n) =>
  n.type === "FunctionDeclaration" ||
  n.type === "FunctionExpression" ||
  n.type === "ArrowFunctionExpression";

function shape(n, omitBodies = false) {
  return JSON.stringify(n, function (key, value) {
    if (["start", "end", "raw", "loc"].includes(key)) return undefined;
    if (omitBodies && key === "body" && isFunction(this)) return undefined;
    return typeof value === "bigint" ? String(value) : value;
  });
}

function memberPath(node) {
  const parts = [];
  while (
    node.type === "MemberExpression" &&
    !node.computed &&
    (node.property.type === "Identifier" || node.property.type === "PrivateIdentifier")
  ) {
    parts.push((node.property.type === "PrivateIdentifier" ? "#" : "") + node.property.name);
    node = node.object;
  }
  if (node.type === "ThisExpression") parts.push("this");
  else if (node.type === "Identifier") parts.push(node.name);
  else return;
  return parts.reverse().join(".");
}

function* patternNames(pattern) {
  if (!pattern) return;
  switch (pattern.type) {
    case "Identifier":
      yield pattern.name;
      break;
    case "MemberExpression": {
      const path = memberPath(pattern);
      if (path) yield path;
      break;
    }
    case "RestElement":
      yield* patternNames(pattern.argument);
      break;
    case "AssignmentPattern":
      yield* patternNames(pattern.left);
      break;
    case "ArrayPattern":
      for (const item of pattern.elements) yield* patternNames(item);
      break;
    case "ObjectPattern":
      for (const item of pattern.properties) yield* patternNames(item.value ?? item);
      break;
  }
}

// A stored check may be assigned in an inner block. Update its declaring
// scope, but keep shadowed bindings independent. Retain taint across branches.
function localScope(parent, fn, receiver) {
  const locals = new Map(),
    marked = new Set();
  if (fn && fn.type !== "ArrowFunctionExpression") locals.set("this", undefined);
  // Resolve a whole path through its root binding. A shadowed req hides
  // every outer req.* without making req itself sensitive.
  function owns(path) {
    return !parent || locals.has(path.split(".", 1)[0]);
  }
  const scope = {
    declare(pattern, onMark) {
      for (const id of patternNames(pattern)) locals.set(id, { start: pattern.start, onMark });
    },
    declaredBefore(id, offset) {
      if (!owns(id)) return parent.declaredBefore(id, offset);
      return (locals.get(id.split(".", 1)[0])?.start ?? -1) < offset;
    },
    sensitive(id) {
      if (receiver && id?.startsWith("this.")) return receiver.has(id);
      return !!id && (owns(id) ? marked.has(id) : parent.sensitive(id));
    },
    mark(id, initializing) {
      if (receiver && id.startsWith("this.")) {
        receiver.add(id);
        return true;
      }
      if (!owns(id)) return parent.mark(id, initializing);
      marked.add(id);
      if (!initializing) locals.get(id)?.onMark?.();
      return !parent;
    },
  };
  scope.functionScope = fn || !parent ? scope : parent.functionScope;
  return scope;
}

// Resolve exported identifiers after collecting all module bindings, including
// declarations following an export list. Visit each reachable binding once.
function contracts(program, header) {
  const bindings = new Map(),
    referenced = new Set(),
    classes = new Set(),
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
    if (d.type === "ClassDeclaration" || d.type === "ClassExpression") {
      classes.add(d.body);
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
    }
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
  return { record, finish, referenced, classes };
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

// Use the original tokens for declarations with no runtime node. Match
// transformed closing braces through Node's map (opening braces often have
// no mapping). No project parser or compiler configuration is consulted.
function typeTokens(tokenizer, original, position) {
  const lexer = tokenizer(original, { ecmaVersion: "latest", sourceType: "module" });
  const tokens = [];
  for (;;) {
    const prefix = lexer.exprAllowed;
    const token = lexer.getToken();
    if (token.type.label === "eof") break;
    // JS only has prefix !. After a TS postfix assertion the next slash
    // still divides the preceding expression, even across whitespace.
    if (!prefix && token.value === "!") lexer.exprAllowed = false;
    tokens.push(token);
  }
  const opens = [],
    starts = new Map(),
    braceIndex = new Map(),
    namespaces = new Set(),
    bodies = new Set();
  for (const [i, { type, start }] of tokens.entries()) {
    if (type.label === "{" || type.label === "}") braceIndex.set(start, i);
    if (type.label === "{" && position) {
      let name = i - 1;
      while (tokens[name - 1]?.type.label === ".") name -= 2;
      if (["namespace", "module"].includes(tokens[name - 1]?.value)) namespaces.add(start);
    }
    if (type.label === "{" || type.label === "${") opens.push(start);
    if (type.label === "}") starts.set(start, opens.pop());
  }
  function close(node) {
    const end = node.loc?.end;
    return position ? position({ line: end.line, column: end.column - 1 }) : node.end - 1;
  }
  const values = new Set(),
    expressions = new Map(),
    expressionIndex = new Map(),
    headers = [];
  function header(start, end) {
    headers.push([start, end]);
  }
  function mask(node) {
    // A generated namespace IIFE shares the declaration's closing brace.
    // Preserve that group while still masking its real function bodies.
    if (isFunction(node) && node.body.type === "BlockStatement") {
      const end = close(node.body);
      if (!namespaces.has(starts.get(end))) bodies.add(end);
    }
    if (node.type === "ArrowFunctionExpression" && node.expression)
      expressions.set(
        position ? position(node.body.loc.start) : node.body.start,
        position ? position(node.body.loc.end) : node.body.end,
      );
    if (node.type === "PropertyDefinition" && node.value?.type === "Literal")
      values.add(position ? position(node.value.loc.start) : node.value.start);
  }

  function erased(surface, fallback, api, program) {
    // Reuse the runtime export walk for aliases, default exports, CommonJS
    // and class expressions. Erased type specifiers are resolved below.
    const exported = new Set(),
      typeofRefs = new Set(),
      pending = [];
    function include(id, query = false) {
      // Types and values can share a name. Discovering a type first must
      // not prevent a later query from scheduling the value as well.
      if (!exported.has(id)) {
        exported.add(id);
        pending.push({ id, value: false });
      }
      if (query && !typeofRefs.has(id)) {
        typeofRefs.add(id);
        pending.push({ id, value: true });
      }
    }
    for (const id of api.referenced) include(id);
    const classEnds = new Set([...api.classes].map(close));
    const statements = new Set(
      program.body.map((n) => (position ? position(n.loc.start) : n.start)),
    );
    const boundaries = new Set();
    // Collapse balanced groups so a member, parameter or nested declaration
    // can't be mistaken for a module declaration. Discard implementation
    // blocks, including those nested inside exported classes.
    const top = [],
      refs = [],
      breaks = new Set(),
      group = [],
      stack = [],
      questions = [0];
    headers.sort(([a], [b]) => a - b);
    let range = 0,
      headerEnd = 0,
      expression;
    for (const [i, { type, start, end, value }] of tokens.entries()) {
      const label = type.label;
      if (!stack.length && statements.has(start)) boundaries.add(top.length);
      // Only runtime arrows have body ranges. The AST end handles commas,
      // nested groups and semicolon-free declarations. A transform can omit
      // the end mapping, in which case stop at a same-depth delimiter.
      if (
        expression &&
        (expression.end != null
          ? start >= expression.end
          : !expression.nesting && [";", ",", "}", "]", ")", "export"].includes(label))
      )
        expression = undefined;
      if (!expression && expressions.has(start)) {
        expressionIndex.set(start, i);
        expression = { nesting: 0, end: expressions.get(start) };
        if (stack.length) group.push({ token: "{}" });
        else {
          top.push("{}");
          refs.push([]);
        }
      }
      if (expression) {
        if (expression.end == null) {
          if (["{", "${", "(", "["].includes(label)) expression.nesting++;
          if (["}", ")", "]"].includes(label)) expression.nesting--;
        }
        continue;
      }
      // A colon closes a pending conditional only at the same depth.
      // An optional member's ?: is a key separator, not a conditional.
      const next = tokens[i + 1]?.type.label;
      const depth = stack.length;
      if (label === "?" && next !== ":") questions[depth]++;
      if (label === ":" && questions[depth] && tokens[i - 1]?.type.label !== "?")
        questions[depth]--;
      const key =
        (next === ":" && !questions[depth]) || (next === "?" && tokens[i + 2]?.type.label === ":");
      const previous = tokens[i - 1]?.type.label;
      const ref =
        label === "name" && previous !== "." && !key
          ? { id: value, query: previous === "typeof" }
          : null;
      while (range < headers.length && headers[range][0] <= start)
        headerEnd = Math.max(headerEnd, headers[range++][1]);
      if (ref && start < headerEnd) include(ref.id, ref.query);
      if (!stack.length && i && /[\r\n\u2028\u2029]/.test(original.slice(tokens[i - 1].end, start)))
        breaks.add(top.length);
      if (["{", "${", "(", "["].includes(label)) {
        stack.push(group.length);
        questions.push(0);
      }
      const token = values.has(start) ? "<value>" : original.slice(start, end);
      if (!stack.length) {
        top.push(token);
        refs.push(ref ? [ref] : []);
        continue;
      }
      group.push({ token, ref });
      if (["}", ")", "]"].includes(label)) {
        questions.pop();
        const index = stack.pop();
        if (label === "}" && classEnds.has(start)) {
          const members = group.slice(index);
          surface.push(shape(members.map((m) => m.token)));
          for (const m of members) if (m.ref) include(m.ref.id, m.ref.query);
        }
        if (label === "}" && bodies.has(start)) {
          group.length = index;
          group.push({ token: "{}" });
        }
        if (!stack.length) {
          top.push(group.map((m) => m.token).join(" "));
          refs.push(group.map((m) => m.ref).filter(Boolean));
          group.length = 0;
        }
      }
    }

    for (let i = 0; i < top.length; i++) {
      if (top[i] !== "export") continue;
      const list = top[i + 1] === "type" ? top[i + 2] : top[i + 1];
      if (!list?.startsWith("{")) continue;
      const from = top[i + 1] === "type" ? i + 3 : i + 2;
      const external = top[from] === "from";
      surface.push(shape([top[i + 1], list, external && top[from + 1]]));
      if (!external)
        for (const spec of list.slice(1, -1).split(","))
          include(
            spec
              .trim()
              .replace(/^type\s+/, "")
              .split(/\s+/)[0],
          );
    }
    // Index first, including overloads and merged declarations. Type
    // references can precede their definitions and form cycles.
    const declarations = new Map(),
      valueDeclarations = new Map(),
      functions = new Map();
    for (const node of program.body) {
      const d = node.declaration ?? node;
      if (d.type === "FunctionDeclaration" && d.id) functions.set(d.id.name, d);
      for (const v of d.declarations ?? [])
        if (v.id.name && v.init && isFunction(v.init)) functions.set(v.id.name, v.init);
    }
    const declaration = /^(?:class|interface|function|type|enum|const|let|var|namespace)$/;
    function boundary(i) {
      const token = top[i];
      if (token === "import" && top[i + 1]?.startsWith("(")) return false;
      if (
        !declaration.test(token) &&
        !["export", "import", "declare", "async", "abstract"].includes(token)
      )
        return false;
      return (
        top[i - 1]?.endsWith("}") ||
        (breaks.has(i) && !["=", ".", "|", "&", ":", "typeof", "extends"].includes(top[i - 1]))
      );
    }
    for (let i = 0; i < top.length; i++) {
      const kind = top[i];
      if (!declaration.test(kind) || top[i - 1] === ".") continue;
      if (kind === "type" && top[i + 1]?.startsWith("{")) continue;
      if (kind === "const" && top[i + 1] === "enum") continue;
      let first = kind === "enum" && top[i - 1] === "const" ? i - 1 : i;
      while (["default", "abstract", "async", "declare"].includes(top[first - 1])) first--;
      const variable = ["const", "let", "var"].includes(kind);
      if (variable && top[i - 1] === "as") continue;
      const valuesOnly = variable && !fallback && top[first] !== "declare";
      const id = top[i + 1];
      let binding = i + 1,
        end = i + 1,
        angles = 0;
      while (end < top.length && top[end] !== ";") {
        const token = top[end];
        if (valuesOnly && boundaries.has(end)) break;
        if (boundary(end) && (!angles || token === "export")) break;
        if (valuesOnly && !angles && token === ",") {
          valueDeclarations.set(top[binding], [[binding, end, kind]]);
          binding = end + 1;
        }
        if (token === "<") angles++;
        if (token.startsWith(">")) angles = Math.max(0, angles - token.match(/^>+/)[0].length);
        end++;
        if (angles) continue;
        if (["interface", "class", "enum", "namespace"].includes(kind) && token.startsWith("{"))
          break;
        if (kind === "function" && token === "{}") break;
      }
      if (valuesOnly) {
        valueDeclarations.set(top[binding], [[binding, end, kind]]);
      } else {
        if (!declarations.has(id)) declarations.set(id, []);
        declarations.get(id).push([first, end]);
        if (top[first - 1] === "export") include(id);
      }
      i = end - 1;
    }
    // Follow each reachable declaration once per namespace. A queried
    // schema can compose several other values without repeating typeof.
    // This module-local walk can miss destructured typeof roots, schemas
    // exported without a local typeof, callbacks in z.lazy/Schema.suspend,
    // constants in extends Schema.Class/Schema.TaggedError, object method
    // inference and inference across calls.
    const dataValue = (id) => valueDeclarations.has(id) && !functions.has(id);
    for (const { id, value } of pending) {
      const ranges = (value ? valueDeclarations : declarations).get(id) ?? [];
      for (const [first, end, kind] of ranges) {
        const tokens = top.slice(first, end);
        if (kind) tokens.unshift(kind);
        surface.push(shape(tokens));
        const followValues = value && !functions.has(id);
        for (let i = first; i < end; i++)
          for (const ref of refs[i])
            include(ref.id, ref.query || (followValues && dataValue(ref.id)));
      }
      if (!value || !functions.has(id)) continue;
      // Masked implementations are normally private. Without an explicit
      // return type a query can expose the inferred result, so compare the
      // runtime body conservatively (without comments or positions).
      const fn = functions.get(id);
      const range = ranges[0] ?? declarations.get(id)?.at(-1);
      const signature = range ? top.slice(range[0], range[1]) : [];
      const params = signature.findIndex((token) => token.startsWith("("));
      if ((params >= 0 && signature[params + 1] === ":") || signature[1] === ":") continue;
      // Preserve erased casts in inferred block returns, too.
      const end = fn.body.type === "BlockStatement" ? close(fn.body) : null;
      const start = starts.get(end);
      const body = braceIndex.has(start)
        ? tokens
            .slice(braceIndex.get(start), braceIndex.get(end) + 1)
            .map((t) => original.slice(t.start, t.end))
        : fn.body;
      surface.push(shape([id, body]));
      // Only inspect the unmasked function's own range. Expression arrows
      // have no brace pair, so use the same bounds as the masking pass.
      const offset = position ? position(fn.body.loc.start) : fn.body.start;
      const first = braceIndex.get(start) ?? expressionIndex.get(offset);
      const limit = end ?? expressions.get(offset);
      for (let i = first; i < tokens.length && tokens[i].start < limit; i++) {
        const token = tokens[i];
        if (
          token.type.label === "name" &&
          ![".", "?."].includes(tokens[i - 1]?.type.label) &&
          !(tokens[i + 1]?.type.label === ":" && ["{", ","].includes(tokens[i - 1]?.type.label)) &&
          dataValue(token.value)
        )
          include(token.value, true);
      }
    }
  }
  return { mask, erased, header, open: (node) => starts.get(close(node)) };
}

function syntax({ parse, tokenizer }, original, typescript, context) {
  let source = original,
    transformed = false;
  if (typescript) {
    if (!nodeModule.stripTypeScriptTypes) return { error: "typescript-unavailable" };
    try {
      source = nodeModule.stripTypeScriptTypes(original);
    } catch (stripError) {
      // Node 22.13 also reports transformable enums as invalid syntax.
      if (
        !["ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX", "ERR_INVALID_TYPESCRIPT_SYNTAX"].includes(
          stripError.code,
        )
      )
        throw stripError;
      try {
        source = nodeModule.stripTypeScriptTypes(original, {
          mode: "transform",
          sourceMap: !context,
        });
      } catch (error) {
        if (error.code === "ERR_INVALID_ARG_VALUE")
          return { error: "typescript-transform-unavailable" };
        throw error;
      }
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
  const types = typescript && !context && typeTokens(tokenizer, original, position);
  let unmapped = false;
  function header(node, end) {
    if (!typescript) return null;
    if (position) {
      const a = position(node.loc.start),
        b =
          end?.type === "BlockStatement" || end?.type === "ClassBody"
            ? (types.open(end) ?? null)
            : position(end?.loc.start ?? node.loc.end);
      // Generated nodes may have no original boundary. Compare conservatively.
      if (a === null || b === null || b <= a) {
        unmapped = true;
        return null;
      }
      types.header(a, b);
      return original.slice(a, b).replace(/\s+/g, " ");
    }
    let stop = end?.start ?? node.end;
    // Acorn ends a semicolon-free, uninitialized field at the identifier.
    if (!end && node.type === "PropertyDefinition")
      while (stop < source.length && /\s/.test(source[stop])) stop++;
    types.header(node.start, stop);
    const text = original.slice(node.start, stop);
    return text === source.slice(node.start, stop) ? null : text.replace(/\s+/g, " ");
  }
  const api = !context && contracts(program, header);
  const operations = new Map(),
    exits = new WeakMap(),
    wrappers = new WeakMap(),
    receivers = new WeakMap(),
    moduleScope = localScope(),
    order = [];
  let calls = new WeakMap(),
    revisit = false,
    secondPass = false,
    dynamic = false,
    found = false;

  function recordOrder(body, scope) {
    // Only compare callees across guards. Arguments and the binding that
    // receives a result can change independently of the call's position.
    let guards = 0;
    for (const item of body) {
      if (operations.has(item)) guards++;
      else for (const callee of calls.get(item) ?? []) order.push([shape([scope, callee]), guards]);
    }
  }

  // Follow unconditional block tails only. Nested ifs, try/catch and
  // labelled loop exits can escape this local control-flow comparison.
  // Promise then/catch chains, IIFEs, error collectors, object-literal
  // receivers, computed keys, closures read before writes, local guard
  // wrappers and swaps of the same callee can escape this comparison.
  function exitKind(branch) {
    while (branch?.type === "BlockStatement" && branch.body.length) branch = branch.body.at(-1);
    if (branch?.type === "BreakStatement" || branch?.type === "ContinueStatement") return "loop";
    if (branch?.type === "ReturnStatement" || branch?.type === "ThrowStatement") return "function";
  }

  function visit(n, env, statement, ordinal = 0, scope, parent, field, controlSensitive = false) {
    if (!n?.type) return false;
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
    if (api && !secondPass) api.record(n);
    if (n.type === "ImportDeclaration" || n.type === "ExportSpecifier") return false;
    const fn = isFunction(n);
    if (types && !secondPass) types.mask(n);
    if (!context) {
      // An instance and its class object have different receivers. Keep both
      // across the bounded revisit, but never share them with ordinary functions.
      if (n.type === "ClassBody" && !secondPass) {
        const instance = new Set(),
          statics = new Set();
        for (const member of n.body) {
          const receiver = member.static ? statics : instance;
          if (member.type === "PropertyDefinition") receivers.set(member, receiver);
          if (member.value && isFunction(member.value)) receivers.set(member.value, receiver);
        }
      }
      if (
        fn ||
        [
          "BlockStatement",
          "CatchClause",
          "ForStatement",
          "ForOfStatement",
          "ForInStatement",
        ].includes(n.type)
      )
        env = localScope(env, fn && n, receivers.get(n));
      if (fn) {
        controlSensitive = false;
        env.callback = parent.type === "CallExpression" && field === "arguments";
        for (const param of n.params) env.declare(param);
      }
      if (n.type === "CatchClause") env.declare(n.param);
      if (n.type === "VariableDeclarator")
        (parent.kind === "var" ? env.functionScope : env).declare(n.id, () =>
          operations.set(parent, [scope, ordinal]),
        );
    }
    if (
      !statement &&
      (n.type.endsWith("Statement") || n.type === "VariableDeclaration") &&
      n.type !== "BlockStatement"
    )
      statement = n;
    if (!context && statement && (n.type === "CallExpression" || n.type === "NewExpression")) {
      if (!calls.has(statement)) calls.set(statement, []);
      calls.get(statement).push(n.callee);
    }
    // Names in a declaration or a noncomputed property key are not reads.
    const reference =
      n.type === "Identifier" &&
      field !== "id" &&
      field !== "params" &&
      (parent.computed || (field !== "key" && field !== "property"));
    let sensitive =
      n.type === "Identifier"
        ? reference && (sensitiveName(n.name) || (!context && env.sensitive(n.name)))
        : sensitiveNode(n) ||
          (!context &&
            n.type === "MemberExpression" &&
            !n.computed &&
            env.sensitive(memberPath(n)));
    if (sensitive) {
      found = true;
      if (!context) operations.set(statement ?? n, [scope, ordinal]);
    }
    // Visit a loop's controlling expression before its body even for do/while.
    // Only a controlling child can affect its siblings. In particular, a
    // sensitive consequent does not make the alternate sensitive.
    const keys = n.type === "DoWhileStatement" ? ["test", "body"] : Object.keys(n);
    let guarded = controlSensitive;
    for (const key of keys) {
      const child = n[key];
      if (!child || typeof child !== "object") continue;
      if (Array.isArray(child)) {
        for (let i = 0; i < child.length; i++) {
          const index = !statement && key === "body" ? i : ordinal;
          if (visit(child[i], env, statement, index, scope, n, key, guarded)) {
            sensitive = true;
            // A throw from a guard skips the rest of the try block.
            if (parent?.type === "TryStatement" && field === "block") guarded = true;
            // An early exit controls only later siblings. In an ordinary
            // handler retain the guard position for writes to pre-existing
            // bindings, leaving fresh post-guard locals independent.
            const exit = exits.get(child[i]);
            if (exit && guarded !== true) {
              if (exit === "loop") guarded = true;
              else guarded = child[i];
            }
          }
        }
        if (!context && key === "body" && child.some((item) => operations.has(item)))
          recordOrder(child, scope);
      } else if (fn && key === "body") {
        // Preserve wrappers such as await Promise.all(...map(callback)).
        // Inner statements are compared separately, so sibling edits in the
        // callback do not change the wrapper.
        let owner = n.id?.name ?? name(parent?.key) ?? name(parent?.id);
        if (!context && statement && n.type !== "FunctionDeclaration") {
          if (!wrappers.has(statement))
            wrappers.set(
              statement,
              createHash("sha256").update(shape(statement, true)).digest("hex"),
            );
          owner = [scope, ordinal, wrappers.get(statement), owner];
        }
        const block = child.type === "BlockStatement";
        const result = visit(child, env, block ? undefined : child, 0, owner, n, key);
        // Only a returned value flows through the call to the binding.
        // A side effect in a callback remains a separate operation.
        if (
          !context &&
          parent.type === "CallExpression" &&
          field === "arguments" &&
          (block ? env.returnsSensitive : result)
        )
          sensitive = true;
      } else if (
        visit(
          child,
          env,
          statement,
          ordinal,
          scope,
          n,
          key,
          key === "finalizer" ? controlSensitive : guarded,
        )
      ) {
        sensitive = true;
        if (!context && n.type === "IfStatement" && key === "test") {
          const yes = exitKind(n.consequent),
            no = exitKind(n.alternate);
          if (!!yes !== !!no) exits.set(n, yes || no);
        }
        if (!context && n.type === "PropertyDefinition" && key === "value" && !n.computed) {
          const prefix = n.key.type === "PrivateIdentifier" ? "this.#" : "this.";
          receivers.get(n).add(prefix + name(n.key));
          revisit = true;
        }
        if (
          key === "test" ||
          key === "discriminant" ||
          (key === "left" && n.type === "LogicalExpression") ||
          (key === "block" && n.type === "TryStatement") ||
          (key !== "body" && ["ForStatement", "ForInStatement", "ForOfStatement"].includes(n.type))
        )
          guarded = true;
        if (
          (n.type === "VariableDeclarator" && key === "init") ||
          (n.type === "AssignmentExpression" && key === "right")
        )
          controlSensitive = true;
      }
    }
    if (!context) {
      if (controlSensitive) {
        const target =
          n.type === "AssignmentExpression"
            ? n.left
            : n.type === "UpdateExpression"
              ? n.argument
              : n.type === "VariableDeclarator"
                ? n.id
                : null;
        for (const id of patternNames(target)) {
          if (
            controlSensitive !== true &&
            (n.type === "VariableDeclarator" || !env.declaredBefore(id, controlSensitive.start))
          )
            continue;
          if (env.mark(id, n.type === "VariableDeclarator")) revisit = true;
        }
      }
      // Even a fresh local returned by a callback can carry the guard's decision.
      if (
        (sensitive ||
          controlSensitive === true ||
          (controlSensitive && env.functionScope.callback)) &&
        n.type === "ReturnStatement"
      )
        env.functionScope.returnsSensitive = true;
    }
    return sensitive;
  }
  visit(program, moduleScope);
  if (context) return { imports: [...imports], sensitive: found, dynamic };
  // Function declaration order does not constrain invocation order. Reuse
  // module and receiver marks, rebuilding locals and operation order only once.
  if (revisit) {
    secondPass = true;
    operations.clear();
    order.length = 0;
    calls = new WeakMap();
    visit(program, moduleScope);
  }
  const surface = api.finish();
  if (types) types.erased(surface, unmapped, api, program);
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
  const { default: acorn } = await import("node:internal/deps/acorn/acorn/dist/acorn");
  const sources = JSON.parse(readFileSync(0, "utf8"));
  process.stdout.write(
    JSON.stringify(
      sources.map(([source, ts]) => {
        try {
          return syntax(acorn, source, ts, process.argv[3] === "--context");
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
    unparsed = new Set();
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
    if (ast?.unparsed) unparsed.add(path);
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
  // Include edges supplied by the caller, even without component source.
  // One deterministic witness per vertex bounds storage and traversal on
  // shared barrels and cycles. Sensitive paths already propagate Tier 3.
  for (const path of edges.keys()) if (component.test(path)) unparsed.add(path);
  const witnesses = new Map();
  const pending = [...unparsed].filter((path) => pathTier(path) < 3).sort();
  for (const path of pending) witnesses.set(path, path);
  for (const from of pending) {
    for (const to of edges.get(from) ?? []) {
      if (witnesses.has(to)) continue;
      witnesses.set(to, witnesses.get(from));
      pending.push(to);
    }
  }
  return { risks, syntaxOf, gaps, unparsed: witnesses };
}

function crossedGuard(before, after) {
  const positions = new Map();
  for (const [call, guards] of before) {
    if (!positions.has(call)) positions.set(call, new Map());
    const counts = positions.get(call);
    counts.set(guards, (counts.get(guards) ?? 0) + 1);
  }
  for (const [call, guards] of after) {
    const counts = positions.get(call);
    if (!counts) continue;
    if (!counts.has(guards)) return true;
    counts.set(guards, counts.get(guards) - 1);
  }
  // Moving one of several calls can leave both positions occupied.
  // An extra call on the same side alone has no corresponding deficit.
  for (const counts of positions.values()) {
    const changes = [...counts.values()];
    if (changes.some((n) => n < 0) && changes.some((n) => n > 0)) return true;
  }
  return false;
}

function assessChange(change, { risks, syntaxOf, unparsed }, floor, report) {
  const { path, before, after } = change;
  const base = pathTier(path);
  report.add(base, "path", { path });
  if (change.modeChanged) report.add(2, "file-mode", { path });
  if (floor(path) > 1) report.add(floor(path), "override", { path });
  if (unparsed.has(path)) report.missing("unparsed-consumer", unparsed.get(path));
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

// Components are not parsed as JS. Lex just enough to skip comments and
// quoted examples, keeping import(/* ... */ "./file") a static edge.
function componentImports(path, source) {
  if (/\.mdx$/i.test(path)) {
    // MDX prose and fenced examples are not script. Keep ESM blocks only.
    source = source.replace(/^(?:```|~~~)[^\n]*\n[\s\S]*?^(?:```|~~~).*$/gm, "");
    source = [...source.matchAll(/^(?:import|export)(?=\s|[{*'"])[^\n]*(?:\n(?!\s*$).*)*/gm)]
      .map(([block]) => block)
      .join("\n");
  }
  // Keep text nodes together. An apostrophe, URL or glob in markup
  // must not start a JS string or comment spanning the next import.
  // Inline tags can follow words or parentheses. Exclude generic calls
  // and stop text before arrows, import calls and new module statements.
  const markup =
    /<(?!script\b)(?:[a-z][\w.:-]*(?:\s(?:(?!\b(?:import|require)\s*\()[^<>{}])*)?)?>(?!\s*\()(?:(?!=>|\b(?:import|require)\s*[(\/]|[\r\n]\s*(?:import|export)\b)[^<{};])*(?=<\/?[a-z>]|\{)/i;
  const script =
    /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|`(?:\\.|[^`\\])*`|[\w$]+|[^\s]/;
  const tokens = new RegExp(markup.source + "|" + script.source, "gi");
  const imports = [];
  let previous,
    call = false,
    literal,
    dynamic = false;
  for (const [token] of source.matchAll(tokens)) {
    if (token.startsWith("//") || token.startsWith("/*")) continue;
    const quoted = token.startsWith("'") || token.startsWith('"');
    if (call) {
      if (literal === undefined && quoted) {
        literal = token.slice(1, -1);
        continue;
      }
      if (literal !== undefined && (token === ")" || token === ",")) imports.push(literal);
      else dynamic = true;
      call = false;
      literal = undefined;
    }
    if (token === "(" && (previous === "import" || previous === "require")) call = true;
    if (quoted && (previous === "from" || previous === "import")) imports.push(token.slice(1, -1));
    previous = token;
  }
  return { imports, unparsed: true, dynamic: dynamic || call };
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
        context.push({ path, ast: componentImports(path, source) });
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
    modules.forEach((path, i) => {
      // A strip-only runtime can still identify dependencies. Limit the
      // unparsed-consumer gap to targets reachable from this unchanged file.
      const ast =
        parsed[i].error === "typescript-transform-unavailable"
          ? componentImports(path, inputs[i][0])
          : parsed[i];
      context.push({ path, ast });
    });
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
