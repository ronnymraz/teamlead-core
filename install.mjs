#!/usr/bin/env node
// Installs TeamLead for every project of this user: node install.mjs [status|rollback|remove]
// Only files that TeamLead wrote are ever replaced or deleted. One that was edited by hand stops the command first.
import fs from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { guard } from "./teamlead-v2/recover.mjs";
import { atomic, commandIn, hash, powershell, quote, read, samePath } from "./teamlead-v2/store.mjs";

const source = join(dirname(fileURLToPath(import.meta.url)), "teamlead-v2");
const home = homedir();
const codex = resolve(process.env.CODEX_HOME || join(home, ".codex"));
const claude = resolve(process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"));
const root = join(home, ".agents/skills/teamlead-v2");
const recordFile = join(home, ".agents/teamlead-v2-install.json");
const previousFile = join(home, ".agents/teamlead-v2-previous.json");
const windows = process.platform === "win32";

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

const EVENTS = ["SessionStart", "UserPromptSubmit"];
const providers = [
  [join(codex, "hooks.json"), "codex"],
  [join(claude, "settings.json"), "claude"],
];

// Claude uses Git Bash. Codex runs the command in PowerShell on a native Windows session.
function hookCommand(program, provider) {
  const script = join(root, "hook.mjs");
  if (windows && provider === "codex") return `& ${powershell(program)} ${powershell(script)} codex`;
  const word = (path) => quote(windows ? path.replaceAll("\\", "/") : path);
  return `${word(program)} ${word(script)} ${provider}`;
}

// Only a complete command of our form belongs to us. The Node path may have changed since installation.
function hookNode(command, provider) {
  if (typeof command !== "string") return null;
  const ps = windows && provider === "codex";
  const match = ps ? command.match(/^& '((?:[^']|'')+)' /) : command.match(/^'((?:[^']|'\\'')+)' /);
  const program = match?.[1].replaceAll(ps ? "''" : "'\\''", "'");
  if (!program || !isAbsolute(program) || hookCommand(program, provider) !== command) return null;
  return /^node(?:\.exe)?$/i.test(basename(program)) || samePath(program, process.execPath) ? program : null;
}
const owned = (path) => {
  const [, provider] = providers.find(([file]) => file === path);
  return (hook) => hook?.type === "command" && hookNode(hook.command, provider) !== null;
};

/** Where a provider's settings are. Owners link that file to their dotfiles, and the link has to stay. */
function settingsFile(path) {
  if (!fs.lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return path;
  return fs.existsSync(path)
    ? fs.realpathSync(path)
    : fail(`${path} is a link that leads nowhere. Repair or remove it first.`);
}

function parse(path, text) {
  try {
    return JSON.parse(text?.trim() || "{}");
  } catch (error) {
    return fail(`${path} is not valid JSON. Correct it first. ${error.message}`);
  }
}

/** TeamLead's hook commands as they are in a provider's settings, by event. */
function hooksIn(path) {
  const { hooks } = parse(path, read(settingsFile(path)));
  const found = (event) => [hooks?.[event] ?? []].flat().flatMap((item) => item?.hooks ?? []);
  return Object.fromEntries(EVENTS.map((event) => [event, found(event).find(owned(path))?.command]));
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

/**
 * How to start this Node from now on. Homebrew deletes a version when it installs the next one, and keeps a link to the
 * newest in a folder on the PATH. A folder that is itself a link can belong to a single shell.
 */
function findNode() {
  const real = (path) => {
    try {
      return fs.realpathSync.native(path);
    } catch {
      return null; // A PATH entry can be missing or inaccessible.
    }
  };
  const executable = real(process.execPath);
  for (let dir of (process.env.PATH ?? "").split(delimiter)) {
    if (windows) dir = dir.replace(/^"|"$/g, "");
    if (!isAbsolute(dir)) continue;
    const folder = real(dir);
    if (!folder || !samePath(folder, dir)) continue;
    const path = join(dir, windows ? "node.exe" : "node");
    const target = real(path);
    if (executable && target && samePath(target, executable)) return path;
  }
  return process.execPath;
}
const node = findNode();

/** The hook commands of this release for one provider. */
const current = (provider) => Object.fromEntries(EVENTS.map((event) => [event, hookCommand(node, provider)]));
/** The settings files in which a hook is missing or starts a Node that was removed. */
const broken = () =>
  providers
    .filter(([path, name]) =>
      Object.values(hooksIn(path)).some((command) => {
        const program = hookNode(command, name);
        return !program || !fs.statSync(program, { throwIfNoEntry: false })?.isFile();
      }),
    )
    .map(([path]) => path);

/** T3 starts the recovery tool itself, and only a chat can tell it how. */
const registration = () => {
  const server = { command: node, args: [join(root, "stock.mjs")], enabled: true, eager: true };
  return `Paste this into a T3 Code chat with full access:
   Call t3_mcp_servers_read. Then register my TeamLead recovery tool with t3_mcp_server_update and ${JSON.stringify({ name: "teamlead", server })}. Leave an identical entry alone, and replace one that starts the same file with another command. If the name is used for something else, stop and tell me.`;
};

const layout = [home, codex, claude];
/** What was installed went into certain folders, and only there can it be replaced or removed. */
function samePlaces(record) {
  if (record && JSON.stringify(record.layout) !== JSON.stringify(layout))
    fail("The provider folders are not where they were at the last install. Restore CODEX_HOME and CLAUDE_CONFIG_DIR.");
}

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
2. Choose your agents. The README shows how.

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
  for (const file of [recordFile, previousFile]) fs.rmSync(file, { force: true });
  return 'TeamLead is removed. Also remove the "teamlead" tool in T3 Code under Settings, Tools.';
}

function status(record) {
  if (!record) return "TeamLead is not installed.";
  samePlaces(record);
  const wanted = release();
  const paths = Object.keys(record.files);
  const edited = paths.filter((path) => hash(read(path) ?? "") !== record.files[path]);
  const same = paths.length === Object.keys(wanted).length && paths.every((path) => read(path) === wanted[path]);
  if (edited.length) return `These installed files are missing or were edited:\n${edited.join("\n")}`;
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
  console.log(run(JSON.parse(read(recordFile) ?? "null")));
} catch (error) {
  if (!(error instanceof Problem)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
