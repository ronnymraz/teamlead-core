// A local stdio MCP command. T3 supplies the thread identity. No network or persistent process.
import { createInterface } from "node:readline";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { command, hasBoard, readBoard, restore, validBoard } from "./recovery.mjs";

const thread = process.env.T3CODE_THREAD_ID;
const name = "teamlead_recover";
const instructions =
  "You are the existing TeamLead V2 integrating lead for this thread. Before replying on every turn, including after compaction or a worker completion, check the current board with teamlead_recover or run " +
  command(dirname(fileURLToPath(import.meta.url))) +
  " from the project. Follow the fresh result. Empty, closed or unrelated means no role. Do not schedule on errors or resume a pause or halt without explicit owner direction.";
// A provider can keep the command open across fresh conversations, including
// when the board was first created after this command initialized.
const checkOnActivation =
  "When .teamlead/v2/board.json or .teamlead/v2/sessions.json exists at this Git root, call teamlead_recover before replying, including after compaction or restart. Check once per turn. Follow the result only for the owning lead. If inactive continue normally without mentioning this check or repeating it unless resuming. Never create a team from this check.";
const unavailable =
  "Cannot verify the TeamLead board. Suspend scheduling and report the recovery error.";
const inactive =
  "No active TeamLead role for this thread. Continue normally. Do not mention this check or start a team from it.";

function startup() {
  if (!thread) return;
  try {
    const board = readBoard(process.cwd(), thread);
    if (!board) return hasBoard(process.cwd()) ? undefined : checkOnActivation;
    if (board.phase === "closed" || board.lead !== thread) return;
    return validBoard(board) ? instructions : unavailable;
  } catch {
    return checkOnActivation;
  }
}

function respond({ method, params }) {
  switch (method) {
    case "initialize": {
      return {
        protocolVersion: ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].includes(
          params?.protocolVersion,
        )
          ? params.protocolVersion
          : "2025-11-25",
        serverInfo: { name: "teamlead", version: "2.0.0" },
        capabilities: { tools: {} },
        instructions: startup(),
      };
    }
    case "ping":
      return {};
    case "tools/list":
      return {
        tools: [
          {
            name,
            description:
              "Check the current T3 thread's TeamLead V2 role and scheduling constraints. Read-only. Use on lead turns and recovery.",
            inputSchema: { type: "object", properties: {}, additionalProperties: false },
            annotations: { readOnlyHint: true, openWorldHint: false },
          },
        ],
      };
    case "tools/call":
      if (params?.name !== name || Object.keys(params.arguments ?? {}).length)
        throw { code: -32602, message: "Expected teamlead_recover with no arguments" };
      if (!thread)
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Missing T3CODE_THREAD_ID. Cannot verify TeamLead identity. Do not schedule.",
            },
          ],
        };
      try {
        const result = restore(readBoard(process.cwd(), thread), thread);
        return { content: [{ type: "text", text: result || inactive }] };
      } catch {
        return { isError: true, content: [{ type: "text", text: unavailable }] };
      }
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
    const result = respond(request);
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  } catch (e) {
    const error = Number.isInteger(e.code)
      ? e
      : e instanceof SyntaxError
        ? { code: -32700, message: "Parse error" }
        : { code: -32603, message: "Internal error" };
    console.log(JSON.stringify({ jsonrpc: "2.0", id, error }));
  }
}
