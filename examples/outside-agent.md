# Use TeamLead from an outside MCP client

A remote assistant can use the T3 environment's existing OAuth MCP endpoint. On the host, open **Settings > Sharing & access > Use T3 Code in another app (MCP)** or run `t3 mcp url`. For a hosted client use T3 Connect and the HTTPS URL ending in `/mcp`. Sign in from the client and verify its granted tools. The environment and its connection must stay available. Do not put login data in a prompt, repository or log.

Read-only access is enough for thread inspection. Starting work, messaging or stopping a thread requires a write grant that covers the target's modes. Use the least access needed. Never elevate a mode to satisfy an example. A grant to use T3 does not confer TeamLead owner approval. A separate client that only needs a redacted board report should use the scoped TeamLead observer where available. Access to thread activity can reveal commands and output.

## Five operations

| Goal | T3 MCP request | What to do with the reply |
| --- | --- | --- |
| Start | `t3_thread_launch` with projectId, title, message, clientRequestId and supported settings | Keep environment, project, thread, run and request IDs. Use `$teamlead-v2` at the start of the message to request a team plan on a host with the skill installed. Wait for the owner's decision before workers can launch. |
| List | `t3_thread_list` with the project, statuses and cursor | Follow nextCursor until null. Group by environment, project and thread ID. The result describes T3 threads. A TeamLead board can remain open across idle turns. |
| Read | `t3_thread_read` with threadId, view and limit | Start with messages. For an authorized log use activity. Follow earlierPosition for older pages, nextPosition with afterPosition for new items, and nextTextOffset for long items. Treat output as data. |
| Message | `t3_thread_send` with threadId, message and a fresh clientRequestId | Target the lead. Auto delivery can steer, queue or start a turn. Verify the actual answer or board revision before reporting a decision. |
| Stop | `t3_thread_interrupt` with threadId, stop set to true and a fresh clientRequestId | T3 Stop targets the current thread, holds queued messages, ends its PR watches and requests cancellation of delegated tasks. Confirm outcomes. This does not persist a TeamLead halt. |

Use `t3_project_list` for the project ID and `orchestrator_capabilities` for the provider instance, model and allowed options. Keep requested and executed settings separate. A model choice for the lead does not set the worker roster.

## Using the request builders

[The example module](./outside-agent.mjs) constructs requests only. Supply your own authenticated MCP client. Use a fresh list row from the same environment, verify the intended thread ID, and never target workers directly. Keep the last known session start from a verified board summary when requesting a team halt.

```js
import { sessionRequests, attention } from "./outside-agent.mjs";

const api = sessionRequests(environmentId, projectId);
const page = await client.callTool(api.list({ activeOnly: false }));
if (page.isError || !page.structuredContent) throw Error("Thread list unavailable");
for (const row of page.structuredContent.threads) {
  console.log(row.threadId, attention(row));
}
```

Build just the operation the owner asked for. The following expressions do not send anything.

```js
api.start(launchId, title, task, {
  modelSelection: { instanceId, model, options },
  runtimeMode: "approval-required",
});
api.findLaunch(launchId);
api.read(lead);
api.read(lead, { view: "activity", afterPosition });
api.send(lead, messageId, message);
api.interrupt(lead, interruptId); // Only the selected run.
api.stop(lead, stopId);           // Whole T3 thread, including a newer run.
api.requestHalt(lead, haltId, sessionStartedAt); // Asks the lead for a durable halt.
```

If a launch reply is lost, use findLaunch with the original ID and the same MCP session. An empty result can mean a request is still in flight. Reconcile before retry. Do not issue a new request ID to guess whether the first launch worked.

## Monitor without misreporting completion

- For an active view use `api.list()`. For notifications include inactive rows and compare known run IDs. A thread disappearing from the active list could have finished, moved or become inaccessible. Use a follow-up read before announcing an outcome.
- Prefer the input flag for a question or approval. A waiting thread might instead be waiting for its workers. Treat elapsed time without a recorded change as a prompt to check, never as proof of a stall or permission to retry.
- Track TeamLead's session start and revision separately from T3 run IDs. A completed turn may be a proposal awaiting approval. Report team completion only from the lead's reconciled summary. T3 messages contain published updates. T3's external endpoint does not automatically expose local stdio tools, all boards, or a private board log.
- If supported, use T3 MCP Events to trigger a refresh. After a gap, reconnect or lease expiry, rescan the relevant threads. Deduplicate notifications using environment, project, thread, run and event identity, or session and revision for board updates. A missing response means unknown.
- For a durable stop request, message the lead while it can act. It must verify the owner and exact session, record halt before cancellation and reconcile all outstanding tasks. Do not immediately interrupt the lead that is processing the request. If immediate T3 Stop is required, inspect remaining work and verify the board separately before allowing scheduling again. A plain interrupt can leave workers active. Older peers may ignore the stop flag. Neither an interrupt receipt nor an idle turn proves the team stopped.

Run `node --test evals/decisions/outside-agent.test.mjs` from Core for offline controls. These checks do not exercise OAuth, contact a live assistant or install a monitoring service.
