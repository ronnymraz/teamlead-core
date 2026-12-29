import { readBoard, restore } from "./recovery.mjs";
import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { independentReview, integrationStatus, preflight } from "./integration.mjs";
import { assertBudget, assertReservation, readiness } from "./scheduling.mjs";
import { listSessions, projectBoards, selectBoard, writer } from "./sessions.mjs";
import { selectModel } from "./selection.mjs";
import { captureDelivery, deliveryReport } from "./delivery.mjs";
import { healthReport, sessionReport, checkout } from "./reports.mjs";
import { project, locked, memory, requireThat as check } from "./files.mjs";
import { apply, start, current, occupancy, route } from "./policy.mjs";

function board(s) {
  const out = [
    "# " + s.goal,
    "",
    s.phase +
      " | revision " +
      s.revision +
      " | occupied " +
      occupancy(s) +
      "/" +
      s.cap +
      " | correction limit " +
      (s.teamLimit ?? s.limit) +
      " (project " +
      s.limit +
      ")",
    "",
    "Lead " + s.lead + " in " + s.project + " on " + s.environment,
  ];
  if (s.proposal) {
    out.push("", "## Proposal " + s.proposal.key + " (" + s.proposal.status + ")");
    for (const item of s.proposal.tasks) {
      out.push(
        "",
        "### " + item.id + " - " + item.title + " (" + item.role + ")",
        item.repository + " / " + item.branch + " @ " + item.base,
        item.target.providerInstanceId +
          " / " +
          item.target.model +
          " " +
          JSON.stringify(item.target.options ?? {}),
        item.why,
        "Scope: " + item.scope,
        ...(item.writePaths ? ["Write paths: " + item.writePaths.join(", ")] : []),
        "Checks: " + item.checks,
        "Depends on: " + (item.deps.join(", ") || "nothing"),
      );
    }
  }
  const deliveries = deliveryReport(s).tasks;
  for (const [index, t] of s.tasks.entries()) {
    const a = current(t);
    out.push(
      "",
      "## " + t.id + " - " + t.title + " [" + t.state + "]",
      "Depends on " +
        (t.deps.join(", ") || "nothing") +
        " | corrections " +
        t.corrections +
        " | rejections " +
        t.rejections,
    );
    if (a)
      out.push(
        a.key +
          " | " +
          a.state +
          " | " +
          a.target.model +
          " " +
          JSON.stringify(a.target.options ?? {}) +
          " | ran " +
          (a.executedModel ?? "unconfirmed"),
        a.why,
        [a.branch, t.commit, a.taskId, a.childThreadId ?? a.remoteChild?.threadId]
          .filter(Boolean)
          .join(" | "),
        a.result ?? "",
      );
    for (const f of a?.followups ?? []) out.push("Follow-up: " + f.taskId + " | " + f.runId);
    const { snapshot, integrated, pushed } = deliveries[index];
    if (snapshot) {
      const { integration: git } = snapshot;
      out.push(
        "Integration checkout: " +
          git.repo +
          " / " +
          (git.branch ?? "detached") +
          " @ " +
          git.commit,
        "Worker ancestry " +
          (integrated ? "verified" : "unverified") +
          " | destination " +
          (pushed
            ? snapshot.destination.repo +
              " @ " +
              snapshot.destination.branch +
              " " +
              snapshot.destination.head +
              " verified"
            : "unverified") +
          " | captured " +
          snapshot.capturedAt +
          " | installation unverified",
      );
    }
    if (t.stale) out.push("Upstream changed. Revalidate this task.");
    if (t.question) out.push("Question: " + t.question);
    if (t.hold) out.push("Hold for fresh Gemini assessment");
    for (const e of [...t.checks, ...t.reviews, ...t.decisions])
      out.push(
        "- " +
          e.op +
          (e.op === "check"
            ? e.pass
              ? " passed"
              : " failed"
            : e.op === "review"
              ? e.reject
                ? t.resolved?.includes(e.key)
                  ? " withdrawn"
                  : " rejected"
                : independentReview(s, e)
                  ? " verified"
                  : " advisory"
              : "") +
          (e.commit === t.commit &&
          ((e.attempt === a?.key && (a.resultRev == null || e.rev > a.resultRev)) ||
            (e.reject && !t.resolved?.includes(e.key))) &&
          !t.stale &&
          t.state !== "stale"
            ? ""
            : " (stale)") +
          ": " +
          (e.reason ?? e.proof),
      );
  }
  out.push("", "## Decisions and next actions");
  for (const h of s.history) {
    const e = JSON.parse(h.payload);
    if (e.reason) out.push("- " + e.op + ": " + e.reason);
  }
  return out.join("\n") + "\n";
}

function run() {
  const args = process.argv.slice(2);
  const selector = args.indexOf("--session");
  let id;
  if (selector !== -1) {
    [, id] = args.splice(selector, 2);
    check(id && !args.includes("--session"), "Supply one session ID");
  }
  const [cmd = "show", sub, path, expected] = args;
  const thread = process.env.T3CODE_THREAD_ID;
  if (cmd === "recover") return thread ? restore(readBoard(process.cwd(), thread, id), thread) : "";
  const p = project();
  const verifyBase = (state) => {
    let git;
    return (assignment) => {
      if (assignment.host !== state.environment || assignment.role === "review") return;
      git ??= checkout(p.root);
      check(
        fs.existsSync(assignment.repository) &&
          fs.realpathSync(assignment.repository) === fs.realpathSync(p.root) &&
          git.branch === assignment.branch &&
          git.head === assignment.base,
        "Dispatch checkout changed. Propose the new base for approval. Replace started tasks using new IDs.",
      );
    };
  };
  const stdin = () => fs.readFileSync(0, "utf8");
  if (cmd === "select") return selectModel(JSON.parse(stdin()));
  if (cmd === "route") {
    const { catalog, target } = JSON.parse(stdin());
    return route(catalog, target);
  }
  if (cmd === "memory") {
    if (sub === "health") return healthReport(p);
    if (["list", "read"].includes(sub)) return memory(p, sub, path);
    const text = stdin();
    if (sub === "preview") return memory(p, sub, path, expected, text);
    return locked(p, () => memory(p, sub, path, expected, text));
  }
  if (cmd === "sessions") return listSessions(p.root);
  if (cmd !== "event") {
    const state = selectBoard(p.root, thread, id);
    if (cmd === "integration") {
      check(state, "No matching team");
      return sub
        ? integrationStatus(state, sub)
        : state.tasks.map((t) => integrationStatus(state, t.id));
    }
    if (cmd === "preflight") {
      check(state, "No matching team");
      const result = preflight(state, JSON.parse(stdin()));
      const latest = selectBoard(p.root, thread, id);
      check(
        isDeepStrictEqual(latest, state),
        "Board changed during preflight. Recheck before integration.",
      );
      return result;
    }
    if (cmd === "ready") {
      check(state, "No matching team");
      check(!sub || sub === "--stdin", "Use ready [--stdin]");
      return readiness(
        state,
        projectBoards(p.root),
        sub ? JSON.parse(stdin()) : {},
        verifyBase(state),
      );
    }
    if (cmd === "delivery") return state ? deliveryReport(state) : { tasks: [] };
    if (cmd === "handoff") return sessionReport(p, state ?? null, thread, sub);
    if (cmd === "show") return state ?? { root: p.root, revision: 0 };
    if (cmd === "board") return state ? board(state) : "No team yet.";
    throw Error(
      "Use sessions, show, board, ready, integration, preflight, handoff, memory, select, route, delivery or event",
    );
  }
  const data = JSON.parse(sub ?? stdin());
  return locked(p, () => {
    const events = Array.isArray(data) ? data : [data];
    check(events.length > 0, "Supply at least one event");
    check(
      events.length === 1 || !events.some((e) => e.op === "approve" || e.op === "reject"),
      "Record the owner decision separately",
    );
    const first = events[0];
    if (thread) check(thread === first.lead, "Only the owning T3 thread may update this board");
    check(
      events.every(
        (e) =>
          e.lead === first.lead &&
          e.environment === first.environment &&
          e.project === first.project,
      ) && !events.slice(1).some((e) => e.op === "init"),
      "Use a single session per batch",
    );
    const store = writer(p.root, first, {
      includePeers: events.some((e) => e.op === "reserve" || e.op === "budget"),
      targetOnly: events.every((e) => ["pause", "halt", "observe", "close"].includes(e.op)),
    });
    check(id === undefined || store.id === id, "Session does not match event");
    let s = store.state;
    for (const { catalog, capacity, ...e } of events) {
      const replayInit = e.op === "init" && s && e.key === s.history[0].key;
      if (!replayInit && (e.session !== undefined || s?.previousSession))
        check(e.session === s?.history[0].at, "Session changed. Reconcile before continuing.");
      if (
        !s ||
        (s.phase === "closed" && e.op === "init" && !s.history.some((h) => h.key === e.key))
      ) {
        check(e.op === "init", "Initialize first");
        s = start(e);
        if (store.state) s.previousSession = store.state.history[0].at;
      }
      if (e.op === "reserve") assertReservation(s, e, store.peers, { catalog, capacity });
      if (e.op === "budget") assertBudget(s, e, store.peers);
      apply(s, e, {
        catalog,
        captureDelivery: (input) => captureDelivery({ ...input, primaryRepo: p.root }),
        verifyBase: verifyBase(s),
      });
    }
    store.save(s, board(s));
    return {
      revision: s.revision,
      phase: s.phase,
      occupied: occupancy(s),
      tasks: s.tasks.map((t) => [t.id, t.state, current(t)?.key]),
    };
  });
}
try {
  const result = run();
  if (result !== "")
    console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
