import { readBoard, restore } from "./recovery.mjs";
import fs from "node:fs";
import { selectModel } from "./selection.mjs";
import { captureDelivery, deliveryReport } from "./delivery.mjs";
import { healthReport, sessionReport, checkout } from "./reports.mjs";
import {
  hash,
  project,
  safe,
  read,
  atomic,
  locked,
  memory,
  requireThat as check,
} from "./files.mjs";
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
                : " advisory"
              : "") +
          (e.commit === t.commit &&
          (e.attempt === a?.key || (e.reject && !t.resolved?.includes(e.key))) &&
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

// Stock T3 streams only the first MiB of a project file. Keep board.json authoritative
// and bind any continuation pages to that exact text, including across interrupted writes.
function serializeBoard(root, state) {
  delete state.pageHash;
  const body = JSON.stringify(state, null, 2) + "\n";
  const size = 1024 * 1024;
  if (Buffer.byteLength(body) <= size) return body;
  const text = '{"pageHash":"' + hash(body) + '",' + body.slice(1);
  const bytes = Buffer.from(text);
  check(bytes.length <= 8 * size, "Board exceeds recovery limit of 8 MiB");
  for (let start = 0, page = 0; start < bytes.length; page++) {
    let end = Math.min(start + size, bytes.length);
    while ((bytes[end] & 0xc0) === 0x80) end--;
    if (page) {
      const path = safe(root, ".teamlead/v2/board-" + page + ".txt");
      const content = bytes.toString("utf8", start, end);
      const old = read(path);
      if (old !== content) atomic(path, old, content);
    }
    start = end;
  }
  return text;
}

function run() {
  const [cmd = "show", sub, path, expected] = process.argv.slice(2);
  const thread = process.env.T3CODE_THREAD_ID;
  if (cmd === "recover") return thread ? restore(readBoard(process.cwd()), thread) : "";
  const p = project();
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
  const file = safe(p.root, ".teamlead/v2/board.json");
  const md = safe(p.root, ".teamlead/v2/BOARD.md");
  if (cmd === "handoff" || cmd === "delivery") {
    const state = readBoard(p.root);
    check(state || !fs.existsSync(file), "Cannot verify the board for this checkout");
    if (cmd === "delivery") return state ? deliveryReport(state) : { tasks: [] };
    return sessionReport(p, state ?? null, thread, sub);
  }
  if (cmd === "show") return JSON.parse(read(file) ?? "null") ?? { root: p.root, revision: 0 };
  if (cmd === "board") {
    const data = read(file);
    return data ? board(JSON.parse(data)) : "No team yet.";
  }
  check(cmd === "event", "Use show, board, handoff, memory, select, route, delivery or event");
  const data = JSON.parse(sub ?? stdin());
  return locked(p, () => {
    const old = read(file);
    let s = JSON.parse(old);
    const events = Array.isArray(data) ? data : [data];
    check(events.length > 0, "Supply at least one event");
    check(
      events.length === 1 || !events.some((e) => e.op === "approve" || e.op === "reject"),
      "Record the owner decision separately",
    );
    for (const { catalog, ...e } of events) {
      if (thread) check(thread === e.lead, "Only the owning T3 thread may update this board");
      if (
        !s ||
        (s.phase === "closed" && e.op === "init" && !s.history.some((h) => h.key === e.key))
      ) {
        check(e.op === "init", "Initialize first");
        if (s) {
          const archive = safe(
            p.root,
            ".teamlead/v2/history/" + s.history[0].at.replaceAll(":", "-") + ".json",
          );
          if (read(archive) !== old) atomic(archive, null, old);
        }
        s = start(e);
      }
      apply(s, e, {
        catalog,
        captureDelivery: (input) => captureDelivery({ ...input, primaryRepo: p.root }),
        verifyBase(assignment) {
          if (assignment.host !== s.environment || assignment.role === "review") return;
          const git = checkout(p.root);
          check(
            fs.existsSync(assignment.repository) &&
              fs.realpathSync(assignment.repository) === fs.realpathSync(p.root) &&
              git.branch === assignment.branch &&
              git.head === assignment.base,
            "Dispatch checkout changed. Propose the new base for approval. Replace started tasks using new IDs.",
          );
        },
      });
    }
    const out = serializeBoard(p.root, s);
    if (out !== old) atomic(file, old, out);
    const marker = safe(p.root, ".teamlead/v2/revision.txt");
    const stamp = s.history[0].at + "/" + s.revision;
    const previous = read(marker);
    if (previous !== stamp) atomic(marker, previous, stamp);
    atomic(md, read(md), board(s));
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
