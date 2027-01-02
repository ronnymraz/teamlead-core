// Node's --test-shard divides files. The pull request tests alone account for a quarter of the cases.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { globSync } from "node:fs";

const [shard, total] = process.argv.slice(2).map(Number);
assert(Number.isSafeInteger(shard) && Number.isSafeInteger(total) && shard >= 1 && shard <= total);

// Only files using test/suite.mjs can split their cases. New files run whole on one runner.
const split = new Set([
  "config",
  "docs",
  "flow",
  "grok",
  "install",
  "jobs",
  "land",
  "lead",
  "pulls",
  "recover",
  "store",
  "windows-jobs",
  "windows-paths",
  "world",
]);
const files = globSync("*.test.mjs", { cwd: "test" }).sort();
assert(files.length, "No test files found");
for (const [i, file] of files.entries()) {
  const env = { ...process.env };
  if (split.has(file.slice(0, -".test.mjs".length))) {
    // Rotate the first runner for each file so the same runners don't always get the extra cases.
    const first = (2 * i) % total;
    env.TEAMLEAD_TEST_SHARD = `${(shard - 1 + total - first) % total}/${total}`;
  } else if (i % total !== shard - 1) continue;

  console.log(`Running test/${file}`);
  const args = ["--test", "--test-concurrency=1", "--test-reporter=tap", `test/${file}`];
  const result = spawnSync(process.execPath, args, { env, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = result.status ?? 1;
}
