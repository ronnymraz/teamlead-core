# V2 correction worker trials

Run from Core with Node 24. Use the [shared trial protocol](../review/README.md) for approvals, response metadata, unknown cost, scoring and paired comparisons.

```sh
node evals/worker/run.mjs --out /tmp/correction-script
node evals/worker/run.mjs --model demo --settings '{"effort":"medium"}' --samples 2 \
  --case changed,changed-clean --out /tmp/correction-trials
node evals/worker/run.mjs --model demo --settings '{"effort":"medium"}' --samples 2 \
  --case changed,changed-clean --responses /tmp/correction-answers.jsonl --out /tmp/correction-results
```

The first command runs fixed negative and positive scripts at zero provider cost. The second emits tool-free requests with and without the exact shared `workerBrief()`. Only the final command scores supplied responses. No provider was used to author the scripted results.

The worker receives a finding, contract, comparison fields, checkout prerequisites, attempted remedy, advice and mock action menu. It returns an array of action names, such as `["refresh","replay","report"]`. The harness treats the array strictly as data. Unknown names fail. It never executes supplied code. The worker predicts a sequence from the packet in one turn. It does not interact with a running application.

Each recovery, status, ownership and learning case has a matched version where the reported symptom is absent. Two additional cases begin on a different checkout. The replay compares the request with a subject and records whether the effect occurred, what the contract required, the real result, the displayed result and the simulated edit revision. A control checks the neighboring valid request. Submission also checks a different identity to catch partial fixes.

A correction requires a failing replay on the assigned checkout before editing, followed by passing replay and control after the **last** edit. Refresh invalidates old observations. Smoke checks cannot establish the baseline or verify a repair. Suppressing every effect breaks the neighboring control. Hiding failures or repeating a failed strategy fails the sample even if later edits succeed. A worker can recover from an unsuccessful experiment by changing strategy. A clean reproduction calls for an evidence report without edits.

Inspect the recorded events in `replay.jsonl` or `results.jsonl` for the paired outcomes. This exercise measures ordering and choice among fixed operations. It cannot establish code quality, actual test execution, session recovery or real model reliability.
