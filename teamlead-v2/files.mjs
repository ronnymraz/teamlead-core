import fs from "node:fs";
import { join, dirname, resolve } from "node:path";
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
export function atomic(file, before, content) {
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + randomUUID();
  try {
    fs.writeFileSync(temp, content, { flag: "wx", mode: 0o600, flush: true });
    requireThat(read(file) === before, "Conflict: re-read and merge " + file);
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}
export function locked({ common }, fn) {
  const lock = join(common, "teamlead-v2.lock");
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
  } catch (e) {
    if (e.code === "EEXIST") throw Error("Writer busy. Re-read and retry. Lock: " + lock);
    throw e;
  }
  try {
    return fn();
  } finally {
    fs.unlinkSync(lock);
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
  const topic = Number(read(safe(root, ".teamlead/memory/.layout"))) >= 2;
  if (action === "read") return { path, topic, revision: rev(content), content };
  if (action === "list") {
    const files = ["MEMORY.md", "REFERENCE.md"];
    for (const sub of ["topics", "sessions", "archive"]) {
      const p = safe(root, ".teamlead/memory/" + sub);
      if (fs.existsSync(p))
        for (const f of fs.readdirSync(p)) if (/^[\w. -]+\.md$/.test(f)) files.push(sub + "/" + f);
    }
    return files.filter((f) => fs.existsSync(note(root, f)));
  }
  requireThat(expected === rev(content), "Conflict: edited since read. Re-read and merge " + path);
  requireThat(typeof input === "string" && input.trim(), "Missing text");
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
  const backup = content === null ? null : resolve(common, "teamlead-v2-backups", expected + ".md");
  if (backup && read(backup) === null) atomic(backup, null, content);
  atomic(file, content, next);
  return { path, revision: rev(next), backup };
}
