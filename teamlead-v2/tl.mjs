#!/usr/bin/env node
// The TeamLead command line. Every command prints what to do next.
import { cli, nativePath, Problem, read, thisThread, workingFolder } from "./store.mjs";

const HELP = `Lead
  tl                          where the run stands, or how this project is set up
  tl setup [FILE]             check this machine and recommend agents. Saves no settings
  tl sync "MACHINE" "their words" [FILE]
                              copy the agent lists to a linked machine that the owner named
  tl plan [FILE]              propose changes, or add some to a run in progress
  tl approve "their words"    the owner's OK to a plan
                              [--plan CODE --via "agent"] passed on by another agent
                              [--plan CODE --by "agent"] decided by an agent that the owner let decide
  tl allow "agent" --plan CODE "their words"
                              the owner lets another agent decide on this plan   [--via "agent"]
  tl progress [RUN]           how a run stands, for somebody who asks. Changes nothing
  tl go                       run on every wake: lands what passed, launches what is next
  tl retry ID "direction"     new direction for a change, or without text wake its worker
                              [--fresh] another worker   [--with "provider model effort"] another model
  tl drop ID "why"            give a change up
  tl waive ID "their words"   the owner accepts its open findings
  tl stop "why"               stop everything
  tl continue "their words"   the owner wants a stopped run to go on
  tl take RUN                 lead a run from this thread, when the owner moved here
  tl report [RUN]             what landed, what is left, how long it took
  tl config [NAME VALUE]      settings of this project   [--global]
Worker
  tl start RUN/ID             the brief, and where the change stands
  tl finish RUN/ID            submit the change and get the next step   [--new-reviewer]
  tl ask RUN/ID "question"    hand a question to the lead
Reviewer and judge
  tl review RUN/ID [risk]     what to review
  tl verdict RUN/ID [risk] [FILE]
  tl judge RUN/ID             what to decide
  tl ruling RUN/ID [FILE]

Use a UTF-8 JSON file or send JSON on standard input. Quote paths with spaces.
Put -C FOLDER before the command to run there. Relative file paths start there.
${process.platform === "win32" ? "Use PowerShell or Git Bash. Setup and check commands always run in Git for Windows sh.\n" : ""}"tl" stands for: ${cli}`;

/** Everything piped in. An agent's shell can leave input open without sending any, so this does not wait for it. */
function input() {
  if (process.stdin.isTTY) return "";
  return new Promise((done) => {
    let text = "";
    const finish = () => (process.stdin.destroy(), done(text));
    const timer = setTimeout(finish, 3000);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (part) => (clearTimeout(timer), (text += part)));
    process.stdin.on("end", () => (clearTimeout(timer), done(text)));
    process.stdin.on("error", finish);
  });
}

async function json(files) {
  if (files.length > 1) throw new Problem("Name only one JSON file. Quote paths with spaces.");
  const [file] = files;
  let text;
  if (file === undefined) text = await input();
  else {
    try {
      text = read(nativePath(file));
    } catch (error) {
      throw new Problem(`Cannot read JSON file ${file}: ${error.message}`);
    }
    if (!text?.trim()) throw new Problem(`JSON file ${file} is missing or empty.`);
  }
  return text.replace(/^\uFEFF/, "");
}

function parse(args) {
  const flags = {};
  const rest = [];
  const values = { "--with": "agent", "--plan": "plan", "--via": "via", "--by": "by" };
  const names = { "--fresh": "fresh", "--anyway": "anyway", "--new-reviewer": "newReviewer", "--global": "global" };
  for (let index = 0; index < args.length; index++) {
    const value = args[index];
    if (names[value]) flags[names[value]] = true;
    else if (values[value]) flags[values[value]] = args[++index] ?? "";
    else if (/^--\w/.test(value)) throw new Problem(`Unknown option ${value}.\n\n${HELP}`);
    else rest.push(value);
  }
  return { flags, rest };
}

async function main([...args]) {
  if (args[0] === "-C") {
    if (!args[1]) throw new Problem("Give -C the folder to run in.");
    try {
      process.chdir(nativePath(args[1]));
    } catch (error) {
      throw new Problem(`Cannot run in ${args[1]}: ${error.message}`);
    }
    args.splice(0, 2);
  }
  const [command = "status", ...others] = args;
  if (["help", "--help", "-h"].includes(command)) return HELP;
  const { flags, rest } = parse(others);
  const [first, ...more] = rest;
  // Internal, started in the background by other commands, whose folder can be gone by now.
  if (command === "run-job") return (await import("./jobs.mjs")).runJob(first);
  if (command === "check-base") return (await import("./land.mjs")).checkBase(first, ...more);
  if (!workingFolder()) throw new Problem((await import("./text.mjs")).REMOVED);
  const words = more.join(" ");
  const answer = { plan: flags.plan, via: flags.via, by: flags.by };
  if (!["approve", "allow"].includes(command) && Object.values(answer).some((value) => value !== undefined))
    throw new Problem(`${command} takes no --plan, --via or --by. Say in the quoted words who passed them on.`);
  const lead = () => import("./lead.mjs");
  const worker = () => import("./worker.mjs");
  const slot = more[0] === "risk" ? "risk" : "reviewer";
  switch (command) {
    case "status":
      return (await lead()).overview();
    case "setup":
      return (await import("./setup.mjs")).setup(await json(rest));
    case "sync":
      return (await import("./setup.mjs")).sync(first, more[0], await json(more.slice(1)));
    case "plan":
      return (await lead()).plan(await json(rest));
    case "approve":
      return (await lead()).approve(rest.join(" "), answer);
    case "allow":
      if (flags.by !== undefined) throw new Problem("Only the owner can let an agent decide, so allow takes no --by.");
      return (await lead()).allow(first, words, answer);
    case "progress":
      return (await import("./progress.mjs")).progress(first);
    case "go":
      if (rest.length)
        throw new Problem("go takes no text. To record what the owner said, use approve, or continue after a stop.");
      return (await lead()).go(flags);
    case "retry":
      return (await lead()).retry(first, words, flags);
    case "drop":
      return (await lead()).drop(first, words);
    case "waive":
      return (await lead()).waive(first, words);
    case "stop":
      return (await lead()).stop(rest.join(" "));
    case "continue":
      return (await lead()).resume(rest.join(" "));
    case "take":
      return (await lead()).take(first);
    case "report":
      return (await lead()).report(first);
    case "config":
      return (await lead()).config(first, more.length ? words : undefined, flags);
    case "start":
      return (await worker()).start(first, more[0]);
    case "finish":
      return (await worker()).finish(first, more[0], flags);
    case "ask":
      return (await worker()).ask(first, words);
    case "review":
      return (await worker()).review(first, slot);
    case "verdict":
      return (await worker()).verdict(first, slot, await json(slot === "risk" ? more.slice(1) : more));
    case "judge":
      return (await worker()).judge(first);
    case "ruling":
      return (await worker()).ruling(first, await json(more));
    case "recover":
      return (
        (await import("./recover.mjs")).recover(workingFolder(), thisThread()) ||
        "No TeamLead role in this thread. Continue normally."
      );
    default:
      throw new Problem(`Unknown command "${command}".\n\n${HELP}`);
  }
}

try {
  const output = await main(process.argv.slice(2));
  if (output) console.log(output);
} catch (error) {
  const disk = ["EBUSY", "EACCES", "EPERM", "EROFS", "ENOSPC"].includes(error.code);
  if (!disk && !(error instanceof Problem)) throw error;
  console.error(disk ? `TeamLead cannot use a file it needs. ${error.message}` : error.message);
  process.exitCode = 1;
}
