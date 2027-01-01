// Problems found by using TeamLead on clones of real projects.
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { detect, settings } from "../teamlead-v2/config.mjs";
import { approval, begin, calls, change, commit, jobs, pass, submit, until, world } from "./world.mjs";

/** The owner keeps installed packages in an ignored folder, and setup links it into fresh checkouts. */
function linked(t, settings = {}) {
  const w = world(t, {
    files: { ".gitignore": "deps/\n" },
    settings: { setup: 'ln -sfn "$TEAMLEAD_MAIN/deps" deps', check: "sh deps/check.sh", ...settings },
  });
  w.write({ "deps/check.sh": "true\n", "deps/big": "took ten minutes to install\n" });
  return w;
}

test("a folder that setup links from the main checkout is not committed over the owner's own folder", async (t) => {
  const w = linked(t);
  const { workers } = await begin(w, [change("a")]);
  await pass(workers.a, { "a.txt": "a\n" }); // Commits with git add -A, like most agents.
  const out = await w.lead.tl("go");
  assert.match(out, /FINISHED/);
  assert.equal(fs.readFileSync(join(w.root, "deps/big"), "utf8"), "took ten minutes to install\n");
});

test("a folder that setup links from the main checkout does not stop finish or landing", async (t) => {
  const w = linked(t);
  const { workers } = await begin(w, [change("a")]);
  w.write({ "other.txt": "someone else\n" });
  w.git("add", "-A");
  w.git("commit", "-qm", "Move the base branch on, so landing has to check the combination");
  const worker = workers.a;
  commit(worker, { "a.txt": "a\n" });
  if (w.gitIn(worker.dir, "ls-files", "deps")) {
    w.gitIn(worker.dir, "rm", "-q", "--cached", "deps");
    w.gitIn(worker.dir, "commit", "-q", "--amend", "--no-edit");
  }
  const out = await worker.tl("finish");
  assert.match(out, /ready for review/);
  await pass(worker, { "b.txt": "b\n" });
  assert.match(await w.lead.tl("go"), /FINISHED/);
});

const ended = (w, status) => () => jobs(w).some((job) => job.status === status && job.reported);

test("nobody is launched while setup is known to fail", async (t) => {
  const w = world(t, { settings: { setup: "echo needs Python 3.11; exit 1" } });
  await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a"), change("b")] });
  await until("the background check tried the setup", ended(w, "failed"));
  const out = await w.lead.tl(["approve", "yes"]);
  assert.deepEqual(calls(out, "delegate_task"), []);
  assert.match(out, /NEEDS YOU[^]*needs Python 3\.11[^]*config setup/);
  await w.lead.tl(["config", "setup", "true"]);
  assert.equal(calls(await w.lead.tl("go"), "delegate_task").length, 2);
});

test("a base branch whose checks fail after the launch is reported to the lead and not blamed on the worker", async (t) => {
  // The checks need longer than the owner needs to approve.
  const w = world(t, { settings: { check: "sleep 3; echo the suite is broken; exit 1" } });
  const { workers } = await begin(w, [change("a")]);
  await until("the background check failed", () =>
    jobs(w).some((job) => job.status === "failed" && job.failures > 1 && job.reported),
  );
  const out = await w.lead.tl("go");
  assert.match(out, /NEEDS YOU[^]*fail on main[^]*the suite is broken/);
  commit(workers.a, { "a.txt": "a\n" });
  await workers.a.refuses("finish", /also fails? on [0-9a-f]{8}, .*without your change[^]* ask /);
});

test("what the owner has to know about the detected commands is shown", async (t) => {
  const w = world(t, { files: { ".gitignore": ".env\n.venv/\n" }, settings: { setup: "none" } });
  w.write({ ".env": "KEY=1\n" });
  assert.match(await w.lead.tl([]), /fresh checkouts lack them: \.env\..*cp "\$TEAMLEAD_MAIN\/\.env"/);
  const plan = await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a")] });
  assert.match(plan, /fresh checkouts lack them: \.env\./);
  // A folder cannot be copied with a plain cp.
  fs.rmSync(join(w.root, ".env"));
  w.write({ ".venv/bin/python": "\n" });
  const advice = (await w.lead.tl("config")) && (await w.agent("other", w.root).tl([]));
  const command = advice.match(/for example: (.*)/)[1];
  const fresh = fs.mkdtempSync(join(w.dir, "fresh-"));
  w.lead.exec("sh", ["-ec", `cd '${fresh}' && export TEAMLEAD_MAIN='${w.root}' && ${command}`]);
  assert.ok(fs.existsSync(join(fresh, ".venv/bin/python")));
});

const scripts = (list) => JSON.stringify({ name: "x", scripts: list });

test("vendored projects and fixtures are not installed or checked", async (t) => {
  const w = world(t, {
    files: {
      "package.json": scripts({ test: "vp run -r test", "check:changed": "x", check: "y" }),
      "pnpm-lock.yaml": "",
      ".repos/effect/package.json": scripts({ test: "vitest" }),
      ".repos/effect/pnpm-lock.yaml": "",
      "test/fixtures/yarn/package.json": scripts({}),
      "test/fixtures/yarn/yarn.lock": "",
    },
  });
  const found = detect(w.root);
  assert.equal(found.setup, "pnpm install --frozen-lockfile");
  assert.equal(found.check, "pnpm run test");
  assert.match(found.hints.join(), /also has: .*check:changed/);
});

test("pytest is not guessed from scripts, and parts without a detected check are named", async (t) => {
  const w = world(t, {
    files: {
      "package.json": scripts({ lint: "eslint" }),
      "package-lock.json": "{}",
      "scripts/test_ingest.py": "import numpy\n",
      "src-tauri/Cargo.toml": "",
    },
  });
  const found = detect(w.root);
  assert.equal(found.check, "npm run lint");
  assert.equal(found.setup, "npm ci");
  assert.match(found.hints.join(), /src-tauri\/Cargo\.toml/);
  assert.match(found.hints.join(), /scripts\/test_ingest\.py/);
});

test("a package.json that is missing from the owner's checkout does not crash every command", async (t) => {
  const w = world(t);
  fs.rmSync(join(w.root, "package.json"));
  assert.match(await w.lead.tl([]), /Plan with/);
});

/** A fork whose work happens on a branch that only the fork has, next to a remote for the original project. */
function forked(t) {
  const w = world(t, { github: true });
  const github = w.env.FAKE_GITHUB;
  fs.cpSync(join(github, "acme"), join(github, "official"), { recursive: true });
  w.git("checkout", "-q", "-b", "ours");
  w.write({ "ours.txt": "only in the fork\n" });
  w.git("add", "-A");
  w.git("commit", "-qm", "Work of the fork");
  w.git("remote", "rename", "origin", "fork");
  w.git("push", "-q", "-u", "fork", "ours:teamlead/v2");
  w.git("remote", "add", "origin", "git@github.com:official/app.git");
  w.git("remote", "set-head", "fork", "-d");
  return w;
}

test("changes land on the remote that the owner's branch follows, not on the original project", async (t) => {
  const w = forked(t);
  w.git("fetch", "-q", "origin");
  const plan = await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a")] });
  assert.match(plan, /into fork\//);
  assert.doesNotMatch(plan, /into origin\//);
});

test("a branch with another name on the remote can be landed on", async (t) => {
  const w = forked(t);
  w.git("config", "remote.fork.fetch", "+refs/heads/teamlead/v2:refs/remotes/fork/teamlead/v2");
  w.git("update-ref", "-d", "refs/remotes/fork/main");
  const { workers } = await begin(w, [change("a")]);
  assert.ok(workers.a, "the change was launched");
  assert.equal(w.gitIn(workers.a.cwd, "show", `${w.change("a").base}:ours.txt`), "only in the fork");
});

test("waking up while a pull request waits for the owner does not take 20 seconds each time", async (t) => {
  const workflow = "on:\n  push:\n    branches: [main]\n    paths: [STACK.md]\n";
  const w = world(t, { github: true, settings: { land: "ask" }, files: { ".github/workflows/wiki.yml": workflow } });
  const { workers } = await begin(w, [change("a")]);
  await pass(workers.a, { "a.txt": "a\n" });
  assert.match(await w.lead.tl("go"), /Ready for the owner/);
  const started = Date.now();
  assert.match(await w.lead.tl("go"), /Ready for the owner/);
  assert.ok(Date.now() - started < 12_000, `took ${Date.now() - started} ms`);
});

test("a check that failed once is reported once", async (t) => {
  const w = world(t, {
    github: true,
    settings: { land: "ask", check: 'test ! -e a.txt || test -e "$TEAMLEAD_MAIN/../ran" || { touch "$TEAMLEAD_MAIN/../ran"; exit 1; }' },
  });
  const { workers } = await begin(w, [change("a")]);
  commit(workers.a, { "a.txt": "a\n" });
  await workers.a.refuses("finish", /The checks failed/);
  const [call] = calls(await workers.a.tl("finish"), "delegate_task");
  await submit(await workers.a.launch(call), approval());
  for (let wake = 0; wake < 3; wake++) await w.lead.tl("go");
  const report = await w.lead.tl("report");
  assert.equal(report.match(/while checking a/g)?.length, 1, report);
});
