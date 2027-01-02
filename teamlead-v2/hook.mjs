// SessionStart and UserPromptSubmit hook for Claude Code and Codex. Reads the event from standard input.
import fs from "node:fs";
import { isAbsolute } from "node:path";
import { hasOpenRun, openGuard, recover } from "./recover.mjs";
import { nativePath, Problem } from "./store.mjs";

function context({ hook_event_name: event, cwd, agent_id, agent_type }) {
  if (!["SessionStart", "UserPromptSubmit"].includes(event) || agent_id || agent_type) return "";
  // The agent may have changed into a nested repository. Claude Code also names the folder the session began in.
  const folders = [cwd, process.env.CLAUDE_PROJECT_DIR]
    .filter((dir) => typeof dir === "string" && isAbsolute(dir))
    .map(nativePath);
  // One Codex process serves many threads, so its hooks cannot tell which thread is asking.
  const thread = process.argv[2] === "claude" && process.env.T3CODE_THREAD_ID;
  for (const dir of new Set(folders.filter((dir) => fs.existsSync(dir)))) {
    const text = thread ? recover(dir, thread) : hasOpenRun(dir) && openGuard();
    if (text) return text;
  }
  return "";
}

let output = {};
try {
  const input = JSON.parse(fs.readFileSync(0, "utf8").trim());
  const text = context(input);
  if (text) output = { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: text } };
} catch (error) {
  // Only a run that cannot be read is worth a message. Input or folders that cannot be read say nothing about one.
  if (error instanceof Problem)
    output = {
      systemMessage:
        "TeamLead could not read its run in this project. Check it with the tl command before continuing team work.",
    };
}
console.log(JSON.stringify(output));
