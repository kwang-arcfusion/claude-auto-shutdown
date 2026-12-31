import type { ProcInfo } from './processes';

/**
 * Command-line markers of shells that Claude Code starts for its tools, including
 * background tasks. Verified on Claude Code 2.1.325 and 2.1.358 for Windows:
 *   Bash tool:       bash.exe -c "source ~/.claude/shell-snapshots/snapshot-bash-....sh ..."
 *   Bash tool, from 2.1.358 for most commands: a shell that reads its command from a pipe, so
 *                    the command line shows neither the snapshot file nor the command:
 *                    bash.exe -c "(( BASH_VERSINFO... )) && ... \"$__CLAUDE_MARK_PATH\" ... eval ..."
 *   PowerShell tool: cmd.exe /d /s /c "... powershell.exe ... $env:CLAUDE_CODE_SHELL_LAUNCHER_SCRIPT ..."
 * MCP servers are also children of the session process but carry neither marker.
 * Should an update change these forms again, CLAUDE_PID still names the shell: see startsCommand.
 */
export const TOOL_SIGNATURES: readonly RegExp[] = [/shell-snapshots[\\/]/i, /__CLAUDE_MARK_PATH/, /CLAUDE_CODE_SHELL_LAUNCHER_SCRIPT/i];

/**
 * Never Claude's work, nor is anything under them: console hosts, and Docker Desktop, whose engine
 * runs on after Claude opened it and uses CPU while idle. A container Claude waits for has a `docker`
 * client, which counts like any program.
 */
const IGNORED_NAMES = /^(?:conhost|docker desktop|com\.docker\.[\w.-]+|dockerd|vpnkit[\w-]*)\.exe$/i;

export const isToolProcess = (p: ProcInfo): boolean => TOOL_SIGNATURES.some((re) => re.test(p.cmd));

/**
 * Whether `p`, found under the session, is a command Claude started. Claude Code (checked on 2.1.358)
 * gives CLAUDE_PID to its shells and hooks, but not to MCP servers or its own helper processes.
 */
const startsCommand = (p: ProcInfo, session: ProcInfo): boolean => isToolProcess(p) || p.detached === true || p.owner === session.pid;

export interface ProcessIndex {
  byPid: Map<number, ProcInfo>;
  children: Map<number, ProcInfo[]>;
}

export function indexProcesses(procs: readonly ProcInfo[]): ProcessIndex {
  const byPid = new Map<number, ProcInfo>();
  const children = new Map<number, ProcInfo[]>();
  for (const p of procs) {
    byPid.set(p.pid, p);
    if (p.ppid === p.pid) continue;
    const siblings = children.get(p.ppid);
    if (siblings) siblings.push(p);
    else children.set(p.ppid, [p]);
  }
  return { byPid, children };
}

/** One command Claude started: its shell (or a detached program) and everything under it. */
export interface Command {
  root: ProcInfo;
  procs: ProcInfo[];
}

export interface Descendants {
  /** `tools`, one entry per command. */
  commands: Command[];
  /** Tool shells and everything running under them. */
  tools: ProcInfo[];
  /** Everything else under the session, e.g. MCP servers (or a shell without a known marker). */
  helpers: ProcInfo[];
  /** Newest creation time (ms) among all descendants, console hosts included; null if none. */
  newestCreatedAt: number | null;
}

export function classifyDescendants(index: ProcessIndex, root: ProcInfo): Descendants {
  const commands: Command[] = [];
  const helpers: ProcInfo[] = [];
  let newestCreatedAt: number | null = null;
  const seen = new Set<number>([root.pid]);
  const stack: Array<{ proc: ProcInfo; command: Command | null }> = [{ proc: root, command: null }];
  while (stack.length > 0) {
    const { proc: parent, command: parentCommand } = stack.pop()!;
    for (const child of index.children.get(parent.pid) ?? []) {
      if (seen.has(child.pid)) continue;
      // Windows reuses PIDs: a "child" created before its parent belongs to an older process.
      // (A link from Git Bash's own table is no guess, and there a parent can be the newer one.)
      if (!child.linked && parent.created && child.created && child.created < parent.created) continue;
      seen.add(child.pid);
      if (child.created) {
        const createdMs = filetimeToMs(child.created);
        if (newestCreatedAt === null || createdMs > newestCreatedAt) newestCreatedAt = createdMs;
      }
      if (IGNORED_NAMES.test(child.name)) continue;
      let command = parentCommand;
      if (!command && startsCommand(child, root)) {
        command = { root: child, procs: [] };
        commands.push(command);
      }
      (command ? command.procs : helpers).push(child);
      stack.push({ proc: child, command });
    }
  }
  return { commands, tools: commands.flatMap((c) => c.procs), helpers, newestCreatedAt };
}

/** A test, build check or the like by name: `--test`, `test:e2e`, `smoke-teach.cjs`, `app.spec.ts`, `pytest`. */
const TEST_NAME = /^(?:--)?(?:tests?|specs?|e2e|smoke|bench|benchmark|jest|vitest|mocha|pytest|playwright|cypress)(?:[.:_-]|$)|[._-](?:tests?|specs?|e2e|smoke)(?:[.:_-]|$)/i;

const baseName = (token: string): string => token.split(/[\\/]/).pop()!;
const tokensOf = (p: ProcInfo): string[] => (p.cmd.match(/"[^"]*"|\S+/g) ?? []).map((token) => token.replace(/"/g, ''));
/** Options whose value can be "test" without a test running: `vite --mode test`. */
const NAMES_A_MODE = /^--(?:mode|env|environment|node-env)$/i;

const looksLikeTest = (p: ProcInfo): boolean =>
  tokensOf(p).some((token, i, all) => TEST_NAME.test(baseName(token)) && !NAMES_A_MODE.test(all[i - 1] ?? ''));

/**
 * Watch mode, a test window or a report server: it goes on until someone stops it, like a server.
 * `gh run watch` and `gh pr checks --watch` do end.
 */
function runsUntilStopped(p: ProcInfo): boolean {
  const tokens = tokensOf(p);
  if (/^gh(?:\.exe)?$/i.test(baseName(tokens[0] ?? ''))) return false;
  return tokens.some((token, i) => {
    if (/^--watch(?:-?all|-path)?(?:=(?!false|0)|$)/i.test(token)) return true;
    if (/^[^-\\/][^\\/]*[:-]watch$/i.test(token) || token === 'show-report') return true; // npm run test:watch
    const before = baseName(tokens[i - 1] ?? '');
    if (token === 'watch') return /^(?:run|vitest(?:\.\w+)?|cargo(?:\.exe)?|yarn(?:\.\w+)?|pnpm(?:\.\w+)?|bun(?:\.exe)?)$/i.test(before);
    if (token === 'open') return /^cypress/i.test(before);
    return token === '--ui' && /playwright|vitest/i.test(p.cmd);
  });
}

/** Coreutils `timeout 900 cmd` (Git Bash), not cmd's `timeout /t 60`. */
const isTimeLimit = (p: ProcInfo): boolean => p.name.toLowerCase() === 'timeout.exe' && !/\s\/t\b/i.test(p.cmd);

/**
 * Whether a command finishes by itself, so that it is worth waiting for while it is quiet. A server
 * (`npm run dev`) never does, and neither do watch modes or the daemons that tools detach (build
 * servers and such).
 * Tests often open ports of their own: a time limit or a test's name says they do end.
 */
export function endsByItself(command: Command): boolean {
  const { root, procs } = command;
  // A shell's own line holds Claude Code's wrapper (Git Bash forks repeat it), not a program.
  const isShell = (p: ProcInfo): boolean => isToolProcess(p) || (root.owner !== undefined && !root.detached && p.cmd === root.cmd);
  const programs = procs.filter((p) => !isShell(p));
  if (programs.some(isTimeLimit)) return true;
  if (programs.some(runsUntilStopped)) return false;
  if (programs.some(looksLikeTest)) return true;
  if (root.detached || procs.some((p) => p.listening)) return false;
  // Bash with no program under it has nothing to wait for (it may be a shell kept ready).
  return procs.some((p) => p.name.toLowerCase() !== 'bash.exe');
}

const FILETIME_UNIX_EPOCH_MS = 11_644_473_600_000;
export const filetimeToMs = (filetime: number): number => filetime / 10_000 - FILETIME_UNIX_EPOCH_MS;
export const msToFiletime = (ms: number): number => (ms + FILETIME_UNIX_EPOCH_MS) * 10_000;

const SLEEP_UNIT_SECONDS: Record<string, number> = { '': 1, s: 1, m: 60, h: 3600, d: 86400 };
/** Longer waits are trusted only this far, so `sleep 999999` cannot keep the PC on for days. */
export const MAX_TRUSTED_SLEEP_SECONDS = 6 * 3600;

/**
 * When a deliberate wait will end (ms), for `sleep N[smhd]` (Git Bash coreutils) and
 * `timeout /t N` (cmd), capped at MAX_TRUSTED_SLEEP_SECONDS. Null for anything else,
 * including `sleep infinity`.
 */
export function sleepEndsAt(p: ProcInfo): number | null {
  if (!p.created) return null;
  const name = p.name.toLowerCase();
  let seconds: number | null = null;
  if (name === 'sleep.exe') {
    const match = /sleep(?:\.exe)?"?\s+(\d+(?:\.\d+)?)([smhd]?)(?:\s|$)/i.exec(p.cmd);
    if (match) seconds = Number(match[1]) * SLEEP_UNIT_SECONDS[match[2]!.toLowerCase()]!;
  } else if (name === 'timeout.exe') {
    const match = /\/t\s+(\d+)/i.exec(p.cmd);
    if (match) seconds = Number(match[1]);
  }
  if (seconds === null || !Number.isFinite(seconds)) return null;
  return filetimeToMs(p.created) + Math.min(seconds, MAX_TRUSTED_SLEEP_SECONDS) * 1000;
}

/** 2 seconds in FILETIME ticks. */
const PROC_START_TOLERANCE = 20_000_000;

export type Identity = 'match' | 'stale' | 'unsure';

export interface SessionStamps {
  procStart?: string;
  startedAt?: number;
  updatedAt?: number;
  statusUpdatedAt?: number;
}

/**
 * Whether `proc` is the process that wrote the session file. 'stale' needs evidence: the
 * process is gone, or the PID now belongs to a process created after the file was last
 * written (Windows reuses PIDs). A mismatch with no such explanation (e.g. a changed
 * procStart format after a Claude Code update) is 'unsure', never silently 'stale'.
 */
export function sessionIdentity(file: SessionStamps, proc: ProcInfo | undefined): Identity {
  if (!proc) return 'stale';
  if (!proc.created) return 'match'; // creation time unavailable: trust the PID
  const createdMs = filetimeToMs(proc.created);
  const expected = file.procStart !== undefined ? Number(file.procStart) : Number.NaN;
  const hasProcStart = Number.isFinite(expected) && expected > 0;
  if (hasProcStart && Math.abs(expected - proc.created) <= PROC_START_TOLERANCE) return 'match';
  const lastWrite = Math.max(file.updatedAt ?? 0, file.statusUpdatedAt ?? 0, file.startedAt ?? 0);
  if (lastWrite > 0 && createdMs > lastWrite + 5_000) return 'stale';
  // Without procStart: the process can start well before the session (the desktop app keeps
  // spare processes), but never after it.
  if (!hasProcStart && (!file.startedAt || createdMs <= file.startedAt + 5_000)) return 'match';
  return 'unsure';
}

export function processMatchesSession(file: SessionStamps, proc: ProcInfo | undefined): proc is ProcInfo {
  return sessionIdentity(file, proc) === 'match';
}
