# Core endurance and fault injection

Run `node --test --test-concurrency=1 endurance.test.mjs` from Core with Node and Git. Add `--test-name-pattern='seed 17'` or `--test-name-pattern='seed 42'` before the filename for one schedule. Both seeds require rejection of an overlapping claim from a disconnected copy. They swap the paused and halted leads between the original and indexed boards.

Each schedule runs two simulated launches, drops a launch reply and a completion wake, interrupts cancellation and reconnects a simulated host. It checks native identities, command isolation, writer contention, recovery, conflicting edits, backups and preservation of an owner file. Eight waves exercise note delivery and duplicate replay. Replaying notes must add zero files and bytes.

Each seed allows 144 CLI calls, 16 KiB cumulative growth per wave, 4 MiB and 256 files at storage checkpoints, 192 MiB peak RSS per CLI and 30 CPU seconds across CLI processes. CPU and peak RSS exclude Git and the runner. The output includes actual figures. These are bounded disposable process tests. They do not measure live providers, real network partitions or days of use.
