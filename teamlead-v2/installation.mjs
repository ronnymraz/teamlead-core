// What the installer puts on this machine, and whether it is still complete. Used by install.mjs and `tl setup`.
import fs from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, isAbsolute, join, resolve } from "node:path";
import { fail, hash, powershell, quote, read, samePath } from "./store.mjs";

export const home = homedir();
const codex = resolve(process.env.CODEX_HOME || join(home, ".codex"));
export const claude = resolve(process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"));
export const root = join(home, ".agents/skills/teamlead-v2");
export const recordFile = join(home, ".agents/teamlead-v2-install.json");
const windows = process.platform === "win32";

export const EVENTS = ["SessionStart", "UserPromptSubmit"];
export const providers = [
  [join(codex, "hooks.json"), "codex"],
  [join(claude, "settings.json"), "claude"],
];

// Claude uses Git Bash. Codex runs the command in PowerShell on a native Windows session.
export function hookCommand(program, provider) {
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
export const owned = (path) => {
  const [, provider] = providers.find(([file]) => file === path);
  return (hook) => hook?.type === "command" && hookNode(hook.command, provider) !== null;
};

/** Where a provider's settings are. Owners link that file to their dotfiles, and the link has to stay. */
export function settingsFile(path) {
  if (!fs.lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return path;
  return fs.existsSync(path)
    ? fs.realpathSync(path)
    : fail(`${path} is a link that leads nowhere. Repair or remove it first.`);
}

export function parse(path, text) {
  try {
    return JSON.parse(text?.trim() || "{}");
  } catch (error) {
    return fail(`${path} is not valid JSON. Correct it first. ${error.message}`);
  }
}

/** TeamLead's hook commands as they are in a provider's settings, by event. */
export function hooksIn(path) {
  const { hooks } = parse(path, read(settingsFile(path)));
  const found = (event) => [hooks?.[event] ?? []].flat().flatMap((item) => item?.hooks ?? []);
  return Object.fromEntries(EVENTS.map((event) => [event, found(event).find(owned(path))?.command]));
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
export const node = findNode();

/** The settings files in which a hook is missing or starts a Node that was removed. */
export const broken = () =>
  providers
    .filter(([path, name]) =>
      Object.values(hooksIn(path)).some((command) => {
        const program = hookNode(command, name);
        return !program || !fs.statSync(program, { throwIfNoEntry: false })?.isFile();
      }),
    )
    .map(([path]) => path);

/** T3 starts the recovery tool itself. This is how it has to be registered there. */
export const recoveryTool = () => ({
  name: "teamlead",
  server: { command: node, args: [join(root, "stock.mjs")], enabled: true, eager: true },
});

export const layout = [home, codex, claude];
/** What was installed went into certain folders, and only there can it be replaced or removed. */
export function samePlaces(record) {
  if (record && JSON.stringify(record.layout) !== JSON.stringify(layout))
    fail("The provider folders are not where they were at the last install. Restore CODEX_HOME and CLAUDE_CONFIG_DIR.");
}

/** What the last install wrote, or null. */
export function installed() {
  const text = read(recordFile);
  return text === null ? null : parse(recordFile, text);
}

/** Installed files that are missing or no longer as the installer wrote them. */
export const edited = (record) =>
  Object.keys(record.files).filter((path) => hash(read(path) ?? "") !== record.files[path]);
