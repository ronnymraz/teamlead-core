import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { detect, family, parseAgents, settings } from "../teamlead-v2/config.mjs";
import { riskyPaths } from "../teamlead-v2/plan.mjs";
import { world } from "./world.mjs";

// These tests call the modules directly, so keep this machine's own settings and GitHub out of them.
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  PATH: `${import.meta.dirname}/bin:${process.env.PATH}`,
});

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

describe("project settings", () => {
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
      'python3 -m venv .venv && echo "*" > .venv/.gitignore && .venv/bin/pip install -q pytest -r requirements.txt',
      ".venv/bin/python -m pytest -q",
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
});
