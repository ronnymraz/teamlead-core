import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "./suite.mjs";
import { execAsync, execFileSync } from "./tools.mjs";
import { begin, change, withFilesystem, words, world } from "./world.mjs";

const INSTALLER = fileURLToPath(new URL("../install.mjs", import.meta.url));
const plan = { goal: "Improve the app", changes: [change("a")] };

// T3's answers, with the fields and option names that it really uses.
const model = (id, effort, ...values) => ({ id, options: [{ id: effort, values, default: values[0] }] });
const provider = (providerInstanceId, models, extra) => ({
  providerInstanceId,
  displayName: providerInstanceId.toUpperCase(),
  canRunChildTask: true,
  canRunCrossProviderChildTask: true,
  constraints: [],
  models,
  ...extra,
});
const codex = provider("codex", [
  model("gpt-6.3-astra", "reasoningEffort", "medium", "high"),
  model("gpt-6-luna", "reasoningEffort", "medium", "high"),
]);
const claude = provider("claudeAgent", [model("claude-opus-5-6", "effort", "medium", "high")]);
const cursor = provider("cursor", [
  { id: "default", label: "Auto" },
  model("claude-opus-5-5", "effort", "medium", "high"),
  model("grok-4.6", "effort", "low", "high"),
]);
const off = provider("opencode", [], {
  canRunChildTask: false,
  canRunCrossProviderChildTask: false,
  constraints: ["Provider instance is disabled."],
});
const desktop = { environmentId: "env-1", label: "Desktop", status: "reachable", lastError: null };
const laptop = { environmentId: "env-2", label: "Laptop", status: "unreachable", lastError: "timed out" };

/** A project on a machine where nobody has used TeamLead, so without any of the settings that the tests usually have. */
function fresh(t, options) {
  const w = world(t, options);
  for (const name of ["builder", "reviewer", "judge", "check"]) w.git("config", "--unset", `teamlead.${name}`);
  return w;
}
const scripts = (all) => JSON.stringify({ name: "app", scripts: all });
const TESTED = { "package.json": scripts({ test: "sh check.sh" }) };
const everywhere = (w) => fs.readFileSync(join(w.home, ".gitconfig"), "utf8");
/** Runs the commands for the recommended lists, as the lead does after the owner's yes. */
function save(agent, out) {
  const commands = out.match(/^ {2}node .+ config --global .+$/gm) ?? [];
  for (const command of commands) agent.exec(process.execPath, words(command).slice(1));
  return commands.length;
}
/** What gh answers on this machine, or that it is not installed. */
const gh = (w, answer) =>
  w.agent(
    "lead-thread",
    w.root,
    withFilesystem(
      w,
      `const cp = require("node:child_process");
const run = cp.spawnSync;
cp.spawnSync = (command, ...rest) => (command === "gh" ? ${JSON.stringify(answer)} : run(command, ...rest));
require("node:module").syncBuiltinESMExports();
`,
    ),
  );

describe("first use on a machine", { concurrency: 6 }, () => {
  test("a fresh machine is checked, gets recommended agents, and is not asked again", async (t) => {
    const w = fresh(t, { files: TESTED });
    const before = everywhere(w);
    assert.match(await w.lead.tl([]), /FIRST USE ON THIS MACHINE\. .*: builder, reviewer, judge\. .* setup\./);
    await w.lead.refuses("plan", /No agents are chosen yet.* setup\./, plan);
    const ask = await w.lead.tl("setup");
    assert.match(ask, /^OK {7}Node\.js [\s\S]*^OK {7}git version/m);
    assert.match(ask, /^MISSING {2}TeamLead is not installed .*node install\.mjs$/m);
    assert.match(ask, /orchestrator_capabilities, t3_mcp_servers_read and t3_environment_links/);
    const found = { providers: [cursor, codex, claude, off], servers: {}, links: [laptop, desktop] };
    const out = await w.lead.tl("setup", found);
    assert.match(out, /^UNKNOWN {2}Laptop does not answer \(timed out\)\. Nothing here needs it\.$/m);
    assert.match(out, /^UNKNOWN {2}TeamLead on Desktop\. .*"environmentId":"env-1"/m);
    assert.match(out, /^Turned off or without models in T3 Code: OPENCODE\.$/m);
    assert.equal(everywhere(w), before, "nothing is saved before the owner agrees");
    assert.equal(save(w.lead, out), 3);
    const list = (role) => w.gitIn(w.dir, "config", "--global", `teamlead.${role}`);
    // Cursor names the effort of this model in another way than that of its others, and Claude has a tool of its own.
    const [grok, gpt, opus] = [
      "cursor grok-4.6 effort=high",
      "codex gpt-6.3-astra high",
      "claudeAgent claude-opus-5-6 high",
    ];
    assert.equal(list("builder"), [grok, gpt, opus].join(", "));
    assert.equal(list("reviewer"), [gpt, opus, grok].join(", "));
    assert.equal(list("judge"), [opus, grok, gpt].join(", "));
    const next = await w.agent("another-thread", w.root).tl([]);
    assert.doesNotMatch(next, /FIRST USE ON THIS MACHINE/);
    assert.match(next, /FIRST USE IN THIS PROJECT/, "no plan was approved here yet");
    assert.match(await w.lead.tl("plan", plan), /\| grok-4\.6 high \| gpt-6\.3-astra high \|/);
    assert.doesNotMatch(await w.lead.tl("setup", found), /RECOMMENDED/);
  });

  test("lists that were chosen before stay, and only the others are recommended", async (t) => {
    const w = fresh(t);
    w.gitIn(w.dir, "config", "--global", "teamlead.builder", "codex gpt-5-gone high");
    w.git("config", "teamlead.reviewer", "claudeAgent claude-opus-5-6 extreme");
    const out = await w.lead.tl("setup", { providers: [codex, claude], servers: {}, links: [] });
    assert.match(out, /^builder: codex gpt-5-gone high\nreviewer: .* extreme \(this project only\)$/m);
    assert.match(out, /^MISSING {2}builder codex gpt-5-gone high: .*\{"search":"gpt-5-gone"\}/m);
    assert.match(out, /^MISSING {2}reviewer .*does not take effort=extreme\. It takes: medium, high\.$/m);
    assert.doesNotMatch(out, /config --global builder/);
    assert.equal(save(w.lead, out), 2);
    assert.equal(w.gitIn(w.dir, "config", "--global", "teamlead.builder"), "codex gpt-5-gone high");
    assert.equal(w.git("config", "--local", "teamlead.reviewer"), "claudeAgent claude-opus-5-6 extreme");
  });

  test("one provider is enough to begin, and without any the remedy is named", async (t) => {
    const w = fresh(t, { files: TESTED });
    const none = await w.lead.tl("setup", { providers: [off], servers: {}, links: [] });
    assert.match(none, /^MISSING {2}A provider that can run agents\. .*Settings in T3 Code\.$/m);
    assert.doesNotMatch(none, /RECOMMENDED/);
    const only = provider("pi", [{ id: "default", label: "Pi default" }]);
    assert.match(await w.lead.tl("setup", { providers: [only] }), /config --global builder "pi default"/);
    const one = await w.lead.tl("setup", { providers: [claude, off], servers: {}, links: [] });
    assert.match(one, /^MISSING {2}A second maker\./m);
    assert.equal(save(w.lead, one), 3);
    assert.match(await w.lead.tl("plan", plan), /claude-opus-5-6 high \(same maker as the builder\)/);
  });

  test("a machine without the GitHub CLI can still be set up", async (t) => {
    const w = fresh(t, { github: true, files: TESTED });
    const lead = gh(w, { status: null, error: { message: "spawnSync gh ENOENT" } });
    const first = await lead.tl([]);
    assert.match(first, /FIRST USE ON THIS MACHINE/);
    assert.match(first, /has to be settled: .*needs the GitHub CLI/);
    const out = await lead.tl("setup", { providers: [codex, claude], servers: {}, links: [] });
    assert.match(out, /^MISSING {2}GitHub CLI\. .*cli\.github\.com.* gh auth login/m);
    assert.equal(save(lead, out), 3);
    assert.match(await gh(w, { status: 1, stderr: "not logged in" }).tl("setup"), /^MISSING {2}GitHub CLI\./m);
    assert.match(await w.lead.tl("setup"), /^UNKNOWN {2}GitHub CLI is installed, .* gh auth login/m);
    assert.match(await gh(w, { status: 0, stdout: "ok" }).tl("setup"), /^OK {7}GitHub CLI, signed in$/m);
    await lead.refuses(["config", "builder", "codex"], /is not an agent/);
    assert.match(await lead.tl("config builder"), /gpt-6\.3-astra/, "a mistake does not replace what was saved");
  });

  test("an installation is checked with its hooks and its recovery tool", async (t) => {
    const w = fresh(t);
    const installer = (...args) =>
      execFileSync(process.execPath, [INSTALLER, ...args], { env: w.env, encoding: "utf8" });
    const entry = JSON.parse(installer().match(/t3_mcp_server_update and (.*)\. Leave/)[1]);
    const tl = join(w.home, ".agents/skills/teamlead-v2/tl.mjs");
    const setup = async (servers) => {
      const run = execAsync(process.execPath, [tl, "setup"], { cwd: w.root, env: w.lead.shell });
      run.child.stdin.end(JSON.stringify({ providers: [codex], servers, links: [] }));
      return (await run).stdout;
    };
    const good = await setup({ teamlead: { ...entry.server, env: {} } });
    assert.match(good, /^OK {7}TeamLead's installed files\nOK {7}Hooks of Claude Code and Codex$/m);
    assert.match(good, /^UNKNOWN {2}Whether Codex trusts its hooks/m);
    assert.match(good, /^OK {7}Recovery tool in T3 Code$/m);
    const call = (await setup({})).match(/^MISSING .* With the owner's OK call t3_mcp_server_update (.*)$/m)[1];
    assert.deepEqual(JSON.parse(call), entry, "it is registered as the installer says");
    for (const change of [{ enabled: false }, { command: join(w.dir, "gone/node") }])
      assert.match(await setup({ teamlead: { ...entry.server, ...change } }), /^MISSING .*it is off or starts/m);
    assert.match(await setup({ teamlead: { url: "https://example.com" } }), /for something else\. Ask the owner\.$/m);
    fs.writeFileSync(join(w.home, ".codex/hooks.json"), "{}");
    fs.appendFileSync(join(w.home, ".agents/skills/teamlead-v2/docs.mjs"), "// edited\n");
    const damaged = await setup({ teamlead: entry.server });
    assert.match(damaged, /^MISSING {2}Installed files are missing or were edited: .*docs\.mjs\. .*install\.mjs$/m);
    assert.match(damaged, /^MISSING {2}Hooks are missing .*hooks\.json/m);
    fs.writeFileSync(join(w.home, ".codex/hooks.json"), "{,}");
    assert.match(await setup({}), /^MISSING {2}.*hooks\.json is not valid JSON/m, "the other checks still run");
  });

  test("the lists are copied only to a machine that the owner named and that has the models", async (t) => {
    const w = fresh(t);
    const before = everywhere(w);
    const found = (...links) => ({ providers: [codex, claude], servers: {}, links });
    const ready = { ...desktop, servers: {}, providers: [codex, claude] };
    await w.lead.refuses(["sync", "Desktop", "Yes, copy them"], /No agents are saved/, found(ready));
    assert.equal(everywhere(w), before);
    save(w.lead, await w.lead.tl("setup", found(ready)));
    w.git("config", "teamlead.judge", "codex gpt-6-luna high"); // For this project only.
    await w.lead.refuses(["sync", "Desktop"], /quote what the owner said/, found(ready));
    await w.lead.refuses(["sync", "Phone", "Yes"], /No linked machine is called Phone\. Linked: Desktop/, found(ready));
    await w.lead.refuses(["sync", "Laptop", "Yes"], /does not answer, so nothing was copied/, found(laptop, ready));
    await w.lead.refuses(["sync", "Desktop", "Yes"], /which models Desktop has/, found(desktop));
    await w.lead.refuses(
      ["sync", "Desktop", "Yes"],
      /nothing was copied:\nbuilder claudeAgent .*lists no provider claudeAgent/,
      found({ ...ready, providers: [codex] }),
    );
    const twin = { ...ready, environmentId: "env-3" };
    await w.lead.refuses(["sync", "Desktop", "Yes"], /Use the environmentId: env-1, env-3/, found(ready, twin));
    const out = await w.lead.tl(["sync", "desktop", "Yes, copy them"], found(ready));
    const input = JSON.parse(out.match(/^t3_thread_launch (.*)$/m)[1]);
    assert.equal(input.environmentId, "env-1");
    assert.deepEqual(input.modelSelection, {
      instanceId: "codex",
      model: "gpt-6.3-astra",
      options: { reasoningEffort: "high" },
    });
    assert.match(input.message, /They said: "Yes, copy them"/);
    assert.match(input.message, /If that prints a value, skip the command/);
    // The commands work on a machine that has none of this yet.
    const commands = input.message.match(/^git config --global teamlead.*$/gm);
    assert.equal(commands.length, 3);
    const other = join(w.dir, "other-home");
    fs.mkdirSync(other);
    const env = { HOME: other, USERPROFILE: other };
    const there = w.agent("other", w.dir, env);
    for (const command of commands) there.exec("git", words(command).slice(1));
    assert.equal(
      there.exec("git", ["config", "--global", "teamlead.judge"]),
      w.gitIn(w.dir, "config", "--global", "teamlead.judge") + "\n",
    );
  });

  test("JSON in another form is refused with the form to use", async (t) => {
    const w = fresh(t);
    await w.lead.refuses("setup", /not valid JSON/, "{");
    for (const wrong of ["null", "[]", '{"providers":[{}]}', '{"providers":[],"links":[{}]}', '{"providers":[null]}'])
      await w.lead.refuses("setup", /The form is different\. Use:\n\{/, wrong);
  });
});

describe("first use in a project", { concurrency: 6 }, () => {
  test("the first plan shows CI, review rules and open questions, and later ones do not", async (t) => {
    const w = world(t, {
      github: true,
      files: {
        "package.json": scripts({ test: "sh check.sh", build: "true" }),
        "AGENTS.md": "Be kind.\n",
        "docs/start.md": "Hello\n",
        ".github/workflows/ci.yml": "on: pull_request\n",
        ".github/CODEOWNERS": "* @acme\n",
      },
    });
    w.git("config", "--unset", "teamlead.check");
    const first = await w.lead.tl([]);
    assert.match(first, /^Read: AGENTS\.md, docs\/\.$/m);
    assert.match(first, /^CI: \.github\/workflows\/ci\.yml\./m);
    assert.match(first, /gh api .*repos\/acme\/app\/rules\/branches\/main/);
    const shown = await w.lead.tl("plan", plan);
    assert.match(shown, /First TeamLead plan in this project/);
    assert.match(shown, /^- CI: \.github\/workflows\/ci\.yml\. Review rules in the project: \.github\/CODEOWNERS\.$/m);
    assert.match(shown, /^- Notes for later runs stay on this machine/m);
    assert.match(shown, /^- Open question: The checks do not run the project's build\. Should they\?$/m);
    assert.match(shown, /^- Open question: \.github\/CODEOWNERS can mean/m);
    assert.match(await w.lead.tl([]), /Open question: The checks/, "a lead that lost the plan gets all of it again");
    await w.lead.tl(["config", "check", "sh check.sh && npm run build"]);
    await w.lead.tl("config land ask");
    const again = await w.lead.tl("plan", plan);
    assert.match(again, /Checks: `sh check\.sh && npm run build`.*waits for your OK to merge/);
    assert.match(again, /First TeamLead plan/);
    assert.doesNotMatch(again, /Open question|open question/);
    await w.lead.tl(["approve", "Yes"]);
    const added = await w.lead.tl("plan", { changes: [change("b")] });
    assert.doesNotMatch(added, /First TeamLead plan/);
    const other = w.agent("another-thread", w.root);
    assert.doesNotMatch(await other.tl([]), /FIRST USE/);
    assert.doesNotMatch(await other.tl("plan", plan), /First TeamLead plan/);
  });

  test("a project that approves plans by itself sees it with the first plan only", async (t) => {
    const w = world(t, { settings: { approve: "auto" } });
    assert.match(await w.lead.tl("plan", plan), /First TeamLead plan/);
    assert.doesNotMatch(await w.lead.tl("plan", { changes: [change("b")] }), /First TeamLead plan/);
  });

  test("private notes are started once and never replaced", async (t) => {
    const w = world(t);
    const notes = join(w.root, ".teamlead/memory/MEMORY.md");
    await begin(w, [change("a")]);
    assert.match(fs.readFileSync(notes, "utf8"), /^# Project notes\n/);
    assert.equal(w.git("status", "--porcelain"), "", "Git does not offer them for a commit");
    assert.doesNotMatch(await w.agent("other", w.root).tl([]), /Read them before planning/, "nothing is in them yet");
    fs.rmSync(notes);
    await w.agent("other", w.root).tl("plan", plan);
    assert.ok(!fs.existsSync(notes), "only a new project gets them");

    const mine = world(t);
    mine.write({ ".teamlead/memory/MEMORY.md": "Mine.\n" });
    await mine.lead.tl("plan", plan);
    assert.equal(fs.readFileSync(join(mine.root, ".teamlead/memory/MEMORY.md"), "utf8"), "Mine.\n");

    const shared = world(t, { files: { ".teamlead/memory/team.md": "Ours.\n" } });
    assert.match(await shared.lead.tl("plan", plan), /which this project shares through Git/);
    assert.deepEqual(fs.readdirSync(join(shared.root, ".teamlead/memory")), ["team.md"]);

    const visible = world(t, { files: { ".gitignore": "!.teamlead/memory/\n!.teamlead/memory/**\n" } });
    for (let time = 0; time < 2; time++)
      assert.match(await visible.lead.tl("plan", plan), /No page for notes was made/);
    const excluded = fs.readFileSync(join(visible.root, ".git/info/exclude"), "utf8");
    assert.equal(excluded.match(/teamlead\/memory/g).length, 1, "a plan that is sent again adds no second line");
    assert.ok(!fs.existsSync(join(visible.root, ".teamlead/memory")));
  });

  test("a remote, a branch or a package manager that is not clear becomes a question", async (t) => {
    const w = world(t, {
      files: { ...TESTED, "package-lock.json": "{}", "pnpm-lock.yaml": "" },
    });
    w.git("config", "--unset", "teamlead.check");
    for (const name of ["mine", "theirs"]) w.git("remote", "add", name, `git@github.com:${name}/app.git`);
    w.git("switch", "-q", "-c", "work");
    const out = await w.lead.tl("plan", plan);
    assert.match(out, /Open question: There are several remotes \(mine, theirs\).* until one is chosen\. Which one/);
    assert.match(out, /Open question: No base branch is set, and work is checked out, so main was taken by its name\./);
    assert.match(out, /Open question: package-lock\.json and pnpm-lock\.yaml belong to different package managers\./);
    for (const [name, value] of Object.entries({ land: "local", base: "main", setup: "none", check: "sh check.sh" }))
      await w.lead.tl(["config", name, value]);
    assert.doesNotMatch(await w.lead.tl("plan", plan), /Open question/);
  });

  test("a project without a known check names the CI that can show it", async (t) => {
    const w = world(t, { files: { ".gitlab-ci.yml": "test:\n  script: make verify\n" } });
    w.git("config", "--unset", "teamlead.check");
    await w.lead.refuses(
      "plan",
      /No check command was found .* Its CI can show .*: \.gitlab-ci\.yml\. Set the one/,
      plan,
    );
    assert.ok(!fs.existsSync(join(w.root, ".teamlead")), "nothing is written for a plan that was refused");
  });
});
