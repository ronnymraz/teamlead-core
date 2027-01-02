# TeamLead from Grok Bot

> In Field Notes, use TeamLead to add a print view for the trail checklist. Keep my filters and leave out the map.

Grok Bot takes your request to a T3 Code chat. The agent there leads the run. Grok Bot brings you the plan, including a short code like `ab12-1`. Read the plan, then reply in Grok Bot or directly in T3 Code.

> I approve plan ab12-1.

Or, if you'd like Grok Bot to make the call this time, say so.

> Grok Bot may decide on plan ab12-1.

Use the code you received. Neither answer carries over to another plan. By default, work waits for your OK. If `git config teamlead.approve` in the project prints `auto`, the project approves plans automatically.

## Connect your bot

Standard T3 Code works without the dashboard. You can use another compatible MCP client too. See T3's [guide to outside agents](https://github.com/pingdotgg/t3code/blob/main/docs/user/outside-agents.md) for connection details.

Only connect a bot you trust with the whole T3 environment. Picking a project doesn't limit its access. TeamLead records who approved a plan and what the bot quoted, but it can't verify that you said it.

1. Open your project in T3 Code. On that computer, [install TeamLead and choose your agents](README.md#install). On Windows, use [PowerShell or Git Bash](README.md#windows-examples). Keep the lead, workers and project folders on the same computer throughout the run.
2. For a cloud bot, enable T3 Connect. In T3 Code, copy the **MCP URL** from **Settings → Sharing & access**.
3. Add that URL to Grok Bot as an MCP server. Choose **OAuth** and sign in with **Full access**. You can revoke the 30-day sign-in in **Sharing & access**.
4. Give your bot the [instructions below](#instructions-to-give-your-mcp-assistant), then try a request like the one above.

## What the next lead remembers

> Remember that our volunteers print in black and white. For this project, always label trail closures in words.

Grok Bot passes that along. When the run ends, the lead can save the preference in `.teamlead/memory/MEMORY.md`. The next T3 lead reads those notes before planning, so it knows a red dot alone won't do.

The lead chooses what goes into these local notes. TeamLead saves a separate record of each run automatically. The [README](README.md) shows where both live.

## Instructions to give your MCP assistant

Replace `PROJECT NAME` and `COMPUTER` with your project and either “this computer” or the linked computer's name. If you use another assistant, replace “Grok Bot” throughout the block with its name.

```text
Use T3 Code MCP for PROJECT NAME on COMPUTER. Keep the same environment
and T3 chat throughout the run.
The lead there plans, starts agents and merges. Relay the owner's words,
including project preferences. Never run TeamLead commands or start other agents.
Separate your suggestions from quotes. Add no goals, deadlines or limits.

Find the chat
For a linked computer, get its environmentId from t3_environment_links
and pass it on every subsequent call. Find projectId with t3_project_list.
Use t3_thread_list with projectId to find and reuse this run's chat.
If none exists, use t3_thread_launch with projectId, a descriptive title,
a new clientRequestId and this message. Fill in the owner's request.

$teamlead-v2
Grok Bot writes this for the owner and passes messages on.
The owner wants: "THE OWNER'S WORDS"
My own suggestions, not decided by the owner: NONE

Save threadId and clientRequestId. If the launch reply is lost, check
t3_thread_list with the same projectId and clientRequestId. If still
missing after a minute, retry the identical launch with the same ID.
After signing in again, search by title because the old ID won't match.

Send messages
Use t3_thread_send with threadId, mode queue and a fresh clientRequestId
per message. Retry uncertain sends with the same ID and identical text.
Use mode auto only to stop the run. Never use restart or t3_thread_interrupt.
They interrupt the lead without stopping the run.

Handle decisions
Show the plan unchanged, including its code. Replace CODE with that code.
Never say yes for the owner. Silence and earlier answers never count.
Ask the owner if unclear. Quote their reply exactly.

The owner's answer to plan CODE, passed on by Grok Bot: "THEIR EXACT WORDS"

If the owner explicitly lets you decide on this plan and you approve,
send both lines with the owner's words and your reason.

The owner lets Grok Bot decide on plan CODE: "THEIR EXACT WORDS"
Grok Bot's decision on plan CODE: I approve it, because REASON

Delegation alone approves nothing. It ends on approval, revision or stop.
For partial approval, request a revised plan. A revision or stop gives
a pending plan a new code. Show it again and wait for a fresh answer.
Ask the owner about other decisions and quote them with attribution.
Only the owner can accept open findings, resume a stopped run or authorize
a merge waiting for them.

Follow progress
Call t3_thread_read first. Use t3_thread_wait for up to 45 seconds, with
untilDelegatedWorkSettled to include delegated work. A timeout or the end
of the lead's turn can mean agents are still working. T3 wakes the lead.
If the chat doesn't answer a status question, send this read-only request.

Status only: how does the run stand?

Report only what the lead confirms. Include changes, last activity, who
needs to act and links. At the end, share what landed and what's left.

If read or wait shows a pending question, messages can't reach the lead.
Use t3_pending_request to list and read it. Ask the owner unless their
words already answer it. Use action respond with requestId and answers,
identifying whose words they are. For permissions, direct the owner to T3 Code.

Stop, continue or edit
Only at the owner's request, send the matching message.

Stop the TeamLead run. The owner said, passed on by Grok Bot: "THEIR EXACT WORDS"
Continue the TeamLead run. The owner said, passed on by Grok Bot: "THEIR EXACT WORDS"

Continuing leaves pending approvals open. For draft edits, name the text,
avoid "stop" and add "The run goes on." If unsure, ask and leave the run alone.

Recover in the same chat
Call t3_thread_read first. Only if the last turn failed or was interrupted
and the run is neither stopped nor finished, send this message.

Your last turn was interrupted. Find out where the TeamLead run stands and go on with it. This is not an OK to a plan.
```
