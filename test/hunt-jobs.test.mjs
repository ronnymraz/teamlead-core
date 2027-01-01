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

/** Detects setup and checks for a project made of these files. */
function detected(t, files) {
  const w = world(t, { files: { "package.json": "{}", ...files } });
  if (!files["package.json"]) {
    w.git("rm", "-q", "package.json");
    w.git("commit", "-qm", "Not JavaScript");
  }
  return detect(w.root);
}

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

  test("two runs landing in one repository do not stop each other's checks forever", async (t) => {
    const two = '[ $(ls a.txt b.txt c.txt d.txt 2>/dev/null | wc -l) -lt 2 ] || sleep 4\n';
    const w = world(t, { files: { "check.sh": two } });
    const first = await begin(w, [change("a"), change("b")]);
    const other = w.agent("lead-2", w.root);
    const mine = w.lead;
    w.lead = other;
    const second = await begin(w, [change("c"), change("d")]);
    w.lead = mine;
    for (const [name, worker] of Object.entries({ ...first.workers, ...second.workers })) {
      commit(worker, { [`${name}.txt`]: "x\n" });
      await pass(worker, {  [`${name}.txt`]: "y\n" });
    }
    await idle(w);
    const finished = [];
    const loop = async (lead) => {
      for (const end = Date.now() + 40_000; Date.now() < end; ) {
        const { out } = await hurried(w, lead).try("go");
        if (/FINISHED/.test(out)) return finished.push(lead.thread);
        await wait(300);
      }
    };
    await Promise.all([loop(mine), loop(other)]);
    assert.equal(finished.length, 2, `after 40 s of two 4 s checks only these finished: ${finished}`);
  });

  test("checking a landed base does not stop the next landing's check, and the other way round", async (t) => {
    const two = '[ $(ls a.txt b.txt else.txt 2>/dev/null | wc -l) -lt 2 ] || sleep 4\n';
    const w = world(t, { github: true, settings: { land: "ask" }, files: { "check.sh": two } });
    const { workers } = await begin(w, [change("a"), change("b")]);
    await pass(workers.a, { "a.txt": "a\n" });
    await w.lead.tl("go");
    w.pushAsSomeoneElse({ "else.txt": "x\n" });
    const pull = w.github().pulls[0];
    const sha = w.gitIn(`${w.env.FAKE_GITHUB}/acme/app.git`, "rev-parse", pull.head);
    w.lead.exec("gh", ["pr", "merge", "https://github.com/acme/app/pull/1", "--repo", "acme/app", "--merge", "--match-head-commit", sha]);
    await pass(workers.b, { "b.txt": "b\n" });
    await idle(w);
    let out;
    for (const end = Date.now() + 40_000; Date.now() < end; await wait(300)) {
      ({ out } = await hurried(w, w.lead).try("go"));
      if (/Ready for the owner/.test(out)) return;
    }
    assert.fail(`after 40 s of two 4 s checks:\n${out}`);
  });

  test("a failure from before the machine was repaired is not blamed on a change", async (t) => {
    const w = world(t, { files: { "check.sh": 'test ! -e "$TEAMLEAD_MAIN/../database-down"\n' } });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    w.write({ "owner.txt": "x\n" });
    w.git("add", "owner.txt");
    w.git("commit", "-qm", "Owner's own commit");
    fs.writeFileSync(join(w.dir, "database-down"), "");
    assert.match(await w.lead.tl("go"), /The checks fail on main itself[\s\S]*repair this machine/);
    fs.rmSync(join(w.dir, "database-down"));
    const out = await w.lead.tl("go");
    assert.match(out, /1 of 1 changes landed/);
  });

  test("a new check does not run beside an outdated one in the same checkout", async (t) => {
    // Tests that need a port for themselves, as many server projects have.
    const port = 20_000 + (process.pid % 20_000);
    const server = `require("net").createServer().listen(${port}, "127.0.0.1", () => setTimeout(() => process.exit(0), 5000))`;
    const w = world(t, { files: { "check.sh": "test -e a.txt || exit 0\nexec node server.cjs\n", "server.cjs": server } });
    const { a } = (await begin(w, [change("a")])).workers;
    commit(a, { "a.txt": "a\n" });
    assert.match(await hurried(w, a).tl("finish"), /still running/);
    await wait(500);
    commit(a, { "a.txt": "better\n" }); // The worker saw something to improve while it waited.
    assert.match(await a.tl("finish"), /ready for review/);
  });

  test("a check that printed more than fits in memory is still reported", async (t) => {
    const w = world(t, { files: { "check.sh": "test -e a.txt || exit 0; yes | head -c 600000000; echo the end; exit 1\n" } });
    const { a } = (await begin(w, [change("a")])).workers;
    commit(a, { "a.txt": "a\n" });
    await a.refuses("finish", /The checks failed[\s\S]*the end/);
  });

  test("pytest is not guessed for Python projects that do not use it or that sit in a subfolder", (t) => {
    const python = {
      "a backend in a subfolder": {
        "backend/requirements.txt": "fastapi\n",
        "backend/app/main.py": "X = 1\n",
        "backend/tests/test_main.py": "from app.main import X\ndef test_x():\n    assert X == 1\n",
      },
      "a uv project tested with unittest": {
        "pyproject.toml": '[project]\nname = "lib"\nversion = "0.1.0"\n',
        "uv.lock": 'version = 1\n[[package]]\nname = "lib"\n',
        "tests/test_a.py": "import unittest\nclass T(unittest.TestCase):\n    def test_a(self): pass\n",
      },
      "a Django project": {
        "requirements.txt": "django\n",
        "manage.py": "",
        "shop/tests/test_a.py": "from django.test import TestCase\nclass T(TestCase):\n    def test_a(self): pass\n",
      },
      "a helper script in another kind of project": {
        "scripts/test_api.py": "import requests\ndef test_up():\n    assert requests\n",
      },
    };
    const wrong = Object.keys(python).filter((name) => detected(t, python[name]).check);
    assert.deepEqual(wrong, []);
    const good = detected(t, { "pyproject.toml": "", "uv.lock": '[[package]]\nname = "pytest"\n' });
    assert.equal(good.check, "uv run pytest -q");
  });

  test("JavaScript packages are installed without a lockfile, and by the manager the project names", (t) => {
    const scripts = { test: "node test.js" };
    const devDependencies = { "is-odd": "3.0.1" };
    const none = detected(t, { "package.json": JSON.stringify({ scripts, devDependencies }) });
    assert.deepEqual([none.setup, none.check], ["npm install --no-package-lock", "npm run test"]);
    const two = detected(t, {
      "package.json": JSON.stringify({ scripts, devDependencies, packageManager: "pnpm@9.15.4" }),
      "package-lock.json": "{}", // Left over from before the project moved to pnpm.
      "pnpm-lock.yaml": "",
    });
    assert.deepEqual([two.setup, two.check], ["pnpm install --frozen-lockfile", "pnpm run test"]);
  });

  test("the Python environment that setup makes does not count as uncommitted work", async (t) => {
    const w = world(t, {
      files: { "requirements.txt": "", "tests/test_a.py": "def test_a():\n    pass\n", "package.json": "{}" },
    });
    // Python before 3.13, such as the one macOS has, puts no .gitignore into a new environment.
    const bin = join(w.dir, "old-python");
    w.write(
      {
        python3: `#!/bin/sh\nmkdir -p .venv/bin\nprintf '#!/bin/sh\\n' > .venv/bin/pip\nprintf '#!/bin/sh\\n' > .venv/bin/python\nchmod +x .venv/bin/*\n`,
      },
      bin,
    );
    fs.chmodSync(join(bin, "python3"), 0o755);
    w.env.PATH = `${bin}:${w.env.PATH}`;
    w.git("config", "--unset", "teamlead.check");
    const { a } = (await begin(w, [change("a")])).workers;
    commit(a, { "a.txt": "a\n" });
    assert.equal(w.gitIn(a.dir, "ls-files", ".venv"), "");
    assert.match(await a.tl("finish"), /ready for review/);
  });

  test("the detected checks cover the whole project or say what they leave out", (t) => {
    const member = '[package]\nname = "core"\nversion = "0.1.0"\n';
    const workspace = detected(t, {
      "Cargo.toml": '[package]\nname = "top"\nversion = "0.1.0"\n[workspace]\nmembers = ["crates/*"]\n',
      "src/lib.rs": "",
      "crates/core/Cargo.toml": member,
      "crates/core/src/lib.rs": "#[test]\nfn broken() { panic!() }\n",
    });
    assert.equal(workspace.check, "cargo test --workspace");
    const app = detected(t, {
      "package.json": JSON.stringify({ scripts: { test: "vitest" } }),
      "package-lock.json": "{}",
      "src-tauri/Cargo.toml": member,
      "backend/pyproject.toml": "",
    });
    assert.match(app.hints.join(), /does not cover[^.]*backend\/pyproject\.toml, src-tauri\/Cargo\.toml/);
  });
});
