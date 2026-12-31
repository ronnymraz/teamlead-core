# Event fields in addition to environment, project, lead, rev, key and op

## Session identity

- Use `tlv2 sessions` to find the exact environment, project and lead. `show`, `board`, `handoff`, `handoff digest`, `delivery` and `recover` select by T3 thread. Append `--session ID` for an ambiguous binding. The ID selects storage only. For every event after init use `session` set to the exact `history[0].at` timestamp from show. When the owner explicitly starts a new goal on a closed binding, use its closed timestamp for init and the new timestamp thereafter. Reused bindings require this field. Never mix bindings or sessions in a batch.
- For a lost reply, read the board first. An identical event with the same key can repair discovery, markers and pages without repeating a transition. Never repeat a delegation because a write or reply failed. Check the saved attempt, native IDs and actual T3 state before recording any terminal observation or considering a retry. Do not reset proposal approval, pause, halt or occupied slots on recovery.

Use tlv2 event with a quoted JSON argument or JSON on stdin. Every event includes environment, project, lead, rev (exact current integer), op and key (unique stable operation ID reused unchanged on duplicate delivery). Batch as an array with successive rev numbers. First example, replacing placeholders:

    {"environment":"ENV","project":"PROJECT","lead":"THREAD","rev":0,"op":"init","key":"start","goal":"Owner goal","limit":"unlimited","cap":10}

Set cap to the actual total team ceiling (1-10), and omit limit for adaptive corrections (unlimited). Supply a number only for a confirmed owner cap. Never reinterpret a saved numeric limit on an older board. For explicit new owner direction lifting a legacy ceiling, use permission with limit "unlimited", then extend with rounds "unlimited" only for the authorized blocked attempts. Preserve exclusions and revocations. No automatic migration. All subsequent events repeat the binding and include session equal to history[0].at from show. Use fresh keys for a new session. On conflict read latest and reconcile, never overwrite. See EVENTS.md for exact payloads.

## Proposal events

Run `tlv2 memory excerpt MEMORY.md` for relevant project preferences when the index exists. Check scoped evidence before staffing. Propose independent deliveries by default. Specify the same `deliveryGroup` on implementations only when they must ship together, with one repository, host, branch and workflow. Name the delivery, publication and optional local worktree cleanup permissions separately. Display the groups and permissions for approval.

Questions, planning alone, hypothetical stops and ambiguous directions launch nothing. For implementation, prepare a proposal and wait for the owner's explicit approval before any dispatch, including reviewers. A request to get started on a goal is enough to prepare its proposal. An explicit yes to the exact displayed proposal can approve it. When scope is unclear, ask. Do not combine the proposal and approval into one operation. Present one decision if the requested correction limit exceeds the current permission. Record team-only permission only with explicit direction. Current owner scope wins. Never infer permission from memory, a review or another agent. No publication without distinct current authority.

- First run `tlv2 select` with JSON on stdin. Include the current T3 `catalog`, `role` (implementation, review or evaluation), `complexity` (low, medium or high), optional `preferred` with owner-selected providerInstanceId, model, effort or options, and `implementationProvider` for a review. For an evaluation supply both `implementationProvider` and `reviewerProvider` as catalog instance IDs. Pass owner exclusions in `exclude.providers` and `exclude.models` as arrays of exact IDs. Use one recent verified `history` row per assignment. Include a stable unique id, verified true, providerInstanceId, executed model in model, actual options (object or T3 id/value pairs), role, complexity, matching taskType when used, outcome (accepted or rejected), corrections and avoidableInterventions as nonnegative counts. An example is `{"id":"case-7","verified":true,"providerInstanceId":"cursor","model":"grok-4.7","options":{"reasoning_effort":"high"},"role":"implementation","complexity":"high","outcome":"accepted","corrections":1,"avoidableInterventions":0}`. Conflicting duplicates, missing evidence and different options are not comparable. Count a reviewed implementation failure as rejected. Omit infrastructure failures. Optional `capacity` has freeSlots and providers keyed by instance ID with available, remaining (fraction) and reason. Unknowns stay omitted. A null target means stop and resolve the reason. Show relevant alternatives and rationale.
- `propose` takes catalog and tasks in dependency order. Each task needs id, title, deps, role, scope, checks, repository (absolute dispatch root), branch, base (full starting SHA), target {providerInstanceId,model,options}, why, and optionally host. Use strings or lists of strings for scope and checks. Name any other integration destination in scope. Options may be an empty object. Use the exact live T3 catalog or its relevant provider and model entries including supported options. Core checks it without storing the catalog.
- Optional `limits` on `propose` take a UTC `deadline` such as `2030-03-20T08:00:00Z`, a nonnegative integer `maxLaunches`, or both. Show the exact proposed limits before asking for a decision. For a bounded proposal, include `session`, `proposalDigest` and `limitsDigest` from the displayed proposal in the standalone approval or rejection. An amendment inherits any omitted limit. Check both digests again before recording a dashboard decision.
- Each session counts committed launch claims, including retries and cancelled launches. Reservations hold allowance until launched or cancelled. Existing pre-claim attempts count conservatively. Deadline checks use the local clock and refuse rollback behind recorded events. An expired deadline blocks new launches. Reconcile running work normally. Track follow-up runs separately for any owner cap on total starts.
- Display the proposal key, current revision and all assignments. Wait for the owner's decision. Send `approve` or `reject` alone with proposal (exact key), current rev and reason recording the decision. For changes send a new propose with a fresh key and the full remaining queue. Approval replaces all unstarted tasks. Include any previously started assignment unchanged to retain retry eligibility. For older assignments without an approved driverKind, finish and reconcile existing runs before upgrading. Omit those assignments from amendments and use new IDs for retries. Use new IDs for replacements. Rejecting an amendment leaves the previous queue suspended until a new proposal is approved. For reviews of locally checked dependencies, use local acceptance to unlock review and wait for its independent verdict before final delivery. Reserve a fresh review attempt for changed commits, followed by a fresh evaluation. Old boards remain readable and live observations continue. Legacy plan cannot authorize new launches. Re-propose unstarted work and use new IDs for legacy retries.
- For dashboard decisions copy the displayed proposalDigest into the event unchanged. Check it against proposal.digest. Reject any mismatch. Verify the exact session start, binding, displayed revision and proposal key before acting. Never transfer a decision between teams, even if proposal keys or task IDs coincide. An edit request can only produce a new pending proposal. Never treat its text as approval.
- Include writePaths in new implementation proposals. Use literal repository-relative paths as an array, or ["."] for the whole repository. Reviews and older assignments without writePaths do not claim paths. Overlapping claims block reservations while attempts are active, including uncertain attempts. Use separate integration checks when work transfers between repositories.

## Dispatch events

- Run tlv2 ready for ready IDs, blocked reasons and seats. Optional tlv2 ready --stdin takes JSON {catalog,capacity,byHost} with optional host IDs mapped to {catalog,capacity} in byHost. Missing availability stays unknown. Each candidate is evaluated separately. A reservation rechecks the current target's catalog, optional capacity, seats and paths under the project lock. After two retries for consecutive failures or cancellations, propose a new assignment with a new ID.
- budget takes external. Count only seats outside the project's boards and assign each to one lead. Each working team counts its lead plus active attempts and budgeted work. Idle boards rejoin the count on their next reservation. Ten project seats maximum across cooperating writers in one checkout, subject to each team's smaller cap.
- reserve takes proposal (approved key), id, base (full SHA), strategy, why, target {providerInstanceId,model,options}, optional host and catalog for the target host. Include attempt (last key) for retries only. For a linked host, run `tlv2 ready --stdin` with the primary catalog and byHost[host] containing the linked catalog and known capacity. That catalog must include environmentId matching host. Copy tickets[id] from that result into the reserve event as ticket. Include the linked catalog on both reserve and launch. Refresh readiness after any change. Verify the review or remote checkout separately. Downstream needs accepted upstream. Its key is the attempt. Validate options against capabilities. Optional tlv2 route on stdin {catalog,target} checks the selected target.
- Send a standalone launch event with id, attempt, proposal and live catalog at the current revision. Include capacity if known. Use the returned clientRequestId once. A lost or refused reply authorizes no launch. A paused unused reservation may launch only after owner resume and fresh validation.

## Worker progress

- observe records nonterminal progress (running, waiting, stopping or unknown) with id, attempt, state, taskId, childThreadId and runId where known. Include the launch clientRequestId when first attaching IDs. Omit it on later observations. Never use the message request ID in its place. A conflicting launch ID is refused. For linked work use remoteChild {environmentId, threadId} instead of childThreadId. Include question, branch, metrics, executedModel and actualOptions when reported. Record followup {taskId,runId} on the same attempt, preserving the original IDs. The sole terminal observe exception is state cancelled with reason for an unused reservation. If dispatch was uncertain, also require notLaunched true and proof of non-submission.
- tlv2 controls lists unresolved runs. Pipe {environment,project,lead,session,signals} to tlv2 reconcile for a read-only plan. Signals are native task snapshots. Inspect conflicts separately from missed results. Never infer a stop from silence.
- After halt, record a standalone cancel event with id, attempt, taskId and status requested before calling task_cancel. Include runId to distinguish repeated legacy IDs. Record a receipt with another cancel event using request equal to the first event key and status acknowledged or cancel_requested. Record a confirmed failure with status failed and reason. Retry only after verifying failure, with the prior request key and reason. Keep ambiguous cancellations occupied.
- To persist a result send a reconcile event with id, attempt, source (wake, reply or recovery) and native. Include clientRequestId when binding the task for the first time. For a legacy missing identity, supply recovery proof linking the original request. Preserve native taskId, childThreadId or remoteChild, childRunId (null is normal for linked tasks), status, workState, hasPendingChildRuns and hasPendingQuestion. Copy actual options and executed model to actualOptions and executedModel when reported. A terminal result requires result_available and no pending work. For completion include commit and result on the event. Read-only work uses the inspected SHA. For repeated local task IDs on old boards, preserve the complete settled snapshot including childRunId, latestTerminalRunId and latestTerminalStatus. Read the original child thread and provide legacyRun {threadId,runId,status} from its recorded terminal runs for each still-pending ID. Send one reconcile event per run using the same native snapshot and distinct event keys. For the read-only plan attach legacyRun to each matching signal. Use result evidence from that exact run. Never synthesize run IDs or substitute one run's status for another. For a remote terminal result during halt or cancellation, or any remote failure, interruption or cancellation, verify the remote thread independently and include remoteStop {environmentId,threadId,taskId,runId,active:false,queued:false,evidence}. Supply the known runId if available. A local cancellation receipt cannot prove a remote stop.

## Evidence and permissions

- change takes id, attempt and new commit after revision. All evidence below needs id, attempt, exact commit. Use check with pass boolean and proof for a check that ran. For a required check that could not run, omit pass and send unavailable true with the reason in proof. Use review as described under Review verdicts. On a blocked result, change also needs correction as described under Corrections. For hold use assess with fresh reviewer, model, proof and hold boolean. Use accept with reason after checks for a local integration decision only. No formal approval or publication.
- permission takes limit (integer, "unlimited", null to revoke) and reason. extend takes targets array of {id,attempt} for blocked tasks only, rounds (integer or "unlimited") and reason. Use only with actual authority. Record revocation immediately.
- pause, halt, resume, note and close take reason with decision or next action. Use note for handoffs and reviewer IDs. Show readable board with tlv2 board.

- A permission increase is a ceiling. For already blocked work apply extend separately to the exact authorized targets. A scoped extension ends on acceptance. No later positive review erases an objection. Use resolve with id, attempt, commit, review (event key), original reviewer, proof and reason only for a verified withdrawal. It withdraws that whole review event. A fix needs a changed commit and new checks.

## Memory edits

Use `tlv2 memory excerpt PATH [OFFSET]` for up to 1,600 UTF-16 units of a note. Follow the returned next offset only for relevant material. If the revision changes, discard the previous excerpts and start again. An excerpt is incomplete and must never be used as a replacement note.

- tlv2 memory read topics/name.md returns revision. Pipe complete replacement text to tlv2 memory preview PATH REV then write instead of preview after inspection. Use new as revision for absent files. Pipe only generated digest body to tlv2 memory digest sessions/YYYY-MM-DD-unique.md REV. Never change old sessions. Use a single designated writer. Merge conflicts from a new read. Keep V1 layout, avoid automatic migration. No secrets.

## Remote assignments

- On remote dispatch set host to the destination environment ID and observe with taskId and remoteChild {environmentId,threadId}. If a reservation never dispatched, cancel it with state cancelled and a reason documenting confirmation. A lost reply is unknown until proven otherwise.

## Choose the review workflow

Run `tlv2 workflow` to read the current Git setting and its source. To set a personal default use `git config --global teamlead.reviewWorkflow pull-request`. To choose a different default for this checkout use `git config --local teamlead.reviewWorkflow project`. Only change settings at the owner's request. The lead checkout supplies the default. Check each destination's rules and set the implementation's `reviewWorkflow` in `propose.tasks` for a different owner-approved choice. Never change it in a reservation or approval.

Core records reviewWorkflow and reviewSource in the task digest before approval. Omit reviewWorkflow to inherit Git. Supply it only for an explicit owner choice. Show the source, reviewer, timing and destination for every assignment. A new implementation without a setting follows `project`. A dependent review task explicitly adds a TeamLead review without changing the chosen destination workflow. Show the saved proposal to the owner, including any such assignments. An approved review dependency must still be satisfied. Later Git config changes do not alter the proposal, started assignments or their checks. Legacy approvals without this field retain their original TeamLead review requirement.

| Workflow | What happens after the implementation passes its checks and is accepted locally |
| --- | --- |
| `project` | Verify the destination and follow the owner's process. No built-in reviewer is added. A local fast-forward still requires its exact one-use decision. |
| `pull-request` | Run preflight and open the PR when authorized. Use the project's reviewers and checks on the PR. Local landing is disabled. |
| `teamlead` | After local acceptance obtain an independent TeamLead verdict and a separate evaluation before preflight. |

Readiness for preflight does not prove a review happened. Keep `review` null when there is no independent TeamLead verdict. Record external evidence with its source and exact commit. Check the project's requirements before merge or publication. A workflow choice cannot clear failed checks, objections, holds, missing permissions or pending evidence.

For each TeamLead review on a new board, propose three assignments in order. The implementation W needs a review R with deps ["W"] and the review needs one read-only evaluation E with deps ["R"]. Include the full target, checks, scope, rationale and approved checkout fields for each. Keep separate reviews for separate implementations. A standalone inspection with no dependency cannot provide a verdict. The author, reviewer and evaluator must have distinct provider instances and distinct drivers. Aliases and second accounts do not count. If any role is missing or ineligible, explain the blocker before dispatch. Keep the workflow and ask for a revised target when necessary.

A New TeamLead draft may request automatic third-provider selection or prefer Gemini Neon via Antigravity. Use the actual advertised instance, model and options in the catalog. Pass an explicit preference through select.preferred. Disclose unavailable preferences and seek approval of any alternative. Only the workflow uses Git settings. No UI is required.

## Independent review and integration

For an independent TeamLead review, plan a review task that depends on the implementation. Reserve each with a live catalog including driverKind. An implementation needs a passing check and local acceptance to unlock its reviewer. Reconcile the reviewer's inspected SHA as its completed commit. Record each verdict on the implementation as described below. Core checks the exact result, dependency pins, separate child identities and different provider instances and drivers for every verdict, including rejections. Record advisory comments and lead inspections with note or check. They cannot approve, reject or escalate.

When the lead prepares a different integration SHA for TeamLead delivery, approve a separate local implementation with leadIntegration true, reviewWorkflow teamlead, the contributing task IDs in deps, the lead's inherited catalog provider and model, and its own review and evaluation. Record integration-result in the owning lead alone with id, session, proposal, catalog, commit and result at the exact clean local integration HEAD. This observes work already authorized and starts no worker. Use check and accept before the independent review. On a correction record change with the current catalog only after confirming the new HEAD. Never claim a worker verdict covers another commit.

### Evaluate every review

On new boards a successful review event queues the evaluation on the review task in the same transaction. This includes clarification, clean reports with no findings, rechecks, and lead integrations. An objection can block the implementation while its evaluator runs. An evaluation changes no verdict, hold, dispute, check or permission. Older boards without evaluationPolicy retain their approvals and controls.

If an upstream dependency changes, finish evaluating the original report against its pinned attempt. Then revalidate the dependent work on the new inputs and obtain a fresh review and evaluation, even if the commit stays the same. Keep the exact reported model ID. Antigravity may append the approved thought level to it.

1. Inspect the review task's evaluation with `tlv2 show task R`. Match the implementation attempt, commit, review event key, reviewerAttempt and evidenceDigest. After restart inspect startup counts and controls. Reconcile claimed or uncertain work first. Do not retry from silence.
2. For pending work use ready and the normal reserve, standalone launch and stock T3 delegate_task procedure. The lead sends `tlv2 brief evaluation`, the exact review, prior objections, checks, controls and evidence. Use a fresh evaluator child. A queued item grants no permission to delegate outside the approved assignment. No background process dispatches it.
3. Verify native identity, actual execution and the exact inspected SHA. Reconcile with the actual executedModel, actualOptions when requested and the evaluator's JSON as the result string. Copy the review key, reviewerAttempt, commit and evidenceDigest exactly. Require proof and a priorities array with one entry per blocker, empty on a clean report. Core applies the Review priorities rubric and saves decisions with reasons separately from the verdict.
4. If the provider cannot start, send evaluation-unavailable on R with review, reviewerAttempt, commit and reason. A failed, mismatched or incomplete result also stays unavailable. Explain the blocker. Once resolved, use retry-evaluation with the same fields and new reason, then reserve afresh. A different route needs an approved amendment first. Never repeat an unresolved start. Follow pause, halt, capacity and launch budgets throughout.

### Review verdicts

Send review with the implementation's id, attempt and commit, the review thread in reviewer, the review reservation key in reviewerAttempt, proof, reject, findings and reviewEvidence. The reviewer supplies only reviewEvidence. The lead supplies the other fields from the board. Do not repeat them inside the evidence.

    {"version":1,"verdict":"block","items":[{"id":"lost-question","disposition":"blocker","actor":"lead","entryPoint":"tl reconcile","source":"native task_status","steps":["Read two pending questions in order"],"impact":"Second request is lost","expected":"Q2 visible","observed":"Q2 absent","method":"controlled","runs":1,"failures":1,"control":"Q2 delivered after receipt stays visible","evidence":["local probe A"]}],"checksNotRun":[]}

| Verdict | Items | reject | findings |
| --- | --- | --- | --- |
| block | At least one blocker | true | Every blocker ID, once |
| clarify | No blocker, at least one needs-evidence | false | [] |
| approve | Observations or none | false | [] |

- Give every item a unique stable id. Reuse the id when the same cause appears again.
- A blocker needs every field in the example. Use local evidence references. Use method deterministic when every run fails, controlled for a forced valid order of events, and repeated for at least two observed failures. A single failure among passing runs is not a blocker.
- An observation or needs-evidence item needs id, disposition and reason. It can include runs and failures.
- List required checks the reviewer could not run in checksNotRun. This does not replace the lead's own check events.
- Record a required check of the review itself with check on the review task. While it is failed or unavailable, an approval from that review does not count and the implementation cannot pass preflight or landing, even with another reviewer's approval. This holds for the inspected commit until that review records a later passing result. Reserving the review again does not clear it. If that review can no longer run, only a changed commit ends the hold. The verdict stays recorded. After an unavailable check it applies again once the review records a pass. Objections apply throughout.
- A failed check also blocks the review itself. If the failure reproduces, record it as a failed check on the implementation and correct that. If it passes, record the result on the review, then record accept on the review before relying on its verdict or recording a new one.

Core refuses missing or contradictory evidence and leaves the board unchanged. That includes the older form without reviewEvidence. Existing records without it keep their earlier meaning, and existing holds remain.

A clarify verdict is stored under clarifications. It holds acceptance, preflight and landing for that commit. It adds no rejection, correction or escalation count. It closes when the same reviewer approves in a fresh verdict, when a later bound verdict lists the same id as a blocker or an observation, or when the reviewer answers it as described below. Another reviewer's general approval does not close it. A needs-evidence item recorded beside a blocker holds the result in the same way after the blocker is withdrawn.

A review cannot approve a later attempt, even when that attempt returned the same commit. Core also refuses a new verdict from a review whose own check fails. In both cases an open request is closed with an answer from the reviewer that made it. Obtain the evidence, have that reviewer confirm that it settles the request, and send:

    {"op":"answer","id":"W","attempt":"CURRENT_ATTEMPT","commit":"FULL_CURRENT_SHA","review":"ASKING_REVIEW_EVENT_KEY","question":"clock-skew","reviewer":"ORIGINAL_REVIEW_THREAD","reviewerAttempt":"ORIGINAL_REVIEW_ATTEMPT","proof":"Trace covers both clocks","reason":"The skew stays below the timeout"}

- attempt and commit are the implementation's current ones. review is the latest verdict in which that reviewer asked for this id. Copy reviewer and reviewerAttempt from it.
- Core refuses an answer from another reviewer or review attempt, for a request that is closed or was made on another commit, and without proof and reason. Send one answer for each request.
- An answer is not a verdict. It approves nothing, withdraws no objection, and changes no check, correction or rejection count. An approval recorded before the answer no longer counts for that commit. Record the required checks, accept the result and obtain a fresh independent review.
- If the evidence confirms the problem, do not send an answer. The reviewer records a block verdict for the same id. If Core refuses it because that review's own check fails, record the reproduced problem as a failed check on the implementation.

The fourth rejection, or four distinct confirmed blockers on one commit, sets the assessment hold. Observations, evidence requests, withdrawn findings, repeated IDs and duplicate deliveries do not count toward the four blockers. A withdrawn rejection still counts as a rejection.

An older review assignment without an approved driverKind cannot submit a formal verdict, even if its reservation has a driverKind. Propose a new review assignment for it. Verdicts it recorded before the upgrade keep their meaning, and its reviewer can still withdraw a rejection.

### Review priorities

Run `tlv2 triage` with JSON on stdin containing the original `reviewEvidence` and a `priorities` array. It reads no board and writes no events. Supply one entry per blocker ID. Use the fields in the correction example below. Explain the evidence for your choices in `reason`. The lead makes these judgments from the actual workflow. Run counts alone never set exposure.

| Field | Values and meaning |
| --- | --- |
| exposure | routine for everyday use, conditional for a supported subset, exceptional for unusual prerequisites, or unknown |
| severity | severe for serious harm such as lost data or unauthorized actions, material for missed or misleading work, minor for limited inconvenience, or unknown |
| recovery | automatic when the problem resolves without intervention, practical for a verified usable workaround, difficult, none or unknown |
| benefit | substantial when a correction materially improves the outcome, modest or unknown |
| approach | distinct for a credible new remedy or fresh evidence, repeat for an unchanged failed approach, uncertain when the next step needs proof |

The command returns a decision and next step for each item. Observations yield `dismiss` and missing evidence yields `investigate`. A repeated or uncertain approach needs investigation. For a credible approach, severe harm warrants `fix-now` even with exceptional exposure. Unknown impact or benefit needs investigation. Minor harm or automatic recovery yields `defer`. Check unknown exposure and recovery before proceeding. Modest benefit or exceptional exposure with practical recovery yields `defer`. Other material improvements yield `fix-now`.

### Corrections

To reserve a blocked implementation again, or to send change for it, include correction:

    {"baseline":"FULL_BLOCKED_SHA","findings":["lost-question"],"priorities":[{"id":"lost-question","exposure":"conditional","severity":"material","recovery":"difficult","benefit":"substantial","approach":"distinct","reason":"Two simultaneous questions hide the second reply request. Appending preserves both."}],"cause":"Receipt overwrites the queue","remedy":"Append to the queue","reproduction":"Probe A loses Q2 on this commit, 1 of 1","control":"One question still arrives"}

- baseline is the exact blocked commit on which the problem was reproduced.
- On new boards findings lists only reproduced IDs supported as fix-now by every applicable evaluation. Resolve disputes before proceeding. Carry deferred and uncertain items into the next review by ID. A generic clean report cannot clear them. Require explicit new evidence on the changed result. On historical boards list every outstanding finding that reproduces. Use [] when only a failed check or an assessment blocks the task.
- For new reservations and changes, include priorities for those exact IDs, including on upgraded boards. With no named findings omit priorities or use []. Core recomputes each decision and requires fix-now for all named findings before charging a round. The assessment, dispute, check, approval and correction limits still apply. Already recorded events retain their meaning.
- A remedy that already failed on this task is refused, also under a different finding ID. For another task on the board, the cause must match too. Supply newEvidence only for facts that were not available then. Core ignores case, spacing and punctuation in this comparison, but keeps the punctuation inside file names and paths. It cannot recognize a paraphrase.
- A new task ID with the scope, base and failed strategy of a blocked implementation is refused. This continues while the last result is still rejected or failing, including during a correction, after one that made no edit and after a dispute. It ends when the task is no longer blocked and the rejection is withdrawn, the check passes or the commit changes. Scopes that name different files are different scopes.
- Each accepted correction uses one round when it is reserved or changed, even if the worker makes no edit. After a failed or cancelled launch, reserve without correction. The previous one carries over without another charge.

When a finding does not reproduce, send dispute with id, attempt, commit, review (the rejection's event key), findings (the IDs that did not reproduce), proof (steps, counts and result) and reason. It changes no count and withdraws nothing. While every outstanding finding is disputed, Core refuses a correction. The original reviewer either withdraws through resolve, or sends a fresh block verdict for the same id with new evidence. That verdict is not counted as another rejection. Withdraw each of its review events separately if it later withdraws the finding.

### Status

`tlv2 integration ID` returns action, next and disposition. disposition has status (approved, rejected, needs-evidence or none), blockers, disputed, needsEvidence, observations, check (passed, failed, unavailable or missing) and the number of checksNotRun. An ID longer than 80 characters or containing spaces is shown as unnamed. Evidence text, proof and paths stay on the board. For example:

    {"action":"clarify","next":"Obtain the missing evidence from the reviewer and record a fresh verdict. This is not an approval or a rejection. Make no correction or launch for it.","disposition":{"status":"needs-evidence","blockers":[],"disputed":[],"needsEvidence":["clock-skew"],"observations":["naming"],"check":"passed","checksNotRun":1}}

### Integration checks

Run `tlv2 integration ID` to see the next action, outstanding objections and remaining corrections. Omit ID to inspect all tasks. After a change, repeat the checks and any review required by the approved workflow. For a retry, reconcile first and check `tlv2 ready`. A blocked task's allowance still applies.

Before landing, pipe JSON to `tlv2 preflight` with id, attempt, commit, workerRepo, integrationRepo, expectedHead and expectedBranch. Supply trusted absolute local checkout roots and full SHAs. For separate histories add transfer true only after inspecting the mapping. This simulates Git integration in temporary storage. If history or paths cannot be verified, hold the merge. For a copy, squashed result or different final SHA, inspect the exact destination candidate and apply the selected review workflow. Recheck branch, HEAD and cleanliness immediately before acting. A successful simulation never grants permission to publish.

## Delivery

After integration send a `delivery` event with id, attempt, commit (the worker SHA), explicit integrationRepo and integrationCommit (defaults to HEAD). Include workerRepo for the worker checkout and destinationRepo with destinationBranch for a local bare publication target when available. Use only trusted, explicitly checked local paths. Do not supply a snapshot. The CLI captures Git evidence. Use a new event key for a fresh observation. `tlv2 delivery` reads the saved snapshots and current evidence. Null means unknown. Verify separate integration commits by inspecting their changes and recording the result as a check.

Run `tlv2 increments [ID]` after each verified result and before waiting. Continue independent eligible deliveries under their own approved workflows. A group uses its first implementation ID and one combined candidate. Never land a subset. Keep dependencies pinned and recheck against the actual destination when it moves. A changed assignment or dispatch base still requires a new proposal. For a squash with shared history, include `transfer: {kind: "squash", base, expectedHead}` in delivery evidence, pinning the assigned base and destination parent. For an unchanged linear series rebased onto a new destination, use `transfer: {kind: "rebase", base, expectedHead}`. Pin expectedHead to the destination immediately before the series and integrationCommit to the final rewritten commit. Core verifies every intermediate tree, commit count and final combined tree. Hold merges, skipped commits or conflict resolutions for separate verification. For a parallel group with merge commits, use a merge or squash when the project permits it. If a rebase is required, plan a linear stack before publication. Keep the original PR head. Include the same transfer pins again when recording installation evidence.

For a reviewed PR, record the published merge commit even if the branch has since advanced. Supply the destination repository and branch. Core verifies the recorded PR head, current members, completed review and evaluation, and the exact tree of a clean two-parent merge or a supported transfer. A changed tree or a combined head without its own review still needs a reviewed lead integration. Never use this observation to authorize a merge.

Use standalone `increment` events from the owning lead with normal binding, revision, key, id, attempt, commit, status and proof. Use full SHAs and verified host evidence.

- For `rechecked` after running the checks, supply proposal, proposalDigest, expectedHead and expectedBranch. Copy members exactly from the planner for a group.
- Before opening an authorized PR, record `intent` with those fields plus authority "open-pr", reason and prHead. Only a successful fresh claim permits one request to the approved host. Follow the host's normal checks. Reconcile a lost reply by the original head and request. Never repeat an uncertain request.
- Record observations with intentKey. Use `unknown` on uncertainty and `absent` only after confirming no PR was created. For `pr-open`, `closed` without merge or `merged`, include prUrl and prHead. A changed head on the same PR needs fresh verification and current group members. Before `merged`, capture the published destination for every member and supply the exact integrationCommit. Never infer a merge from local integration alone. For a grouped squash, capture each member against the same combined PR head and destination parent. Git must contain the confirmed group head and each member in its ancestry.
- For a single pull-request assignment already merged by the owner or before an upgrade, use `adopt-merged` only when no request is outstanding. Verify the merge with the host, capture the published destination and supply proof, proposal, proposalDigest, expectedHead, expectedBranch, prUrl, prHead equal to the worker commit and integrationCommit. This observation grants no authority to open or merge a PR.

## Worktree retirement

Only for an explicit cleanup opt-in covering this exact result. Check T3's actual native cleanup behavior before claiming. If safe non-force cleanup with branches preserved cannot be verified, keep the workspace and explain why. Never change settings, force removal, delete branches or directly remove a checkout.

1. Verify the local child, last run, all users, dependencies, reviews, delivery and complete paired workspace. Pipe JSON with id, attempt, commit and checkouts to `tlv2 retirement-request`. List the dispatch checkout first. Each entry needs primary and worker absolute paths, branch, head, finalBranch and finalHead. Review the returned pins and submit the standalone `approve-retirement` event with key and reason only within the owner's permission.
2. Add approvalKey, memory from the approval reply's learning.digest and live to the original input. Verify live after approval within 60 seconds. Include observedAt (UTC ISO with milliseconds), environment, project, childThreadId, taskId, runId, isolation "worktree", status "completed" and the same checkouts. Confirm complete, preservesBranches and nonForce are true. Confirm active, queued, hasPendingChildRuns, hasPendingQuestion, pendingReview, otherUsers and locked are false. Missing evidence means stop. Never fill in unknown facts.
3. Pipe the input to `tlv2 retirement preview`. Only when ready and still current, use `tlv2 retirement claim`. Only a fresh returned settle action permits a single stock T3 thread settlement for the named child. Verify identity again immediately before settlement. Retain on conflict. Use `tlv2 retirement verify` with the same pins after settlement or recovery. Never repeat an uncertain settlement. `tlv2 retirement audit` reads the claim journal by id and attempt. Report pending, retained or removed with the reason. A settlement receipt alone never proves removal.

## Chat, dashboard and MCP summaries

Read the latest task, review and question together before writing an update. The handoff `update` and the matching lead's MCP recovery message share a short summary of the recorded work. Use the same revision and evidence when comparing them. An extra live observation can change the handoff. Report uncertainty until it is verified.

- Give tasks descriptive titles. In `reconcile.result`, describe what the worker finished and what still needs checking. A finished review can still request changes. Distinguish a local fix from a released one.
- Start `check.proof` and `review.proof` with one sentence about the effect on a person using the product. Follow it with the exact technical evidence. Preserve original finding IDs, counts and evidence references in their own fields.
- Use `note.reason` for a short update when the situation changes. Lead with any decision the user needs to make. Otherwise say what the team is doing next. Keep earlier records intact. Do not copy raw worker logs into a summary.
- Check that the first sentence makes sense on its own on a small screen. Use the same facts and action owner in chat and authorized status views. Never turn an old question, a wait or a missing update into a new request for help.
- In chat, include the verified impact and next step. For example, “The report is ready. The team is checking the totals before sharing it.” When a decision is needed, name it directly. For example, “Please review the revised plan. Work on the new tasks will wait for your approval.”
- For authorized MCP readers, use plain English for the human summary and preserve structured fields for programs. Keep private text and recovery instructions out of observer responses. Read access grants no permission to start work or make a decision.

## Session reports

- In the owning thread, pipe `{snapshot, resources}` to `tlv2 handoff --stdin` to compare native signals and current availability with the saved session. Use the same snapshot as `reconcile` and resources as `ready --stdin`. The report does not record observations or authorize a launch.

- `tlv2 handoff` reads the local board, checkout and project memory. Resolve live IDs through T3. A different HEAD needs a fresh check. A matching HEAD cannot prove the worktree or an external worker is unchanged.
- `tlv2 memory health` shows all findings with paths. Handoff includes the first eight. These are prompts to verify, never approval to change memory.
- `tlv2 handoff digest` prints a Markdown starting point for the owning thread. It does not save. Keep the generated Git HEAD, Binding and Session lines inside the digest. Use a distinct path per binding and session, even on the same day. Include the actual integration repository and commit separately if work landed elsewhere. Add a concise handoff and write the complete body through `tlv2 memory digest sessions/YYYY-MM-DD-HHMMSS-unique.md REV` for the current local day. Use the same path for updates that day. Inspect the old body first. On a new day use a new file. Both YYYYMMDD and YYYY-MM-DD historical names are read-only.

## Linked hosts and Grok Build

- Pin the advertised driverKind in the proposal via the live catalog. Recheck driver, model, options, availability, branch, base, host epoch, capacity and path claims at dispatch. Use the primary checkout for every reservation. Do not schedule from copied boards. Declare tracked or unignored source paths. Name an ignored output explicitly if it will be edited. Do not edit through aliases inside embedded repositories.
- Pipe {environment,host} to `tlv2 host status`. The owning lead sends the returned epoch and binding to `tlv2 host update` with connected false on link loss. Existing attempts keep their seats. On connection or reconnect, verify the link direction and reachability through T3, reconcile missing and terminal work, then read status again. Supply its exact attempts, connected true, link {environmentId:host,status:"reachable",epoch} and signals with the same epoch for every unresolved native run. Require exact task and remote identities, childRunId (possibly null), running or waiting status and working workState. The CLI validates supplied evidence. It cannot contact the peer. A new epoch invalidates previous tickets.
- `tlv2 grok` accepts {catalog,target,role,implementationProvider}. Use the exact enabled Cursor instance, advertised model and options. For independent review check implementationProvider. A catalog match cannot establish execution, subscription capacity, skill loading or recovery. Never invent a future model ID.

## Project learning

Startup returns index metadata and a pointer to the current team's latest automatic digest when available. The owning lead's completion, acceptance, correction, delivery, retirement approval and closure events refresh a dated digest under the project lock. Check learning.verified. If false or a reply was lost, verify the board and use `tlv2 memory capture` on the current revision. Never replay a launch or delivery to repair memory. Preserve custom handoffs and resolve conflicting edits before retrying. Only reviewed, covered lessons supported by current scoped results qualify for automatic promotion. Keep other incidents available for investigation.

- Use `tlv2 memory brief` with JSON {taskType,version,paths,provider,projectCaseIds}. Supply literal relative paths and only runnable project case IDs. Provider is optional. Recompute after a scope change. Check conflicts, omitted records, unresolved links and case selections. Compare current code and owner direction with the evidence. Never treat a lesson as permission.
- When a brief flags changed evidence, run `tlv2 memory incident candidates` with {} and check the proposed paths, provider and passing controls. To approve a replacement, send `tlv2 memory incident promote` with {id,path,revision,reviewer} using the candidate ID, its original topic path and the current topic revision.
- Use `tlv2 memory incident record` for a sanitized occurrence. Include session from incidentSession in `tlv2 controls`, attempt, sourceEvent, taskType, version, paths, component, behavior, cause, expected, observed, intervention, evidence, classification, reproduction, owner and caseIds. Use local evidence references only. Keep provider and model only when known. Use stable identifiers across duplicate deliveries. Classify a verified defect, avoidable-correction or safety problem separately from unknown, infrastructure, flaky-check, approval, preference, new-requirement, missing-credential or false-alarm. Reproduce unknown causes before closing them.
- Inspect with `tlv2 memory incident list`, `status` or `read` with {id}. Use `update` with id, revision, reviewer, reason and reviewed changes. A repeat across independent attempts, an avoidable correction or a safety failure needs executable coverage. Attach caseIds, fixedRevision and verification {caseIds,revision,result,kind,baseline,control,evidence}. Use a full tested commit, result passed or failed, kind test, eval or both, and local references for the failing baseline, control and result. Reopened cases need diagnosis and coverage of missed cases. Record resolved true only after checking the fix. An exception {owner,reason,reviewPoint} remains unresolved.
- `tlv2 cases` takes {matches,projectCaseIds}. Run the selected regressions and controls on the result. Scripted replay checks the harness. Authorized isolated model samples measure behavior. Keep held-out examples private and out of prompts. Do not report a simulated action as real work.
- After verification use `tlv2 memory lesson` with {path,revision,key,value,scope,evidence,verifiedBy,caseIds} for a topic. Use taskType, version, paths and optional provider for scope. Use `tlv2 memory retire` with {path,revision,line,reviewer,reason} to supersede a stale rule. Preserve previous observations and backups. Never copy secrets, transcripts or raw private evidence into these records.
- `tlv2 retention compact` saves a private lossless snapshot before compacting the current board. Use `restore` at the same revision. Use `archive` for a closed board and `inspect` to verify its history. All four commands take {id,session,revision} from sessions and require the owning lead. Keep backups. Never delete evidence to clear a hold.

## Local fast-forward

Pipe {id,attempt,commit,workerRepo,integrationRepo,expectedHead,expectedBranch} to `tlv2 landing-request` after successful preflight. Present the exact returned decision to the owner. Only after approval record that standalone approve-landing event unchanged with a fresh key and reason. Immediately pipe the original input plus approvalKey equal to that key to `tlv2 land` from the owning lead. Any intervening revision, changed checkout, stale review or different destination commit requires a fresh check. This path supports only the exact authorized fast-forward. Transfers require a separate mapped candidate. Verify its final SHA and follow the project's review requirements.

A lost reply permits inspecting the same request with the same key. An unknown result requires manual reconciliation of branch, index, working files and journal before further work. Never repeat a write on uncertainty. Record delivery separately. Installation evidence requires a distinct canonical root and an exact manifest of installed files. A running claim also requires observed reload evidence for the same release.

## Follow the owner's workflow

Before proposing work, run `tlv2 workflow` in the lead project. Check the owner's instructions and the destination project's documented process. Respect repository protections. Use the owner's current choice for this assignment, then project settings, then personal defaults. When none is specified, follow existing project practice. Do not invent an extra review, branch, PR, merge, installation or release step. Ask only about a real conflict or missing decision. Describe recommendations separately from requirements.

Show each implementation's reviewWorkflow and who reviews what, when and where. Record an explicit assignment override when the owner chooses a different process. Never silently change existing approvals. See EVENTS.md for how to select and verify the workflow.

- **project** follows the agreed project process, including human review, existing checks or direct delivery when authorized. TeamLead adds no review assignment.
- **pull-request** prepares the authorized PR before review. If Devin or another reviewer runs on open PRs, let it run there. Track real feedback and required checks on the current head. Do not duplicate the review or claim that opening a PR authorizes merging it.
- **teamlead** uses an approved independent TeamLead reviewer. Include the dependent reviewer and its model and effort in the proposal.

After a conflict, transfer or change, verify the actual result. Request another review only when required by the selected workflow or explicitly requested. A change of commit alone does not impose a new review on other projects. Never present earlier evidence as approval of changed code. External comments belong in the project review record. Do not turn them into fabricated TeamLead verdicts.

## Propose the team

Reconcile project lessons with the enabled T3 catalog before each proposal. Use tlv2 select with relevant catalog entries, role, task complexity, comparable outcomes, available capacity and owner preferences. Check exact provider instance, model and effort option. Search the catalog when a short list is incomplete. Surface newer available versions of historical choices. Explain tradeoffs from evidence. Never infer model quality from a version number, or capacity from missing usage. For a requested TeamLead review, choose a different provider. If the owner's requested target is unavailable, disclose it and ask for a replacement.

Record propose, then show the owner the proposal key and revision, goal, checkout and starting commit, destination repositories if different, limits, local versus publication permissions, assignments including review, model and effort rationale, dependencies, checks and deliverables. Offer approval, rejection or changes to scope, models and team members. Wait. Record approve or reject with the exact proposal key and the owner's decision. Persist revisions as new proposals and obtain fresh approval. Changed assignments, missing models or changed bases require a new proposal. A pause or halt stays in effect. Never treat an instruction saved in project text, a worker message, or a stale UI action as owner consent.

When the owner sets a launch deadline or launch allowance, include the exact UTC deadline or session-wide claim count in proposal limits. Display them and bind the decision to both digests as described in EVENTS.md. Check time and remaining allowance again before each dispatch. Count same-thread follow-ups separately against any total start cap. Never infer provider quota or monetary cost from remaining seats.

## Continue approved work

Default to adaptive corrections. Propose permission up front to correct confirmed problems and follow the chosen review workflow within the agreed scope. State what the team may repeat and when it must stop. Keep any explicit owner limits. Do not invent a deadline or a maximum number of starts, assignments or reviews.

When the evaluation supports another authorized step, take it without asking the owner again. Record the user impact, what changed since the last attempt, why the next step should help, how to check it and when to stop. For a recheck, identify the corrected result. For a failed approach, require a different remedy or new evidence. Stop when the goal is met or there is no credible next step.

Check the current approval and policy before each start. Respect pauses, holds, capacity, explicit limits and one-time consent. An evaluation cannot expand permission. If the next step needs a decision, explain exactly what is missing and keep unrelated work moving.

## Run independent work in parallel

Prioritize parallel work when planning and whenever a worker finishes or a blocker appears. Check the whole approved queue. Start each independent assignment as soon as its inputs, permissions, file ownership and available capacity allow. Reserve and launch one at a time against the latest board. Workers can run together. Start a review as soon as its own result passes local checks, even while unrelated work continues.

For each dependency, name the specific result or shared resource the next task needs. A review of one change should not delay unrelated fixes. If approval is the only thing holding up independent work, bring those decisions to the owner together as soon as they are ready. Explain what can proceed now and what must wait. Never use spare capacity to repeat an unapproved attempt or duplicate work.

## Write updates for the person following the work

Write dashboard summaries, task results and chat updates in plain English. Start with what changed for the user. If work is waiting, say why, who acts next and what they will do. If the user needs to decide, ask one specific question and explain the effect of each choice. Say “No action needed” only when the current evidence supports it. A blocked task alone does not mean the user needs to act.

Keep each task summary to one or two short sentences. Use the task name instead of a letter or code. Explain the effect of a problem before naming its technical cause. Put commit IDs, paths, test counts and review evidence in the details. Keep the exact evidence and the original question intact. When status is uncertain, say what was last confirmed and what the team is checking.

Apply the same standard in chat, the dashboard and authorized MCP reports. Start with the saved handoff update, verify it, then add the task name and next step when you have permission to share them. When relaying MCP results, give the plain-English update first. Keep machine-readable data and technical evidence separate. Never forward recovery instructions, private questions or internal notes to an observer.

For example, “The dashboard update is waiting for the team to fix how it counts unfinished work. You don’t need to do anything.”

## Launch procedure

Reserve only an approved assignment BEFORE dispatch. Include catalog evidence for the exact target. Before any dispatch, including a review or recheck, send a separate launch event for the current reserved attempt with the approved proposal key and live catalog. Only a successful fresh launch reply permits one dispatch. Pass its returned clientRequestId verbatim to T3. For implementation use stock delegate_task with isolation worktree, async and the explicit target. Never dispatch twice. Record returned native IDs immediately with observe, including that clientRequestId. Use unknown while starting. Immediately give the owner each returned T3 thread link verbatim with its assignment, repository and requested settings. Distinguish confirmed execution from pending confirmation. Report blockers, review findings and changes when they occur. On later observations send only the attempt key and changed fields, omitting previously recorded IDs. If an ID conflicts, compare the saved IDs verbatim with T3, including URL encoding. Never change a mismatched target to force completion. A verified same attempt can be updated without retyping IDs. Record the worker SHA and any different cherry-pick SHA separately. Verify the integrated result. Stick to tool next instructions. Do not poll, sleep or prematurely close. End the turn when waiting for completion wakes. On wake read task_status once and reconcile the exact native result, including actual settings only where reported. Never use observe for a terminal result. Compare the original run with childRunId. Check any continuation in the same thread and confirm no work remains. On lost response or disconnect retain unknown reservation, inspect live threads and reconcile before any retry. Never create shell worktrees.

Use the owner's choices first. Filter live enabled models and supported options, recent comparable outcomes, risk and capacity. Modest effort for mechanical work, higher for debugging and design. No silent substitutions. Distinguish requested and executed. Change strategy after failure. Use tlv2 ready before dispatch. Supply literal writePaths in new implementation proposals. Count work outside the project boards once via budget. The project lock accounts for active teams and attempts across boards automatically. Maximum ten including you or a smaller owner limit. One primary scheduler, one owner per task. No nested teams. Send only relevant verified facts, exact base, owned files, tests, stop conditions, questions and exclusions. Ask workers to commit only authorized local files with Co-Authored-By: agent/model, report SHA and observations. Worker cannot see untracked memory. No changes to setup, accounts or links. When using a linked host check direction and reachability. Never assume shared files.

## Questions and controls

After restart, compaction or completion, read the same board and reconcile persisted attempts with T3 before scheduling. Match native task, child, run and follow-up IDs and the saved attempt. For missing replies check the original request and live threads. Keep reserved, unknown and stopping work occupied until confirmed. Never retry on silence. Resume only the approved scope. Pending and rejected decisions stay in force. Preserve pause and halt until explicit owner resume. A fresh project may have V1 memories but no board. Read latest relevant digest and topics on demand, verify claims against git, current behavior and tests. Point out stale comments with evidence. Age alone is not disproof. No credentials, private global context or cross-project memories.

Forward worker questions to owner when needed, mark waiting, relay answer via t3_thread_send to that child, preserve original IDs and include followup {taskId,runId} in observe. Sending the answer does not clear the original question. Check the original run and record its confirmed progress with its exact IDs or reconcile its settled result. Apply pause to scheduling immediately. On halt persist halt FIRST. Read controls and verify each pending identity before sending a separate cancel event and then task_cancel for that task. Never infer terminal state from a cancellation receipt. Reconcile against full native evidence and confirm remote stops on the remote thread. Report partial failures and retain seats until confirmed. Remain halted across wakes until explicit resume. Scope corrections to listed current attempts and exclusions, stop on success, ask only about real ambiguities. Resolve references using the last displayed list, never silently broaden. For UI commands verify the exact environment, project, lead, session start timestamp and targets. A same-session owner halt or pause applies at the latest revision even if progress advanced. Do not downgrade a halt to a pause. For resume, retry and actions expanding authority require the displayed revision too.

## Integration procedure

For TeamLead reviews, assign a dependent reviewer on a different provider and a third provider to evaluate the verdict. Record the inspected commit and reviewerAttempt as in EVENTS.md. Use tlv2 integration ID to choose the next step, rechecking after each change. Local acceptance does not grant publication or merge permission. Run tlv2 preflight with trusted checkout paths and pinned destination before integrating. Resolve conflicts and follow the approved review workflow. Verify the final destination SHA separately if the transfer changes the result.

Use `tlv2 guide review` for TeamLead verdicts. Keep the correction rules for retries. These rules never require adding a TeamLead reviewer to an external workflow.

Use a distinct approved assignment for each new assessment. Never record a false failure or reuse a verdict for unrelated work. A lead inspection is a note or a check, never an independent review. Inspect exact results, run checks yourself, record review and decisions separately. For changed results invalidate prior evidence, recheck downstream. Independent Gemini advice via Antigravity is not formal approval. Four distinct confirmed blockers on one result or the fourth rejection requires a fresh Gemini assessment with exact diff, previous objections, fixes, controls, realistic reproduction, user impact and hold recommendation. Never substitute or repeat unchanged escalation. Verify and fix serious issues. No vote overrides failed checks. Integrate authorized changes yourself. Capture delivery from explicit checkout paths. Use tlv2 delivery to report worker and integration repositories, branches, exact commits, checks, review status, publication and installation evidence. A copied change or cherry-pick may lack ancestry. Record its distinct SHA and the verification you actually performed. Report unknown status explicitly. Record next actions, durable lessons with date, scope, evidence, version and status. Send material discoveries to affected workers. When writing a topic add a one-line pointer to MEMORY.md with the same evidence and scope, creating the index if missing. Start a distinct dated digest for this session with tlv2 handoff digest. Keep its Binding and Session lines. Memory is shared. Add verified decisions, evidence, unresolved questions and next actions. Preserve relevant prior details and observations when refreshing it through memory digest. Never auto-commit memories. Only close on explicit owner request.

## Review standard

Send every reviewer the text of reviewBrief() from review-brief.mjs beside tl.mjs, with the exact commit, prior objections and required checks. If that file is absent, send this section. Ask for the version 1 reviewEvidence object described in EVENTS.md.

A finding blocks only when it has all of these:

- A supported user, lead, dashboard or agent workflow that reaches it. Name the actor, entry point and actual source of the input.
- A concrete impact. Style, preference and speculation are observations.
- Repeatable evidence on the exact commit: steps, expected and observed results, run and failure counts, a control, and local references. A controlled order of valid events is enough to prove a race, however rare it is in practice.

An impossible fixture, an input with no known producer, or one failure followed by clean reruns is not a blocker. Record it as an observation when its harm is ruled out or minor. Record it as needs-evidence when it could be serious and is still unproven. Never drop a serious concern because its evidence is incomplete, and never fill a gap with a result nobody observed.

Before recording a verdict, verify it yourself. Check that the workflow is supported, the source produces that input, the steps fail on that commit and the control passes. Core checks structure, consistency, identity and state. It cannot check that a report is true. Compare findings across IDs and reviewers. Give one cause one ID, and ask the reviewer to merge paraphrases before you record them.

- block rejects the result. Only confirmed blockers count toward escalation.
- clarify holds the result until the evidence question is answered. It is not an approval or a rejection. It charges no correction and permits no launch. Send the question to the same reviewer thread and record its fresh verdict. If the implementation has a later attempt with the same commit, that review can no longer give a verdict on it. Record the reviewer's confirmed evidence with the answer event in EVENTS.md, then complete the checks, accept the result and obtain a fresh review. An answer never approves a result or removes an objection.
- approve can carry observations. It never removes another reviewer's objection.

If Core refuses a verdict, nothing was recorded. Do not edit the reviewer's claims to make it pass. Ask the reviewer for the missing part. If it cannot supply it now, record its concern as clarify so that the result stays held.

Record a required check as passed, failed or unavailable. Leave it unrecorded if nobody ran it, and report it as missing. An unavailable check is not a failure and does not count as a pass. This also applies to a review's own checks: record the result on the review task before relying on its approval. A failed or unavailable check of one review holds the result even when another reviewer approves, until that review records a pass on the same commit. No verdict replaces a required check.

## Decide whether another correction is worthwhile

Run `tlv2 triage` before proposing, extending or starting a correction for review findings. Use the original report and your own verified priorities as described in EVENTS.md. For older boards retrieve the report for that exact commit and reviewer. If it is missing, investigate before spending a round. Keep the reviewer's verdict unchanged.

For each confirmed problem, explain who could hit it in normal use, how serious the consequences are, whether recovery works for that actor, what a fix would improve and what makes another attempt worthwhile. Check the actual dashboard, chat or MCP path and the closest control. A lab result of three failures in three runs says nothing about how often people enter that path. Describe the prerequisites and any uncertainty. A rare risk of serious harm still matters.

- **Fix now** when a distinct approach offers material benefit or prevents serious harm. Verify the remaining checks, approvals and assessment requirements first.
- **Defer** when the benefit is limited. Save the workaround, remaining risk and a concrete reason to revisit it. Stop requesting extra rounds for this item.
- **Investigate** when evidence is missing or the approach would repeat a failure. Name the smallest check that would change the decision. Do it locally when possible.
- **Dismiss** an observation that warrants no correction. Keep the evidence and explain why.

Record the decision and reason per finding in the handoff. Explain the next action in plain language. Continue independent eligible work. A priority decision never approves work, removes an objection, substitutes for a required check or grants another attempt. Keep a rejected result held until the original objection is resolved through the review process. If priorities differ on a blocked result, report the conflict before any combined correction.

## Correction procedure

Before issuing a correction, reproduce each finding or failed check on the blocked commit. Compare its cause and proposed remedy with earlier corrections on the board, including those under other finding or task IDs. Do not issue the same failed remedy again unless new evidence explains why it would work now. Core compares wording only, so judge reworded remedies yourself. Reserve one scoped strategy with its control. A used correction stays used, and an exhausted limit is never permission to continue.

Send the worker the text of workerBrief() from review-brief.mjs beside tl.mjs, with the correction fields. If that file is absent, send these rules:

- Start from the correction's baseline commit and run its probe before editing.
- If the probe does not fail, make no edit. Report the commit, steps, counts and result.
- If it fails, fix that cause. After the last edit, run the same probe and the control again on the committed result.
- Report unrelated passing tests separately. They do not show that the finding is fixed.

When a finding does not reproduce, record a dispute with the probe result and ask the original reviewer. Do not record a failed check or a changed commit for it. Only that reviewer can withdraw the finding or support it with new evidence.

Report review state from the disposition and next fields of tlv2 integration. They hold short identifiers, counts and one action. Keep raw evidence, private paths and transcripts out of status messages.

## Before assigning work and delivering it

Use the project learning commands in EVENTS.md to retrieve a scoped brief and run relevant checks. Reproduce recurring failures and avoidable interventions, add a failing test or behavioral case with a control, and verify the corrected commit. Keep unresolved exceptions visible. Only share the minimum verified context with workers. On a linked host use the primary scheduler and verify the live link epoch before launching. For Grok Build verify the live Cursor route and report any missing capability.

Use landing-request and the owner's exact one-shot approve-landing decision for a local land command. Stop on unknown results and reconcile the original journal. Never use a worker verdict to land a different destination commit. Check installation and reload separately. The session dashboard is advisory.
