// How a run stands, for somebody who follows it from outside. Reads only, so asking never moves the work.
import { AUTO, project, report } from "./lead.mjs";
import { age, plural, planCode, summary, unapproved } from "./status.mjs";
import { fail, listRuns, loadRun, thisThread } from "./store.mjs";

/** The run that this thread leads or led last, or else the newest one of the project. Open ones come first. */
function pick(root) {
  const rows = listRuns(root);
  const own = rows.filter((row) => row.lead === thisThread());
  const among = own.length ? own : rows;
  return (among.find((row) => row.phase !== "done") ?? among[0] ?? fail("There are no runs here.")).id;
}

const who = ({ words, by, via, allowed }) => {
  if (words === AUTO) return "the project's settings";
  if (!by) return `the owner${via ? `, passed on by ${via}` : ""}`;
  return `${by}, which the owner let decide${allowed.via ? `, as passed on by ${allowed.via}` : ""} ("${allowed.words}")`;
};

export function progress(id) {
  const root = project();
  const run = loadRun(root, id ?? pick(root));
  if (run.phase === "done") return report(run.id);
  const waits = unapproved(run);
  const labelled = (label) => run.changes.filter((change) => change.label === label).map((change) => change.id);
  const owner = labelled("Waiting for you");
  const lead = labelled("Needs the lead");
  const pulls = run.landings.filter((landing) => landing.state === "open" && landing.pr).map((landing) => landing.pr);
  const last = run.approvals.findLast((entry) => entry.phase !== "stopped"); // The others only ended a stop.
  const stopped = run.phase === "stopped";
  const landed = run.changes.filter((change) => change.state === "landed").length;
  return [
    summary(run),
    "",
    `${landed} of ${plural(run.changes.length, "change")} landed. Last TeamLead command in this run: ${age(run.updatedAt)}.`,
    ...(stopped
      ? [
          `Stopped${run.stopped ? `: ${run.stopped}` : ""}. TeamLead starts and lands nothing until the owner wants it to continue.`,
        ]
      : []),
    ...(waits.length
      ? [`Plan ${planCode(run)} waits for the owner's OK: ${waits.map((change) => change.id).join(", ")}.`]
      : []),
    ...(owner.length && !stopped ? [`Waiting for the owner: ${owner.join(", ")}.`] : []),
    ...(lead.length && !stopped ? [`Waiting for the lead: ${lead.join(", ")}.`] : []),
    ...(pulls.length
      ? [
          `Open pull requests: ${pulls.join(", ")}${stopped ? ". GitHub can still merge one that is in a merge queue or set to merge automatically." : ""}`,
        ]
      : []),
    ...(last ? [`Last OK to a plan by ${who(last)}: "${last.words}"`] : []),
  ].join("\n");
}
