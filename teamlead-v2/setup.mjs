// First use on a machine: checks what TeamLead needs, recommends agents from what T3 offers, and prepares a copy of the
// agent lists for another machine. Changes nothing itself. The lead runs what the owner agrees to.
import fs from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  agentText,
  family,
  ownSettings,
  parseAgents,
  ROLES,
  savedSettings,
  sharedSettings,
  unchosen,
} from "./config.mjs";
import { tryRun } from "./git.mjs";
import * as installation from "./installation.mjs";
import { shell } from "./shell.mjs";
import { fail, hash, mainCheckout, Problem, samePath, UNCHECKED, workingFolder } from "./store.mjs";
import * as text from "./text.mjs";

const ok = (line) => `OK       ${line}`;
const missing = (line) => `MISSING  ${line}`;
const unknown = (line) => `UNKNOWN  ${line}`;

/** What `check` finds, or the problem that kept it from looking. */
function attempt(check) {
  try {
    return check();
  } catch (error) {
    if (!(error instanceof Problem)) throw error;
    return [missing(error.message)];
  }
}

function programs() {
  const at = (version, major, minor = 0) => {
    const [, a, b] = version.match(/(\d+)\.(\d+)/) ?? [];
    return Number(a) > major || (Number(a) === major && Number(b) >= minor);
  };
  const git = tryRun("git", ["--version"]);
  const gh = tryRun("gh", ["--version"]);
  const rows = [
    at(process.versions.node, 22)
      ? ok(`Node.js ${process.versions.node}`)
      : missing(`Node.js 22 or later. This is ${process.versions.node}. Get it from https://nodejs.org`),
    !git.code && at(git.out, 2, 40)
      ? ok(git.out)
      : missing(
          `Git 2.40 or later. ${git.code ? "Git did not start." : `This is ${git.out}.`} Get it from https://git-scm.com`,
        ),
  ];
  if (process.platform === "win32") {
    try {
      shell({ ...process.env });
      rows.push(ok("Git for Windows sh"));
    } catch (error) {
      rows.push(missing(error.message));
    }
    const system = process.env.SystemRoot || process.env.WINDIR || "C:/Windows";
    rows.push(
      fs.existsSync(join(system, "System32/WindowsPowerShell/v1.0/powershell.exe"))
        ? ok("Windows PowerShell")
        : missing("Windows PowerShell 5.1, which supervises checks. Turn it on in the optional features of Windows."),
    );
  }
  const pulls = "Only landing by pull request needs it.";
  if (gh.code)
    return [...rows, missing(`GitHub CLI. Get it from https://cli.github.com, then run gh auth login. ${pulls}`)];
  const signedIn = !tryRun("gh", ["auth", "status", "--hostname", "github.com"], { minutes: 0.25 }).code;
  return [
    ...rows,
    signedIn
      ? ok("GitHub CLI, signed in")
      : unknown(
          `GitHub CLI is installed, and gh auth status did not confirm that it is signed in. If it is not, the owner runs gh auth login. ${pulls}`,
        ),
  ];
}

function files() {
  const record = installation.installed();
  if (!record)
    return [missing("TeamLead is not installed for this user. In a clone of teamlead-core run: node install.mjs")];
  installation.samePlaces(record);
  const repair = "Repair them in the clone of teamlead-core with: node install.mjs";
  const changed = installation.edited(record);
  const broken = installation.broken();
  return [
    changed.length
      ? missing(
          `Installed files are missing or were edited: ${changed.join(", ")}. Keep what you edited somewhere else first. ${repair}`,
        )
      : ok("TeamLead's installed files"),
    broken.length
      ? missing(`Hooks are missing or start a Node that was removed: ${broken.join(", ")}. ${repair}`)
      : ok("Hooks of Claude Code and Codex"),
    ...(broken.length
      ? []
      : [
          unknown(
            "Whether Codex trusts its hooks. In a Codex session /hooks shows them. The owner reviews them there.",
          ),
        ]),
  ];
}

/** Starts the recovery tool the way T3 does. Anything but Node is only asked for its version. */
function answers({ command, args }) {
  const options = { minutes: 0.25 };
  const version = tryRun(command, ["--version"], options);
  if (version.code || !/^v\d+\.\d+\.\d+/.test(version.out)) return false;
  const hello = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n";
  return /"serverInfo":\{"name":"teamlead"/.test(tryRun(command, args, { ...options, input: hello }).out);
}

const OURS = /[\\/]teamlead-v2[\\/]stock\.mjs$/;
const isOurs = (server) => OURS.test(server?.args?.[0] ?? "");

function recoveryTool(servers) {
  if (!servers) return [unknown("The recovery tool in T3 Code. Send what t3_mcp_servers_read returns.")];
  const wanted = installation.recoveryTool();
  const found = servers[wanted.name];
  const request = `With the owner's OK call ${text.call("t3_mcp_server_update", wanted)}`;
  if (!installation.installed())
    return [
      found
        ? unknown("The recovery tool is registered in T3 Code, but TeamLead is not installed for this user.")
        : missing("The recovery tool in T3 Code. Install TeamLead first, then run this again."),
    ];
  if (!found) return [missing(`The recovery tool in T3 Code. ${request}`)];
  if (!isOurs(found))
    return [missing(`The recovery tool. T3 Code uses the name ${wanted.name} for something else. Ask the owner.`)];
  const [script] = wanted.server.args;
  if (!fs.existsSync(script))
    return [
      missing(`The recovery tool's script is gone: ${script}. In the clone of teamlead-core run: node install.mjs`),
    ];
  if (found.enabled === false || !samePath(found.args[0], script))
    return [missing(`The recovery tool is registered, but it is off or belongs to another folder. ${request}`)];
  if (!found.command || !answers(found))
    return [missing(`The recovery tool is registered, but it does not start. ${request}`)];
  if (!isAbsolute(found.command))
    return [
      unknown(
        `The recovery tool starts here with ${found.command} through the PATH. T3 Code can have another PATH. To register the full path: ${request}`,
      ),
    ];
  return [ok("Recovery tool in T3 Code")];
}

const usable = (provider) =>
  provider.canRunChildTask !== false && provider.canRunCrossProviderChildTask !== false && provider.models.length > 0;
const providerName = (provider) => provider.displayName ?? provider.providerInstanceId;

/** Why T3 cannot start an agent, or null. */
function unavailable(agent, providers) {
  const provider = providers.find((entry) => entry.providerInstanceId === agent.provider);
  if (!provider) return `T3 Code lists no provider ${agent.provider}`;
  if (!usable(provider))
    return `${providerName(provider)} cannot run agents now${provider.constraints?.length ? `: ${provider.constraints.join(" ")}` : ""}`;
  const model = provider.models.find((entry) => entry.id === agent.model);
  if (!model)
    return `${agent.model} is not in the list for ${agent.provider}. T3 shortens that list, so look with ${text.call("orchestrator_capabilities", { search: agent.model })} and add it to what you send if it is there`;
  for (const [key, value] of Object.entries(agent.options)) {
    const option = model.options?.find((entry) => entry.id === key);
    if (!option) return `${agent.model} has no option ${key} at ${agent.provider}`;
    if (option.values && !option.values.includes(value))
      return `${agent.model} does not take ${key}=${value}. It takes: ${option.values.join(", ")}`;
  }
  return null;
}

/** The problems of saved agent lists, by role. */
const problems = (lists, providers) =>
  Object.entries(lists).flatMap(([role, list]) =>
    parseAgents(list).flatMap((agent) => {
      const why = unavailable(agent, providers);
      return why ? [`${role} ${agentText(agent)}: ${why}.`] : [];
    }),
  );

/** One agent for each maker, in T3's order, with the model that its provider lists first. */
function candidates(providers) {
  const offers = providers.filter(usable).map((provider) => {
    // The default of a provider can be a model of any maker, so a named one goes first.
    const named = provider.models.filter((model) => !["default", "auto"].includes(model.id));
    const agents = (named.length ? named : provider.models).map((model) => {
      const effort = model.options?.find((option) => /effort|thought/i.test(option.id));
      const value = effort?.values?.includes("high") ? "high" : effort?.default;
      const options = value ? { [effort.id]: value } : {};
      return { provider: provider.providerInstanceId, model: model.id, options };
    });
    // One for each maker that is known by its models. Without any, the provider counts as the maker.
    const makers = new Map();
    for (const agent of agents)
      if (family(agent) !== agent.provider && !makers.has(family(agent))) makers.set(family(agent), agent);
    return makers.size ? [...makers.values()] : agents.slice(0, 1);
  });
  const chosen = new Map();
  // A maker's own tool comes before one that offers the models of many.
  for (const agent of offers.sort((a, b) => a.length - b.length).flat())
    if (!chosen.has(family(agent))) chosen.set(family(agent), agent);
  const order = providers.map((provider) => provider.providerInstanceId);
  return [...chosen.values()].sort((a, b) => order.indexOf(a.provider) - order.indexOf(b.provider));
}

/** Lists for the roles that are still open. Each role starts with another maker, as far as there are several. */
function recommend(roles, agents) {
  const from = (start) => [...agents.slice(start % agents.length), ...agents.slice(0, start % agents.length)];
  return roles.map((role) => [role, from(ROLES.indexOf(role)).map(agentText).join(", ")]);
}

function machine(link) {
  const name = link.label ?? link.environmentId;
  if (link.status !== "reachable")
    return unknown(`${name} does not answer${link.lastError ? ` (${link.lastError})` : ""}. Nothing here needs it.`);
  if (!link.servers)
    return unknown(
      `TeamLead on ${name}. Send what ${text.call("t3_mcp_servers_read", { environmentId: link.environmentId })} returns as its "servers".`,
    );
  return isOurs(link.servers.teamlead)
    ? unknown(
        `The recovery tool is registered on ${name}, so TeamLead was installed there. Whether it is up to date, node install.mjs status tells on that machine.`,
      )
    : missing(
        `TeamLead is not set up on ${name}. To use it there, run node install.mjs in a clone on that machine. Nothing here needs it.`,
      );
}

/** T3 names what a link allows. */
const writable = ({ access }) => !access || access === "full-access";

/** What the lead collected from T3, or null. */
function collected(input) {
  if (!input?.trim()) return null;
  let found;
  try {
    found = JSON.parse(input);
  } catch (error) {
    fail(`This is not valid JSON: ${error.message}`);
  }
  const list = (value) => Array.isArray(value) && value.every((entry) => entry && typeof entry === "object");
  const catalog = (value) => list(value) && value.every((entry) => entry.providerInstanceId && list(entry.models));
  const servers = (value) => value === undefined || (value && typeof value === "object" && !Array.isArray(value));
  const links = found?.links;
  const good =
    catalog(found?.providers) &&
    servers(found.servers) &&
    (links === undefined ||
      (list(links) &&
        links.every(
          (link) =>
            link.environmentId && servers(link.servers) && (link.providers === undefined || catalog(link.providers)),
        )));
  return good ? found : fail(`The form is different. Use:\n${text.MACHINE_FORM}`);
}

export function setup(input) {
  const found = collected(input);
  const dir = workingFolder();
  const everywhere = sharedSettings(dir);
  const saved = savedSettings(dir);
  // A list for every project could take the place of one that the owner's settings include for this one.
  const open = unchosen({ ...ownSettings(dir), ...everywhere });
  const rows = [...programs(), ...attempt(files)];
  const kept = ROLES.filter((role) => saved[role]).map(
    (role) => `${role}: ${saved[role]}${saved[role] === everywhere[role] ? "" : " (this project only)"}`,
  );
  const keeps = kept.length ? [`\nALREADY CHOSEN, and kept\n${kept.join("\n")}`] : [];
  if (!found) return [text.THIS_MACHINE, ...rows, ...keeps, `\n${text.discover()}`].join("\n");

  const agents = candidates(found.providers);
  const off = found.providers.filter((provider) => !usable(provider));
  rows.push(...attempt(() => recoveryTool(found.servers)));
  rows.push(
    agents.length
      ? ok(`Models of ${agents.length === 1 ? "one maker" : `${agents.length} makers`}`)
      : missing("A provider that can run agents. The owner turns one on and signs in under Settings in T3 Code."),
  );
  if (agents.length === 1)
    rows.push(
      missing(
        "A second maker. Until there is one, the same maker builds and reviews, and the plan says so. The owner can turn on another provider under Settings in T3 Code.",
      ),
    );
  rows.push(
    ...attempt(() =>
      problems(
        Object.fromEntries(ROLES.flatMap((role) => (saved[role] ? [[role, saved[role]]] : []))),
        found.providers,
      ).map(missing),
    ),
  );
  if (off.length) rows.push(`Turned off or without models in T3 Code: ${off.map(providerName).join(", ")}.`);
  rows.push(
    ...(found.links ? found.links.map(machine) : [unknown("Linked machines. Send what t3_environment_links returns.")]),
  );
  const lists = agents.length ? recommend(open, agents) : [];
  const reachable = (found.links ?? []).filter((link) => link.status === "reachable" && writable(link));
  if (found.servers) fs.rmSync(UNCHECKED, { force: true }); // From now on sessions begin with the plan.
  return [
    text.THIS_MACHINE,
    ...rows,
    ...keeps,
    ...(lists.length ? [`\n${text.recommendation(lists)}`] : []),
    `\n${text.afterSetup({ lists, links: reachable, inProject: Boolean(mainCheckout(dir)) })}`,
  ].join("\n");
}

/** Prints the call that copies the agent lists to one linked machine, after the owner agreed to that machine. */
export function sync(name, words, input) {
  if (!name?.trim() || !words?.trim())
    fail('Name the machine and quote what the owner said: sync "MACHINE" "their words" FILE');
  const found = collected(input) ?? fail(`Send the same JSON as for setup:\n${text.MACHINE_FORM}`);
  const links = found.links ?? [];
  const same = (value) => value?.toLowerCase() === name.trim().toLowerCase();
  const matches = links.filter((link) => same(link.environmentId) || same(link.label));
  if (matches.length !== 1)
    fail(
      matches.length
        ? `Several linked machines are called ${name}. Use the environmentId: ${matches.map((link) => link.environmentId).join(", ")}.`
        : `No linked machine is called ${name}. Linked: ${links.map((link) => link.label ?? link.environmentId).join(", ") || "none"}.`,
    );
  const [link] = matches;
  if (link.status !== "reachable") fail(`${name} does not answer, so nothing was copied. Try again when it is on.`);
  if (!writable(link)) fail(`The link to ${name} only allows ${link.access}, so nothing can be saved there.`);
  if (!link.providers)
    fail(
      `It is not known which models ${name} has. Add what ${text.call("orchestrator_capabilities", { environmentId: link.environmentId })} returns as its "providers".`,
    );
  const everywhere = sharedSettings(workingFolder());
  const lists = Object.fromEntries(ROLES.filter((role) => everywhere[role]).map((role) => [role, everywhere[role]]));
  if (!Object.keys(lists).length) fail("No agents are saved for every project here, so there is nothing to copy.");
  const wrong = problems(lists, link.providers);
  if (wrong.length)
    fail(
      `${name} cannot run all of these agents, so nothing was copied:\n${wrong.join("\n")}\nThe owner can choose agents for it in a chat on that machine.`,
    );
  // The command is read by another machine's shell, whichever that is.
  if (Object.values(lists).some((list) => /["'`$%\\!\r\n]/.test(list)))
    fail("The saved lists contain quotes or other characters that a shell changes. Correct them first.");
  const agent = Object.values(lists).flatMap(parseAgents)[0];
  return text.syncCall({
    link,
    lists,
    words: words.trim(),
    agent,
    id: hash(JSON.stringify([link.environmentId, lists, words])),
  });
}
