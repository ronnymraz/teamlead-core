import { readBoard, restore } from "./recovery.mjs";
import fs from "node:fs";
import { healthReport, sessionReport } from "./reports.mjs";
import { project, safe, read, atomic, locked, memory, requireThat as check } from "./files.mjs";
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
  for (const t of s.tasks) {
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
          (e.commit === t.commit && e.attempt === a?.key && t.state !== "stale" ? "" : " (stale)") +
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
  const [cmd = "show", sub, path, expected] = process.argv.slice(2);
  const thread = process.env.T3CODE_THREAD_ID;
  if (cmd === "recover") return thread ? restore(readBoard(process.cwd()), thread) : "";
  const p = project();
  const stdin = () => fs.readFileSync(0, "utf8");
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
  if (cmd === "handoff") {
    const state = readBoard(p.root);
    check(state || !fs.existsSync(file), "Cannot verify the board for this checkout");
    return sessionReport(p, state ?? null, thread, sub);
  }
  if (cmd === "show") return JSON.parse(read(file) ?? "null") ?? { root: p.root, revision: 0 };
  if (cmd === "board") {
    const data = read(file);
    return data ? board(JSON.parse(data)) : "No team yet.";
  }
  check(cmd === "event", "Use show, board, handoff, memory, route or event");
  const data = JSON.parse(sub ?? stdin());
  return locked(p, () => {
    const old = read(file);
    let s = JSON.parse(old);
    const events = Array.isArray(data) ? data : [data];
    for (const e of events) {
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
      apply(s, e);
    }
    const out = JSON.stringify(s, null, 2) + "\n";
    if (out !== old) atomic(file, old, out);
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
