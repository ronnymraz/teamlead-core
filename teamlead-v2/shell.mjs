// Job commands always use POSIX sh syntax. On Windows use native Node, Git for Windows and Windows PowerShell 5.1.
// Neither the WSL launchers in System32 nor a different sh on PATH should interpret the project's commands.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";

export function shell(env) {
  if (process.platform !== "win32") return "sh";
  const path = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  const dirs = (env[path] ?? "")
    .split(delimiter)
    .map((dir) => dir.replace(/^"|"$/g, ""))
    .filter(isAbsolute);
  const git = dirs.map((dir) => join(dir, "git.exe")).find((file) => fs.existsSync(file));
  // git.exe in cmd can itself be a shim. Ask Git where its own programs live.
  if (git) {
    const result = spawnSync(git, ["--exec-path"], {
      env: { ...env, GIT_EXEC_PATH: undefined },
      encoding: "utf8",
      windowsHide: true,
      timeout: 10000,
    });
    const exec = result.stdout?.trim();
    const roots = [resolve(dirname(git), "..")];
    if (exec && isAbsolute(exec)) roots.unshift(resolve(exec, "../../.."));
    for (const root of roots) {
      const bin = join(root, "usr/bin");
      const sh = join(bin, "sh.exe");
      if (!fs.existsSync(sh)) continue;
      env[path] = [bin, ...(exec && isAbsolute(exec) ? [resolve(exec, "../../bin")] : []), env[path]].join(delimiter);
      return sh;
    }
  }
  throw new Error(
    "Cannot find Git for Windows sh.exe. Install Git for Windows with its Unix tools and put git.exe on PATH.",
  );
}

// Windows has no process groups like kill(-pid). A tree walk misses grandchildren after their parent exits.
// Give the supervisor the only handle to a private Job Object before sh can fork. Closing that handle on exit
// (including forced termination) ends every remaining member. No process is ever looked up by a saved PID.
const supervise = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Tree {
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern IntPtr CreateJobObjectW(IntPtr security, IntPtr name);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] data, int size);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

  public static void Begin() {
    IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION starts with two LARGE_INTEGERs, then LimitFlags.
    byte[] limits = new byte[IntPtr.Size == 8 ? 144 : 112];
    BitConverter.GetBytes(0x2000).CopyTo(limits, 16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, limits, limits.Length)
        || !AssignProcessToJobObject(job, System.Diagnostics.Process.GetCurrentProcess().Handle))
      throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
  }
}
'@
  [Tree]::Begin()
  $info = New-Object System.Diagnostics.ProcessStartInfo
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  # Explicitly pass the job log handles to CreateProcess, even without a console.
  $info.RedirectStandardInput = $true
  $info.FileName = $env:TEAMLEAD_SH
  $info.Arguments = $env:TEAMLEAD_ARGS
  $env:TEAMLEAD_SH = $null
  $env:TEAMLEAD_ARGS = $null
  $child = [System.Diagnostics.Process]::Start($info)
  $child.StandardInput.Close()
  $child.WaitForExit()
  exit $child.ExitCode
} catch {
  [Console]::Error.WriteLine("TeamLead cannot run Git for Windows sh under Windows PowerShell: " + $_.Exception.Message)
  exit 127
}`;

export function invocation(command, env) {
  const sh = shell(env);
  if (process.platform !== "win32") return [sh, ["-c", command]];
  // ProcessStartInfo takes a Windows command line. Quote one argument as Node does for spawn. The project
  // command never appears in PowerShell source, and remains a single POSIX script, including embedded quotes.
  env.TEAMLEAD_SH = sh;
  env.TEAMLEAD_ARGS =
    '-c "' + command.replace(/(\\*)("|$)/g, (_, slashes, quote) => slashes.repeat(2) + (quote ? '\\"' : "")) + '"';
  const system = process.env.SystemRoot || process.env.WINDIR;
  if (!system) throw new Error("Cannot find Windows PowerShell. Set SystemRoot to the Windows directory.");
  const powershell = join(system, "System32/WindowsPowerShell/v1.0/powershell.exe");
  return [
    powershell,
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(supervise, "utf16le").toString("base64")],
  ];
}
