#!/usr/bin/env node
// Installs TeamLead for every project of this user: node install.mjs [status|rollback|remove]
// Only files that TeamLead wrote are ever replaced or deleted. One that was edited by hand stops the command first.
import fs from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  broken,
  claude,
  edited,
  EVENTS,
  home,
  hookCommand,
  hooksIn,
  installed,
  layout,
  node,
  owned,
  parse,
  providers,
  recordFile,
  recoveryTool,
  root,
  samePlaces,
  settingsFile,
} from "./teamlead-v2/installation.mjs";
import { guard } from "./teamlead-v2/recover.mjs";
import { atomic, commandIn, fail, hash, Problem, read, UNCHECKED } from "./teamlead-v2/store.mjs";

const source = join(dirname(fileURLToPath(import.meta.url)), "teamlead-v2");
const previousFile = join(home, ".agents/teamlead-v2-previous.json");

/** Every file of this release with its text. */
function release() {
  const files = {};
  const HERE = "node tl.mjs in this file's folder";
  const skill = fs.readFileSync(join(source, "SKILL.md"), "utf8");
  if (!skill.includes(HERE)) fail("SKILL.md does not say where the command is.");
  const installed = skill.replace(HERE, () => commandIn(root));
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

/**
 * Puts hook commands where TeamLead's are now, or else after the others. An event without a command loses its hook.
 * Everything else in the file stays as it is.
 */
function hooks(path, commands) {
  const own = owned(path);
  const file = settingsFile(path);
  const before = read(file);
  const settings = parse(path, before);
  settings.hooks ??= {};
  for (const event of EVENTS) {
    const entries = settings.hooks[event] ?? [];
    if (!Array.isArray(entries)) fail(`The hooks in ${path} have a form that this installer does not know.`);
    let command = commands[event];
    const wanted = entries.flatMap((item) => {
      if (!item?.hooks?.some?.(own)) return [item];
      const kept = item.hooks.flatMap((hook) => {
        if (!own(hook)) return [hook];
        const replaced = command ? [{ ...hook, command }] : [];
        command = null;
        return replaced;
      });
      return kept.length ? [{ ...item, hooks: kept }] : [];
    });
    if (command) wanted.push({ hooks: [{ type: "command", command, timeout: 5 }] });
    if (wanted.length) settings.hooks[event] = wanted;
    else delete settings.hooks[event];
  }
  if (!Object.keys(settings.hooks).length) delete settings.hooks;
  if (JSON.stringify(settings) === JSON.stringify(parse(path, before))) return () => {};
  const mode = before === null ? 0o600 : fs.statSync(file).mode & 0o777;
  return () => {
    atomic(file, JSON.stringify(settings, null, 2) + "\n");
    fs.chmodSync(file, mode);
  };
}

/** The hook commands of this release for one provider. */
const current = (provider) => Object.fromEntries(EVENTS.map((event) => [event, hookCommand(node, provider)]));
/** T3 starts the recovery tool itself, and only a chat can tell it how. */
const registration = () =>
  `Paste this into a T3 Code chat with full access:
   Call t3_mcp_servers_read. Then register my TeamLead recovery tool with t3_mcp_server_update and ${JSON.stringify(recoveryTool())}. Leave an identical entry alone, and replace one that starts the same file with another command. If the name is used for something else, stop and tell me.`;

function install(record) {
  const wanted = release();
  samePlaces(record);
  const old = record?.files ?? {};
  const steps = [apply(wanted, old), ...providers.map(([path, name]) => hooks(path, current(name)))];
  const files = Object.fromEntries(Object.entries(wanted).map(([path, text]) => [path, hash(text)]));
  const same = record && JSON.stringify(record.files) === JSON.stringify(files);
  const repaired = record && providers.some(([path, name]) => !isDeepStrictEqual(hooksIn(path), current(name)));
  // A complete older version is kept for `rollback`. After an interrupted update the saved one is still the right one.
  if (record && !same && Object.entries(old).every(([path, sum]) => hash(read(path) ?? "") === sum)) {
    const texts = Object.fromEntries(Object.keys(old).map((path) => [path, read(path)]));
    const commands = Object.fromEntries(providers.map(([path]) => [path, hooksIn(path)]));
    atomic(previousFile, JSON.stringify({ record, texts, hooks: commands }) + "\n");
  }
  for (const step of steps) step();
  if (!record) atomic(UNCHECKED, "The first TeamLead session checks this machine and removes this file.\n");
  atomic(recordFile, JSON.stringify({ layout, files }, null, 2) + "\n");
  if (record) {
    const done = same
      ? "TeamLead was already up to date."
      : "TeamLead is updated. Undo with: node install.mjs rollback";
    return repaired
      ? `${done}\n\nIts hooks start ${node} now. The recovery tool has to do the same. ${registration()}`
      : done;
  }
  return `TeamLead is installed for Codex, Claude Code, Gemini and Grok.

Two things are left to do once:
1. ${registration()}
2. Choose your agents. Open a project in T3 Code and send $teamlead-v2 with a task. The first session checks this machine and recommends agents.

Agent sessions that are already open see the skill after a restart.`;
}

function rollback(record) {
  const previous = JSON.parse(read(previousFile) ?? "null");
  if (!record || !previous) fail("There is no earlier version to go back to.");
  samePlaces(record);
  const steps = [apply(previous.texts, record.files), ...providers.map(([path]) => hooks(path, previous.hooks[path]))];
  for (const step of steps) step();
  atomic(recordFile, JSON.stringify(previous.record, null, 2) + "\n");
  fs.rmSync(previousFile);
  return "The version from before the last update is back. Restart open agent sessions.";
}

function remove(record) {
  if (!record) fail("TeamLead is not installed.");
  samePlaces(record);
  const steps = [apply({}, record.files), ...providers.map(([path]) => hooks(path, {}))];
  for (const step of steps) step();
  for (const file of [recordFile, previousFile, UNCHECKED]) fs.rmSync(file, { force: true });
  return 'TeamLead is removed. Also remove the "teamlead" tool in T3 Code under Settings, Tools.';
}

function status(record) {
  if (!record) return "TeamLead is not installed.";
  samePlaces(record);
  const wanted = release();
  const paths = Object.keys(record.files);
  const changed = edited(record);
  const same = paths.length === Object.keys(wanted).length && paths.every((path) => read(path) === wanted[path]);
  if (changed.length) return `These installed files are missing or were edited:\n${changed.join("\n")}`;
  const missing = broken();
  if (missing.length)
    return `TeamLead's hooks are missing or start a Node that was removed:\n${missing.join("\n")}\nRepair them with: node install.mjs`;
  return same
    ? "TeamLead is installed and up to date."
    : "Another version of TeamLead is installed. Update with: node install.mjs";
}

try {
  const [command = "install", ...extra] = process.argv.slice(2);
  const run = { install, status, rollback, remove }[command];
  if (!run || extra.length) fail("Use: node install.mjs [status|rollback|remove]");
  console.log(run(installed()));
} catch (error) {
  if (!(error instanceof Problem)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
