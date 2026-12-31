import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export interface ProcInfo {
  pid: number;
  ppid: number;
  name: string;
  /** Creation time as a Windows FILETIME (100 ns ticks since 1601). 0 when unknown. */
  created: number;
  /** Kernel + user CPU time in 100 ns ticks. */
  cpuTicks: number;
  /** Bytes read, written and transferred otherwise (includes network I/O). */
  ioBytes: number;
  cmd: string;
  /** `ppid` comes from Git Bash's process table: the Windows parent had already exited. */
  linked?: boolean;
  /** It listens on a TCP port, as a server does. */
  listening?: boolean;
  /** Started by one of the session's commands but no longer under it (`nohup … &`, `Start-Process`). */
  detached?: boolean;
  /** The session it was started for: CLAUDE_PID in its environment. Only set for a session asked about. */
  owner?: number;
}

export interface ProcessSnapshot {
  /** When the snapshot was taken (ms since the Unix epoch). */
  at: number;
  procs: ProcInfo[];
}

export interface SnapshotSource {
  /** Snapshot of the `roots` processes and all of their descendants. */
  take(roots: readonly number[]): Promise<ProcessSnapshot>;
}

/**
 * Reports the given root processes and their descendants: parent, creation time, CPU time,
 * I/O and command line. Everything else is filtered out inside this short-lived PowerShell,
 * so other programs' command lines (which can contain secrets) never reach the app.
 * One CIM query is used: a second, filtered query for command lines costs ~0.5 s more.
 * Windows PowerShell 5.1 is always present; wmic is not.
 *
 * Programs started by Git Bash (MSYS2) lose their Windows parent: bash forks a copy of itself, and
 * that copy exits once it has become the program. So `timeout 900 node test.js` is not under its
 * shell in Windows' own tree. Git's ps.exe still knows the real parent: each process whose Windows
 * parent is gone is linked to that one. If the table cannot be read the snapshot fails (the result
 * is then "unknown"), since a busy shell would otherwise look quiet.
 *
 * Work that a command detached (`nohup … &`, `Start-Process`) is under no session at all. Claude Code
 * gives every command it starts the variable CLAUDE_PID, and children inherit it, so that names the
 * session such a process belongs to. It also tells Claude's commands from its MCP servers inside a
 * session, whatever their command lines look like. Only this one variable is looked up, inside the script. Apps
 * with a window (GUI programs, such as a browser Claude opened) are left out: they are not work,
 * and neither is this app itself (Self) if Claude happened to start it.
 */
const SNAPSHOT_SCRIPT = String.raw`
param([string]$Roots = '', [int]$Self = 0)
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
$props = 'ProcessId','ParentProcessId','Name','CreationDate','KernelModeTime','UserModeTime','ReadTransferCount','WriteTransferCount','OtherTransferCount','CommandLine','ExecutablePath'
$all = @(Get-CimInstance -ClassName Win32_Process -Property $props)
$children = @{}
$byId = @{}
foreach ($p in $all) {
  $byId[[int]$p.ProcessId] = $p
  $parent = [int]$p.ParentProcessId
  if (-not $children.ContainsKey($parent)) { $children[$parent] = New-Object System.Collections.Generic.List[object] }
  $children[$parent].Add($p)
}
$source = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class SessionOwner {
  [StructLayout(LayoutKind.Sequential)] struct Info { public IntPtr Status, Peb, Affinity, Priority, Id, Parent; }
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int kind, ref Info info, int size, out int used);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(int access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr process, IntPtr at, byte[] buffer, IntPtr size, out IntPtr read);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  static byte[] Read(IntPtr process, long at, long size) {
    var buffer = new byte[size];
    IntPtr read;
    return ReadProcessMemory(process, new IntPtr(at), buffer, new IntPtr(size), out read) ? buffer : null;
  }
  static long Pointer(IntPtr process, long at) {
    var bytes = Read(process, at, 8);
    return bytes == null ? 0 : BitConverter.ToInt64(bytes, 0);
  }
  // CLAUDE_PID in the environment of a process (64-bit Windows); 0 when it has none or is off limits.
  public static int Of(int pid) {
    var process = OpenProcess(0x410, false, pid);
    if (process == IntPtr.Zero) return 0;
    try {
      var info = new Info();
      int used;
      if (NtQueryInformationProcess(process, 0, ref info, Marshal.SizeOf(typeof(Info)), out used) != 0) return 0;
      var parameters = Pointer(process, info.Peb.ToInt64() + 0x20);
      if (parameters == 0) return 0;
      var at = Pointer(process, parameters + 0x80);
      var size = Pointer(process, parameters + 0x3F0);
      if (at == 0 || size <= 0 || size > 4 << 20) return 0;
      var block = Read(process, at, size);
      if (block == null) return 0;
      const string name = "\0CLAUDE_PID=";
      var text = "\0" + Encoding.Unicode.GetString(block);
      var start = text.IndexOf(name, StringComparison.Ordinal);
      if (start < 0) return 0;
      start += name.Length;
      int owner;
      return int.TryParse(text.Substring(start, text.IndexOf('\0', start) - start), out owner) ? owner : 0;
    } catch (Exception) { return 0; } finally { CloseHandle(process); }
  }
}
'@
function Test-WindowedProgram($process) {
  # Subsystem 2 in the exe header: a GUI program (3 = console).
  try {
    $stream = [IO.File]::Open($process.ExecutablePath, 'Open', 'Read', 'ReadWrite, Delete')
    try {
      $reader = New-Object IO.BinaryReader $stream
      $stream.Position = 0x3C
      $stream.Position = $reader.ReadInt32() + 0x5C
      return $reader.ReadUInt16() -eq 2
    } finally { $stream.Dispose() }
  } catch { return $false }
}
# The parent as known so far: Git Bash's link, or a living Windows parent (0 when it is gone).
function Get-ParentId([int]$id) {
  if ($links.ContainsKey($id)) { return $links[$id] }
  $child = $byId[$id]
  if (-not $child) { return 0 }
  $parent = $byId[[int]$child.ParentProcessId]
  if (-not $parent -or ($parent.CreationDate -and $child.CreationDate -and $parent.CreationDate -gt $child.CreationDate)) { return 0 }
  return [int]$parent.ProcessId
}
function Add-Link([int]$id, [int]$parent) {
  $links[$id] = $parent
  if (-not $children.ContainsKey($parent)) { $children[$parent] = New-Object System.Collections.Generic.List[object] }
  $children[$parent].Add($byId[$id])
}
$links = @{}
$tables = @{}
$detached = @{}
$scanned = $false
$rootIds = @{}
foreach ($text in ($Roots -split ',')) {
  $id = 0
  if ([int]::TryParse($text, [ref]$id) -and $id -gt 0) { $rootIds[$id] = $true }
}
do {
  $keep = New-Object 'System.Collections.Generic.HashSet[int]'
  $queue = New-Object 'System.Collections.Generic.Queue[int]'
  foreach ($id in $rootIds.Keys) { if ($keep.Add($id)) { $queue.Enqueue($id) } }
  while ($queue.Count -gt 0) {
    $id = $queue.Dequeue()
    if ($children.ContainsKey($id)) {
      foreach ($c in $children[$id]) {
        $cid = [int]$c.ProcessId
        if ($keep.Add($cid)) { $queue.Enqueue($cid) }
      }
    }
  }
  # Each Git Bash (MSYS2) installation in the tree has its own process table: read it once.
  $added = $false
  foreach ($id in @($keep)) {
    if (-not $byId.ContainsKey($id) -or -not $byId[$id].ExecutablePath) { continue }
    $dir = [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($byId[$id].ExecutablePath))
    if ($tables.ContainsKey($dir)) { continue }
    $tables[$dir] = $true
    if (-not [IO.File]::Exists([IO.Path]::Combine($dir, 'msys-2.0.dll'))) { continue }
    $winpid = @{}
    $parentOf = @{}
    foreach ($line in @(& ([IO.Path]::Combine($dir, 'ps.exe')) -e -l)) {
      # PID PPID PGID WINPID ..., after a status letter for a stopped process
      if ($line -match '^\s*[A-Z]?\s*(\d+)\s+(\d+)\s+\d+\s+(\d+)\s') {
        $winpid[$Matches[1]] = [int]$Matches[3]
        $parentOf[$Matches[1]] = $Matches[2]
      }
    }
    if ($winpid.Count -eq 0) { throw "Could not read the Git Bash process table in $dir" }
    foreach ($msys in $parentOf.Keys) {
      if (-not $winpid.ContainsKey($parentOf[$msys])) { continue }
      $cid = $winpid[$msys]
      $parent = $winpid[$parentOf[$msys]]
      if ($cid -eq $parent -or -not $byId.ContainsKey($cid) -or -not $byId.ContainsKey($parent)) { continue }
      # A living Windows parent is right; a link made for a detached process gives way to this one.
      if (-not $detached.ContainsKey($cid) -and (Get-ParentId $cid) -ne 0) { continue }
      $detached.Remove($cid)
      Add-Link $cid $parent
      $added = $true
    }
  }
  if (-not $added -and -not $scanned) {
    $scanned = $true
    Add-Type -TypeDefinition $source
    $owned = @{}
    foreach ($p in $all) {
      $id = [int]$p.ProcessId
      if ($id -le 4 -or $keep.Contains($id)) { continue }
      $owner = [SessionOwner]::Of($id)
      if (-not $rootIds.ContainsKey($owner) -or -not $byId.ContainsKey($owner)) { continue }
      # The session's PID may have belonged to an older process.
      if ($p.CreationDate -and $byId[$owner].CreationDate -and $p.CreationDate -lt $byId[$owner].CreationDate) { continue }
      $owned[$id] = $owner
    }
    $selfLine = @{}
    $id = $Self
    while ($id -gt 0 -and -not $selfLine.ContainsKey($id)) { $selfLine[$id] = $true; $id = Get-ParentId $id }
    foreach ($id in $owned.Keys) {
      # Only the top one of each detached tree is linked to the session; the rest hang under it.
      if ($owned.ContainsKey((Get-ParentId $id)) -or $selfLine.ContainsKey($id)) { continue }
      if ($byId[$id].Name -eq 'conhost.exe' -or (Test-WindowedProgram $byId[$id])) { continue }
      Add-Link $id $owned[$id]
      $detached[$id] = $true
      $added = $true
    }
  }
} while ($added)
# Listening TCP sockets have a remote address with port 0, whatever the language of netstat is.
$listening = @{}
foreach ($protocol in 'TCP', 'TCPv6') {
  foreach ($line in @(& ([IO.Path]::Combine($env:SystemRoot, 'System32', 'netstat.exe')) -a -n -o -p $protocol)) {
    if ($line -match '^\s*TCP\s+\S+\s+\S+:0\s.*?(\d+)\s*$') { $listening[[int]$Matches[1]] = $true }
  }
}
$rows = foreach ($p in $all) {
  $id = [int]$p.ProcessId
  if (-not $keep.Contains($id)) { continue }
  $created = '0'
  if ($p.CreationDate) { $created = $p.CreationDate.ToFileTimeUtc().ToString() }
  $linked = $links.ContainsKey($id)
  $owner = 0
  if (-not $rootIds.ContainsKey($id)) { $owner = [SessionOwner]::Of($id) }
  if (-not $rootIds.ContainsKey($owner)) { $owner = 0 }
  $parent = [int]$p.ParentProcessId
  if ($linked) { $parent = $links[$id] }
  [pscustomobject]@{
    p = $id
    pp = $parent
    l = $linked
    s = $listening.ContainsKey($id)
    d = $detached.ContainsKey($id)
    o = $owner
    n = [string]$p.Name
    c = $created
    t = ([uint64]$p.KernelModeTime + [uint64]$p.UserModeTime).ToString()
    io = ([uint64]$p.ReadTransferCount + [uint64]$p.WriteTransferCount + [uint64]$p.OtherTransferCount).ToString()
    cmd = [string]$p.CommandLine
  }
}
ConvertTo-Json -InputObject @($rows) -Compress -Depth 2
`;

export function parseSnapshotJson(json: string): ProcInfo[] {
  const data: unknown = JSON.parse(json.replace(/^\uFEFF/, ''));
  const rows = Array.isArray(data) ? data : data !== null && typeof data === 'object' ? [data] : [];
  const procs: ProcInfo[] = [];
  for (const row of rows as Array<Record<string, unknown>>) {
    const pid = Number(row.p);
    if (!Number.isInteger(pid) || pid <= 0) continue; // pid 0 is the System Idle Process
    procs.push({
      pid,
      ppid: Number(row.pp) || 0,
      name: typeof row.n === 'string' ? row.n : '',
      created: Number(row.c) || 0,
      cpuTicks: Number(row.t) || 0,
      ioBytes: Number(row.io) || 0,
      cmd: typeof row.cmd === 'string' ? row.cmd : '',
      ...(row.l === true ? { linked: true } : {}),
      ...(row.s === true ? { listening: true } : {}),
      ...(row.d === true ? { detached: true } : {}),
      ...(Number(row.o) > 0 ? { owner: Number(row.o) } : {}),
    });
  }
  return procs;
}

export class PowerShellSnapshotter implements SnapshotSource {
  private scriptPath: Promise<string> | null = null;

  constructor(
    private readonly scriptDir: string,
    private readonly timeoutMs = 30_000,
  ) {}

  private ensureScript(): Promise<string> {
    if (!this.scriptPath) {
      this.scriptPath = (async () => {
        await mkdir(this.scriptDir, { recursive: true });
        const file = path.join(this.scriptDir, 'process-snapshot.ps1');
        await writeFile(file, SNAPSHOT_SCRIPT, 'utf8');
        return file;
      })();
      this.scriptPath.catch(() => {
        this.scriptPath = null; // retry on the next call
      });
    }
    return this.scriptPath;
  }

  async take(roots: readonly number[]): Promise<ProcessSnapshot> {
    const script = await this.ensureScript();
    const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const rootList = roots.filter((pid) => Number.isInteger(pid) && pid > 0).join(',');
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(
        powershell,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Roots', rootList, '-Self', String(process.pid)],
        { windowsHide: true, timeout: this.timeoutMs, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' },
        (error, out, errOut) => {
          if (error) {
            const detail = String(errOut ?? '').trim().slice(0, 300);
            reject(new Error(`${error.message}${detail ? ` (${detail})` : ''}`));
          } else {
            resolve(out);
          }
        },
      );
    });
    return { at: Date.now(), procs: parseSnapshotJson(stdout) };
  }
}

export const procKey = (p: ProcInfo): string => `${p.pid}:${p.created}`;

export interface ProcActivity {
  /** CPU use as % of one core. */
  cpuPercent: number;
  ioBytesPerSec: number;
}

/** Turns successive snapshots into CPU and I/O rates per process. */
export class ActivitySampler {
  private previous: { at: number; samples: Map<string, { cpu: number; io: number }> } | null = null;

  /**
   * Records `snapshot` and returns rates per process since the previous snapshot,
   * or null when there is no previous snapshot younger than `maxAgeMs`.
   */
  update(snapshot: ProcessSnapshot, maxAgeMs: number): Map<string, ProcActivity> | null {
    const samples = new Map<string, { cpu: number; io: number }>();
    for (const p of snapshot.procs) samples.set(procKey(p), { cpu: p.cpuTicks, io: p.ioBytes });
    const previous = this.previous;
    this.previous = { at: snapshot.at, samples };
    if (!previous || snapshot.at <= previous.at || snapshot.at - previous.at > maxAgeMs) return null;

    const seconds = (snapshot.at - previous.at) / 1000;
    const rates = new Map<string, ProcActivity>();
    for (const [key, now] of samples) {
      // A process missing from the previous snapshot started inside this window,
      // so all of its CPU time and I/O belong to the window.
      const before = previous.samples.get(key);
      const cpu = before ? Math.max(0, now.cpu - before.cpu) : now.cpu;
      const io = before ? Math.max(0, now.io - before.io) : now.io;
      rates.set(key, { cpuPercent: (cpu / (seconds * 10_000_000)) * 100, ioBytesPerSec: io / seconds });
    }
    return rates;
  }
}
