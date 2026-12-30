// A local stdio MCP command. T3 supplies the thread identity. No network or persistent process.
// By default it checks the lead role of the current thread and nothing else.
//
// "stock.mjs --observe GRANT" is a separate read-only observer. It has one tool,
// teamlead_status, and no lead role. GRANT is the absolute path of a private JSON file
// (mode 0600, outside the project) that the operator writes:
//   {"version":1,"access":"observe","root":"/canonical/primary/checkout",
//    "environment":"...","project":"...","lead":"...","session":"history[0].at"}
// It pins one session. The file is read again on every call. Deleting or changing it
// revokes access until the operator starts a new observer.
import { createInterface } from "node:readline";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { privateText, requireThat as check } from "./files.mjs";
import { command, readBoard, restore, validBoard } from "./recovery.mjs";
import { bindingId, sessionFile } from "./sessions.mjs";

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

// The flag alone selects the observer, so a bad grant can never fall back to a lead role.
const observer = process.argv.includes("--observe") ? await observe(process.argv.slice(2)) : null;
const observerInstructions =
  "Read-only TeamLead status for one session chosen by the operator. This grants no lead role. Never schedule, approve or change team work from it. If status is unavailable, report that and stop.";
const statusUnavailable =
  "TeamLead status is unavailable. The observer binding or access cannot be verified.";

function readGrant(args) {
  const [flag, file] = args;
  check(args.length === 2 && flag === "--observe" && isAbsolute(file), "Invalid observer");
  const text = privateText(file, 4096);
  const grant = JSON.parse(text);
  const keys = ["version", "access", "root", "environment", "project", "lead", "session"];
  check(
    grant &&
      Object.keys(grant).length === keys.length &&
      keys.every((k) => Object.hasOwn(grant, k)) &&
      grant.version === 1 &&
      grant.access === "observe" &&
      keys.slice(2).every((k) => typeof grant[k] === "string" && grant[k]),
    "Invalid observer",
  );
  const { root } = grant;
  // Require the exact root. Board discovery would otherwise walk up to a parent checkout.
  check(
    isAbsolute(root) &&
      realpathSync(root) === root &&
      lstatSync(join(root, ".git")).isDirectory(),
    "Invalid observer",
  );
  // Team workers can write to the project. They must not be able to grant access.
  const path = relative(root, realpathSync(file));
  check(isAbsolute(path) || path === ".." || path.startsWith(".." + sep), "Invalid observer");
  return { text, grant };
}

async function observe(args) {
  // Loaded only here, so status code can never stop a lead from recovering.
  const { formatReport, parseStatusRequest, statusSnapshot } = await import("./status.mjs");
  let pinned = null;
  try {
    pinned = readGrant(args);
  } catch {
    // Stay up and refuse every call without saying why or naming a path.
  }
  // Any failure is permanent. Restoring the same file does not restore access.
  function verify() {
    try {
      check(pinned && readGrant(args).text === pinned.text, "Invalid observer");
    } catch (error) {
      pinned = null;
      throw error;
    }
    return pinned.grant;
  }
  return ({ format = "json", ...input }) => {
    let request;
    try {
      check(format === "json" || format === "text", "Invalid status request");
      request = parseStatusRequest(input);
    } catch {
      throw { code: -32602, message: "Invalid teamlead_status arguments" };
    }
    try {
      const { root, environment, project, lead, session } = verify();
      // Open the bound board only. Another team's board is never read or able to block this.
      const key = bindingId({ environment, project, lead });
      const id = existsSync(sessionFile(root, key, "board.json")) ? key : "legacy";
      const board = readBoard(root, lead, id);
      check(
        board.environment === environment &&
          board.project === project &&
          board.lead === lead &&
          board.history[0].at === session,
        "Invalid observer",
      );
      const snapshot = statusSnapshot(board, { ...request, now: new Date().toISOString() });
      verify();
      const text = format === "json" ? JSON.stringify(snapshot) : formatReport(snapshot);
      return { content: [{ type: "text", text }] };
    } catch {
      return { isError: true, content: [{ type: "text", text: statusUnavailable }] };
    }
  };
}

const cursor = (fields) => ({
  type: "object",
  properties: {
    session: { type: "string", description: "Session start from the previous result" },
    revision: { type: "integer", minimum: 0 },
    ...fields,
  },
  required: ["session", "revision", ...Object.keys(fields).filter((k) => k !== "mark")],
  additionalProperties: false,
});
const size = { type: "integer", minimum: 1, maximum: 50 };
const statusTool = {
  name: "teamlead_status",
  description:
    "Read the recorded status of the one TeamLead session this observer is bound to. Read-only. Values are saved board state, not a live T3 check.",
  inputSchema: {
    type: "object",
    properties: {
      since: {
        ...cursor({ mark: { type: "string" } }),
        description:
          "cursor or changes.next from a previous result. Lists later changes, or asks for a full resync.",
      },
      changeLimit: size,
      after: {
        ...cursor({ offset: { type: "integer", minimum: 0 } }),
        description: "tasks.next from a previous result. Returns the next page of tasks.",
      },
      taskLimit: size,
      format: { type: "string", enum: ["json", "text"] },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
};

function startup() {
  if (!thread) return;
  try {
    const board = readBoard(process.cwd(), thread);
    if (!board) return checkOnActivation;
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
        serverInfo: { name: observer ? "teamlead-status" : "teamlead", version: "2.0.0" },
        capabilities: { tools: {} },
        instructions: observer ? observerInstructions : startup(),
      };
    }
    case "ping":
      return {};
    case "tools/list":
      if (observer) return { tools: [statusTool] };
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
      if (observer) {
        const args = params?.arguments ?? {};
        if (params?.name !== statusTool.name || typeof args !== "object" || Array.isArray(args))
          throw { code: -32602, message: "Expected teamlead_status" };
        return observer(args);
      }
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
