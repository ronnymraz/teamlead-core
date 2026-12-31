import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { evaluationBrief, reviewBrief, workerBrief } from "../../teamlead-v2/review-brief.mjs";

test("temporary project skill prints the actual eval prompts without starting a board", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "brief-parity-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const options = { cwd, encoding: "utf8", env: { HOME: cwd, PATH: process.env.PATH } };
  execFileSync("git", ["init", "-q"], options);
  const install = resolve(import.meta.dirname, "../../install.mjs");
  execFileSync(process.execPath, [install, cwd], options);
  const cli = join(cwd, ".agents/skills/teamlead-v2/tl.mjs");
  for (const [role, brief] of [["review", reviewBrief], ["evaluation", evaluationBrief], ["worker", workerBrief]]) {
    const text = execFileSync(process.execPath, [cli, "brief", role], options);
    assert.equal(text, brief() + "\n");
  }
  for (const args of [[], ["bogus"], ["review", "extra"]]) {
    const invalid = spawnSync(process.execPath, [cli, "brief", ...args], options);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /brief review|brief worker/);
    assert.equal(invalid.stdout, "");
  }
  assert.equal(existsSync(join(cwd, ".teamlead/v2/board.json")), false);
});
