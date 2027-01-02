import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { delimiter, dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "./suite.mjs";
import { execFileSync, shell, spawnSync, WINDOWS } from "./tools.mjs";
import { change, sandbox, word, words, world } from "./world.mjs";

const installer = fileURLToPath(new URL("../install.mjs", import.meta.url));
const SKILL = ".agents/skills/teamlead-v2";
const RECORD = ".agents/teamlead-v2-install.json";

/** A home folder with someone's own settings in it. */
function person(t) {
  const { home, env } = sandbox(t);
  const at = (path) => join(home, path);
  const me = {
    home,
    at,
    env,
    read: (path) => (fs.existsSync(at(path)) ? fs.readFileSync(at(path), "utf8") : null),
    write(path, text) {
      fs.mkdirSync(dirname(at(path)), { recursive: true });
      fs.writeFileSync(at(path), text);
    },
    run: (...args) => execFileSync(process.execPath, [installer, ...args], { env, encoding: "utf8" }),
    refuses(pattern, ...args) {
      const result = spawnSync(process.execPath, [installer, ...args], { env, encoding: "utf8" });
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, pattern);
      assert.doesNotMatch(result.stderr, /at .*\.mjs:\d+/);
    },
    /** Every file below home with its text. */
    all: () =>
      Object.fromEntries(
        fs
          .readdirSync(home, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => join(entry.parentPath, entry.name))
          .sort()
          .map((path) => [path.slice(home.length + 1).replaceAll(sep, "/"), fs.readFileSync(path, "utf8")]),
      ),
  };
  me.write(
    ".claude/settings.json",
    JSON.stringify(
      { model: "x", hooks: { SessionStart: [{ hooks: [{ type: "command", command: "mine" }] }] } },
      null,
      2,
    ) + "\n",
  );
  return me;
}

/** A path as it is written in a JSON file, where Windows paths have two backslashes for each. */
const inJson = (path) => JSON.stringify(path).slice(1, -1);
const hookWord = (settings, path) =>
  WINDOWS && settings.includes("codex") ? `'${path.replaceAll("'", "''")}'` : word(path);

/** Links a file. On Windows that takes Developer Mode or an administrator, and without them nobody has such a link. */
function linkFile(t, target, path) {
  try {
    fs.symlinkSync(target, path, "file");
    return true;
  } catch (error) {
    if (!WINDOWS || error.code !== "EPERM") throw error;
    t.skip("This Windows account is not allowed to link files.");
    return false;
  }
}

/** Turns an installation into one of an older release that had another set of files. */
function older(me) {
  const record = JSON.parse(me.read(RECORD));
  const put = (path, text) => {
    me.write(path, text);
    record.files[me.at(path)] = createHash("sha256").update(text).digest("hex");
  };
  put(`${SKILL}/gone.mjs`, "// A module that the new release no longer has.\n");
  put(`${SKILL}/tl.mjs`, "// The old command.\n");
  put(`${SKILL}/SKILL.md`, "The old skill.\n");
  me.write(RECORD, JSON.stringify({ ...record, configs: [] }, null, 2) + "\n");
  return me.all();
}

describe("installing", { concurrency: 6 }, () => {
  test("installs for every provider, works from there, and can be removed without a trace", (t) => {
    const me = person(t);
    const before = me.all();
    assert.match(me.run(), /TeamLead is installed[\s\S]*t3_mcp_server_update and \{"name":"teamlead"/);
    for (const folder of [SKILL, ".claude/skills/teamlead-v2", ".gemini/config/skills/teamlead-v2"])
      assert.deepEqual(
        words(me.read(`${folder}/SKILL.md`).match(/means: (node .+?)\. Run it/)[1]),
        ["node", me.at(`${SKILL}/tl.mjs`)],
        folder,
      );
    assert.match(me.read(".gemini/config/rules/teamlead-v2.md"), /^---\ntrigger: always_on\n---\n\nTeamLead check/);
    assert.match(
      execFileSync(process.execPath, [me.at(SKILL + "/tl.mjs"), "help"], { env: me.env, encoding: "utf8" }),
      /tl plan/,
    );
    const claude = JSON.parse(me.read(".claude/settings.json"));
    assert.equal(claude.model, "x");
    assert.equal(claude.hooks.SessionStart.length, 2);
    const [{ hooks }] = claude.hooks.UserPromptSubmit;
    const event = JSON.stringify({ hook_event_name: "UserPromptSubmit", cwd: me.home });
    assert.equal(
      execFileSync(shell(), ["-c", hooks[0].command], { env: me.env, input: event, encoding: "utf8" }),
      "{}\n",
    );
    assert.match(me.read(".codex/hooks.json"), /hook\.mjs' codex/);
    assert.match(me.run("status"), /up to date/);
    assert.match(me.run(), /already up to date/);
    me.run("remove");
    assert.deepEqual({ ...me.all(), ".codex/hooks.json": undefined }, { ...before, ".codex/hooks.json": undefined });
    assert.match(me.run("status"), /not installed/);
  });

  test("the installed skill, guard, recovery server and provider shells work with spaces and apostrophes", async (t) => {
    const w = world(t);
    await w.lead.tl("plan", { goal: "Test", changes: [change("a")] });
    const home = join(w.dir, "Owner's Home");
    const env = { ...w.lead.shell, HOME: home, USERPROFILE: home };
    const at = (path) => join(home, path);
    const read = (path) => fs.readFileSync(at(path), "utf8");
    const run = (program, args, input) => execFileSync(program, args, { env, cwd: w.root, encoding: "utf8", input });
    const install = (...args) => run(process.execPath, [installer, ...args]);
    fs.mkdirSync(at(".codex"), { recursive: true });
    fs.writeFileSync(at(".codex/hooks.json"), '\uFEFF{"hooks":{}}\r\n');
    const request = install().match(/t3_mcp_server_update and (.*)\. Leave/)[1];
    const { server } = JSON.parse(request);
    assert.deepEqual(server.args, [at(SKILL + "/stock.mjs")]);
    const answer = run(
      server.command,
      server.args,
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "teamlead_recover" } }) + "\n",
    );
    assert.match(JSON.parse(answer).result.content[0].text, /You lead/);
    const cli = read(SKILL + "/SKILL.md").match(/means: (node .+?)\. Run it/)[1];
    const guard = read(".gemini/config/rules/teamlead-v2.md");
    assert.ok(guard.includes(`run ${cli} recover`));
    const ps = ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command"]];
    const bash = [shell(), ["-c"]];
    for (const [program, args] of WINDOWS ? [bash, ps] : [bash]) {
      assert.match(run(program, [...args, cli + " recover"]), /You lead/);
      assert.ok(run(program, [...args, cli + " help"]).includes(cli));
    }
    for (const provider of ["claude", "codex"]) {
      const settings = JSON.parse(read(provider === "claude" ? ".claude/settings.json" : ".codex/hooks.json"));
      const [program, args] = WINDOWS && provider === "codex" ? ps : bash;
      for (const event of ["SessionStart", "UserPromptSubmit"]) {
        const command = settings.hooks[event][0].hooks[0].command;
        const cwd =
          WINDOWS && provider === "claude" ? w.root.replaceAll("\\", "/").replace(/^([A-Z]):/i, "/$1") : w.root;
        const result = run(program, [...args, command], JSON.stringify({ hook_event_name: event, cwd }));
        const text = JSON.parse(result).hookSpecificOutput.additionalContext;
        assert.ok(text.includes(cli), text);
        assert.match(text, provider === "claude" ? /You lead/ : /TeamLead check/);
      }
    }
    assert.match(install("status"), /up to date/);
    assert.match(install(), /already up to date/);
    install("remove");
    assert.deepEqual(JSON.parse(read(".codex/hooks.json")), {});
  });

  test("an update deletes what the new release dropped, and rollback brings the old version back", (t) => {
    const me = person(t);
    me.run();
    const fresh = me.all();
    const old = older(me);
    assert.match(me.run("status"), /Another version/);
    assert.match(me.run(), /Undo with: node install\.mjs rollback/);
    assert.equal(me.read(`${SKILL}/gone.mjs`), null);
    assert.equal(me.read(`${SKILL}/tl.mjs`), fresh[`${SKILL}/tl.mjs`]);
    me.run("rollback");
    assert.deepEqual(me.all(), old);
    me.refuses(/no earlier version/, "rollback");
    me.run();
    assert.equal(me.read(`${SKILL}/SKILL.md`), fresh[`${SKILL}/SKILL.md`]);
  });

  test("an interrupted update is completed, and rollback still returns to the old version", (t) => {
    const me = person(t);
    me.run();
    const fresh = me.all();
    const old = older(me);
    me.run();
    // As if the process had stopped halfway: one file new, one still to be deleted, the record not yet written.
    me.write(RECORD, old[RECORD]);
    me.write(`${SKILL}/SKILL.md`, old[`${SKILL}/SKILL.md`]);
    me.write(`${SKILL}/gone.mjs`, old[`${SKILL}/gone.mjs`]);
    fs.rmSync(me.at(`${SKILL}/git.mjs`));
    me.run();
    assert.equal(me.read(`${SKILL}/gone.mjs`), null);
    assert.equal(me.read(`${SKILL}/git.mjs`), fresh[`${SKILL}/git.mjs`]);
    me.run("rollback");
    assert.deepEqual(me.all(), old);
  });

  test("a file that was edited by hand stops everything before anything changes", (t) => {
    const me = person(t);
    me.write(`${SKILL}/tl.mjs`, "someone else's\n");
    me.refuses(/were not written by TeamLead[\s\S]*tl\.mjs/);
    fs.rmSync(me.at(SKILL), { recursive: true });
    me.run();
    older(me);
    me.write(`${SKILL}/gone.mjs`, "my own notes\n");
    const before = me.all();
    me.refuses(/edited since[\s\S]*gone\.mjs/);
    me.refuses(/edited since[\s\S]*gone\.mjs/, "remove");
    assert.deepEqual(me.all(), before);
    assert.match(me.run("status"), /were edited:\n.*gone\.mjs/);
  });

  test("a wrong command explains itself", (t) => {
    person(t).refuses(/Use: node install\.mjs \[status\|rollback\|remove\]/, "upgrade");
  });

  const SETTINGS = [".claude/settings.json", ".codex/hooks.json"];

  test("a command that only mentions TeamLead's hook stays on install, repair and removal", (t) => {
    const me = person(t);
    for (const path of SETTINGS) {
      const codex = path.includes("codex");
      const command =
        (WINDOWS && codex ? "& " : "") +
        hookWord(path, me.at("my tool")) +
        " " +
        hookWord(path, me.at(SKILL + "/hook.mjs")) +
        (codex ? " codex" : " claude");
      me.write(path, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command }] }] } }));
    }
    for (const action of ["install", "install", "remove"]) {
      me.run(action);
      for (const path of SETTINGS) {
        const entries = JSON.parse(me.read(path)).hooks.SessionStart;
        assert.match(entries[0].hooks[0].command, /my tool/);
        assert.equal(entries.length, action === "remove" ? 1 : 2);
      }
    }
  });

  test("status reports a missing hook and reinstall repairs just that event", (t) => {
    const me = person(t);
    me.run();
    const path = ".codex/hooks.json";
    const before = JSON.parse(me.read(path));
    me.write(path, JSON.stringify({ hooks: { SessionStart: before.hooks.SessionStart } }));
    assert.match(me.run("status"), /hooks are missing.*\n.*hooks\.json/);
    me.run();
    assert.deepEqual(JSON.parse(me.read(path)), before);
  });

  test("rollback also brings back the hook commands of the old version", (t) => {
    const me = person(t);
    me.run();
    for (const path of SETTINGS)
      me.write(path, me.read(path).replaceAll(inJson(hookWord(path, process.execPath)), "'/old/node'"));
    const old = older(me);
    me.run();
    for (const path of SETTINGS) assert.doesNotMatch(me.read(path), /\/old\/node/);
    me.run("rollback");
    assert.deepEqual(me.all(), old);
  });

  test("settings behind a link stay behind it, and hooks keep their order", (t) => {
    const me = person(t);
    fs.rmSync(me.at(".claude/settings.json"));
    me.write("dotfiles/claude.json", '{"model":"x"}\n');
    if (!linkFile(t, "../dotfiles/claude.json", me.at(".claude/settings.json"))) return;
    me.run();
    const settings = JSON.parse(me.read("dotfiles/claude.json"));
    assert.match(settings.hooks.SessionStart[0].hooks[0].command, /hook\.mjs' claude/);
    settings.hooks.SessionStart.push({ hooks: [{ type: "command", command: "mine" }] });
    me.write("dotfiles/claude.json", JSON.stringify(settings, null, 2) + "\n");
    const before = me.read("dotfiles/claude.json");
    older(me);
    me.run();
    assert.equal(me.read("dotfiles/claude.json"), before, "an update with the same hooks changes nothing");
    me.run("remove");
    assert.ok(fs.lstatSync(me.at(".claude/settings.json")).isSymbolicLink());
    assert.deepEqual(JSON.parse(me.read("dotfiles/claude.json")), {
      model: "x",
      hooks: { SessionStart: [{ hooks: [{ type: "command", command: "mine" }] }] },
    });
  });

  test("settings that are empty are filled, and ones with a mistake in them are named and left alone", (t) => {
    const me = person(t);
    me.write(".claude/settings.json", "");
    me.write(".codex/hooks.json", '{"hooks": {},}');
    const before = me.all();
    me.refuses(/hooks\.json is not valid JSON\. Correct it first\./);
    assert.deepEqual(me.all(), before);
    me.write(".codex/hooks.json", "{}");
    me.run();
    assert.match(me.read(".claude/settings.json"), /hook\.mjs/);
  });

  test("settings behind a link that leads nowhere are left alone", (t) => {
    const me = person(t);
    fs.rmSync(me.at(".claude/settings.json"));
    if (!linkFile(t, "../gone.json", me.at(".claude/settings.json"))) return;
    const before = me.all();
    me.refuses(/settings\.json.*link/);
    assert.deepEqual(me.all(), before);
  });

  test("a provider folder that moved stops rollback and removal before anything changes", (t) => {
    const me = person(t);
    me.run();
    older(me);
    me.run();
    const before = me.all();
    me.env.CODEX_HOME = me.at("elsewhere");
    for (const command of ["install", "rollback", "remove"]) me.refuses(/Restore CODEX_HOME/, command);
    assert.deepEqual(me.all(), before);
  });

  test("hooks start Node through a link that outlives an upgrade, and one that is gone is noticed and repaired", (t) => {
    const me = person(t);
    const link = me.at(WINDOWS ? "Owner's bin/node.exe" : "Owner's bin/node"); // Homebrew keeps one to its newest version on the PATH.
    fs.mkdirSync(dirname(link));
    if (!linkFile(t, process.execPath, link)) return;
    me.env.PATH = [WINDOWS ? `"${dirname(link)}"` : dirname(link), me.env.PATH].join(delimiter);
    me.run();
    for (const path of SETTINGS) {
      assert.ok(me.read(path).includes(`${inJson(hookWord(path, link))} `), path);
      me.write(path, me.read(path).replaceAll(inJson(hookWord(path, link)), "'/Cellar/node/24.1.0/bin/node'"));
    }
    const files = [...SETTINGS].reverse().map(me.at).join("\n");
    assert.ok(me.run("status").includes(`start a Node that was removed:\n${files}\nRepair them with`));
    const out = me.run();
    assert.match(out, /already up to date[\s\S]*t3_mcp_server_update and \{"name":"teamlead"/);
    assert.ok(out.includes(`"command":${JSON.stringify(link)}`), "the recovery tool has to start it the same way");
    assert.match(me.run("status"), /up to date/);
    for (const path of SETTINGS) assert.doesNotMatch(me.read(path), /Cellar/);
  });
});
