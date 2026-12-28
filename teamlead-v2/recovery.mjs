import fs from "node:fs";
import { dirname, join, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { safe } from "./files.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
export const command = (dir) => "node " + quote(join(dir, "tl.mjs")) + " recover";
export const guard = (dir) =>
  "Only in T3 with a .teamlead/v2/board.json at the Git root of this checkout, before responding to a new turn, completion, restart or compaction, run " +
  command(dir) +
  " in the project root. Only a matching lead gets recovery instructions. Follow them. Empty output means normal chat. Never start a team from this check. Delegated workers keep their assigned role.";

// Never inject project prose or run code from the workspace in a global hook.
export function restore(s, thread, dir = here) {
  if (!thread || s?.lead !== thread || s.phase === "closed") return "";
  if (
    s.version !== 2 ||
    !["open", "pause", "halt"].includes(s.phase) ||
    !Number.isSafeInteger(s.revision)
  )
    return "TeamLead V2 board cannot be verified. Suspend scheduling and report the recovery error.";
  return [
    "TeamLead V2 recovery. You are the existing integrating lead. Phase " +
      s.phase +
      ", revision " +
      s.revision +
      ".",
    "Load " +
      quote(join(dir, "SKILL.md")) +
      " and run node " +
      quote(join(dir, "tl.mjs")) +
      " show before work.",
    "Verify the current T3 environment, project and thread against the board. On any mismatch stop and report it.",
    "Reconcile active attempts with stock T3 first. Treat completion wakes as observations. Never redispatch an uncertain attempt or infer approval.",
    s.phase === "open"
      ? "Continue only previously authorized work."
      : "Scheduling is suspended until explicit owner resume. Preserve this restriction.",
  ].join(" ");
}

export function hook(input, env = process.env) {
  const name = input.hook_event_name;
  if (
    !["SessionStart", "UserPromptSubmit"].includes(name) ||
    input.agent_id ||
    input.agent_type ||
    typeof input.cwd !== "string" ||
    !isAbsolute(input.cwd)
  )
    return {};
  let board;
  try {
    let root = fs.realpathSync(input.cwd);
    while (!fs.existsSync(join(root, ".git"))) {
      if (dirname(root) === root) return {};
      root = dirname(root);
    }
    const path = safe(root, ".teamlead/v2/board.json");
    const stat = fs.lstatSync(path);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) return {};
    board = JSON.parse(fs.readFileSync(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    return {
      systemMessage: "TeamLead V2 could not read the board. Verify it before continuing team work.",
    };
  }
  if (board?.version !== 2 || board.phase === "closed") return {};
  // Codex multiplexes unrelated threads in one app-server. Only a tool shell gets the actual T3 ID.
  const context =
    env.T3CODE_THREAD_ID && env.TEAMLEAD_HOOK === "claude"
      ? restore(board, env.T3CODE_THREAD_ID)
      : guard(here);
  return context ? { hookSpecificOutput: { hookEventName: name, additionalContext: context } } : {};
}
