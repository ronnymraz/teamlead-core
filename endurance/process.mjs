// Preload only in disposable CLI processes. Keep measurements off the CLI's JSON channel.
import fs from "node:fs";
import { basename } from "node:path";

process.on("exit", () => fs.writeSync(3, JSON.stringify(process.resourceUsage())));

if (process.env.INTERRUPT_BOARD) {
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (basename(to) !== "board.json") return rename(from, to);
    fs.writeSync(1, "locked");
    fs.readFileSync(4);
    rename(from, to);
    process.exit(77); // Committed board, no phase hint, lock cleanup or reply.
  };
}
