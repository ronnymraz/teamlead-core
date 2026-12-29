import { execFileSync } from "node:child_process";
import { devNull } from "node:os";
import { randomUUID } from "node:crypto";
import { readdirSync, lstatSync, realpathSync, statSync } from "node:fs";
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
  return execFileSync("git", ["--no-replace-objects", ...args], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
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
  function resolve(name) {
    const parts = name.split("/");
    for (let i = 0; i < parts.length; i++) {
      const link = links.get(fold(parts.slice(0, i + 1).join("/")));
      if (!link) continue;
      link.target ??= run("cat-file", "blob", link.oid);
      check(
        text(link.target) &&
          !/[\\:\x00-\x1f\ufffd]/.test(link.target) &&
          !path.posix.isAbsolute(link.target),
        "Unsafe linked alias",
      );
      const target = path.posix.join(
        path.posix.dirname(link.name),
        link.target,
        ...parts.slice(i + 1),
      );
      check(target !== ".." && !target.startsWith("../"), "Linked alias outside repository");
      return target;
    }
  }
  const aliases = (name) => {
    const names = new Set([fold(name)]);
    if (name === ".") return [""];
    const queue = [name];
    for (const item of queue) {
      check(queue.length <= 1024, "Too many linked aliases");
      const next = resolve(item);
      if (next !== undefined) {
        check(fold(next) !== fold(item), "Cyclic linked alias");
        if (!names.has(fold(next))) {
          names.add(fold(next));
          queue.push(next);
        }
        continue;
      }
      for (const [key, link] of links) {
        if (key.startsWith(fold(item) + "/") && !names.has(key)) {
          names.add(key);
          queue.push(link.name);
        }
      }
    }
    return [...names];
  };
  cache.set(base, aliases);
  return aliases;
}

function nestedAliases(root, name) {
  const found = [];
  const visited = new Set();
  function visit(dir) {
    if (visited.has(dir)) return;
    visited.add(dir);
    // Ignore dependency trees and build outputs, but keep explicitly tracked
    // links inside them. Non-Git fixtures still need filesystem alias checks.
    const indexed = lstatSync(path.join(root, ".git"), { throwIfNoEntry: false });
    const files = indexed
      ? git(
          root,
          "--literal-pathspecs",
          "ls-files",
          "--cached",
          "--others",
          "--exclude-standard",
          "-z",
          "--",
          path.relative(root, dir),
        )
          .split("\0")
          .filter(Boolean)
          .map((name) => path.join(root, name))
      : readdirSync(dir).map((name) => path.join(dir, name));
    for (const file of files) {
      check(!file.includes("\ufffd"), "Ambiguous local alias");
      const entry = lstatSync(file, { throwIfNoEntry: false });
      if (!entry) continue;
      if (!indexed && entry.isDirectory()) visit(file);
      else if (entry.isSymbolicLink() || (entry.isFile() && entry.nlink > 1)) {
        found.push(path.relative(root, file).split(path.sep).join("/"));
        if (entry.isSymbolicLink()) {
          const target = localPath(file);
          const rel = path.relative(root, target);
          check(
            rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel),
            "Write path outside repository",
          );
          if (rel && lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) visit(target);
        }
      }
    }
  }
  if (name !== ".") {
    const directory = localPath(path.join(root, name));
    const rel = path.relative(root, directory);
    check(
      rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel),
      "Write path outside repository",
    );
    if (rel && lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) visit(directory);
  }
  return found.sort();
}

// Linked checkouts of this project share repository-relative ownership even
// when their absolute paths, case rules and host names differ.
export function writeClaim(board, assignment, p, cache = new Map()) {
  if (assignment?.role !== "implementation") return;
  const { repository, writePaths, host } = assignment;
  const local = host === board.environment;
  if (writePaths === undefined && local) return;
  const paths = local ? path : /^[a-z]:[\\/]|^\\\\/i.test(repository) ? path.win32 : path.posix;
  check(paths.isAbsolute(repository), "Supply an absolute repository path");
  const root = local ? localPath(repository) : paths.resolve(repository);
  const tracked = !local && p ? linkedAliases(p, assignment.base, cache) : undefined;
  const names = validateWritePaths(writePaths).map((name) => name.replace(/\/$/, ""));
  const pathsToCheck = local
    ? [...names, ...names.flatMap((name) => nestedAliases(root, name))]
    : names;
  const files = pathsToCheck.map((name) => {
    if (paths === path.win32 && name !== ".")
      check(
        !name
          .replace(/\/$/, "")
          .split("/")
          .some((part) => /[. ]$/.test(part)),
        "Ambiguous Windows alias",
      );
    const file = paths.join(root, name);
    const resolved = local ? localPath(file) : file;
    const relative = paths.relative(root, resolved);
    check(
      relative !== ".." && !relative.startsWith(".." + paths.sep) && !paths.isAbsolute(relative),
      "Write path outside repository",
    );
    const stat = local && statSync(resolved, { throwIfNoEntry: false, bigint: true });
    return {
      names: [
        ...new Set([
          fold(name),
          fold(relative.split(paths.sep).join("/")),
          ...(tracked?.(name) ?? []),
        ]),
      ],
      absolute: fold(resolved.split(paths.sep).join("/")),
      ...(stat && stat.isFile() && stat.nlink > 1 && { inode: String(stat.dev) + "/" + stat.ino }),
    };
  });
  return { host, local, root: fold(root), files };
}

function intersects(x, y) {
  return !x || !y || x === y || x.startsWith(y + "/") || y.startsWith(x + "/");
}

export function overlaps(a, b) {
  return a.files.some((x) =>
    b.files.some(
      (y) =>
        ((!a.local || !b.local || a.root === b.root) &&
          x.names.some((left) => y.names.some((right) => intersects(left, right)))) ||
        ((a.host === b.host || (a.local && b.local)) && intersects(x.absolute, y.absolute)) ||
        (x.inode && x.inode === y.inode),
    ),
  );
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
