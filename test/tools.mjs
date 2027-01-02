// What the tests and their stand-ins need to do on macOS, Linux and Windows alike.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { dirname, join } from "node:path";

export const WINDOWS = process.platform === "win32";

/** The shell for a test. On Windows it is the one that comes with Git, which often has only git.exe on the PATH. */
export const shell = () => (WINDOWS ? (found ??= gitShell()) : "sh");
let found;
function gitShell() {
  const start = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
  for (let dir = start; dir !== dirname(dir); dir = dirname(dir))
    for (const path of [join(dir, "bin/sh.exe"), join(dir, "usr/bin/sh.exe")]) if (fs.existsSync(path)) return path;
  throw new Error(`The tests need the sh.exe of Git for Windows. There is none beside ${start}.`);
}

/** Puts a file in the place of another one in one step. Windows refuses that while somebody reads the other one. */
export function replace(from, to) {
  for (let tries = 0; ; tries++)
    try {
      return fs.renameSync(from, to);
    } catch (error) {
      if (!WINDOWS || tries === 100 || !["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
}
