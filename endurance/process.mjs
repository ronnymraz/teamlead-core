// Preload only in disposable CLI processes. Keep measurements off the CLI's JSON channel.
import fs from "node:fs";
import { basename } from "node:path";

let reported = false;
function flushUsage() {
  if (reported) return;
  reported = true;
  try {
    fs.writeSync(3, JSON.stringify(process.resourceUsage()));
  } catch {
    // Standard fd 3 may be absent outside measured fixture invocations.
  }
}

process.on("exit", flushUsage);

if (process.env.ENDURANCE_CLOCK_MS !== undefined) {
  const fixed = Number(process.env.ENDURANCE_CLOCK_MS);
  if (Number.isFinite(fixed)) {
    const RealDate = Date;
    function SimDate(...args) {
      if (!new.target) return new RealDate(fixed).toString();
      return args.length === 0 ? new RealDate(fixed) : new RealDate(...args);
    }
    Object.setPrototypeOf(SimDate, RealDate);
    SimDate.prototype = RealDate.prototype;
    SimDate.now = () => fixed;
    globalThis.Date = SimDate;
  }
}

if (process.env.INTERRUPT_BOARD) {
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (basename(to) !== "board.json") return rename(from, to);
    fs.writeSync(1, "locked");
    fs.readFileSync(4);
    rename(from, to);
    process.exit(77); // Committed board, no phase hint, lock cleanup or reply.
  };
} else if (process.env.ENDURANCE_CRASH) {
  const [mode, target, nthRaw = "1"] = process.env.ENDURANCE_CRASH.split(":");
  const nth = Number(nthRaw);
  const wait = process.env.ENDURANCE_CRASH_WAIT === "1";
  const sigkill = process.env.ENDURANCE_CRASH_SIGKILL === "1";
  const rename = fs.renameSync;
  let seen = 0;
  const terminate = (code) => {
    if (sigkill) {
      flushUsage();
      process.kill(process.pid, "SIGKILL");
    }
    process.exit(code);
  };
  fs.renameSync = (from, to) => {
    const name = basename(to);
    const matches =
      name !== "teamlead-v2.lock" && (target === "*" ? !to.endsWith(".lock") : name === target);
    if (!matches || ++seen !== nth) return rename(from, to);
    if (wait) {
      fs.writeSync(1, "locked");
      fs.readFileSync(4);
    }
    if (mode === "before") terminate(78);
    const result = rename(from, to);
    if (mode === "after") terminate(77);
    return result;
  };
}
