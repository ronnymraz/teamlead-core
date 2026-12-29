import { globalInstall } from "./global.mjs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import { project, safe, hash, requireThat } from "./teamlead-v2/files.mjs";
const args = process.argv.slice(2);
const flags = args.filter((a) => a === "--claude" || a === "--grok");
const [target, mode = "install", ...extra] = args.filter((a) => !flags.includes(a));
requireThat(
  target &&
    flags.length <= 1 &&
    !extra.length &&
    (target === "--global" || (!target.startsWith("--") && ["install", "remove"].includes(mode))),
  "node install.mjs PROJECT [--claude|--grok] or node install.mjs PROJECT remove [--claude]",
);
const source = join(dirname(fileURLToPath(import.meta.url)), "teamlead-v2");
if (target === "--global") {
  requireThat(!flags.length, "Use --global [status|update|remove]");
  globalInstall(source, mode);
  process.exit(0);
}
requireThat(
  mode !== "remove" || flags[0] !== "--grok",
  "Grok Build uses the shared .agents skill. To remove it for all users of that skill, run node install.mjs PROJECT remove.",
);
const { root } = project(resolve(target));
const dest = safe(root, (flags[0] === "--claude" ? ".claude" : ".agents") + "/skills/teamlead-v2");
const manifest = (dir) =>
  Object.fromEntries(
    fs
      .readdirSync(dir)
      .sort()
      .map((name) => [name, hash(fs.readFileSync(safe(dir, name)))]),
  );
const shared = flags[0] === "--grok" && fs.existsSync(dest);
if (mode === "remove" || shared) {
  requireThat(
    JSON.stringify(manifest(dest)) === JSON.stringify(manifest(source)),
    "Skill differs. Inspect and move it manually.",
  );
  if (!shared) fs.rmSync(dest, { recursive: true });
} else {
  fs.mkdirSync(dirname(dest), { recursive: true });
  fs.mkdirSync(dest);
  try {
    fs.cpSync(source, dest, { recursive: true, errorOnExist: true, force: false });
  } catch (e) {
    fs.rmSync(dest, { recursive: true });
    throw e;
  }
}
console.log(shared ? "Already installed" : mode, dest);
if (flags[0] === "--grok")
  console.log(
    "Grok Build shares .agents/skills with other providers. Project skills require Full access in T3. A .cursor/skills copy takes precedence. Use a global installation for other modes. Restart the agent session after changes.",
  );
