import { Buffer } from "node:buffer";
import fs from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { MAX_DURATION_SECONDS, MAX_WAVES, runCampaign } from "./scenarios.mjs";

const defaultRepoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function usage() {
  return [
    "Usage: node endurance/run.mjs [options]",
    "  --mode accelerated|elapsed   Execution mode (default: accelerated)",
    "  --seed <int>                 Positive integer PRNG seed (default: 17)",
    `  --waves <1..${MAX_WAVES}>            Wave count in accelerated mode (default: 4)`,
    `  --seconds <0..${MAX_DURATION_SECONDS}>          Bounded wall duration in elapsed mode (max 7200 = 2h; >=1 complete wave)`,
    "  --minutes <0..120>           Bounded wall duration in minutes for elapsed mode",
    "  --interval-ms <0..60000>     Wave pacing interval in elapsed mode",
    `  --max-waves <1..${MAX_WAVES}>        Wave ceiling in elapsed mode (default: 600)`,
    "  --out <path>                 Fresh JSON output file in an existing directory outside this checkout",
  ].join("\n");
}

function isWithin(candidate, boundary) {
  const rel = relative(boundary, candidate);
  return rel === "" || (!rel.startsWith(".." + sep) && rel !== ".." && !isAbsolute(rel));
}

function lstatSafe(path) {
  try {
    return fs.lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
    throw error;
  }
}

export function prepareOutput(rawOut, options = {}) {
  const checkoutRoot = options.repoRoot ?? defaultRepoRoot;
  const cwd = options.cwd ?? process.cwd();
  if (typeof rawOut !== "string" || !rawOut.trim()) {
    throw Error("Missing value for --out");
  }
  if (/[\\/]$/.test(rawOut)) {
    throw Error("--out must name a fresh file, not a directory");
  }
  const resolvedOut = resolve(cwd, rawOut);
  const leaf = basename(resolvedOut);
  if (!leaf || leaf === "." || leaf === "..") {
    throw Error("--out must name a fresh file, not a directory");
  }
  const parentDir = dirname(resolvedOut);
  // Case folding and macOS firmlinks can give one directory several
  // realpath spellings. Compare filesystem identities without rounding inodes.
  const stat = (path) => fs.statSync(path, { bigint: true });
  const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
  const checkout = stat(checkoutRoot);
  function verifyParent(writing) {
    const repo = fs.realpathSync(checkoutRoot);
    const current = stat(repo);
    let probe = parentDir;
    while (!lstatSafe(probe)) probe = dirname(probe);
    const canonical = fs.realpathSync(probe);
    for (let dir = canonical; ; dir = dirname(dir)) {
      const entry = stat(dir);
      if (same(entry, checkout) || same(entry, current) || isWithin(dir, repo)) {
        throw Error(writing
          ? "Refusing --out write: path now resolves inside the Core checkout"
          : "Write --out outside the Core checkout");
      }
      if (dir === dirname(dir)) break;
    }
    if (probe !== parentDir) {
      throw Error(writing
        ? `Refusing --out write: parent directory disappeared (${parentDir})`
        : `--out parent directory must already exist: ${parentDir}`);
    }
    const identity = stat(canonical);
    if (!identity.isDirectory()) throw Error(`--out parent must be an existing directory: ${parentDir}`);
    if (writing && (canonical !== parent.path || !same(identity, parent.identity))) {
      throw Error(`Refusing --out write: parent path changed during run (${parentDir})`);
    }
    return { path: canonical, identity };
  }

  if (isWithin(resolvedOut, resolve(checkoutRoot))) throw Error("Write --out outside the Core checkout");
  const parent = verifyParent(false);
  const canonicalTarget = join(parent.path, leaf);
  function requireFresh(writing) {
    const found = lstatSafe(resolvedOut) ?? lstatSafe(canonicalTarget);
    if (!found) return;
    if (found.isSymbolicLink()) {
      throw Error(writing
        ? `Refusing --out write: symbolic link at ${resolvedOut}`
        : `Refusing symbolic-link --out path: ${resolvedOut}`);
    }
    throw Error(writing
      ? `Refusing --out write: destination already exists at ${resolvedOut}`
      : `Refusing to overwrite existing --out path: ${resolvedOut}`);
  }
  requireFresh(false);

  function write(content) {
    verifyParent(true);
    requireFresh(true);
    const target = canonicalTarget;
    const flags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      (fs.constants.O_NOFOLLOW ?? 0);
    let fd;
    try {
      fd = fs.openSync(target, flags, 0o600);
    } catch (error) {
      if (error?.code === "EEXIST") {
        throw Error(`Refusing --out write: destination already exists at ${resolvedOut}`);
      }
      if (error?.code === "ELOOP" || error?.code === "EMLINK") {
        throw Error(`Refusing --out write: symbolic link rejected at ${resolvedOut}`);
      }
      throw error;
    }

    function verifyOpenFile() {
      verifyParent(true);
      const opened = fs.fstatSync(fd, { bigint: true });
      const linked = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
      if (!opened.isFile() || opened.nlink !== 1n || !linked?.isFile() || !same(linked, opened)) {
        throw Error(`Refusing --out write: path changed during file creation (${resolvedOut})`);
      }
    }
    try {
      verifyOpenFile();
      fs.fchmodSync(fd, 0o600);
      const buf = Buffer.from(content, "utf8");
      let offset = 0;
      while (offset < buf.length) {
        offset += fs.writeSync(fd, buf, offset, buf.length - offset);
      }
      fs.fsyncSync(fd);
      verifyOpenFile();
    } finally {
      // Node has no conditional unlink by descriptor. Even a matching lstat
      // could race a replacement, so leave partial output for inspection.
      fs.closeSync(fd);
    }
  }

  return { resolvedOut, canonicalTarget, write };
}

export function parseArgs(argv, options = {}) {
  const opts = { mode: "accelerated", seed: 17 };
  let rawOut;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { help: true };
    const next = () => {
      if (i + 1 >= argv.length) throw Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === "--mode") opts.mode = next();
    else if (arg === "--seed") opts.seed = Number(next());
    else if (arg === "--waves") opts.waves = Number(next());
    else if (arg === "--seconds") opts.durationSeconds = Number(next());
    else if (arg === "--minutes") opts.durationSeconds = Number(next()) * 60;
    else if (arg === "--interval-ms") opts.intervalMs = Number(next());
    else if (arg === "--max-waves") opts.maxWaves = Number(next());
    else if (arg === "--out") rawOut = next();
    else throw Error(`Unknown argument: ${arg}\n${usage()}`);
  }
  if (!["accelerated", "elapsed"].includes(opts.mode))
    throw Error(`Invalid --mode ${opts.mode}. Expected accelerated or elapsed.`);
  if (!Number.isSafeInteger(opts.seed) || opts.seed <= 0)
    throw Error("Expected positive integer --seed");
  if (opts.mode === "elapsed") {
    if (opts.waves !== undefined)
      throw Error("Use --waves with --mode accelerated (or --max-waves with --mode elapsed)");
    opts.durationSeconds ??= 4;
    if (
      !Number.isFinite(opts.durationSeconds) ||
      opts.durationSeconds <= 0 ||
      opts.durationSeconds > MAX_DURATION_SECONDS
    )
      throw Error(`--seconds must be in (0, ${MAX_DURATION_SECONDS}] (up to 2 hours)`);
    if (
      opts.intervalMs !== undefined &&
      (!Number.isSafeInteger(opts.intervalMs) || opts.intervalMs < 0 || opts.intervalMs > 60_000)
    )
      throw Error("--interval-ms must be an integer in [0, 60000]");
    if (
      opts.maxWaves !== undefined &&
      (!Number.isSafeInteger(opts.maxWaves) || opts.maxWaves < 1 || opts.maxWaves > MAX_WAVES)
    )
      throw Error(`--max-waves must be an integer in [1, ${MAX_WAVES}]`);
  } else {
    if (opts.durationSeconds !== undefined)
      throw Error("Use --mode elapsed with --seconds or --minutes");
    if (opts.intervalMs !== undefined)
      throw Error("Use --mode elapsed with --interval-ms");
    if (opts.maxWaves !== undefined)
      throw Error("Use --mode elapsed with --max-waves");
    opts.waves ??= 4;
    if (!Number.isSafeInteger(opts.waves) || opts.waves < 1 || opts.waves > MAX_WAVES)
      throw Error(`--waves must be an integer in [1, ${MAX_WAVES}]`);
  }
  if (rawOut !== undefined) {
    const outWriter = prepareOutput(rawOut, options);
    opts.out = outWriter.resolvedOut;
    Object.defineProperty(opts, "outWriter", { value: outWriter, enumerable: false });
  }
  return opts;
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  const invoked = resolve(process.argv[1]);
  if (invoked === selfPath) return true;
  try {
    return fs.realpathSync(invoked) === fs.realpathSync(selfPath);
  } catch {
    return false;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(usage());
    return;
  }
  const verboseProgress = opts.mode === "elapsed" && opts.durationSeconds >= 15;
  const controller = new AbortController();
  function stop(signal) {
    if (controller.signal.aborted) return;
    process.exitCode = signal === "SIGINT" ? 130 : 143;
    controller.abort(Error(`Endurance run interrupted by ${signal}`));
  }
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    const report = await runCampaign({
      ...opts,
      signal: controller.signal,
      onWave(wave) {
        if (verboseProgress) process.stderr.write(JSON.stringify({ progress: wave }) + "\n");
      },
    }).finally(async () => {
      // A group signal can terminate a synchronous child before Node delivers
      // the runner's pending signal. Keep both handlers through a poll phase
      // even if the first immediate runs in the current turn.
      await yieldTurn();
      await yieldTurn();
      controller.signal.throwIfAborted();
    });
    const encoded = JSON.stringify(report, null, 2) + "\n";
    process.stdout.write(encoded);
    opts.outWriter?.write(encoded);
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

if (isDirectExecution()) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode ??= 1;
  });
}
