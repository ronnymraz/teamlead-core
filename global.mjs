import fs from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { atomic, read, safe, requireThat as check, hash } from "./teamlead-v2/files.mjs";
import { guard } from "./teamlead-v2/recovery.mjs";

const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
const events = ["SessionStart", "UserPromptSubmit"];

export function globalInstall(source, mode) {
  check(
    ["install", "remove", "status", "update"].includes(mode),
    "Use --global [install|status|update|remove]",
  );
  check(
    process.platform !== "win32",
    "Global hooks require a POSIX shell. Use project installation on Windows.",
  );
  const home = homedir();
  const codex = resolve(process.env.CODEX_HOME || join(home, ".codex"));
  const claude = resolve(process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"));
  const root = safe(home, ".agents/skills/teamlead-v2");
  const state = safe(home, ".agents/teamlead-v2-install.json");
  const saved = JSON.parse(read(state));
  const removing = mode === "remove";
  const files = new Map();
  const changes = [];
  const plan = (path, before, after) => {
    if (before !== after) changes.push({ path, before, after });
  };
  const marker = safe(home, ".gemini/config/rules/teamlead-v2.md");
  const directories = [
    root,
    safe(claude, "skills/teamlead-v2"),
    safe(home, ".gemini/config/skills/teamlead-v2"),
  ];
  for (const directory of directories) {
    for (const name of fs.readdirSync(source)) {
      if (directory !== root && !["SKILL.md", "EVENTS.md"].includes(name)) continue;
      const text = fs.readFileSync(safe(source, name), "utf8");
      files.set(
        safe(directory, name),
        name === "SKILL.md"
          ? text
              .replace(
                "Resolve tl.mjs and EVENTS.md beside this SKILL.md. For a project Claude install replace .agents with .claude.",
                "Use the absolute global helper below. Load procedures with tlv2 guide as needed.",
              )
              .replace(
                "node .agents/skills/teamlead-v2/tl.mjs",
                () => "node " + quote(join(root, "tl.mjs")),
              )
          : text,
      );
    }
  }
  files.set(marker, "---\ntrigger: always_on\n---\n\n" + guard(root) + "\n");
  const configs = [safe(codex, "hooks.json"), safe(claude, "settings.json")];
  const layout = [home, codex, claude];
  if (!saved && mode === "status") {
    console.log("Global TeamLead is absent.");
    return;
  }
  check(
    !saved || JSON.stringify(saved.layout) === JSON.stringify(layout),
    "Provider homes changed. Restore the installation environment first.",
  );
  check(saved || mode === "install", "Missing installation record");
  if (!saved)
    for (const d of directories) check(!fs.existsSync(d), "Existing skill, inspect first: " + d);
  const record = { layout, files: {}, configs: [] };
  for (const [path, contents] of files) {
    const before = read(path);
    const previous = saved?.files[path];
    check(
      previous ? before !== null && hash(before) === previous : before === null,
      "Existing or modified file, inspect first: " + path,
    );
    plan(path, before, removing ? null : contents);
    record.files[path] = hash(contents);
  }
  for (const old of Object.keys(saved?.files ?? {}))
    check(files.has(old), "Use the matching previous installer to remove " + old);
  for (const [index, path] of configs.entries()) {
    const before = read(path);
    const config = JSON.parse(before ?? "{}");
    const object = (v) => v && typeof v === "object" && !Array.isArray(v);
    check(
      object(config) && (config.hooks === undefined || object(config.hooks)),
      "Inspect the hook format in " + path,
    );
    const prev = saved?.configs[index];
    const command = [
      quote(process.execPath),
      quote(join(root, "hook.mjs")),
      index ? "claude" : "codex",
    ].join(" ");
    const entry = { hooks: [{ type: "command", command, timeout: 5 }] };
    const meta = {
      entry,
      created: prev?.created ?? before === null,
      hooks: prev?.hooks ?? config.hooks !== undefined,
      events: prev?.events ?? Object.keys(config.hooks ?? {}).filter((k) => events.includes(k)),
    };
    config.hooks ??= {};
    for (const name of events) {
      const list = config.hooks[name] ?? [];
      check(Array.isArray(list), "Invalid hook list in " + path);
      const matches = list.filter((item) =>
        item?.hooks?.some?.(
          (h) => typeof h.command === "string" && h.command.includes(quote(join(root, "hook.mjs"))),
        ),
      );
      check(
        prev
          ? matches.length === 1 && JSON.stringify(matches[0]) === JSON.stringify(prev.entry)
          : matches.length === 0,
        "Missing or changed TeamLead hook in " + path,
      );
      if (prev) {
        const pos = list.indexOf(matches[0]);
        if (removing) list.splice(pos, 1);
        else list[pos] = entry;
      } else list.push(entry);
      if (removing && !list.length && !meta.events.includes(name)) delete config.hooks[name];
      else config.hooks[name] = list;
    }
    if (!meta.hooks && !Object.keys(config.hooks).length) delete config.hooks;
    const after =
      removing && meta.created && !Object.keys(config).length
        ? null
        : JSON.stringify(config, null, 2) + "\n";
    plan(
      path,
      before,
      after !== null &&
        before !== null &&
        JSON.stringify(JSON.parse(before)) === JSON.stringify(config)
        ? before
        : after,
    );
    record.configs.push(meta);
  }
  plan(state, read(state), removing ? null : JSON.stringify(record, null, 2) + "\n");
  if (mode === "status" || (saved && mode === "install"))
    check(!changes.length, "New release or Node path. Run --global update.");
  if (mode !== "status" && changes.length) {
    const applied = [];
    const write = (path, before, after) => {
      if (after !== null) {
        const mode =
          configs.includes(path) && before !== null ? fs.statSync(path).mode & 0o777 : 0o600;
        return atomic(path, before, after, mode);
      }
      check(read(path) === before, "File changed: " + path);
      fs.unlinkSync(path);
    };
    try {
      for (const c of changes) {
        write(c.path, c.before, c.after);
        applied.push(c);
      }
    } catch (error) {
      for (const c of applied.reverse()) write(c.path, c.after, c.before);
      throw error;
    }
    if (removing) for (const d of directories) if (!fs.readdirSync(d).length) fs.rmdirSync(d);
  }
  if (removing) {
    console.log(
      "Removed global TeamLead files. Remove the matching teamlead entry from stock T3 if still registered.",
    );
    return;
  }
  const registration = {
    name: "teamlead",
    server: {
      command: process.execPath,
      args: [join(root, "stock.mjs")],
      enabled: true,
      eager: true,
    },
  };
  console.log(
    [
      "TeamLead files installed for Codex, Grok Build, Claude Code and Antigravity. Status checks files only.",
      "Grok Build checks .cursor/skills before .agents/skills. An older copy can take precedence. No Cursor hooks or settings are changed.",
      "Check teamlead_recover in the owning thread. If unavailable or missing thread identity, invoke $teamlead-v2 and verify the binding in T3 before scheduling.",
      "Paste this once in a trusted full-access stock T3 chat on this host:",
      "Check t3_mcp_servers_read. Register my installed read-only TeamLead tool for this environment using t3_mcp_server_update with " +
        JSON.stringify(registration) +
        ". Leave an identical entry alone. If the name is already used differently, stop and tell me. Change nothing else.",
      "Review the two TeamLead commands in Codex /hooks for additional recovery. Restart provider sessions after setup.",
    ].join("\n"),
  );
}
