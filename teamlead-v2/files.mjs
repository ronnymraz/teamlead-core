import { hostname } from "node:os";
import fs from "node:fs";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";

export const hash = (s) => createHash("sha256").update(s).digest("hex");
export function requireThat(ok, reason) {
  if (!ok) throw Error(reason);
}
export function project(cwd = process.cwd()) {
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const root = git("rev-parse", "--show-toplevel");
  const common = git("rev-parse", "--path-format=absolute", "--git-common-dir");
  const primary = git("worktree", "list", "--porcelain").split("\n")[0].slice(9);
  requireThat(
    fs.realpathSync(primary) === fs.realpathSync(root),
    "Run the lead in the primary checkout: " + primary,
  );
  return { root, common };
}
export function safe(root, relative) {
  let p = root;
  for (const part of relative.split("/")) {
    requireThat(/^[a-zA-Z0-9._ -]+$/.test(part) && part !== "." && part !== "..", "Invalid path");
    p = join(p, part);
    requireThat(
      !fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink(),
      "Refusing symbolic link " + p,
    );
  }
  return p;
}
export function read(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}
export const rev = (s) => (s === null ? "new" : hash(s));
export function atomic(file, before, content, mode = 0o600) {
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + randomUUID();
  try {
    fs.writeFileSync(temp, content, { flag: "wx", mode: 0o600, flush: true });
    requireThat(read(file) === before, "Conflict: re-read and merge " + file);
    // A restrictive umask must not strip the original settings file's permissions.
    if (before !== null && mode !== 0o600) fs.chmodSync(temp, mode);
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}
export function locked({ common }, fn) {
  const lock = safe(common, "teamlead-v2.lock");
  const marker = process.pid + "-" + randomUUID();
  const pending = fs.mkdtempSync(lock + "-");
  // Atomic directory rename cannot replace a nonempty lock. Reapers remove only the exact dead owner's marker.
  try {
    fs.writeFileSync(join(pending, marker), hostname(), { flag: "wx", mode: 0o600 });
    if (fs.existsSync(lock)) {
      const [owner] = fs.readdirSync(lock);
      if (owner) {
        const pid = Number(owner.split("-")[0]);
        const host = read(safe(lock, owner));
        requireThat(host !== null, "Writer busy. Re-read and retry.");
        requireThat(
          Number.isSafeInteger(pid) && pid > 0 && host === hostname(),
          "Unknown writer: " + lock,
        );
        try {
          process.kill(pid, 0);
          throw Error("Writer busy. Re-read and retry.");
        } catch (e) {
          if (e.code !== "ESRCH") throw e;
        }
        fs.unlinkSync(join(lock, owner));
      }
      fs.rmdirSync(lock);
    }
    fs.renameSync(pending, lock);
  } catch (error) {
    if (["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code))
      throw Error("Writer busy. Re-read and retry.");
    throw error;
  } finally {
    fs.rmSync(pending, { recursive: true, force: true });
  }
  try {
    return fn();
  } finally {
    fs.unlinkSync(join(lock, marker));
    try {
      fs.rmdirSync(lock);
    } catch (e) {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(e.code)) throw e;
    }
  }
}
function note(root, path) {
  requireThat(
    /^(MEMORY|REFERENCE|(?:topics|sessions|archive)\/[\w. -]+)\.md$/.test(path),
    "Use a memory Markdown path",
  );
  return safe(root, ".teamlead/memory/" + path);
}
export function memory(project, action, path = "MEMORY.md", expected, input) {
  const { root, common } = project,
    file = note(root, path),
    content = read(file);
  const layout = safe(root, ".teamlead/memory/.layout");
  const newLayout = !fs.existsSync(dirname(layout));
  const topic = Number(read(layout)) >= 2;
  if (action === "read") return { path, topic, revision: rev(content), content };
  if (action === "list") {
    const files = ["MEMORY.md", "REFERENCE.md"];
    for (const sub of ["topics", "sessions", "archive"]) {
      const p = safe(root, ".teamlead/memory/" + sub);
      if (fs.existsSync(p))
        for (const entry of fs.readdirSync(p, { withFileTypes: true }))
          if (entry.isFile() && /^[\w. -]+\.md$/.test(entry.name))
            files.push(sub + "/" + entry.name);
    }
    return files.filter((f) => fs.existsSync(note(root, f)));
  }
  requireThat(expected === rev(content), "Conflict: edited since read. Re-read and merge " + path);
  requireThat(typeof input === "string" && input.trim(), "Missing text");
  const dated = path.match(/^sessions\/(\d{4}-?\d{2}-?\d{2})/);
  const now = new Date();
  const today = new Date(now.getTime() - now.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 10)
    .replaceAll("-", "");
  requireThat(
    !path.startsWith("archive/") && (!dated || dated[1].replaceAll("-", "") === today),
    "Historical note is read-only. Create a new digest.",
  );
  if (content !== null && path.startsWith("sessions/"))
    requireThat(
      action === "digest" || action === "preview",
      "Use digest to preserve observations.",
    );
  let next = input;
  if (action === "digest") {
    requireThat(path.startsWith("sessions/"), "Expected a session path");
    const start = "<!-- tl:digest -->",
      end = "<!-- /tl:digest -->";
    const block = start + "\n" + input.trimEnd() + "\n" + end;
    requireThat(!input.includes(start) && !input.includes(end), "Invalid digest");
    if (content === null)
      next = "# Session " + path.slice(9, -3) + "\n\n" + block + "\n\n## Teamlead observations\n";
    else {
      requireThat(
        content.split(start).length === 2 &&
          content.split(end).length === 2 &&
          content.indexOf(start) < content.indexOf(end),
        "Ambiguous digest boundaries",
      );
      const prior = content.slice(content.indexOf(start) + start.length, content.indexOf(end));
      for (const field of [/^Binding: .+$/m, /^Session: .+$/m]) {
        const original = prior.match(field)?.[0];
        requireThat(
          !original || input.match(field)?.[0] === original,
          "Different session. Create a new digest.",
        );
      }
      next =
        content.slice(0, content.indexOf(start)) +
        block +
        content.slice(content.indexOf(end) + end.length);
    }
  } else requireThat(["write", "preview"].includes(action), "Unknown memory operation");
  if (path === "MEMORY.md" && (topic || content === null)) {
    requireThat(
      Buffer.byteLength(next) <= 6144 &&
        next.split("\n").every((l) => !/^[-*] /.test(l) || Buffer.byteLength(l) <= 200),
      "Keep the index under 6144 bytes and bullets within 200 bytes",
    );
  }
  if (action === "preview") return { path, before: content, after: next, revision: expected };
  if (content === next) return { path, revision: expected };
  const backup = content === null ? null : safe(common, "teamlead-v2-backups/" + expected + ".md");
  if (backup && read(backup) === null) atomic(backup, null, content);
  if (newLayout) atomic(layout, null, "2\n");
  atomic(file, content, next);
  return { path, revision: rev(next), backup };
}

// Structured memory and retention records must never follow links or read devices.
export function privateText(file, limit = 1024 * 1024) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  requireThat(
    stat.isFile() &&
      stat.nlink === 1 &&
      stat.size <= limit &&
      (process.platform === "win32" || !(stat.mode & 0o077)),
    "Unsafe private record",
  );
  return read(file);
}

export function privateWrite({ common }, file, before, content) {
  if (before !== null) {
    const backup = safe(common, "teamlead-v2-backups/" + hash(before) + ".json");
    const prior = privateText(backup);
    if (prior === null) atomic(backup, null, before);
    else requireThat(prior === before, "Invalid memory backup");
  }
  atomic(file, before, content);
}

export function prepareCollection({ root }, name) {
  const layout = safe(root, ".teamlead/memory/.layout");
  if (!fs.existsSync(dirname(layout))) atomic(layout, null, "2\n");
  const ignore = safe(root, ".teamlead/memory/" + name + "/.gitignore");
  const before = privateText(ignore);
  if (before === null) atomic(ignore, null, "*\n");
  else requireThat(before === "*\n", "Unexpected private collection ignore rules");
}
