import { execFileSync } from "node:child_process";
import { memory, requireThat as check } from "./files.mjs";
import { memoryHealth } from "./health.mjs";
import { deliveryReport } from "./delivery.mjs";
import { handoff } from "./handoff.mjs";
import { bindingId } from "./sessions.mjs";

export function checkout(root) {
  const status = execFileSync(
    "git",
    [
      "--no-optional-locks",
      "status",
      "--porcelain=v2",
      "--branch",
      "--untracked-files=normal",
      "--",
      ".",
      ":(exclude).teamlead",
    ],
    { cwd: root, encoding: "utf8" },
  );
  const head = status.match(/^# branch\.oid (.+)$/m)?.[1];
  const branch = status.match(/^# branch\.head (.+)$/m)?.[1];
  check(head && branch, "Cannot identify Git checkout");
  return {
    head: head === "(initial)" ? null : head,
    branch: branch === "(detached)" ? null : branch,
    dirty: /^[12u?] /m.test(status),
  };
}

function notes(project) {
  return memory(project, "list").map((path) => {
    let note;
    function load() {
      note ??= memory(project, "read", path);
      check(note.content !== null, "Memory changed during inspection. Read again.");
      return note;
    }
    return {
      path,
      get revision() {
        return load().revision;
      },
      get content() {
        return load().content;
      },
    };
  });
}

export function healthReport(project) {
  return memoryHealth(notes(project));
}

export function sessionReport(project, board, thread, mode) {
  check(mode === undefined || mode === "digest", "Use handoff [digest]");
  const git = checkout(project.root);
  if (mode === "digest") {
    check(
      board && thread && board.lead === thread,
      "Only the owning T3 thread can prepare a digest",
    );
    return [
      "Git HEAD: " + (git.head ?? "unborn"),
      "Checkout: " + (git.dirty ? "local changes" : "clean"),
      "Binding: " + bindingId(board),
      "Session: " + board.history[0].at,
      "Board: " + board.phase + " at revision " + board.revision,
      ...(board.proposal
        ? ["Proposal: " + board.proposal.key + " (" + board.proposal.status + ")"]
        : []),
      "",
      ...deliveryReport(board).tasks.map((t) => {
        const worker = t.worker.commit ? " " + t.worker.commit : "";
        const integration = t.snapshot
          ? " / checkout " +
            t.snapshot.integration.repo +
            " / " +
            (t.snapshot.integration.branch ?? "detached") +
            " @ " +
            t.snapshot.integration.commit +
            " / worker ancestry " +
            (t.integrated ? "verified" : "unverified") +
            " / captured " +
            t.snapshot.capturedAt +
            " / destination " +
            (t.pushed
              ? t.snapshot.destination.repo +
                " @ " +
                t.snapshot.destination.branch +
                " " +
                t.snapshot.destination.head +
                " verified"
              : "unverified") +
            " / installation unknown"
          : "";
        return "- " + t.id + " (" + t.state + ")" + worker + integration;
      }),
    ].join("\n");
  }
  const entries = notes(project);
  const health = memoryHealth(entries);
  return {
    ...handoff({ board, notes: entries, git, thread }),
    deliveries: deliveryReport(board).tasks.flatMap(
      ({ id, snapshot, integrated, pushed, installed }) =>
        snapshot
          ? [
              {
                id,
                capturedAt: snapshot.capturedAt,
                integration: snapshot.integration,
                destination: snapshot.destination,
                integrated,
                pushed,
                installed,
              },
            ]
          : [],
    ),
    ...(board?.proposal && {
      proposal: { key: board.proposal.key, status: board.proposal.status },
    }),
    memoryHealth: {
      counts: health.counts,
      findings: health.findings.slice(0, 8),
    },
  };
}
