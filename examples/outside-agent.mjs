// Pure request builders for an already authorized T3 MCP client.
// No network, credentials, polling or automatic actions. Pass the chosen
// request to client.callTool only after checking authority for that action.
const active = ["preparing", "queued", "starting", "running", "waiting"];
const terminal = ["completed", "failed", "cancelled", "interrupted", "rolled_back"];

function required(value, field) {
  if (typeof value !== "string" || !value.trim()) throw Error("Missing " + field);
  return value;
}

// T3 thread signals alone cannot establish TeamLead board state.
export function attention(row) {
  if (row.movedTo) return "moved";
  if (row.waitingForInput) return "needs-input";
  if (row.pendingBackgroundTasks?.length || row.blockedOnThreadWait) return "work-pending";
  if (terminal.includes(row.status)) return "turn-" + row.status;
  if (active.includes(row.status) || row.status === "idle") return row.status;
  return "unknown";
}

export function sessionRequests(environmentId, projectId) {
  required(environmentId, "environmentId");
  required(projectId, "projectId");
  const call = (name, args) => ({ name: "t3_thread_" + name, arguments: { environmentId, ...args } });
  const request = (id) => ({ clientRequestId: required(id, "clientRequestId") });
  // Supply a fresh outside-client list row from this same environment.
  function target(row) {
    if (row.projectId !== projectId || (row.environmentId && row.environmentId !== environmentId)
        || row.movedTo || row.delegatedFrom || row.readOnly || row.parentThreadId
        || row.relationshipToParent === "subagent" || row.archivedAt) {
      throw Error("Select a current top-level thread in this project");
    }
    return { threadId: required(row.threadId, "threadId") };
  }
  const send = (row, id, message) => call("send", {
    ...target(row), ...request(id), message: required(message, "message"), mode: "auto",
  });

  return {
    start(id, title, task, settings = {}) {
      // Settings are selected by the operator, never copied from a log or a model response.
      const allowed = ["modelSelection", "runtimeMode", "interactionMode"];
      if (Object.keys(settings).some((k) => !allowed.includes(k))) throw Error("Unsupported setting");
      return call("launch", {
        ...settings, projectId, ...request(id), title: required(title, "title"),
        message: "$teamlead-v2 " + required(task, "task"),
      });
    },
    findLaunch(id) {
      return call("list", { projectId, ...request(id) });
    },
    list({ activeOnly = true, cursor = 0 } = {}) {
      return call("list", {
        projectId, cursor, limit: 50, includeSubagents: false,
        ...(activeOnly ? { statuses: [...active] } : {}),
      });
    },
    read(row, { view = "messages", afterPosition } = {}) {
      if (!["messages", "activity"].includes(view)) throw Error("Unsupported view");
      return call("read", {
        ...target(row), view, limit: 20,
        ...(afterPosition == null ? {} : { afterPosition }),
      });
    },
    send,
    interrupt(row, id) {
      return call("interrupt", {
        ...target(row), ...request(id), runId: required(row.latestRunId, "latestRunId"),
      });
    },
    // T3 Stop targets the thread as a whole, even if a newer run has started.
    stop(row, id) {
      return call("interrupt", { ...target(row), ...request(id), stop: true });
    },
    requestHalt(row, id, session) {
      if (typeof session !== "string" || !Number.isFinite(Date.parse(session))
          || new Date(session).toISOString() !== session) throw Error("Invalid board start time");
      return send(row, id, [
        "Outside MCP client requests a TeamLead halt for board session " + session + " only.",
        "Verify the owner authorization, environment, project, lead and session before acting.",
        "If authority is missing, ask the owner. If the binding differs, refuse.",
        "Persist halt first, reconcile cancellations, and report revision and unresolved work.",
      ].join(" "));
    },
  };
}
