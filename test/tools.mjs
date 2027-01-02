// What the tests and their stand-ins need to do on macOS, Linux and Windows alike.
import * as child from "node:child_process";
import fs from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
export { replace } from "../teamlead-v2/store.mjs";

// A hidden parent does not hide its children on Windows. Cover the test harness and
// the programs it builds as well as the individual tests.
const hidden = (run) => (command, args, options) => run(command, args, { ...options, windowsHide: true });
export const spawn = hidden(child.spawn);
export const spawnSync = hidden(child.spawnSync);
export const execFileSync = hidden(child.execFileSync);
export const execAsync = hidden(promisify(child.execFile));

export const WINDOWS = process.platform === "win32";

/** On macOS /usr/bin/git runs the developer tool selector on every call. Ask it once, only for that Git. */
export function linkSystemGit(dir) {
  if (process.platform !== "darwin") return;
  const options = { encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir } };
  if (execFileSync("/usr/bin/which", ["git"], options).trim() !== "/usr/bin/git") return;
  const git = execFileSync("/usr/bin/xcrun", ["--find", "git"], options).trim();
  fs.symlinkSync(git, join(dir, "git"));
}

/** The shell for a test. On Windows it is the one that comes with Git, which often has only git.exe on the PATH. */
export const shell = () => (WINDOWS ? (found ??= gitShell()) : "sh");
let found;
function gitShell() {
  const start = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
  for (let dir = start; dir !== dirname(dir); dir = dirname(dir))
    for (const path of [join(dir, "bin/sh.exe"), join(dir, "usr/bin/sh.exe")]) if (fs.existsSync(path)) return path;
  throw new Error(`The tests need the sh.exe of Git for Windows. There is none beside ${start}.`);
}
