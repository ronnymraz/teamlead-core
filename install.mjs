import { globalInstall } from "./global.mjs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import { project, safe, hash, requireThat } from "./teamlead-v2/files.mjs";
const args = process.argv.slice(2);
const [target, mode = "install"] = args.filter((a) => a !== "--claude");
requireThat(
  target && (target === "--global" || ["install", "remove"].includes(mode)),
  "node install.mjs PROJECT [remove]",
);
const source = join(dirname(fileURLToPath(import.meta.url)), "teamlead-v2");
if (target === "--global") {
  requireThat(
    args.length <= 2 && !args.includes("--claude"),
    "Use --global [status|update|remove]",
  );
  globalInstall(source, mode);
  process.exit(0);
}
const { root } = project(resolve(target));
const dest = safe(
  root,
  (args.includes("--claude") ? ".claude" : ".agents") + "/skills/teamlead-v2",
);
const manifest = (dir) =>
  Object.fromEntries(
    fs
      .readdirSync(dir)
      .sort()
      .map((name) => [name, hash(fs.readFileSync(safe(dir, name)))]),
  );
if (mode === "remove") {
  requireThat(
    JSON.stringify(manifest(dest)) === JSON.stringify(manifest(source)),
    "Skill differs. Inspect and move it manually.",
  );
  fs.rmSync(dest, { recursive: true });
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
console.log(mode, dest);
