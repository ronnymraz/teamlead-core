import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { describe, test } from "./suite.mjs";
import { fileURLToPath } from "node:url";
import { begin, calls, change, commit, direct, hurried, jobs, pass, world } from "./world.mjs";

const prose = change("guide", { files: ["README.md", "GROK-BOT.md", "CONTRIBUTING", "docs/first steps.txt"] });
const checks = (w) => jobs(w).filter((job) => job.kind === "check");

describe("documentation changes", { concurrency: 4 }, () => {
  test("a prose plan waits for approval and lands locally without a suite or reviewer", async (t) => {
    const w = world(t);
    await w.lead.tl("plan", { goal: "Help new users", changes: [prose] });
    assert.equal(w.run().phase, "draft");
    const [call] = calls(await w.lead.tl(["approve", "yes"]));
    const worker = await w.lead.launch(call);
    commit(worker, Object.fromEntries(prose.files.map((path) => [path, "Getting started\n"])));
    const result = await worker.tl("finish");
    assert.deepEqual(calls(result), []);
    assert.deepEqual(checks(w), []);
    assert.match(result, /is done/);
    assert.equal(w.change("guide").checked, null);
    w.write({ "README.md": "Uncommitted draft\n" });
    assert.match(await w.lead.tl("go"), /would overwrite files/);
    fs.unlinkSync(join(w.root, "README.md"));
    const report = await w.lead.tl("go");
    assert.match(report, /FINISHED/);
    assert.doesNotMatch(report, /reviewed by/);
    assert.equal(w.landed("README.md"), "Getting started");
    assert.deepEqual(checks(w), []);
  });

  test("a CMake file in the docs folder can fail the checks and needs review", async (t) => {
    const file = "docs/CMakeLists.txt";
    const w = world(t, { files: { [file]: "# Initial\n" }, settings: { check: `! grep -q BROKEN ${file}` } });
    const { guide } = (await begin(w, [prose])).workers;
    commit(guide, { [file]: "BROKEN\n" });
    await guide.refuses("finish", /checks failed/);
    commit(guide, { [file]: "project(Help)\n" });
    assert.match(await guide.tl("finish"), /ready for review.*checks passed/);
  });

  test("a docs PR can use what the checks build when the pre-push hook needs it", async (t) => {
    const w = world(t, { github: true, files: { ".gitignore": "built\n" }, settings: { check: "touch built" } });
    w.beforePush("test -e built");
    const { guide } = (await begin(w, [prose])).workers;
    commit(guide, { "README.md": "Hello\n" });
    assert.match(await guide.tl("finish"), /is done/);
    assert.deepEqual(checks(w), []);
    w.github((state) => (state.during = { "pr create": "sleep 2", "pr merge": "sleep 2" }));
    const out = await hurried(w.lead).goToResult({ fails: "hook" });
    assert.match(out, /FINISHED/);
    assert.deepEqual(calls(out), [{ tool: "link_pull_request", input: { url: "https://github.com/acme/app/pull/1" } }]);
    assert.equal(jobs(w).find((job) => job.kind === "hook").number, 2);
    assert.equal(checks(w).length, 1);
    assert.match(w.github().pulls[0].body, /touch built.*passed on/);
  });

  test("a hook that still refuses after a build blocks a direct push", async (t) => {
    const w = world(t, { github: true, settings: { land: "push" } });
    w.beforePush("echo 'release frozen'; exit 1");
    const { guide } = (await begin(w, [prose])).workers;
    commit(guide, { "README.md": "Hello\n" });
    assert.match(await guide.tl("finish"), /is done/);
    assert.match(await w.lead.goToResult({ fails: "hook" }), /Running the pre-push hook .* failed:\nrelease frozen/);
    assert.equal(checks(w).length, 1);
    assert.equal(jobs(w).find((entry) => entry.kind === "hook").number, 2);
    assert.equal(w.change("guide").state, "passed");
    w.git("fetch", "-q");
    assert.throws(() => w.landed("README.md", "origin/main"));
  });

  test("a PR keeps hooks and owner approval, even on a second push", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    w.beforePush("grep Hello README.md");
    w.github((state) => (state.strict = true));
    const { guide, help } = (await begin(w, [prose, change("help", { files: ["docs/guides"] })])).workers;
    commit(help, { "docs/guides/help.md": "Start here\n" });
    assert.match(await help.tl("finish"), /is done/);
    commit(guide, { "README.md": "Hello\n" });
    assert.match(await guide.tl("finish"), /is done/);
    assert.match(await w.lead.goToResult(), /Ready for the owner/);
    const first = w.run().landings[0].commit;
    assert.doesNotMatch(w.git("log", "-1", "--format=%B", first), /Reviewed-By:/);
    w.pushAsSomeoneElse({ "elsewhere.js": "unrelated\n" });
    assert.match(await w.lead.goToResult(), /Ready for the owner/);
    assert.notEqual(w.run().landings[0].commit, first);
    assert.equal(jobs(w).filter((entry) => entry.kind === "hook" && entry.status === "passed").length, 2);
    const [pull] = w.github().pulls;
    assert.equal(pull.state, "OPEN");
    assert.match(pull.body, /Documentation only.*skipped/);
    assert.doesNotMatch(pull.body, /passed on|reviewed by/);
    w.mergePull(1, undefined, "--squash");
    assert.match(await w.lead.tl("go"), /FINISHED/);
    assert.deepEqual(checks(w), []);
  });

  test("a docs PR still waits for GitHub and verifies code arriving during the merge", async (t) => {
    const w = world(t, { github: true });
    const { guide } = (await begin(w, [prose])).workers;
    commit(guide, { "README.md": "Hello\n" });
    assert.match(await guide.tl("finish"), /is done/);
    w.github((state) => (state.status = "BLOCKED"));
    assert.match(await w.lead.goToResult(), /requires an approving review/);
    assert.deepEqual(checks(w), []);
    w.commitAsOwner({ "new.js": "code\n" });
    w.git("push", "-q", "origin", "HEAD:refs/heads/other");
    w.github((state) => Object.assign(state, { status: "CLEAN", beforeMerge: w.git("rev-parse", "HEAD") }));
    assert.match(await w.lead.goToResult(), /FINISHED/);
    assert.equal(checks(w).length, 1);
  });

  test("a changed submission and a retry are checked against the whole diff", async (t) => {
    const w = world(t);
    const { guide } = (await begin(w, [prose])).workers;
    commit(guide, { "README.md": "Hello\n" });
    assert.match(await guide.tl("finish"), /is done/);
    commit(guide, { "app.js": "code\n" });
    assert.match(await guide.tl("finish"), /ready for review.*checks passed/);
    await direct(w, "guide", "Revise the greeting.");
    commit(guide, { "README.md": "Welcome\n" });
    assert.match(await guide.tl("finish"), /ready for review.*checks passed/);
    assert.equal(checks(w).length, 2);
  });

  test("code hidden in a second docs task triggers both worker and combined checks", async (t) => {
    const w = world(t, { github: true });
    const { guide, other } = (await begin(w, [prose, change("other", { files: ["docs/help.md"] })])).workers;
    commit(guide, { "README.md": "Hello\n" });
    assert.match(await guide.tl("finish"), /is done/);
    await pass(other, { "docs/help.md": "Hello\n", "app.js": "code\n" });
    assert.ok(w.change("other").checked);
    assert.equal(checks(w).length, 1);
    assert.match(await w.lead.goToResult(), /FINISHED/);
    assert.equal(checks(w).length, 2);
    const [pull] = w.github().pulls;
    assert.match(pull.body, /Change other.*reviewed by/);
    assert.doesNotMatch(pull.body, /Change guide.*reviewed by|skipped/);
    assert.match(pull.body, /passed on/);
  });

  test("a retry that removes the code no longer credits the old review", async (t) => {
    const w = world(t, { github: true });
    const { guide } = (await begin(w, [prose])).workers;
    await pass(guide, { "app.js": "code\n" });
    await direct(w, "guide", "Keep just the guide.");
    w.gitIn(guide.cwd, "rm", "app.js");
    commit(guide, { "README.md": "Hello\n" });
    assert.match(await guide.tl("finish"), /is done/);
    assert.doesNotMatch(await w.lead.goToResult(), /reviewed by/);
    assert.doesNotMatch(w.github().pulls[0].body, /reviewed by|passed on/);
    assert.equal(checks(w).length, 1);
  });

  for (const [what, file, reviewers] of [
    ["a code rename", "GROK-BOT.md", 1],
    ["an agent instruction", "docs/SKILL.md", 1],
    ["an executable bit", "README.md", 1],
    ["a declared risk", "README.md", 2],
    ["a mixed-case risk", "docs/PayMent.md", 2],
    ["an unexpected risk", "docs/payments.md", 2],
  ])
    test(`${what} gets the normal checks and review`, async (t) => {
      const w = world(t, { files: { "README.md": "Hello\n", "app.js": "code\n" } });
      const plan = what === "a declared risk" ? { ...prose, risk: "high" } : prose;
      const { guide } = (await begin(w, [plan])).workers;
      if (what === "a code rename") {
        w.gitIn(guide.cwd, "mv", "app.js", file);
        w.gitIn(guide.cwd, "commit", "-qm", "Rename");
      } else if (what === "an executable bit") {
        w.gitIn(guide.cwd, "update-index", "--chmod=+x", file);
        w.gitIn(guide.cwd, "commit", "-qm", "Make executable");
        w.gitIn(guide.cwd, "config", "core.filemode", "false");
      } else commit(guide, { [file]: "New text\n" });
      const result = await guide.tl("finish");
      assert.ok(w.change("guide").checked);
      assert.equal(calls(result, "delegate_task").length, reviewers);
    });
});

test("both Core jobs skip only for verified documentation in the branch and the proposed merge", (t) => {
  const workflow = fs.readFileSync(new URL("../.github/workflows/core.yml", import.meta.url), "utf8");
  assert.match(workflow, /pull_request:/);
  assert.doesNotMatch(workflow, /paths|branches/);
  const [changes, mac, windows, macResult, windowsResult] = workflow.split(/^  (?:macos|windows)(?:-result)?:$/m);
  assert.match(changes, /fetch-depth: 0/);
  assert.match(changes, /run: node \.github\/docs-only.mjs/);
  assert.ok(changes.includes("steps.docs.outcome == 'success' && steps.docs.outputs.only == 'true'"));
  const full = "needs.changes.result != 'success' || needs.changes.outputs.docs != 'true'";
  const w = world(t);
  for (const [os, job, result, count] of [
    ["macOS", mac, macResult, 3],
    ["Windows", windows, windowsResult, 16],
  ]) {
    const id = os.toLowerCase();
    assert.ok(job.includes(`needs: changes\n    if: \${{ !cancelled() && (${full}) }}`));
    assert.ok(job.includes(`runs-on: ${id}-latest`));
    assert.ok(job.includes("fail-fast: false"));
    assert.deepEqual(
      JSON.parse(job.match(/shard: (\[.*\])/)[1]),
      Array.from({ length: count }, (_, i) => i + 1),
    );
    assert.ok(job.includes(`run: node .github/tests.mjs ${id} \${{ matrix.shard }} \${{ strategy.job-total }}`));
    assert.ok(result.includes(`name: Core (${os})\n    needs: [changes, ${id}]\n    if: always()`));
    assert.doesNotMatch(result, /uses:/);
    assert.ok(result.includes("needs.changes.result == 'success' && needs.changes.outputs.docs == 'true'"));
    assert.ok(result.includes(`RESULT: \${{ needs.${id}.result }}`));
    const gate = result.match(/run: (.+)/)[1];
    for (const DOCS of ["true", "false", ""]) {
      for (const RESULT of ["success", "skipped", "failure", "cancelled", ""]) {
        const check = () => w.agent(null, w.root, { DOCS, RESULT }).exec("sh", ["-c", gate]);
        if (RESULT === "success" || (DOCS === "true" && RESULT === "skipped")) assert.doesNotThrow(check);
        else assert.throws(check);
      }
    }
  }
  const script = fileURLToPath(new URL("../.github/docs-only.mjs", import.meta.url));
  const output = join(w.dir, "output");
  const fork = w.git("rev-parse", "HEAD");
  w.commitAsOwner({ "unrelated.js": "new base\n" });
  const base = w.git("rev-parse", "HEAD");
  const decision = (head, expected, parent = base) => {
    fs.writeFileSync(output, "");
    w.agent(null, w.root, { PR_BASE: parent, PR_HEAD: head, GITHUB_OUTPUT: output }).exec(process.execPath, [script]);
    assert.equal(fs.readFileSync(output, "utf8").trim(), `only=${expected}`);
  };
  const propose = (files, expected, mode) => {
    w.git("checkout", "-q", "-f", "--detach", fork);
    w.commitAsOwner(files);
    if (mode) {
      const oid = mode === "160000" ? fork : w.git("rev-parse", "HEAD:README.md");
      w.git("update-index", "--add", "--cacheinfo", mode, oid, "README.md");
      w.git("commit", "-qm", "Change mode");
    }
    const head = w.git("rev-parse", "HEAD");
    // Like GitHub, build the merge without checking out symlinks or submodules.
    const tree = w.git("merge-tree", "--write-tree", base, head);
    const merge = w.git("commit-tree", tree, "-p", base, "-p", head, "-m", "Proposed merge");
    w.git("update-ref", "HEAD", merge);
    decision(head, expected);
    return head;
  };
  const head = propose({ "docs/read more.md": "Guide\n" }, true);
  decision(head, false, fork);
  decision(fork, false);
  for (const path of [
    "AGENTS.md",
    "CLAUDE.md",
    "docs/CoPilot.md",
    "docs/Co-Pilot.md",
    "docs/CMake-Lists.txt",
    "docs/CMakeLists.txt",
    "docs/systemPrompt.md",
    "docs/meson_options.txt",
    "docs/prompts/run.md",
    "test/README.md",
    ".github/README.md",
    "docs/requirements.txt",
    "app.js",
  ])
    propose({ [path]: "change\n" }, false);
  propose({ "README.md": "Guide\n", "unrelated.js": "new base\n" }, false);
  propose({ "README.md": "Guide\n", "app.js": "code\n" }, false);
  propose({ "README.md": "binary\0text" }, false);
  for (const mode of ["100755", "120000", "160000"]) propose({ "README.md": "base.txt" }, false, mode);
});
