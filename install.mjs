#!/usr/bin/env node
// Installs TeamLead for every project of this user: node install.mjs [status|rollback|remove]
// Only files that TeamLead wrote are ever replaced or deleted. One that was edited by hand stops the command first.
import fs from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { guard } from "./teamlead-v2/recover.mjs";
import { atomic, hash, read } from "./teamlead-v2/store.mjs";

const source = join(dirname(fileURLToPath(import.meta.url)), "teamlead-v2");
const home = homedir();
const codex = resolve(process.env.CODEX_HOME || join(home, ".codex"));
const claude = resolve(process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"));
const root = join(home, ".agents/skills/teamlead-v2");
const recordFile = join(home, ".agents/teamlead-v2-install.json");
const previousFile = join(home, ".agents/teamlead-v2-previous.json");
const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;

class Problem extends Error {}
const fail = (message) => {
  throw new Problem(message);
};

/** Every file of this release with its text. */
function release() {
  const files = {};
  const HERE = "node tl.mjs in this file's folder";
  const skill = fs.readFileSync(join(source, "SKILL.md"), "utf8");
  if (!skill.includes(HERE)) fail("SKILL.md does not say where the command is.");
  const installed = skill.replace(HERE, () => `node ${quote(join(root, "tl.mjs"))}`);
  for (const name of fs.readdirSync(source).filter((name) => name.endsWith(".mjs")))
    files[join(root, name)] = fs.readFileSync(join(source, name), "utf8");
  for (const folder of [root, join(claude, "skills/teamlead-v2"), join(home, ".gemini/config/skills/teamlead-v2")])
    files[join(folder, "SKILL.md")] = installed;
  files[join(home, ".gemini/config/rules/teamlead-v2.md")] = `---\ntrigger: always_on\n---\n\n${guard(root)}\n`;
  return files;
}

/**
 * Brings the files on disk from what the record says to what is wanted. A file may already have its new text,
 * because an earlier attempt was interrupted. Anything else was changed by someone and is left alone.
 */
function apply(wanted, record) {
  const paths = [...new Set([...Object.keys(wanted), ...Object.keys(record)])];
  const now = Object.fromEntries(paths.map((path) => [path, read(path)]));
  const foreign = paths.filter((path) => {
    const text = now[path];
    return text !== null && text !== wanted[path] && hash(text) !== record[path];
  });
  if (foreign.length)
    fail(`These files were not written by TeamLead or were edited since. Move them away first:\n${foreign.join("\n")}`);
  return () => {
    for (const path of paths) {
      if (wanted[path] === undefined) fs.rmSync(path, { force: true });
      else if (now[path] !== wanted[path]) atomic(path, wanted[path]);
    }
    for (const folder of new Set(paths.map(dirname)))
      if (folder.endsWith("teamlead-v2") && fs.existsSync(folder) && !fs.readdirSync(folder).length)
        fs.rmdirSync(folder);
  };
}

/** Adds or removes the two hook entries in a provider's settings. Everything else in the file stays as it is. */
function hooks(path, provider, wanted) {
  const script = quote(join(root, "hook.mjs"));
  const before = read(path);
  const settings = JSON.parse(before ?? "{}");
  const own = (hook) => typeof hook?.command === "string" && hook.command.includes(script);
  settings.hooks ??= {};
  for (const event of ["SessionStart", "UserPromptSubmit"]) {
    const entries = settings.hooks[event] ?? [];
    if (!Array.isArray(entries)) fail(`The hooks in ${path} have a form that this installer does not know.`);
    const command = `${quote(process.execPath)} ${script} ${provider}`;
    const entry = { hooks: [{ type: "command", command, timeout: 5 }] };
    const kept = entries
      .map((item) => (item?.hooks?.some?.(own) ? { ...item, hooks: item.hooks.filter((hook) => !own(hook)) } : item))
      .filter((item) => item?.hooks?.length !== 0);
    if (wanted) kept.push(entry);
    if (kept.length) settings.hooks[event] = kept;
    else delete settings.hooks[event];
  }
  if (!Object.keys(settings.hooks).length) delete settings.hooks;
  if (JSON.stringify(settings) === JSON.stringify(JSON.parse(before ?? "{}"))) return () => {};
  const mode = before === null ? 0o600 : fs.statSync(path).mode & 0o777;
  return () => {
    atomic(path, JSON.stringify(settings, null, 2) + "\n");
    fs.chmodSync(path, mode);
  };
}

const providers = [
  [join(codex, "hooks.json"), "codex"],
  [join(claude, "settings.json"), "claude"],
];

function install(record) {
  const wanted = release();
  const layout = [home, codex, claude];
  if (record && JSON.stringify(record.layout) !== JSON.stringify(layout))
    fail("The provider folders are not where they were at the last install. Restore CODEX_HOME and CLAUDE_CONFIG_DIR.");
  const old = record?.files ?? {};
  const steps = [apply(wanted, old), ...providers.map(([path, name]) => hooks(path, name, true))];
  const files = Object.fromEntries(Object.entries(wanted).map(([path, text]) => [path, hash(text)]));
  const current = record && JSON.stringify(record.files) === JSON.stringify(files);
  // A complete older version is kept for `rollback`. After an interrupted update the saved one is still the right one.
  if (record && !current && Object.entries(old).every(([path, sum]) => hash(read(path) ?? "") === sum)) {
    const texts = Object.fromEntries(Object.keys(old).map((path) => [path, read(path)]));
    atomic(previousFile, JSON.stringify({ record, texts }) + "\n");
  }
  for (const step of steps) step();
  atomic(recordFile, JSON.stringify({ layout, files }, null, 2) + "\n");
  if (record)
    return current ? "TeamLead was already up to date." : "TeamLead is updated. Undo with: node install.mjs rollback";
  const server = { command: process.execPath, args: [join(root, "stock.mjs")], enabled: true, eager: true };
  return `TeamLead is installed for Codex, Claude Code, Gemini and Grok.

Two things are left to do once:
1. Paste this into a T3 Code chat with full access:
   Call t3_mcp_servers_read. Then register my TeamLead recovery tool with t3_mcp_server_update and ${JSON.stringify({ name: "teamlead", server })}. Leave an identical entry alone. If the name is used for something else, stop and tell me.
2. Choose your agents. The README shows how.

Agent sessions that are already open see the skill after a restart.`;
}

function rollback(record) {
  const previous = JSON.parse(read(previousFile) ?? "null");
  if (!record || !previous) fail("There is no earlier version to go back to.");
  apply(previous.texts, record.files)();
  atomic(recordFile, JSON.stringify(previous.record, null, 2) + "\n");
  fs.rmSync(previousFile);
  return "The version from before the last update is back. Restart open agent sessions.";
}

function remove(record) {
  if (!record) fail("TeamLead is not installed.");
  const steps = [apply({}, record.files), ...providers.map(([path, name]) => hooks(path, name, false))];
  for (const step of steps) step();
  for (const file of [recordFile, previousFile]) fs.rmSync(file, { force: true });
  return 'TeamLead is removed. Also remove the "teamlead" tool in T3 Code under Settings, Tools.';
}

function status(record) {
  if (!record) return "TeamLead is not installed.";
  const wanted = release();
  const paths = Object.keys(record.files);
  const edited = paths.filter((path) => hash(read(path) ?? "") !== record.files[path]);
  const same = paths.length === Object.keys(wanted).length && paths.every((path) => read(path) === wanted[path]);
  if (edited.length) return `These installed files are missing or were edited:\n${edited.join("\n")}`;
  return same
    ? "TeamLead is installed and up to date."
    : "Another version of TeamLead is installed. Update with: node install.mjs";
}

try {
  if (process.platform === "win32") fail("TeamLead needs macOS or Linux.");
  const [command = "install", ...extra] = process.argv.slice(2);
  const run = { install, status, rollback, remove }[command];
  if (!run || extra.length) fail("Use: node install.mjs [status|rollback|remove]");
  console.log(run(JSON.parse(read(recordFile) ?? "null")));
} catch (error) {
  if (!(error instanceof Problem)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
