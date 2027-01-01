import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { detect, settings } from "../teamlead-v2/config.mjs";

// Modules are also called directly here, so keep this machine's own settings and GitHub out of them.
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  PATH: `${import.meta.dirname}/bin:${process.env.PATH}`,
});
import { begin, change, commit, jobs, pass, until, world } from "./world.mjs";

const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const idle = (w) => until("all jobs end", () => jobs(w).every((job) => job.status !== "running"));
/** An agent with the same thread and folder whose commands answer after about a second. */
const hurried = (w, agent) => w.agent(agent.thread, agent.cwd, { ...agent.env, TEAMLEAD_WAIT: "1" });

describe("found while hunting in checks and setup", { concurrency: 4 }, () => {
  test("detected checks do not vanish when the owner switches the main checkout to another branch", async (t) => {
    const w = world(t, {
      files: { "package.json": JSON.stringify({ name: "app", scripts: { test: "sh check.sh" } }) },
    });
    w.git("config", "--unset", "teamlead.check");
    w.git("switch", "-q", "--orphan", "gh-pages");
    w.write({ "index.html": "hi\n" });
    w.git("add", "-A");
    w.git("commit", "-qm", "Site");
    w.git("switch", "-q", "main");
    const { proposal, workers } = await begin(w, [change("a")]);
    assert.match(proposal, /Checks: `npm run test`/);
    w.git("switch", "-q", "gh-pages"); // The owner looks at something else.
    commit(workers.a, { broken: "the checks fail on this\n" });
    const result = await workers.a.try("finish");
    assert.ok(!result.ok, `a broken change was submitted without checks:\n${result.out}`);
    assert.match(result.out, /The checks failed/);
  });

  test("a project that deploys keeps asking the owner when the main checkout is on another branch", (t) => {
    const w = world(t, { github: true });
    w.git("switch", "-q", "-c", "old-branch"); // From before the project deployed anywhere.
    w.pushAsSomeoneElse({ "wrangler.toml": "" });
    w.git("fetch", "-q");
    assert.equal(settings(w.root).land, "ask");
  });

  test("an unfinished merge in the owner's package.json does not crash every command", async (t) => {
    const w = world(t, {
      files: { "package.json": JSON.stringify({ name: "app", scripts: { test: "sh check.sh" } }) },
    });
    w.git("config", "--unset", "teamlead.check");
    const { workers } = await begin(w, [change("a")]);
    w.write({ "package.json": "<<<<<<< HEAD\n{}\n" });
    commit(workers.a, { "a.txt": "a\n" });
    assert.match(await workers.a.tl("finish"), /ready for review/);
  });
});
