// Background deletion only sees folders already moved aside. A busy one gets another chance on the next sweep.
import fs from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { ASIDE } from "./store.mjs";

const busy = (error) => ["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"].includes(error.code);

/** Move first. In particular, never let Git try to delete a checkout piecemeal when an open handle prevents a move. */
export function move(dir, place) {
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(dir, place);
      return;
    } catch (error) {
      if (!busy(error) || attempt === 5) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * attempt);
    }
  }
}

function remove(path) {
  const stat = fs.lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  // lstat sees junctions as links too. Do not descend into them or change permissions through them.
  if (stat.isDirectory()) {
    if ((stat.mode & 0o700) !== 0o700) fs.chmodSync(path, 0o700);
    for (const name of fs.readdirSync(path)) remove(join(path, name));
    fs.rmdirSync(path);
  } else {
    try {
      fs.unlinkSync(path);
    } catch (error) {
      // Windows rejects unlink of a readonly file. Package managers may share a hard link with another checkout.
      if (process.platform !== "win32" || !stat.isFile() || stat.nlink !== 1 || stat.mode & 0o200 || !busy(error))
        throw error;
      fs.chmodSync(path, 0o600);
      fs.unlinkSync(path);
    }
  }
}

export async function cleanup(paths) {
  for (const path of paths) {
    for (let attempt = 1; ; attempt++) {
      try {
        remove(path);
        break;
      } catch (error) {
        // Another sweep may have removed a child between lstat and unlink.
        if ((!busy(error) && error.code !== "ENOENT") || attempt === 5) break;
        await sleep(50 * attempt);
      }
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  await cleanup(process.argv.slice(2).filter((path) => ASIDE.test(basename(path))));
