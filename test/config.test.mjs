import assert from "node:assert/strict";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { after } from "node:test";
import { describe, test } from "./suite.mjs";
import { detect, family, parseAgents, settings } from "../teamlead-v2/config.mjs";
import { destinationOf } from "../teamlead-v2/git.mjs";
import { riskyPaths } from "../teamlead-v2/plan.mjs";
import { WINDOWS } from "./tools.mjs";
import { begin, change, commit, pass, Sandbox, word, world } from "./world.mjs";

// These tests call the modules directly, so keep this machine's own settings and GitHub out of them.
const own = new Sandbox();
after(() => own.close());
for (const name of Object.keys(process.env)) if (/^(GIT|GH|XDG)_/.test(name)) delete process.env[name];
Object.assign(process.env, own.env);

const json = (scripts) => JSON.stringify({ name: "x", scripts });
/** Detects setup and checks for a project made of these files. */
function detected(t, files) {
  const w = world(t, { files: { "package.json": "{}", ...files } });
  if (!files["package.json"]) {
    w.git("rm", "-q", "package.json");
    w.git("commit", "-qm", "Not JavaScript");
  }
  return detect(w.root);
}

/** A fork whose work happens on a branch that only the fork has, next to a remote for the original project. */
function forked(t) {
  const w = world(t, { github: true });
  const github = w.env.FAKE_GITHUB;
  fs.cpSync(join(github, "acme"), join(github, "official"), { recursive: true });
  w.git("checkout", "-q", "-b", "ours");
  w.commitAsOwner({ "ours.txt": "only in the fork\n" });
  w.git("remote", "rename", "origin", "fork");
  w.git("push", "-q", "-u", "fork", "ours:teamlead/v2");
  w.git("remote", "add", "origin", "git@github.com:official/app.git");
  w.git("remote", "set-head", "fork", "-d");
  return w;
}

describe("project settings", { concurrency: 6 }, () => {
  const cases = {
    "npm with a nested package": [
      {
        "package.json": json({ test: "node --test", lint: "eslint", "test:e2e": "x" }),
        "package-lock.json": "{}",
        "worker/package.json": json({ test: "vitest" }),
        "worker/package-lock.json": "{}",
      },
      "npm ci && (cd 'worker' && npm ci)",
      "npm run lint && npm run test && (cd 'worker' && npm run test)",
    ],
    "pnpm workspace": [
      {
        "package.json": json({ typecheck: "tsc", test: "vitest" }),
        "pnpm-lock.yaml": "",
        "packages/a/package.json": json({ test: "x" }),
      },
      "pnpm install --frozen-lockfile",
      "pnpm run typecheck && pnpm run test",
    ],
    "a package without tests is built": [
      { "package.json": json({ test: 'echo "Error: no test specified"', build: "vite build" }), "yarn.lock": "" },
      "yarn install --frozen-lockfile",
      "yarn run build",
    ],
    uv: [{ "uv.lock": '[[package]]\nname = "pytest"\n', "pyproject.toml": "" }, "uv sync --frozen", "uv run pytest -q"],
    "plain pytest": [
      { "requirements.txt": "", "tests/test_a.py": "def test_a():\n    pass\n" },
      WINDOWS
        ? 'python -m venv .venv && echo "*" > .venv/.gitignore && .venv/Scripts/pip install -q pytest -r requirements.txt'
        : 'python3 -m venv .venv && echo "*" > .venv/.gitignore && .venv/bin/pip install -q pytest -r requirements.txt',
      WINDOWS ? ".venv/Scripts/python -m pytest -q" : ".venv/bin/python -m pytest -q",
    ],
    "cargo and go": [{ "Cargo.toml": "", "go.mod": "" }, null, "cargo test --workspace && go test ./..."],
    make: [{ Makefile: "build:\n\ttrue\ntest:\n\ttrue\n" }, null, "make test"],
    nothing: [{}, null, null],
  };
  for (const [name, [files, setup, check]] of Object.entries(cases))
    test(`detects ${name}`, (t) => {
      const found = detected(t, files);
      assert.deepEqual([found.setup, found.check], [setup, check]);
    });

  test("files that only exist in the owner's checkout are pointed out", (t) => {
    const w = world(t);
    w.write({ ".env": "KEY=1\n" });
    assert.match(detect(w.root).hints.join(), /fresh checkouts lack them: \.env\. .*cp "\$TEAMLEAD_MAIN\/\.env"/);
    assert.deepEqual(detect(w.root, "HEAD", { setup: "./prepare.sh" }).hints, [], "whoever wrote that knows better");
    fs.rmSync(join(w.root, ".env"));
    fs.symlinkSync("/nothing/here", join(w.root, ".env"), "junction");
    assert.deepEqual(detect(w.root).hints, [], "there is nothing to bring along");
  });

  test("a project's own script for new worktrees is suggested when it can be started, after the detected setup", (t) => {
    const w = world(t, {
      files: {
        "package-lock.json": "{}",
        "docs/worktree-setup.md": "Start the script in a new worktree.\n",
        "scripts/worktree_setup.ps1": "param()\n",
        "scripts/worktree_setup.sh": "#!/bin/sh\n",
        "src/WorktreeSetupCard.tsx": "export {};\n",
        "vendor/other/worktree-setup.sh": "#!/bin/sh\n",
      },
    });
    const executable = (...files) => {
      w.git("add", "--chmod=+x", ...files);
      w.git("commit", "-qm", "Executable");
    };
    assert.deepEqual(detect(w.root).hints, []);
    executable("docs/worktree-setup.md", "scripts/worktree_setup.ps1", "src/WorktreeSetupCard.tsx", "vendor");
    assert.deepEqual(detect(w.root).hints, [], "some projects mark every file as executable");
    executable("scripts/worktree_setup.sh");
    w.write({ ".env": "KEY=1\n" });
    const { setup, hints } = detect(w.root);
    assert.equal(setup, "npm ci", "nothing runs before somebody saves it");
    const [own, missing, ...others] = hints;
    assert.match(
      own,
      /^scripts\/worktree_setup\.sh .* Keep the detected setup before it .* config setup 'npm ci && \.\/scripts\/worktree_setup\.sh'$/,
    );
    assert.match(
      missing,
      /lack them: \.env\. If the checks need one and scripts\/worktree_setup\.sh does not bring it, .* config setup 'npm ci && \.\/scripts\/worktree_setup\.sh && cp "\$TEAMLEAD_MAIN\/\.env" \.'$/,
    );
    assert.deepEqual(others, []);
    assert.deepEqual(detect(w.root, "HEAD", { setup: "npm ci" }).hints, [], "whoever set that knows better");
  });

  test("the suggested script for new worktrees prepares a worker's checkout", async (t) => {
    const script = '#!/bin/sh\necho "$TEAMLEAD_MAIN" > prepared\n';
    const w = world(t, { files: { ".gitignore": "prepared\n", "bin/setup a worktree": script } });
    w.git("add", "--chmod=+x", "bin/setup a worktree");
    w.git("commit", "-qm", "Executable");
    w.lead.exec("sh", ["-c", (await w.lead.tl([])).match(/To use it(?: in Git Bash)?: (.*)/)[1]]);
    const { workers } = await begin(w, [change("a")]);
    assert.equal(resolve(fs.readFileSync(join(workers.a.cwd, "prepared"), "utf8").trim()), w.root);
  });

  test("where changes land follows the repository", (t) => {
    const local = world(t);
    assert.deepEqual(pick(settings(local.root)), { remote: null, base: "main", land: "local" });
    const github = world(t, { github: true });
    assert.deepEqual(pick(settings(github.root)), { remote: "origin", base: "main", land: "pr" });
    assert.equal(settings(github.root, { land: "ask" }).land, "ask");
    const deploys = world(t, { github: true, files: { "wrangler.toml": "" } });
    const found = settings(deploys.root);
    assert.equal(found.land, "ask");
    assert.match(found.hints.join(), /looks like it deploys \(wrangler\.toml\)/);
    deploys.git("config", "teamlead.land", "pr");
    assert.equal(settings(deploys.root).land, "pr");
  });
  const pick = ({ remote, base, land }) => ({ remote, base, land });

  test("a push that could not go anywhere is refused before anything is planned", async (t) => {
    const w = world(t);
    await w.lead.refuses(["config", "land", "push"], /this repository has no remote\. Add one, or use: .*land local/);
    const plan = { goal: "Improve the app", land: "push", changes: [change("a")] };
    for (const name of ["mine", "theirs"]) w.git("remote", "add", name, join(w.dir, `${name}.git`));
    await w.lead.refuses("plan", /not clear which remote is meant: mine, theirs\. Set it with: .*remote NAME/, plan);
    w.git("init", "-q", "--bare", join(w.dir, "mine.git"));
    w.git("push", "-q", "mine", "main");
    await w.lead.tl(["config", "remote", "mine"]);
    assert.match(await w.lead.tl("plan", plan), /pushes to mine\/main/);
  });

  test("agents are read from short text, and makers are told apart across providers", () => {
    const [codex, grok] = parseAgents("codex gpt-6.3-astra high, cursor grok-4.7 reasoning_effort=high fastMode=true");
    assert.deepEqual(codex, { provider: "codex", model: "gpt-6.3-astra", options: { reasoningEffort: "high" } });
    assert.deepEqual(grok, {
      provider: "cursor",
      model: "grok-4.7",
      options: { reasoning_effort: "high", fastMode: true },
    });
    assert.deepEqual([codex, grok, { provider: "cursor", model: "claude-opus-5-6" }].map(family), [
      "openai",
      "xai",
      "anthropic",
    ]);
    assert.deepEqual(parseAgents("none"), []);
    assert.throws(() => parseAgents("codex"), /is not an agent/);
  });

  test("paths that deserve a second reviewer", () => {
    const risky = [
      "src/auth/login.ts",
      "db/migrations/001.sql",
      "lib/stripe.js",
      "app/billing_total.py",
      "src/useAuth.ts",
      "src/AuthorizationRules.ts",
    ];
    const plain = ["src/author.ts", "docs/readme.md", "src/tokenizer.ts", "src/keyboard.ts"];
    assert.deepEqual(riskyPaths([...risky, ...plain]), risky);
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

  test("vendored projects and fixtures are not installed or checked", async (t) => {
    const w = world(t, {
      files: {
        "package.json": json({ test: "vp run -r test", "check:changed": "x", check: "y" }),
        "pnpm-lock.yaml": "",
        ".repos/effect/package.json": json({ test: "vitest" }),
        ".repos/effect/pnpm-lock.yaml": "",
        "test/fixtures/yarn/package.json": json({}),
        "test/fixtures/yarn/yarn.lock": "",
      },
    });
    const found = detect(w.root);
    assert.equal(found.setup, "pnpm install --frozen-lockfile");
    assert.equal(found.check, "pnpm run test");
    assert.match(found.hints.join(), /also has: .*check:changed/);
  });

  test("parts of a project without a detected check are named", async (t) => {
    const w = world(t, {
      files: {
        "package.json": json({ lint: "eslint" }),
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
    const command = advice.match(/config setup '(.*)'/)[1].replaceAll("'\\''", "'");
    const fresh = fs.mkdtempSync(join(w.dir, "fresh-"));
    w.lead.exec("sh", ["-ec", `cd ${word(fresh)} && export TEAMLEAD_MAIN=${word(w.root)} && ${command}`]);
    assert.ok(fs.existsSync(join(fresh, ".venv/bin/python")));
  });

  test("a package.json that is missing from the owner's checkout does not crash every command", async (t) => {
    const w = world(t);
    fs.rmSync(join(w.root, "package.json"));
    assert.match(await w.lead.tl([]), /Plan with/);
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

  test("remotes are told apart from GitHub, also behind an SSH alias", (t) => {
    const w = world(t);
    w.git("remote", "add", "origin", "git@gitlab.example.com:acme/app.git");
    const found = settings(w.root);
    assert.equal(found.land, "local");
    assert.match(found.hints.join(), /origin \(git@gitlab\.example\.com:acme\/app\.git\) is not on GitHub/);
    const urls = {
      "git@github.com:acme/app.git": "acme/app",
      "https://github.com/acme/app": "acme/app",
      "https://me:token@github.com/acme/app.git": "acme/app",
      "ssh://git@ssh.github.com:443/acme/app.git": "acme/app",
      "git@github-work:acme/app.git": "acme/app", // The stand-in for ssh knows this alias.
      "git@other-host:acme/app.git": null,
      [join(w.dir, "app.git")]: null,
    };
    for (const [url, github] of Object.entries(urls)) {
      w.git("remote", "set-url", "origin", url);
      assert.equal(destinationOf(w.root, "origin").github, github, url);
    }
  });

  test("changes land where the plan said, whatever the owner checks out later", async (t) => {
    const w = world(t, { github: true });
    const { proposal, workers } = await begin(w, [change("a")]);
    assert.match(proposal, /into origin\/main/);
    w.git("remote", "add", "contributor", "git@github.com:someone/app.git");
    w.git("switch", "-q", "-c", "their-branch");
    w.git("config", "branch.their-branch.remote", "contributor");
    w.git("config", "branch.their-branch.merge", "refs/heads/fix");
    await pass(workers.a, { "a.txt": "a\n" });
    assert.match(await w.lead.goThroughChecks(), /FINISHED/);
    assert.equal(w.github().pulls[0].base, "main");
  });

  test("a remote has to fetch from where it pushes to, in whichever way the address is written", (t) => {
    const w = world(t);
    const push = (url) => w.git("remote", "set-url", "--push", "origin", url);
    w.git("remote", "add", "origin", "https://github.com/Acme/App");
    for (const url of ["git@github.com:acme/app.git", "ssh://git@ssh.github.com:443/acme/app.git"]) {
      push(url);
      assert.equal(settings(w.root).github, "acme/app", url);
    }
    push("git@github.com:me/app.git");
    assert.throws(
      () => settings(w.root),
      /fetches from https:\/\/github\.com\/Acme\/App and pushes to git@github\.com:me/,
    );
    w.git("remote", "set-url", "origin", join(w.dir, "one.git"));
    push(join(w.dir, "two.git"));
    assert.throws(() => settings(w.root), /fetches from .*one\.git and pushes to .*two\.git/);
    w.git("config", "teamlead.land", "local"); // Nothing is pushed then.
    assert.equal(settings(w.root).land, "local");
    w.git("config", "teamlead.land", "push");
    const pairs = {
      "git@git.example.com:acme/app": ["git@git.example.com:acme/app.git", "git@git.example.com:acme/App"],
      "https://git.example.com/acme/app.git": ["git@git.example.com:acme/app", "git@example.com:acme/app.git"],
      "repos/app": ["repos/app.git", "repos:app"],
    };
    for (const [from, others] of Object.entries(pairs)) {
      w.git("remote", "set-url", "origin", from);
      push(from);
      assert.equal(settings(w.root).to, from);
      for (const other of others) {
        push(other);
        assert.throws(
          () => settings(w.root),
          /fetches from .* and pushes to/,
          `${from} and ${other} can be two places`,
        );
      }
    }
    w.git("remote", "set-url", "origin", "https://git.example.com/acme/app.git");
    push("git@git.example.com:acme/app.git");
    assert.equal(settings(w.root).land, "push");
  });
});
