// Only familiar prose files qualify. Treat unfamiliar names, paths and Git output as ordinary work.
import { tryGit, tryRun } from "./git.mjs";
import { matchesPath, riskyPaths } from "./plan.mjs";

const root =
  /^(?:readme|contributing|grok-bot|changelog|code_of_conduct|authors|history|notes)(?:\.(?:md|markdown|rst|txt))?$/i;
const guide = /^docs\/(?:[a-z0-9][a-z0-9 _-]*\/)*[a-z0-9][a-z0-9 _-]*\.(?:md|markdown|rst|txt)$/i;
const special =
  /(?:^|[ /_.-])(?:agents?|claude|gemini|co[ _-]?pilot|codex|skills?|prompts?|instructions?|rules?|memory|llms?|tests?|specs?|fixtures?|snapshots?|scripts?|hooks?|workflows?|automation|config|requirements|constraints|cmake[ _-]?lists|meson[ _-]options|robots)(?:[ /_.-]|$)/i;

function prose(path) {
  return root.test(path) || (guide.test(path) && !matchesPath(special, path));
}

// A hint can defer the speculative base check. It never qualifies a submission or landing.
export const plannedDocs = ({ risk, files }) =>
  risk !== "high" &&
  files.length > 0 &&
  files.every(
    (path) => prose(path) || (/^docs(?:\/[a-z0-9][a-z0-9 _-]*)*\/?$/i.test(path) && !matchesPath(special, path)),
  ) &&
  !riskyPaths(files).length;

const revision = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Inspect both sides, including deletions. Renames are a deletion and an addition, even across directories. */
export function docsOnly(repo, base, head) {
  if (!revision.test(base) || !revision.test(head)) return false;
  const diff = tryGit(
    repo,
    "diff",
    "--raw",
    "-z",
    "--no-abbrev",
    "--no-renames",
    "--no-relative",
    "--ignore-submodules=none",
    base,
    head,
    "--",
  );
  if (diff.code || diff.err || !diff.out.endsWith("\0")) return false;
  const fields = diff.out.slice(0, -1).split("\0");
  const blobs = new Set();
  for (let i = 0; i < fields.length; i += 2) {
    const path = fields[i + 1];
    if (!path || !prose(path) || riskyPaths([path]).length) return false;
    const match = fields[i].match(/^:(000000|100644) (000000|100644) ([0-9a-f]+) ([0-9a-f]+) [AMD]$/);
    if (!match) return false;
    for (const oid of match.slice(3)) {
      if (!revision.test(oid)) return false;
      if (!/^0+$/.test(oid)) blobs.add(oid);
    }
  }
  // Read the committed contents, including the old side, without relying on attributes or checkout filters.
  const ids = [...blobs];
  const result = tryRun("git", ["cat-file", "--batch"], { cwd: repo, input: ids.join("\n") + "\n" });
  return (
    !result.code &&
    !result.err &&
    result.out.startsWith(ids[0] + " blob ") &&
    !/[\0\uFFFD]|^#!|^[a-f0-9]+ missing$/m.test(result.out)
  );
}
