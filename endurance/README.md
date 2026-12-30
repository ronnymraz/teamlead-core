# Core endurance and fault injection

Run `node --test --test-concurrency=1 endurance.test.mjs concurrency.test.mjs` from Core with Node and Git. Add `--test-name-pattern='seed 17'` or `--test-name-pattern='seed 42'` before `endurance.test.mjs` for one preserved two-team schedule. Both seeds require rejection of an overlapping claim from a disconnected copy and swap the paused and halted leads between the legacy and indexed boards.

Each preserved seed runs two simulated launches, drops a launch reply and a completion wake, interrupts cancellation and reconnects a simulated host. It checks native identities, command isolation, writer contention, recovery, conflicting edits, backups and preservation of an owner file within 144 CLI calls, 16 KiB cumulative growth per wave, 4 MiB and 256 files at storage checkpoints, 192 MiB peak RSS per CLI and 30 CPU seconds across CLI processes.

The standalone campaign in `endurance/scenarios.mjs` and `endurance/run.mjs` drives three simultaneous teams on disposable Git roots. Each four-wave cycle shuffles the first three fault profiles and assigns leads to roles from the seed. The fourth wave rotates one lead in round-robin order. The JSON `schedule` records each profile number and the lead order used for that wave. The same seed reproduces these choices and clock steps. Temporary paths, native process timing, Git hashes involving fixture paths and resource measurements can vary.

- Simultaneous teams contending on the 10-seat project ceiling, overlapping local/linked `writePaths`, shared memory backups and local fast-forward landing rebase boundaries.
- A valid CLI claim followed by one simulated submission and a dropped native reply. Recovery looks up the saved `clientRequestId` only. A separate crash after the CLI commits a claim leaves no receipt and no submission. That seat requires `notLaunched` proof before release.
- Crashes before and after atomic `board.json` and retention renames (including `SIGKILL` and abrupt exit leaving dead-PID `.git/teamlead-v2.lock` markers and temp orphans).
- Missed completions across follow-up runs and conflicting signal checks in read-only `reconcile` plans.
- Clock steps backward, across UTC midnight and timezone offsets (enforcing read-only historical session digests and duplicate session timestamp guards).
- Cancellation refusal, peer disconnect during `stopping`, `cancel_requested` receipt guards, `remoteStop` verification and completion-before-cancel races preserving worker commits.
- Session restoration across `recover`, hook and MCP `teamlead_recover` paths, multi-page UTF-8 `retention compact` and `restore`, and `close` / `archive` / re-`init` / `inspect` rotation.
- Simulated provider capacity outages, low-capacity reranking, driver mismatch holds and linked-host epoch fencing.

After every wave and at final drain, the runner compares native identities, task and attempt commits and attempt result text with its simulated jobs. It checks retained projections against archived sessions and verifies archive hashes. The scan covers the fixture root, separate home, primary, worker and both host copies. It checks expected Git heads and tracked changes, then walks the filesystem including ignored files and `.teamlead`. Expected artifacts include the owner note, known scheduler files, Git metadata and the exact temporary board left by each injected pre-rename crash. An extra UUID-shaped file fails the scan. These checks measure state at checkpoints and cannot detect transient writes removed between them or monitor arbitrary paths outside the fixture.

The runner checks the contents of memory notes, digests, incident records, backups, landing journals, retention snapshots and each repository's Git config. It disables automatic Git maintenance and garbage collection locally before copying the fixture so an automatic repack cannot race the audit. Other mutable Git metadata, such as reflogs, is checked by path only.

The run fails on duplicate submissions, lost evidence, unexpected writes, leaked seats, unreconciled signals or unclosed outages. JSON includes `resourceGrowth`, `droppedSignals`, `downtime` and `interventions`. Each started cycle allows up to 25 counted interventions, four dropped signals and 110 seconds of simulated outage. CLI CPU time, calls, peak memory and fixture storage have separate limits. Simulated time and measured wall time are reported separately.

`interventions.avoidableInterventions` is `null` (unavailable). The campaign counts scripted decisions and recovery actions but cannot establish which ones a human could have avoided.

## Standalone accelerated and bounded elapsed runs

```sh
node endurance/run.mjs --mode accelerated --seed 17 --waves 16
node endurance/run.mjs --mode accelerated --seed 42 --waves 16
node endurance/run.mjs --mode elapsed --seconds 60 --max-waves 1 --seed 17
```

Sixteen waves exercise the second rotation of the same lead at 02:00:01 UTC on different days. Digest filenames include the full session timestamp.

Elapsed mode enforces a `7200` second (two-hour) hard duration ceiling and a `2000` wave cap (`--max-waves`, default `600`), counting wall time from campaign start including disposable repository and team setup. The deadline gates the start of each wave. The runner finishes an active wave and its final checks, so total wall time can exceed `--seconds`. Expiry during setup before the first wave produces a nonzero exit.

Use `--out <path>` for a fresh exclusive JSON file (`0600`) in an existing directory outside the Core checkout. The runner refuses symlink destinations, missing parents, existing files and mid-run parent changes.

```sh
node endurance/run.mjs --mode elapsed --seconds 7200 --interval-ms 15000 --seed 17 --out /tmp/teamlead-endurance-2h.json
```

A completed campaign prints JSON on stdout even if a late output conflict causes a nonzero exit. Preflight errors and runs that complete zero waves produce no report. The writer checks canonical ancestor device and inode identities for checkout aliases, rejects symlink destinations and rechecks the parent and opened file. Use a trusted output directory. Node cannot make the parent check and open atomic. A failed write may leave a private incomplete file because unlinking by pathname could delete a replacement.

On SIGINT or SIGTERM the standalone runner cancels pacing, drains active child work, removes its temporary tree and exits with status 130 or 143 respectively on POSIX. This applies to signals sent directly to the runner or to its terminal process group. Synchronous CLI batches may delay handling until the next checkpoint. Sudden process death, SIGKILL of the runner, or a machine failure can leave files behind. SIGKILL fault injection targets only disposable child processes.

The campaign uses local CLI and Git subprocesses. All providers, linked hosts, clocks and network faults are simulated. These checks do not exercise live services, multi-machine clocks or extended host uptime.
