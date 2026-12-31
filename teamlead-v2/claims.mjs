import { execFileSync } from "node:child_process";
import { devNull } from "node:os";
import { randomUUID } from "node:crypto";
import { readdirSync, readlinkSync, lstatSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { atomic, locked, read, requireThat as check, safe } from "./files.mjs";
import { active, current } from "./policy.mjs";
import { validateWritePaths } from "./proposal.mjs";
import { bindingId, projectBoards } from "./sessions.mjs";

const text = (v) => typeof v === "string" && !!v.trim() && v === v.trim();
const fold = (v) => v.normalize("NFD").toUpperCase().toLowerCase().normalize("NFD");

// Resolve the longest existing prefix, including symlinks above a new file.
function localPath(name) {
  try {
    return realpathSync.native(name);
  } catch (error) {
    const parent = path.dirname(name);
    if (error.code !== "ENOENT" || parent === name) throw error;
    check(!lstatSync(name, { throwIfNoEntry: false }), "Unresolved write path alias");
    return path.join(localPath(parent), path.basename(name));
  }
}

function git(root, ...args) {
  return gitWith({ stdio: ["ignore", "pipe", "ignore"] }, root, ...args);
}
function gitWith(options, root, ...args) {
  return execFileSync("git", ["--no-replace-objects", ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 15000,
    maxBuffer: 32 * 1024 * 1024,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      GIT_NO_LAZY_FETCH: "1",
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ALLOW_PROTOCOL: "",
    },
    ...options,
  });
}
// Remote paths need the links from the assigned tree, even in a sparse primary checkout.
function linkedAliases(p, base, cache) {
  if (cache.has(base)) return cache.get(base);
  check(/^[a-f0-9]{40}$/.test(base), "Invalid linked base");
  const run = (...args) => git(p.root, ...args);
  const links = new Map();
  try {
    for (const entry of run("ls-tree", "-rz", base).split("\0")) {
      if (!entry.startsWith("120000 ")) continue;
      const [, oid, name] = /^120000 blob ([a-f0-9]+)\t(.+)$/.exec(entry) ?? [];
      check(name && !name.includes("\ufffd") && !links.has(fold(name)), "Ambiguous linked alias");
      links.set(fold(name), { name, oid });
    }
  } catch {
    throw Error("Cannot verify tracked aliases at linked base");
  }
  // Follow the first link in a name. Git stores a link as text, and ".." after a link
  // leaves the folder that the link names, so it can only be removed once that is known.
  function resolve(name) {
    const rest = name.split("/").filter((part) => part && part !== ".");
    const at = [];
    while (rest.length) {
      const part = rest.shift();
      if (part === "..") {
        check(at.length, "Linked alias outside repository");
        at.pop();
        continue;
      }
      at.push(part);
      const link = links.get(fold(at.join("/")));
      if (!link) continue;
      link.target ??= run("cat-file", "blob", link.oid);
      check(
        text(link.target) &&
          !/[\\:\x00-\x1f\ufffd]/.test(link.target) &&
          !path.posix.isAbsolute(link.target),
        "Unsafe linked alias",
      );
      const next = [...at.slice(0, -1), link.target, ...rest].join("/");
      return { next, found: rest.includes("..") ? undefined : [...at, ...rest].join("/") };
    }
    return { found: at.join("/") };
  }
  const aliases = (name) => {
    if (name === ".") return [""];
    const names = new Set();
    const seen = new Set([fold(name)]);
    const queue = [name];
    const add = (item) => {
      if (seen.has(fold(item))) return;
      seen.add(fold(item));
      queue.push(item);
    };
    for (const item of queue) {
      check(queue.length <= 1024, "Too many linked aliases");
      const { next, found } = resolve(item);
      if (found !== undefined) names.add(fold(found));
      if (next !== undefined) {
        check(fold(next) !== fold(item), "Cyclic linked alias");
        add(next);
        continue;
      }
      if (found)
        for (const [key, link] of links) if (key.startsWith(fold(found) + "/")) add(link.name);
    }
    return [...names];
  };
  cache.set(base, aliases);
  return aliases;
}

const splitPath = (name) => name.split(path.sep === "\\" ? /[\\/]/ : "/");

// Where a write through this link lands, including a target that does not exist yet.
// A link that cannot be followed, such as a loop, cannot be written through. Each link is
// followed before a later "..", which then leaves the folder that the link leads to.
function linkTarget(file) {
  try {
    return realpathSync.native(file);
  } catch (error) {
    if (error.code !== "ENOENT") return;
  }
  let at = path.parse(file).root;
  const rest = splitPath(file.slice(at.length));
  let links = 0;
  while (rest.length) {
    const part = rest.shift();
    if (!part || part === ".") continue;
    if (part === "..") {
      at = path.dirname(at);
      continue;
    }
    const next = path.join(at, part);
    let target;
    try {
      if (lstatSync(next, { throwIfNoEntry: false })?.isSymbolicLink()) target = readlinkSync(next);
    } catch (error) {
      if (error.code === "ENOTDIR") return;
      throw error;
    }
    if (target === undefined) {
      at = next;
      continue;
    }
    // Linux follows at most 40 links and macOS fewer.
    if (++links > 40) return;
    const { root } = path.parse(target);
    if (root) at = path.resolve(at, root);
    rest.unshift(...splitPath(target.slice(root.length)));
  }
  return localPath(at);
}

const isCheckout = (dir) => !!lstatSync(path.join(dir, ".git"), { throwIfNoEntry: false });

// Every link in the approved tree with its text, or undefined if Git cannot supply them all.
function treeLinks(root, base, cache) {
  const key = root + "\0" + base;
  if (cache.has(key)) return cache.get(key);
  let links;
  try {
    const found = git(root, "ls-tree", "-rz", "--full-tree", base)
      .split("\0")
      .filter((entry) => entry.startsWith("120000 "))
      .map((entry) => /^120000 blob ([a-f0-9]+)\t([^]+)$/.exec(entry));
    const input = Buffer.from(found.map(([, oid]) => oid + "\n").join(""));
    const options = { input, stdio: ["pipe", "pipe", "ignore"], encoding: "buffer" };
    const blobs = found.length ? gitWith(options, root, "cat-file", "--batch") : undefined;
    let at = 0;
    links = found.map(([, oid, name]) => {
      const start = blobs.indexOf("\n", at) + 1;
      const [, id, size] = /^(\S+) blob (\d+)\n$/.exec(blobs.toString("utf8", at, start));
      check(id === oid, "Unexpected link");
      at = start + Number(size) + 1;
      const target = blobs.toString("utf8", start, at - 1);
      check(target && !(name + target).includes("\ufffd"), "Ambiguous link");
      return { name, target };
    });
    // Two names that differ only in case are one file on some computers.
    check(new Set(links.map(({ name }) => fold(name))).size === links.length, "Ambiguous link");
  } catch {
    links = undefined;
  }
  cache.set(key, links);
  return links;
}

// An absolute link leads to the same place from every checkout. Only an existing file has
// known contents. A folder, a missing path or a linked worktree could hold another worker's
// files, now or later.
function isFixed(target) {
  if (!statSync(target, { throwIfNoEntry: false })?.isFile()) return false;
  for (let dir = path.dirname(target); ; dir = path.dirname(dir)) {
    if (lstatSync(path.join(dir, ".git"), { throwIfNoEntry: false })?.isFile()) return false;
    if (dir === path.dirname(dir)) return true;
  }
}

// Follows approved links by name. Returns the name inside the repository, or where the first
// link that leaves it leads. A relative one is only known once the checkout is.
function follower(links, checkout) {
  const byName = new Map(links.map((link) => [fold(link.name), link.target]));
  return (name) => {
    const rest = name.split("/");
    const at = [];
    let count = 0;
    while (rest.length) {
      const part = rest.shift();
      if (!part || part === ".") continue;
      if (part === "..") {
        if (!at.length)
          return checkout
            ? { target: linkTarget([path.dirname(checkout), ...rest].join("/")) }
            : { external: true };
        at.pop();
        continue;
      }
      at.push(part);
      const target = byName.get(fold(at.join("/")));
      if (target === undefined) continue;
      if (++count > 40) return;
      if (path.parse(target).root) {
        const file = linkTarget([target, ...rest].join("/"));
        return file && { target: file, external: !isFixed(file) };
      }
      at.pop();
      rest.unshift(...splitPath(target));
    }
    return { inside: at.join("/") };
  };
}

// A worker does not edit the checkout that is inspected here. Git gives it the links of the
// approved commit in a folder that is not known yet. A link can be missing or different in
// this checkout, and one that leaves the repository by a relative path leads elsewhere from
// there. Follow the approved links as they will be, and report each place that a write to
// these names can reach. A place that cannot be known is external.
function approvedAliases(root, base, names, cache) {
  const links = treeLinks(root, base, cache);
  if (!links) return names.map((name) => ({ name, target: path.join(root, name), external: true }));
  const follow = follower(links);
  const under = (dir, name) => !dir || fold(name).startsWith(fold(dir) + "/");
  const found = new Map();
  const visited = new Set();
  const queue = names.map((name) => (name === "." ? "" : name));
  const seen = new Set(queue);
  for (const name of queue) {
    const place = follow(name);
    if (!place) continue;
    found.set(name, place);
    if (place.inside === undefined || visited.has(fold(place.inside))) continue;
    visited.add(fold(place.inside));
    for (const link of links)
      if (!seen.has(link.name) && under(place.inside, link.name)) {
        seen.add(link.name);
        queue.push(link.name);
      }
  }
  const whole = [...found.values()].some((place) => place.inside === "");
  const aliases = [];
  for (const [name, place] of found) {
    if (place.inside !== undefined) {
      if (!names.includes(".") && place.inside !== name)
        aliases.push({ name, target: path.join(root, place.inside) });
      continue;
    }
    check(
      whole || (place.target && inside(root, place.target)),
      "Write path outside repository through the tracked link " +
        name +
        ". Claim paths that do not include it, or the whole repository.",
    );
    aliases.push({ name, target: path.join(root, name), ...place });
  }
  return aliases;
}

const inside = (root, name) => name === root || name.startsWith(root + path.sep);

// Tracked and new files below a folder, without those that Git ignores.
function listFiles(repo, dir) {
  return git(
    repo,
    "--literal-pathspecs",
    "ls-files",
    "--cached",
    "--others",
    "--exclude-standard",
    "-z",
    "--",
    path.relative(repo, dir) || ".",
  )
    .split("\0")
    .filter(Boolean)
    .map((name) => path.resolve(repo, name));
}

// Links and shared files below a claimed directory. A narrower claim refuses links
// that leave the repository. A claim on the whole repository can include them, so
// their targets are claimed too, where another repository could also write.
function nestedAliases(root, name) {
  const found = new Map();
  const visited = new Set();
  // Ignore dependency trees and build outputs, but keep explicitly tracked
  // links inside them. Non-Git fixtures still need filesystem alias checks.
  const indexed = isCheckout(root);
  // Git lists a nested checkout as one entry. Its own index names the files in it.
  function checkout(dir) {
    while (dir !== root && !isCheckout(dir)) dir = path.dirname(dir);
    return dir;
  }
  function visit(dir, whole) {
    if (visited.has(dir)) return;
    visited.add(dir);
    const repo = indexed && checkout(dir);
    const files = indexed
      ? listFiles(repo, dir)
      : readdirSync(dir).map((name) => path.join(dir, name));
    for (const file of files) {
      check(!file.includes("\ufffd"), "Ambiguous local alias");
      const entry = lstatSync(file, { throwIfNoEntry: false });
      if (!entry) continue;
      if (entry.isDirectory()) {
        if (!indexed || (file !== dir && isCheckout(file))) visit(file, whole);
      } else if (entry.isSymbolicLink() || (entry.isFile() && entry.nlink > 1)) {
        const target = whole ? linkTarget(file) : localPath(file);
        if (!target) continue;
        check(whole || inside(root, target), "Write path outside repository");
        found.set(path.relative(root, file).split(path.sep).join("/"), target);
        if (
          entry.isSymbolicLink() &&
          inside(root, target) &&
          lstatSync(target, { throwIfNoEntry: false })?.isDirectory()
        )
          visit(target, whole || target === root);
      }
    }
  }
  const directory = localPath(path.join(root, name));
  check(inside(root, directory), "Write path outside repository");
  if (lstatSync(directory, { throwIfNoEntry: false })?.isDirectory())
    visit(directory, directory === root);
  return [...found].sort(([a], [b]) => (a < b ? -1 : 1));
}

// One file can have several real paths, such as below /System/Volumes/Data on macOS or in a
// bind mount. For a claimed file outside its repository this keeps the exact path, and the
// identity of the file or of the closest existing folder above a missing one. Both are read
// again on every call. They are not saved, because a program that replaces the file would
// otherwise change the claim that a launch compares.
const places = new WeakMap();

function place(file) {
  const missing = [];
  for (let at = file; ; at = path.dirname(at)) {
    const stat = statSync(at, { throwIfNoEntry: false, bigint: true });
    if (stat) return { path: file, id: [stat.dev, stat.ino, ...missing].join("/") };
    missing.unshift(fold(path.basename(at)));
    check(at !== path.dirname(at), "Write path not found: " + file);
  }
}

const literalPaths = (names) => validateWritePaths(names).map((name) => name.replace(/\/$/, ""));

// Linked checkouts of this project share repository-relative ownership even
// when their absolute paths, case rules and host names differ.
function pathClaim(board, assignment, p, cache) {
  if (assignment?.role !== "implementation") return;
  const { repository, writePaths, host, base } = assignment;
  const local = host === board.environment;
  if (writePaths === undefined && local) return;
  const paths = local ? path : /^[a-z]:[\\/]|^\\\\/i.test(repository) ? path.win32 : path.posix;
  check(paths.isAbsolute(repository), "Supply an absolute repository path");
  const root = local ? localPath(repository) : paths.resolve(repository);
  const tracked = !local && p ? linkedAliases(p, assignment.base, cache) : undefined;
  const names = literalPaths(writePaths);
  const aliases = local ? new Map(names.flatMap((name) => nestedAliases(root, name))) : new Map();
  const files = [...new Set([...names, ...aliases.keys()])].map((name) => {
    if (paths === path.win32 && name !== ".")
      check(
        !name
          .replace(/\/$/, "")
          .split("/")
          .some((part) => /[. ]$/.test(part)),
        "Ambiguous Windows alias",
      );
    const file = paths.join(root, name);
    const resolved = aliases.get(name) ?? (local ? localPath(file) : file);
    return entry(name, resolved, aliases.has(name));
  });
  function entry(name, resolved, alias, external) {
    const relative = paths.relative(root, resolved);
    const outside =
      relative === ".." || relative.startsWith(".." + paths.sep) || paths.isAbsolute(relative);
    check(!outside || alias, "Write path outside repository");
    const stat =
      local && !external && statSync(resolved, { throwIfNoEntry: false, bigint: true });
    const found = {
      names: [
        ...new Set([
          fold(name),
          fold(relative.split(paths.sep).join("/")),
          ...(tracked?.(name) ?? []),
        ]),
      ],
      absolute: fold(resolved.split(paths.sep).join("/")),
      ...(stat && stat.isFile() && stat.nlink > 1 && { inode: String(stat.dev) + "/" + stat.ino }),
      ...((external || (outside && stat?.isDirectory())) && { external: true }),
      ...(outside && { outside: true }),
    };
    if (local && outside) places.set(found, place(resolved));
    return found;
  }
  // Fixtures without a commit have no approved links.
  if (local && isCheckout(root) && /^[a-f0-9]{40}$/.test(base))
    for (const { name, target, external } of approvedAliases(root, base, names, cache)) {
      const found = entry(name, target, true, external);
      const known = (file) =>
        file.absolute === found.absolute && file.names.includes(found.names[0]);
      if (external || !files.some(known)) files.push(found);
    }
  return { host, local, root: fold(root), files };
}

const slashed = (name) => name.split(path.sep).join("/");
const within = (root, name) => name === root || name.startsWith(root + "/");

// The same files after the folder that holds them moved.
const relocate = (files, from, to) =>
  files.map((file) =>
    within(from, file.absolute)
      ? { ...file, absolute: to + file.absolute.slice(from.length) }
      : file,
  );

// Only a reservation for another repository records its checkout, or where the primary was.
export const isElsewhere = (attempt) => !!(attempt?.checkout || attempt?.claim?.primary);

// Claims of attempts whose other repository is no longer the checkout at its path. This is
// seen again on every call, so it is neither saved nor part of the claim that a launch compares.
const lost = new WeakSet();

// Folding decides which files could be the same. It also equates folders that a filesystem
// keeps apart, such as "build" and "bu\u0131ld", so it never decides which repository this is.
// One folder can have two real paths, such as below /System/Volumes/Data on macOS.
export function sameFolder(a, b) {
  if (a === b) return true;
  const [x, y] = [a, b].map((name) => statSync(name, { throwIfNoEntry: false, bigint: true }));
  return !!x && !!y && x.dev === y.dev && x.ino === y.ino;
}

// The exact folders of a live claim. A claim does not save them once a checkout moved.
const roots = new WeakMap();

const gitInode = (root) =>
  statSync(path.join(root, ".git"), { throwIfNoEntry: false, bigint: true })?.ino;

// An assignment keeps its path when the operator moves a checkout. The boards move together
// with their primary checkout, so an unresolved attempt that was not reserved for another
// repository holds its files in the primary, wherever that is now. An attempt from before
// this was recorded could be in either place, and holds both.
export function writeClaim(board, assignment, p, cache = new Map()) {
  const claim = currentClaim(board, assignment, p, cache);
  if (claim?.local)
    roots.set(claim, [
      localPath(assignment.repository),
      ...(claim.movedTo ? [localPath(p.root)] : []),
    ]);
  return claim;
}

function currentClaim(board, assignment, p, cache) {
  const claim = pathClaim(board, assignment, p, cache);
  if (!claim?.local || !p) return claim;
  const home = localPath(p.root);
  const repository = localPath(assignment.repository);
  const elsewhere = !sameFolder(repository, home);
  const root = fold(home);
  const primary = slashed(root);
  const attempt = board.tasks?.find((t) => t.id === assignment.id)?.attempts.at(-1);
  if (!active(attempt)) return { ...claim, repository, ...(elsewhere && { primary }) };

  const saved = attempt.claim;
  // A claim from before the exact folder was recorded is still compared with its launch.
  const exact = (!saved || saved.repository) && { repository };
  if (isElsewhere(attempt)) {
    // A link can lead from the other repository to where the primary was.
    const before = saved?.primary;
    const files = [...claim.files];
    if (before && before !== primary)
      for (const file of relocate([...files, ...saved.files], before, primary))
        if (within(primary, file.absolute) && !files.some((known) => same(known, file)))
          files.push(file);
    // A relocated file is not known to be inside the repository.
    const moved = files.length > claim.files.length;
    const held = { ...claim, ...(!moved && exact), files, ...(before && { primary: before }) };
    const { checkout } = attempt;
    if (checkout && String(gitInode(assignment.repository)) !== checkout.ino) lost.add(held);
    return held;
  }
  const before = saved?.root ?? claim.root;
  const stayed = saved?.repository ? sameFolder(saved.repository, home) : before === root;
  if (!elsewhere && stayed) return { ...claim, ...exact };
  const files = [...claim.files];
  if (elsewhere)
    files.push(...pathClaim(board, { ...assignment, repository: p.root }, p, cache).files);
  if (saved) files.push(...relocate(saved.files, slashed(before), primary));
  return { ...claim, movedTo: root, files };
}

function intersects(x, y) {
  return !x || !y || x === y || x.startsWith(y + "/") || y.startsWith(x + "/");
}

const sameRoot = (a, b) =>
  [a.root, a.movedTo].some((root) => root && [b.root, b.movedTo].includes(root)) ||
  !!(a.repository && b.repository && sameFolder(a.repository, b.repository));

// Any file outside the root of one claim could be in the checkout that another one lost.
const reaches = (claim, file, other) =>
  lost.has(other) &&
  (file.external || file.outside || !within(slashed(claim.root), file.absolute));

// Only a claim on another repository records where the primary was.
const isDistinct = (a, b) =>
  a.repository && b.repository
    ? !sameFolder(a.repository, b.repository)
    : !!a.primary !== !!b.primary;

// Whether two roots that fold to the same or to nested names are separate checkouts, so that
// no file inside one can be inside the other. Both have to be at their exact path now. A lost
// or moved checkout, or one inside the other, keeps the comparison of folded names.
function isSeparate(a, b) {
  const [x, y] = [a.repository, b.repository];
  if (!x || !y || lost.has(a) || lost.has(b)) return false;
  const [left, right] = [slashed(a.root), slashed(b.root)];
  if (!within(left, right) && !within(right, left)) return false;
  return (
    !inside(x, y) &&
    !inside(y, x) &&
    [x, y].every((name) => isCheckout(name) && realpathSync.native(name) === name) &&
    !sameFolder(x, y)
  );
}

const physical = (file) => places.get(file)?.id ?? file.inode;

// The names that files outside one claim have in the repository of another, whichever real
// path leads there. Returns a test for whether such a file is one of the other's files.
function entering(claim, other) {
  const names = new Map();
  const folders = roots.get(other) ?? [other.repository ?? other.root];
  for (const file of claim.files) {
    const found = places.get(file);
    if (!found) continue;
    for (let at = found.path; ; at = path.dirname(at)) {
      if (folders.some((root) => sameFolder(at, root)))
        names.set(file, fold(slashed(path.relative(at, found.path))));
      if (names.has(file) || at === path.dirname(at)) break;
    }
  }
  return (file, { names: claimed }) =>
    names.has(file) && claimed.some((name) => intersects(names.get(file), name));
}

export function overlaps(a, b) {
  const local = a.local && b.local;
  const separate = local && isSeparate(a, b);
  const shared = !separate && sameRoot(a, b);
  const distinct = local && (!shared || isDistinct(a, b));
  const [enters, entered] = local ? [entering(a, b), entering(b, a)] : [];
  return a.files.some((x) =>
    b.files.some(
      (y) =>
        ((!a.local || !b.local || shared) &&
          x.names.some((left) => y.names.some((right) => intersects(left, right)))) ||
        ((a.host === b.host || local) &&
          (!separate || x.outside || y.outside) &&
          intersects(x.absolute, y.absolute)) ||
        (physical(x) && physical(y) && intersects(physical(x), physical(y))) ||
        (local && (enters(x, y) || entered(y, x))) ||
        // Files in a linked folder outside the repository are not listed, and some links
        // lead to a place that is only known in the worker checkout. They could be shared
        // with any other repository on this computer.
        (distinct &&
          (x.external || y.external || reaches(a, x, b) || reaches(b, y, a))),
    ),
  );
}

// Files that Git ignores one by one, such as local settings, and folders that are ignored as
// a whole, such as dependencies and build outputs. Git lists the files below a folder that
// no rule names. Some tools create a folder with rules that ignore all of it.
function ignoredFiles(repo) {
  const args = ["--others", "--ignored", "--exclude-standard", "--directory", "-z"];
  const list = git(repo, "ls-files", ...args).split("\0").filter(Boolean).sort();
  const listed = new Set(list);
  const files = [];
  const folders = [];
  let folder;
  for (const [i, name] of list.entries()) {
    if (folder && name.startsWith(folder)) continue;
    if (!name.endsWith("/")) files.push(path.resolve(repo, name));
    else if (listed.has(name + ".gitignore") || !list[i + 1]?.startsWith(name)) {
      folder = name;
      folders.push(path.resolve(repo, name));
    }
  }
  return { files, folders };
}

// Follow the declared names in the checkout that a worker edits. Setup can add links there
// that Git ignores, and a file can be replaced before it is staged or committed, so neither
// the approved commit nor the status shows where a write lands. Every place must be one that
// the claim holds. A claim on the whole repository also holds the places outside it that its
// approved links lead to. Returns those as a claim to compare with other work, if any.
export function checkoutClaim(claim, checkout, writePaths, head) {
  const holds = (name) =>
    claim.files.some((file) =>
      file.names.some((held) => !held || held === fold(name) || fold(name).startsWith(held + "/")),
    );
  const relative = (file) => slashed(path.relative(checkout, file));
  const links = treeLinks(checkout, head, new Map());
  const follow = links && follower(links, checkout);
  const outside = new Map();
  const linked = new Map();
  const visited = new Set();
  const ignored = new Map();
  const refuse = (name, reason) => {
    throw Error(
      "The write path " +
        name +
        " in the child checkout " +
        reason +
        ". Stop the child before it edits files. Replace that path with an independent file, then check the checkout again.",
    );
  };

  function visitFile(file, stat) {
    if (!stat?.isFile() || stat.nlink === 1n) return;
    const id = stat.dev + "/" + stat.ino;
    if (!linked.has(id)) linked.set(id, { file, count: stat.nlink, names: new Set() });
    // Two spellings of one name are not two links.
    linked.get(id).names.add(fold(file));
  }
  function land(name, target) {
    if (!target) return; // Nothing can be written through a link that cannot be followed.
    if (!inside(checkout, target)) {
      // Only an unchanged approved link leads where the approved commit does.
      if (!holds("") || follow?.(name)?.target !== target)
        refuse(name, "leads to " + target + ", which is not part of the approved claim");
      outside.set(name, target);
      return;
    }
    if (!holds(relative(target)))
      refuse(name, "leads to " + relative(target) + ", which is not part of the approved claim");
    const stat = lstatSync(target, { throwIfNoEntry: false, bigint: true });
    if (stat?.isDirectory()) visit(target);
    else visitFile(target, stat);
  }
  function visit(dir) {
    if (visited.has(dir)) return;
    visited.add(dir);
    let repo = dir;
    while (repo !== checkout && !isCheckout(repo)) repo = path.dirname(repo);
    if (!ignored.has(repo)) ignored.set(repo, ignoredFiles(repo));
    const { files, folders } = ignored.get(repo);
    // An ignored folder is only inspected if it was declared, and then completely.
    const found = folders.some((folder) => inside(folder, dir))
      ? readdirSync(dir)
          .filter((name) => name !== ".git")
          .map((name) => path.join(dir, name))
      : [...listFiles(repo, dir), ...files.filter((file) => inside(dir, file))];
    for (const file of found) {
      check(!file.includes("\ufffd"), "Ambiguous local alias");
      const stat = lstatSync(file, { throwIfNoEntry: false, bigint: true });
      if (stat?.isSymbolicLink()) land(relative(file), linkTarget(file));
      else if (stat?.isDirectory()) visit(file);
      else visitFile(file, stat);
    }
  }
  for (const name of literalPaths(writePaths)) land(name, linkTarget(path.join(checkout, name)));
  for (const { file, count, names } of linked.values())
    if (BigInt(names.size) !== count)
      refuse(
        relative(file),
        "is a hard link that shares its content with a file outside the approved claim",
      );
  if (!outside.size) return;
  const files = [...outside].map(([name, target]) => {
    const file = {
      names: [fold(name)],
      absolute: fold(slashed(target)),
      ...(!isFixed(target) && { external: true }),
      outside: true,
    };
    places.set(file, place(target));
    return file;
  });
  return { ...claim, files };
}

// Boards are the sole durable seat/path ledger. The only extra state is the
// connection fence, changed at the primary checkout under the same writer lock.
function scheduler(p, environment) {
  check(p?.common && p.root, "Linked host needs the primary scheduler");
  const file = safe(p.common, "teamlead-v2-hosts.json");
  const before = read(file);
  const root = realpathSync.native(p.root);
  const { dev, ino } = statSync(p.common, { bigint: true });
  const authority = { root, dev: String(dev), ino: String(ino) };
  let registry;
  try {
    registry = before === null ? { environment, authority, hosts: [] } : JSON.parse(before);
  } catch {
    throw Error("Invalid scheduler registry. Restore verified host metadata before reconnecting.");
  }
  check(same(registry?.authority, authority), "Copied scheduler is not authoritative");
  check(
    text(environment) &&
      registry.environment === environment &&
      Array.isArray(registry.hosts) &&
      registry.hosts.every(
        (row) =>
          text(row.host) &&
          row.host !== environment &&
          text(row.epoch) &&
          typeof row.connected === "boolean",
      ) &&
      new Set(registry.hosts.map((row) => row.host)).size === registry.hosts.length,
    "Invalid scheduler or host identity",
  );
  return { file, before, registry };
}

function connection(registry, host) {
  check(text(host) && host !== registry.environment, "Specify a distinct linked host ID");
  return registry.hosts.find((row) => row.host === host) ?? { host, epoch: null, connected: false };
}

function observations(p, host) {
  return projectBoards(p.root).flatMap((s) =>
    s.tasks.flatMap((t) => {
      const a = current(t);
      if (!active(a) || a.host !== host) return [];
      return [
        {
          binding: bindingId(s),
          session: s.history[0].at,
          revision: s.revision,
          id: t.id,
          attempt: a.key,
          state: a.state,
          taskId: a.taskId ?? null,
          remoteChild: a.remoteChild ?? null,
          runId: a.runId ?? null,
          followups: a.followups ?? [],
          target: a.target,
          base: a.base,
        },
      ];
    }),
  );
}

export function hostStatus(p, { environment, host }) {
  return {
    environment,
    ...connection(scheduler(p, environment).registry, host),
    attempts: observations(p, host),
  };
}

// Caller supplies independently reconciled native observations. A disconnect
// must still be recordable if a board cannot be read.
export function updateHost(
  p,
  { environment, host, epoch, connected, attempts, link, signals = [] },
) {
  return locked(p, () => {
    const { file, before, registry } = scheduler(p, environment);
    const state = connection(registry, host);
    check(epoch === state.epoch, "Stale host epoch");
    check(typeof connected === "boolean", "Supply host connection state");
    if (connected) {
      const live = observations(p, host);
      check(
        link?.environmentId === host &&
          link.status === "reachable" &&
          link.epoch === epoch &&
          same(live, attempts) &&
          Array.isArray(signals) &&
          live.every(
            (a) =>
              ["running", "waiting"].includes(a.state) &&
              text(a.taskId) &&
              a.remoteChild?.environmentId === host &&
              text(a.remoteChild.threadId) &&
              [a, ...a.followups]
                .filter((run) => !run.outcome)
                .every((run) => {
                  const matches = signals.filter((signal) => signal?.taskId === run.taskId);
                  const [n] = matches;
                  return (
                    matches.length === 1 &&
                    n.epoch === epoch &&
                    n.remoteChild?.environmentId === host &&
                    n.remoteChild.threadId === a.remoteChild.threadId &&
                    !n.childThreadId &&
                    (n.childRunId === null || n.childRunId === run.runId) &&
                    ["running", "waiting"].includes(n.status) &&
                    n.workState === "working"
                  );
                }),
          ),
        "Reconcile linked host attempts before reconnecting",
      );
    }
    const next = { host, epoch: randomUUID(), connected };
    registry.hosts = [...registry.hosts.filter((row) => row.host !== host), next];
    atomic(file, before, JSON.stringify(registry) + "\n");
    return { environment, ...next };
  });
}

export function hostEpoch(p, environment, host) {
  if (environment === host) return null;
  const { registry } = scheduler(p, environment);
  const state = connection(registry, host);
  check(state.connected, "Linked host disconnected. Reconcile before scheduling.");
  return state.epoch;
}
