// Reproduce a shard from the project root, e.g. node .github/tests.mjs windows 3 16.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { globSync } from "node:fs";
import { createInterface } from "node:readline";
import { schedule } from "./schedule.mjs";

const [os, shard, total] = process.argv.slice(2);
const number = Number(shard);
const count = Number(total);
assert(Number.isSafeInteger(number) && number >= 1 && number <= count);
const files = globSync("*.test.mjs", { cwd: "test" }).sort();
const runners = schedule(files, os, count);

async function run(lane, index) {
  console.log(`Process ${index + 1}: estimated ${lane.seconds}s`);
  for (const [file, mask] of lane.files) {
    const label = `[${index + 1} test/${file}]`;
    console.log(`${label} Starting`);
    const child = spawn(process.execPath, ["--test", "--test-reporter=tap", `test/${file}`], {
      env: { ...process.env, TEAMLEAD_TEST_SHARD: `${os}:${mask.join("")}` },
      stdio: ["ignore", "pipe", "inherit"],
      windowsHide: true,
    });
    // Keep concurrent TAP output attributable to the process and file that produced it.
    createInterface({ input: child.stdout }).on("line", (line) => console.log(label, line));
    const [status] = await once(child, "close");
    if (status !== 0) process.exitCode = 1;
  }
}

await Promise.all(runners[number - 1].map(run));
