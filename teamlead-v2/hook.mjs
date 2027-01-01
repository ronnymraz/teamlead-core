// SessionStart and UserPromptSubmit hook for Claude Code and Codex. Reads the event from standard input.
import fs from "node:fs";
import { isAbsolute } from "node:path";
import { guard, hasOpenRun, recover } from "./recover.mjs";

function context({ hook_event_name: event, cwd, agent_id, agent_type }) {
  if (!["SessionStart", "UserPromptSubmit"].includes(event) || agent_id || agent_type) return "";
  if (typeof cwd !== "string" || !isAbsolute(cwd) || !fs.existsSync(cwd)) return "";
  // One Codex process serves many threads, so its hooks cannot tell which thread is asking.
  const thread = process.argv[2] === "claude" && process.env.T3CODE_THREAD_ID;
  return thread ? recover(cwd, thread) : hasOpenRun(cwd) ? guard() : "";
}

const input = JSON.parse(fs.readFileSync(0, "utf8"));
let output = {};
try {
  const text = context(input);
  if (text) output = { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: text } };
} catch {
  output = {
    systemMessage:
      "TeamLead could not read its run in this project. Check it with the tl command before continuing team work.",
  };
}
console.log(JSON.stringify(output));
