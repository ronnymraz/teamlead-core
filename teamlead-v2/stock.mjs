// The read-only teamlead_recover tool, a local MCP server over standard input and output.
// T3 starts it with each session and supplies the thread it runs in.
import { createInterface } from "node:readline";
import { guard, hasOpenRun, recover } from "./recover.mjs";
import { startedIn } from "./store.mjs";

const PROTOCOLS = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
const thread = process.env.T3CODE_THREAD_ID;
const tool = {
  name: "teamlead_recover",
  description: "Tells whether this T3 thread leads or works in a TeamLead run, and what to do next. Read-only.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: false },
};
const say = (text, isError) => ({ content: [{ type: "text", text }], ...(isError ? { isError } : {}) });

function check() {
  if (!thread)
    return say(
      "T3CODE_THREAD_ID is missing, so this thread cannot be matched to a TeamLead run. Do not launch or land anything.",
      true,
    );
  try {
    const role = recover(startedIn, thread);
    // Cursor's shell does not know its T3 thread, so its agents are on record under another name.
    const worker = hasOpenRun(startedIn)
      ? " If a TeamLead run launched you, run the command in your task again instead."
      : "";
    return say(role || `No TeamLead role in this thread. Continue normally and do not mention this check.${worker}`);
  } catch {
    return say("The TeamLead run in this project cannot be read. Launch and land nothing, and tell the owner.", true);
  }
}

function respond({ method, params }) {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: PROTOCOLS.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOLS.at(-1),
        serverInfo: { name: "teamlead", version: "3.0.0" },
        capabilities: { tools: {} },
        instructions: guard(),
      };
    case "ping":
      return {};
    case "tools/list":
      return { tools: [tool] };
    case "tools/call":
      if (params?.name !== tool.name || Object.keys(params.arguments ?? {}).length)
        throw { code: -32602, message: `Expected ${tool.name} with no arguments` };
      return check();
    default:
      throw { code: -32601, message: "Method not found" };
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  let id = null;
  try {
    const request = JSON.parse(line);
    if (request?.jsonrpc !== "2.0" || typeof request.method !== "string")
      throw { code: -32600, message: "Invalid request" };
    if (!Object.hasOwn(request, "id")) continue;
    id = request.id;
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: respond(request) }));
  } catch (error) {
    const known = Number.isInteger(error.code)
      ? error
      : error instanceof SyntaxError
        ? { code: -32700, message: "Parse error" }
        : { code: -32603, message: "Internal error" };
    console.log(JSON.stringify({ jsonrpc: "2.0", id, error: known }));
  }
}
