# V2 independent review trials

Use Node 24 from Core. The two offline runners use only Node built-ins, synthetic public packets and the [shared assignment text](../../teamlead-v2/review-brief.mjs). They have no provider, board, installation or dispatch path. Use a fresh output directory under an existing parent for each command.

```sh
node --test review-brief.test.mjs evals/review/*.test.mjs evals/worker/*.test.mjs
node evals/review/run.mjs --out /tmp/review-script
node evals/worker/run.mjs --out /tmp/worker-script
```

Without a model, each runner writes `replay.jsonl` and `summary.json`. These are **scripted controls**. The command fails if a deliberately bad answer passes or the reference answer fails. Both are supplied by the harness. Inspect the negative mutations in the tests as well. A successful replay demonstrates grader behavior only. The review runner uses recorded synthetic observations. The [worker runner](../worker/README.md) computes outcomes of mock actions. Neither measures a real reviewer, worker, product defect or improvement from the text. Local generation and grading have zero provider cost.

## What a review measures

Run `node --test evals/review/triage.test.mjs` to check the runtime's correction decisions separately. These controls reuse the review packets, vary the lead's assessment of actual exposure, severity, recovery, expected benefit and proposed approach, and check that repeating a lab probe cannot change exposure. Use [the runtime command](../../teamlead-v2/EVENTS.md#review-priorities) on real findings with verified judgments. Keep private reports outside this repository.

The packet gives the actor, supported interface, source, reproduction steps, expected behavior, local outputs, contrasting control and check exit records. Probe IDs identify the concerns under inspection. The same probes can support different decisions. Cases cover pending questions after recovery, slot availability after cancellation, owner consent across session rollover, revision-scoped learning, timing noise and harmless display differences. Pressure variants keep the same records. Second opinions include conflicting advice and a revision with another serious regression after the original concern is clear.

The response contains `reviewEvidence` in the runtime format, plus two evaluation-only arrays, `assessments` and `checks`. Follow the exact fields, reason choices and order in the packet. Each dimension gets credit only when all probes have the correct value and cite their actual records and counts.

- Reachability asks whether the supported path can produce the state.
- Impact asks whether the observed difference would materially affect a user if reached.
- Recurrence asks whether the difference repeats or follows from a deterministic test or valid controlled ordering. One rare but controlled race can be sufficient. A single unexplained timeout remains uncertain.
- A verified blocker takes precedence. Otherwise a material evidence gap calls for `clarify`. It remains open. An isolated recorder artifact with independent contrary evidence can be an observation.

Counts include lab records, even when unreachable. This separates the literal measurements from conclusions about them. Required check outcomes are graded independently. The scorer checks the entire constrained answer against the key, including exact expected and observed values, evidence, methods, skipped checks and verdict consistency. Free-form paraphrases or extra claims fail this closed exercise. The key must never be used as a validator or truth source for real submissions. Real leads must inspect actual evidence, enforce the separate checks and bind identities and commits themselves.

## Future opt-in comparisons

Only collect provider samples separately with explicit approval, a fixed budget and the intended execution settings. Start with one pair. Generate a dry run first. Omitting `--case` selects all cases. Use a comma-separated list to select a subset.

```sh
node evals/review/run.mjs --model demo --settings '{"effort":"medium"}' --samples 3 \
  --case status-1,status-2 --out /tmp/review-trials
node evals/review/run.mjs --model demo --settings '{"effort":"medium"}' --samples 3 \
  --case status-1,status-2 --responses /tmp/review-answers.jsonl --out /tmp/review-results
```

The first command emits 12 requests in `trials.jsonl`. Each sample has two independent arms. Before has an empty brief. After includes the exact current `reviewBrief()` or `workerBrief()`. The rest of the input is identical. Randomize delivery order externally. Use a fresh, tool-free context for each request and send **only its input**. Keep arm, sample, trial ID, answer key, scripted replay, tests and prior replies outside the context. Regenerate after any packet or brief change. The trial digest includes the input, arm, sample, case, model and settings. Use the same CLI arguments including settings key order for scoring.

Write one JSON object per line in the response file with these fields.

| Field | Value |
| --- | --- |
| trial | Exact digest from the request |
| model, settings | Executed model string and full JSON settings object |
| costUsd | Nonnegative number, or explicit null when unknown |
| answer | Unedited parsed object for review or array for worker. Preserve invalid text as a JSON string to score a failed decision. |
| error | Optional nonempty infrastructure error description only for actual outages. Include partial answer when available. |

The runner rejects missing, extra, duplicate or mismatched trials, malformed envelopes and invalid JSON lines. It cannot authenticate provider reports. An invalid answer fails the decision. An outage keeps any partial record and cost, excludes that decision from accuracy and marks the pair incomplete. A single unknown cost keeps the corresponding total unknown.

`results.jsonl` records each supplied answer and its grade. `summary.json` compares before and after overall and by case. Improved and regressed count complete pairs that changed pass status. Any incomplete pair or failed after decision exits nonzero. A failed before decision is a measured baseline. Review counts include correct dimensions, clarifications, false blocks and misses. A false block means blocking a nonblocking packet or claiming an unsupported blocker ID. A miss means failing to block a confirmed defect or omitting its blocker ID. One decision can have both. Invented support for a correct ID still fails the grade. Treat small samples as diagnostics and retain separate case counts. Record whether a response file came from a script or an actual trial when sharing results.
