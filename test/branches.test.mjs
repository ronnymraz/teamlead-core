import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { describe, test } from "./suite.mjs";
import { begin, change, launchAll, pass, world } from "./world.mjs";

const settings = { check: "none", reviewer: "none" };

describe("local change branches after landing", { concurrency: 4 }, () => {
  test("each repository loses just its merged branch and T3 can restore both workers", async (t) => {
    const w = world(t, { settings });
    const site = w.secondRepository("site", { tracked: true });
    w.gitIn(site, "branch", "release");
    w.configure(site, { ...settings, base: "release" });
    const { a, b, c } = (await begin(w, [change("a"), change("b", { repo: site }), change("c")])).workers;
    await pass(a, { "a.txt": "a\n" });
    await pass(b, { "b.txt": "b\n" });
    const { branch, head } = w.change("a");
    w.git("branch", branch + "-other", head);
    w.gitIn(site, "branch", branch);
    assert.match(await w.lead.goToResult(), /LANDED  a, b/);
    assert.equal(w.git("rev-parse", branch + "-other"), head);
    assert.equal(w.gitIn(site, "rev-parse", branch), w.gitIn(site, "rev-parse", "main"));
    assert.equal(w.gitIn(c.cwd, "branch", "--show-current"), w.change("c").branch);
    for (const [id, worker] of Object.entries({ a, b })) {
      const { repo, branch, head, dir } = w.change(id);
      assert.equal(fs.existsSync(dir), false);
      assert.equal(w.gitIn(repo, "branch", "--list", branch), "");
      worker.wake();
      assert.equal(w.gitIn(dir, "branch", "--show-current"), worker.branch);
      assert.equal(w.gitIn(dir, "rev-parse", "HEAD"), head);
      assert.match(await worker.tl(["finish", `${w.run().id}/${id}`]), /is done/);
    }
  });

  for (const secondary of [false, true])
    test(`another project can still use the change branch as its base in the ${secondary ? "secondary" : "main"} repository`, async (t) => {
      const w = world(t, { settings });
      const site = w.secondRepository("site", { tracked: true });
      w.configure(site, settings);
      const repo = secondary ? site : w.root;
      const { a } = (await begin(w, [change("a", { repo })])).workers;
      await pass(a, { "a.txt": "a\n" });
      const { branch, head } = w.change("a");
      const other = w.agent("another-lead", site);
      w.gitIn(repo, "config", "teamlead.base", branch);
      await other.tl("plan", { goal: "Build on a", changes: [change("b", { repo })] });
      await other.tl(["approve", "yes"]);
      assert.match(await w.lead.goToResult(), /FINISHED/);
      assert.doesNotMatch(await other.tl("go"), /NEEDS YOU/);
      assert.equal(w.gitIn(repo, "rev-parse", branch), head);
    });

  test("a branch that moved, is in use, predates the worker or belongs to a kept folder stays", async (t) => {
    const w = world(t, { settings });
    const ids = ["moved", "busy", "existing", "dirty", "missing", "alias", "shared"];
    await w.lead.tl("plan", { goal: "Improve the app", changes: ids.map((id) => change(id)) });
    const launch = await w.lead.tl(["approve", "yes"]);
    w.git("branch", `teamlead/${w.run().id}_existing`);
    const workers = await launchAll(w.lead, launch);
    for (const id of ids) await pass(workers[id], { [id + ".txt"]: id });
    const branch = (id) => w.change(id).branch;
    w.gitIn(workers.moved.cwd, "commit", "-qm", "More work", "--allow-empty");
    const moved = w.git("rev-parse", branch("moved"));
    w.git("worktree", "add", "-q", "--force", join(w.dir, "busy"), branch("busy"));
    for (const id of ["dirty", "missing", "alias"]) w.gitIn(workers[id].cwd, "switch", "-q", "--detach");
    w.write({ "notes.txt": "keep" }, workers.dirty.cwd);
    w.git("branch", "-D", branch("missing"));
    w.git("branch", "personal", branch("alias"));
    w.git("symbolic-ref", "refs/heads/" + branch("alias"), "refs/heads/personal");
    w.git("symbolic-ref", "refs/heads/other", "refs/heads/" + branch("shared"));
    assert.match(await w.lead.goToResult(), /FINISHED/);
    assert.equal(w.git("rev-parse", branch("moved")), moved);
    for (const id of ["busy", "existing", "dirty", "alias", "shared"])
      assert.equal(w.git("rev-parse", branch(id)), w.change(id).head);
    assert.equal(w.git("rev-parse", "personal"), w.change("alias").head);
    assert.equal(w.git("branch", "--list", branch("missing")), "");
    assert.ok(fs.existsSync(workers.dirty.cwd));
  });

  test("a rebase in another checkout still needs the branch while HEAD is detached", async (t) => {
    const w = world(t, { settings });
    const { a } = (await begin(w, [change("a")])).workers;
    await pass(a, { "a.txt": "a\n" });
    const { branch, head } = w.change("a");
    const other = join(w.dir, "other");
    w.git("worktree", "add", "-qb", "other", other);
    w.write({ "a.txt": "other\n" }, other);
    w.gitIn(other, "add", "a.txt");
    w.gitIn(other, "commit", "-qm", "Other");
    w.gitIn(a.cwd, "switch", "-q", "--detach");
    w.gitIn(other, "switch", "-q", branch);
    assert.throws(() => w.gitIn(other, "rebase", "other"));
    assert.equal(w.gitIn(other, "branch", "--show-current"), "");
    assert.match(await w.lead.goToResult(), /FINISHED/);
    assert.equal(w.git("rev-parse", branch), head);
    w.gitIn(other, "rebase", "--abort");
  });

  test("a retry checks the destination again even if the landing and a local copy still exist", async (t) => {
    const w = world(t, { settings: { ...settings, base: "release" } });
    w.git("branch", "release");
    const { a } = (await begin(w, [change("a"), change("b")])).workers;
    await pass(a, { "a.txt": "a\n" });
    const { branch, head } = w.change("a");
    const lock = join(w.root, ".git/refs/heads", a.branch + ".lock");
    fs.writeFileSync(lock, "");
    assert.match(await w.lead.goToResult(), /LANDED  a/);
    assert.equal(w.git("rev-parse", branch), head, "T3's branch could not be moved");
    fs.unlinkSync(lock);
    w.git("branch", "-f", "release", "main");
    w.git("merge", "-q", "--ff-only", head);
    const run = w.run();
    delete run.changes[0].stays;
    fs.writeFileSync(join(w.root, ".teamlead/runs", run.id + ".json"), JSON.stringify(run));
    await w.lead.tl("go");
    assert.equal(w.git("rev-parse", a.branch), head);
    assert.equal(w.git("rev-parse", branch), head, "main has the commit but release no longer does");
  });

  test("cleanup resumes after worktree removal and a second go tolerates the missing branch", async (t) => {
    const w = world(t, { settings });
    const { a } = (await begin(w, [change("a"), change("b")])).workers;
    await pass(a, { "a.txt": "a\n" });
    w.git("worktree", "remove", a.cwd);
    assert.match(await w.lead.goToResult(), /LANDED  a/);
    const run = w.run();
    const [first] = run.changes;
    assert.equal(w.git("branch", "--list", first.branch), "");
    assert.equal(w.git("rev-parse", a.branch), first.head);
    delete first.stays; // Cut off again just before the run recorded cleanup.
    fs.writeFileSync(join(w.root, ".teamlead/runs", run.id + ".json"), JSON.stringify(run));
    await w.lead.tl("go");
    assert.deepEqual(w.change("a").stays, []);
    a.wake();
    assert.equal(w.gitIn(a.cwd, "rev-parse", "HEAD"), first.head);
  });

  for (const squash of [false, true])
    test(`a GitHub ${squash ? "squash keeps" : "merge removes"} the local branch and leaves the remote alone`, async (t) => {
      const w = world(t, { github: true, settings });
      if (squash) w.github((state) => (state.squash = true));
      const { a } = (await begin(w, [change("a")])).workers;
      await pass(a, { "a.txt": "a\n" });
      const { branch, head } = w.change("a");
      w.git("push", "-q", "origin", branch);
      assert.match(await w.lead.goToResult(), /FINISHED/);
      assert.equal(w.git("branch", "--list", branch), squash ? branch : "");
      assert.equal(w.git("rev-parse", "origin/" + branch), head);
      assert.equal(w.gitIn(join(w.env.FAKE_GITHUB, "acme/app.git"), "rev-parse", branch), head);
    });
});
