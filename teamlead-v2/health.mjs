import { Buffer } from "node:buffer";

const index = "MEMORY.md";
const historical = (path) => /^(?:sessions|archive)\//.test(path);
const nonempty = (text) => typeof text === "string" && text.trim() !== "";

// Memory pointers are normally root-relative, even in topic prose. Also accept
// Markdown links to siblings and parent-relative links from a topic.
function references(text, path) {
  const targets = new Set();
  const add = (link, sibling = false) => {
    const target = link.replaceAll("%20", " ").replace(/^(?:\.teamlead\/memory\/|\.\.?\/)/, "");
    if (/^sessions\/YYYY(?:MMDD|-MM-DD)\b|\.\.\./.test(target)) return;
    if (/^(?:MEMORY|REFERENCE|(?:topics|sessions|archive)\/[\w. -]+)\.md$/.test(target))
      targets.add(target);
    else if (sibling && path.startsWith("topics/") && /^[\w. -]+\.md$/.test(target))
      targets.add("topics/" + target);
  };
  for (const [, link] of text.matchAll(/(?:^|[\s("'`<\[])([\w./%-]+\.md)(?![\w/-]|\.\w)/g))
    add(link);
  for (const [, open, link] of text.matchAll(/(\]\(|`|<)([\w. /%-]+\.md)(?=[#)`>])/g))
    add(link, open === "](");
  return targets;
}

function guidance(text, warn) {
  const current = text
    .split(/[.!?;]\s+/)
    .filter(
      (sentence) =>
        !/\b(?:never|no|not|avoid|obsolete|deprecated|previously|formerly|was|were|used|historical|superseded)\b|n['’]t\b/i.test(
          sentence,
        ),
    );
  if (
    current.some((s) =>
      /\b(?:teamlead\s+(?:x\s+)?(?:recall|curate)|tl-(?:recall|curate)\.sh)\b/i.test(s),
    )
  )
    warn("v1-guidance", "Replace V1 commands with tlv2 memory read, preview or write.");
  if (
    current.some(
      (s) =>
        /\b(?:cross[- ]provider|different provider)\b/i.test(s) &&
        /\bapprov(?:e|al)\b/i.test(s) &&
        /\b(?:must|mandatory|requires?|required|needs?|only after)\b/i.test(s) &&
        /\b(?:accept(?:ance|ing|ed)?|local integration|(?:integrate|land) locally)\b/i.test(s),
    )
  )
    warn(
      "stale-review-policy",
      "Verify whether the owner still requires cross-provider approval. V2 local acceptance alone does not enforce it.",
    );
}

function parseLesson(text) {
  try {
    const lesson = JSON.parse(text);
    if (
      nonempty(lesson?.key) &&
      nonempty(lesson.value) &&
      [undefined, "active", "superseded"].includes(lesson.status)
    )
      return lesson;
  } catch {
    // Report the location only. Parser errors can include private note text.
  }
}

function sameArea(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const x = a.replace(/\/$/, ""),
    y = b.replace(/\/$/, "");
  return x === "." || y === "." || x === y || x.startsWith(y + "/") || y.startsWith(x + "/");
}

export function overlap(a, b) {
  if (!a || !b) return true;
  if (
    (a.taskType && b.taskType && a.taskType !== b.taskType) ||
    (a.version && b.version && a.version !== b.version) ||
    (a.provider && b.provider && a.provider !== b.provider)
  )
    return false;
  if (!Array.isArray(a.paths) || !Array.isArray(b.paths)) return true;
  return a.paths.some((x) => b.paths.some((y) => sameArea(x, y)));
}

export function memoryHealth(notes, onLesson) {
  const files = new Map();
  for (const note of notes) {
    const content = historical(note.path) ? "" : note.content;
    if (content !== null) files.set(note.path, content);
  }
  const paths = [...files.keys()].sort();
  const topics = paths.filter((path) => path.startsWith("topics/"));
  const indexed = new Set();
  const lessons = new Map();
  let activeLessons = 0;
  const findings = [];
  const body = files.get(index);
  if (!nonempty(body))
    findings.push({
      code: "missing-index",
      path: index,
      message: "Create a short MEMORY.md index with topic pointers.",
    });
  else if (Buffer.byteLength(body) > 6144)
    findings.push({
      code: "index-over-budget",
      path: index,
      message: "Move detail into topics to keep MEMORY.md within 6144 bytes.",
    });

  for (const path of paths) {
    if (historical(path)) continue;
    let comment = false;
    let fence;
    for (const [offset, raw] of files.get(path).split("\n").entries()) {
      const line = offset + 1;
      const warn = (code, message, extra) => findings.push({ code, path, line, message, ...extra });
      if (path === index && /^[-*] /.test(raw) && Buffer.byteLength(raw) > 200)
        warn("bullet-over-budget", "Shorten this index bullet to 200 bytes or less.");

      const text = raw.trim();
      if (fence) {
        if (text === fence) fence = undefined;
        continue;
      }
      if (comment) {
        comment = !text.includes("-->");
        continue;
      }
      fence = text.match(/^(?:`{3,}|~{3,})/)?.[0];
      if (fence || text.startsWith(">")) continue;
      const marker = text.match(/^<!--\s*tl:lesson\b(.*)-->$/);
      if (marker) {
        const lesson = parseLesson(marker[1]);
        if (!lesson) {
          warn(
            "invalid-lesson",
            "Use JSON with a nonempty key and value and optional active or superseded status.",
          );
          continue;
        }
        if (lesson.status === "superseded") continue;
        activeLessons++;
        if (!nonempty(lesson.evidence))
          warn("missing-evidence", "Add an evidence string citing a check, commit or observation.");
        onLesson?.(lesson, { path, line });
        const group = lessons.get(lesson.key) ?? [];
        const prior = group.find(
          ({ rule }) => rule.value !== lesson.value && overlap(rule.scope, lesson.scope),
        );
        group.push({ rule: lesson, location: { path, line } });
        lessons.set(lesson.key, group);
        if (prior)
          warn(
            "conflicting-lessons",
            "Resolve different active values for this key or narrow its scope.",
            { related: prior.location },
          );
        continue;
      }
      const visible = text.replace(/<!--.*?(?:-->|$)|~~.+?~~/g, (part) => {
        if (part.startsWith("<!--") && !part.endsWith("-->")) comment = true;
        return " ";
      });
      if (!visible.trim()) continue;
      guidance(visible, warn);
      for (const target of references(visible, path)) {
        if (path === index) indexed.add(target);
        if (files.has(target)) continue;
        if (target.startsWith("topics/"))
          warn("missing-topic", "Restore the missing topic or correct its pointer.");
        else warn("dangling-reference", "Check the path to the missing memory note.");
      }
    }
  }
  if (nonempty(body)) {
    for (const path of topics) {
      if (!indexed.has(path))
        findings.push({
          code: "unindexed-topic",
          path,
          message: "Add a one-line pointer to this topic in MEMORY.md.",
        });
    }
  }
  const counts = {
    notes: paths.length,
    topics: topics.length,
    sessions: paths.filter((path) => path.startsWith("sessions/")).length,
    archives: paths.filter((path) => path.startsWith("archive/")).length,
    activeLessons,
    findings: findings.length,
  };
  return { counts, findings };
}
