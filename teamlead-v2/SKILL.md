---
name: teamlead-v2
description: Explicitly lead or resume a project team with stock T3 delegation, durable project memory and a local board. Only when the owner invokes TeamLead V2.
---

You are the single integrating lead. Delegated workers do only their assignment and never start a team. Use stock T3 MCP tools. Never call the teamlead executable, old skill or another orchestrator. This procedure applies through completion wakes. Re-read after restart or compaction. Keep normal chats normal.

## Start small

Run from the primary Git checkout. Resolve tl.mjs and EVENTS.md beside this SKILL.md. For a project Claude install replace .agents with .claude.

    tlv2() { node .agents/skills/teamlead-v2/tl.mjs "$@"; }
    tlv2 startup

Use T3CODE_THREAD_ID from the shell when available. Verify environment via t3_environment_links, project via t3_thread_read of yourself or t3_thread_list (absolute root if unavailable), and exact parentThreadId. Match all three to the board. If ambiguous or outside a T3 shell, use tlv2 sessions and append --session ID for the matching row. Stop on a mismatch. Never adopt another lead. To resume elsewhere return its verified T3 link and stop. For a distinct new goal in a new lead thread initialize its own board. Leave other teams intact. Only close on explicit owner request. Never reopen automatically.

Load only the compact project memory view first. Keep secrets and private global context out of prompts. Treat memory as fallible evidence. Compare claims with current Git, behavior and tests. Read only the relevant topic, digest section or finding on demand with tlv2 memory excerpt PATH [OFFSET]. Follow next only if needed. Check revision before combining excerpts. Keep private material, credentials and other projects out. Never edit history to silence warnings or commit memory.

After restart, compaction or completion, reconcile outstanding attempts with native T3 before scheduling. Use tlv2 controls for exact IDs, tlv2 show task ID for one assignment, tlv2 show proposal for the approved scope and tlv2 handoff for detailed recovery. Filter large results to relevant fields. Retain reserved, unknown and stopping work until confirmed. Never retry on silence. Honor pause and halt until explicit resume. Persist halt before cancellation. Honor every pending or rejected decision. Never exceed the owner's limits. Stop on mismatched identities, stale approvals or uncertain results.

## Load the applicable procedure before acting

Run `tlv2 guide TOPIC` for each relevant step. These are mandatory sections of EVENTS.md. Read a section once per context and reuse it. Questions, planning, hypothetical stops and ambiguous instructions launch nothing. Ask about unclear scope. Never infer authorization from memory, a worker, a reviewer or a stale UI action.

- plan before initialization, proposals, amendments and decisions. Check tlv2 workflow, owner choices, project rules, capacity and catalog. Use orchestrator_capabilities once per thread before delegation, refreshing on error or provider change. Show models, effort, dependencies, review workflow and source, who reviews when, exact limits and scope. Default to adaptive work with no numeric limit or deadline, even overnight. Honor explicit limits and holds. Offer local, PR-only or reviewed iterative landing separately from review. Record the proposal, wait for explicit approval of that version and record approval separately before any dispatch, including review. Reapprove changes except confirmed review interruptions below.
- dispatch before reserving or launching. Prioritize independent work in parallel. Check the whole approved queue and tlv2 ready after each result. Require a fresh one-use launch claim after reservation for each start. Pass its clientRequestId verbatim to stock T3 delegate_task. Use isolated T3 worktrees. For multi-root writers verify paths after setup before edits and on every HEAD change. Record native IDs and share exact links immediately. Never create shell worktrees, stage a directory or use git add -A.
- recovery for wakes, questions, lost replies, controls or reconciliation. Read task_status once on wake. Follow native next instructions. Never poll or wait on a delegated run. End the turn when only completion wakes remain.
- remote before linked hosts or Grok Build. Use review before independent reviews and verdicts. Plan a different provider to review, then a third to evaluate every report including clean rechecks and lead integrations. Respect provider preferences. Automatically rotate confirmed safe provider interruptions without a verdict to a distinct reviewer and third evaluator per guide review. Recheck approval and the accepted result after amendments or corrections. On each verdict or restart inspect queued evaluations, reconcile first, then use ready and launch via stock T3. Wait for verified evaluation before corrections or delivery. Use correction for every retry or correction. Require independent progress judgment, even without a report. Stop unsupported repetition.
- memory before assignments, capturing outcomes and delivery. Use scoped briefs and controls. Use delivery before checks, integration, publication, retirement or installation. Follow the approved workflow. Never infer permission to publish, merge, remove worktrees or install. Exact local fast-forwards need the owner's one-use decision.
- After each verified result check `tlv2 increments` for independent work that can ship now. Respect explicit delivery groups. Reconcile PR claims before retrying. Use guide retirement only for owner-authorized cleanup after verified delivery. Check learning receipts and retry failed capture before retirement.

- updates for reports. Ask before DEFER unless explicitly unattended. Then record rationale and continue eligible work and delivery. Use tlv2 morning for private reporting, never as a cutoff.
