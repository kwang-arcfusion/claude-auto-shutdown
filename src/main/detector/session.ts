import { msg, type Message, type MessageParams } from '../../shared/i18n';
import type { SessionVerdict, Settings, TranscriptState } from '../../shared/types';
import type { ProcInfo } from './processes';
import type { BackgroundTask, PendingTool, TimedWait } from './transcript';

/**
 * `<claudeDir>/sessions/<pid>.json`, written by every running Claude Code process
 * (desktop app sessions and CLI alike). Internal format, observed on Claude Code 2.1.325:
 * {"pid":28348,"sessionId":"…","cwd":"…","procStart":"134391962772404597","status":"busy",
 *  "statusUpdatedAt":1794723027028,"updatedAt":…,"entrypoint":"claude-desktop",…}
 * status is "busy", "idle", "shell" (turn over, a background shell still running; terminal
 * only) or "waiting" (a permission prompt, question, dialog or MCP input request is open), with
 * waitingFor saying which: "permission prompt", "input needed", "dialog open", ...
 * The file is written only when these change (no heartbeat): a session can stay "busy" for
 * hours while background agents or workflows run.
 */
export interface SessionFile {
  pid: number;
  sessionId: string;
  cwd?: string;
  name?: string;
  status?: string;
  waitingFor?: string;
  procStart?: string;
  startedAt?: number;
  updatedAt?: number;
  statusUpdatedAt?: number;
  entrypoint?: string;
  kind?: string;
  /** Claude Code version that wrote the file, e.g. "2.1.325". */
  version?: string;
  /**
   * The cloud session ("session_01…") of a session under Remote Control: `claude rc` (entrypoint
   * "sdk-cli") or the desktop app's Remote Control switch.
   */
  bridgeSessionId?: string;
}

export function parseSessionFile(text: string): SessionFile | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^﻿/, ''));
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const pid = Number(r.pid);
  const sessionId = typeof r.sessionId === 'string' ? r.sessionId : '';
  if (!Number.isInteger(pid) || pid <= 0 || !sessionId) return null;
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
  const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  return {
    pid,
    sessionId,
    cwd: str(r.cwd),
    name: str(r.name),
    status: str(r.status),
    waitingFor: str(r.waitingFor),
    procStart: str(r.procStart) ?? (typeof r.procStart === 'number' ? String(r.procStart) : undefined),
    startedAt: num(r.startedAt),
    updatedAt: num(r.updatedAt),
    statusUpdatedAt: num(r.statusUpdatedAt),
    entrypoint: str(r.entrypoint),
    kind: str(r.kind),
    version: str(r.version),
    bridgeSessionId: str(r.bridgeSessionId),
  };
}

export interface SessionActivity {
  transcriptState: TranscriptState;
  /** Latest of the transcript's modification time and the session file's timestamps. */
  lastActivityAt: number | null;
  /** Latest write in the session's side folder (subagent transcripts and the like). */
  sideActivityAt: number | null;
  /** Tool calls of the current turn that have no result yet. */
  pendingTools: PendingTool[];
  /** When a ScheduleWakeup call will wake the session (ms). */
  scheduledWakeAt: number | null;
  /** Latest write of a subagent transcript that is still mid-turn (ms). */
  runningSubagentAt: number | null;
  /** The next run of a CronCreate job (fixed-interval /loop, reminder) that keeps the PC on (ms). */
  cronNextAt?: number | null;
  /** ...until this time: the run may start late (jitter), so a grace period is added (ms). */
  cronUntil?: number | null;
  /** Commands that wait on purpose (Start-Sleep 600, a polling loop, gh run watch...). */
  waits?: TimedWait[];
  /** The last turn ended with an API error (usage limit...): its text. */
  stoppedByError?: string | null;
  /** That error is a usage limit: when it resets (ms). Claude Code then goes on by itself. */
  limitResetsAt?: number | null;
  /** The same for subagents that stopped at a limit: the resets still ahead, or just past (ms). */
  agentLimitResets?: number[];
  /** Background work the transcript says was started, with no end recorded. */
  tasks?: BackgroundTask[];
  /**
   * Remote Control subscriptions that wake the session from outside (PR activity, a webhook):
   * the PRs ("owner/repo#12") and when the newest subscription began.
   */
  watching?: { prs: string[]; since: number } | null;
  /** A subagent is waiting for the result of a tool call. */
  subagentToolPending?: boolean;
}

export interface CommandFacts {
  procs: ProcInfo[];
  /** When it last showed any activity (CPU, I/O, output, process changes, timed sleep). */
  activeAt: number;
  /** It finishes by itself (a test, a build), unlike a server or a daemon left running. */
  ends: boolean;
}

export interface ProcessFacts {
  tools: ProcInfo[];
  /** Everything else under the session. */
  helpers?: ProcInfo[];
  /** Total CPU % of helper processes; null when it could not be measured. */
  helperCpuPercent: number | null;
  /** The same tool processes, one entry per command Claude started. */
  commands: CommandFacts[];
  /** Newest creation time (ms) among all of the session's descendants. */
  newestChildAt?: number | null;
  /** Helper processes used CPU or I/O since the previous check (true when unknown). */
  helpersActiveNow?: boolean;
  /** Status "shell" with no recognised tool: when any descendant last showed activity. */
  shellActiveAt?: number | null;
  /**
   * Background commands that Claude counts as running but no process here accounts for: since when
   * nothing was heard of them (ms). Null when every one was found.
   */
  missingCommandsSince?: number | null;
}

export interface EvaluateInput extends SessionActivity {
  file: SessionFile;
  /** null when no process snapshot was taken for this check. */
  processes: ProcessFacts | null;
  now: number;
  settings: Settings;
}

export interface Evaluation {
  verdict: SessionVerdict;
  blocksShutdown: boolean;
  reason: Message;
  /** The verdict can only be settled with a process snapshot. */
  needsProcessCheck: boolean;
}

const MIN = 60_000;
/** An idle session whose side folder was written this recently still counts as working. */
export const SIDE_ACTIVITY_WINDOW_MS = 2 * MIN;
/** How long an allowed tool may take to start before its pending call means a permission prompt. */
export const PERMISSION_GRACE_MS = MIN;
/** A scheduled wake-up keeps the session busy until this long after it is due. */
export const WAKE_GRACE_MS = 5 * MIN;
/** Process creation times and transcript timestamps come from different clocks. */
const CHILD_TIME_SLACK_MS = 2_000;
/** Helper CPU can stretch the silence rule of a busy turn, but only this far. */
export const HELPER_EXTENSION_MAX_MS = 3 * 60 * MIN;
/** From this long without activity, a command's reason says how long it has been quiet. */
const QUIET_NOTE_MS = 5 * MIN;
/** Helper CPU after the turn keeps the PC on this long when toolStallMinutes is 0 (off). */
const HELPER_AFTER_TURN_DEFAULT_MS = 20 * MIN;
/**
 * A session subscribed to PR activity (CI results, reviews) waits this long after its last
 * activity for the next event, or "Max silence" if that is longer. CI runs finish well inside it;
 * after it, nothing more is expected tonight.
 */
export const EVENT_WAIT_MS = 60 * MIN;
/**
 * After a usage limit resets, Claude Code sends the session on by itself ("Continue automatically
 * at usage limit", on by default; 1.5 and 1.8 minutes after the reset when seen on this PC). A reset
 * further ahead than this (a weekly limit) is not waited for.
 */
export const LIMIT_MAX_AHEAD_MS = 6 * 60 * MIN;
export const LIMIT_GRACE_MS = 5 * MIN;
/** A Monitor's own end can be written a little after its time limit. */
const TASK_END_GRACE_MS = MIN;

/**
 * The statuses Claude Code writes (verified in the 2.1.325 binary: ["busy","shell","idle","waiting"]).
 * "waiting" = a permission prompt, a question, a dialog or an MCP input request is open.
 * Anything else means its format changed.
 */
export const KNOWN_STATUSES: ReadonlySet<string> = new Set(['busy', 'idle', 'shell', 'waiting']);
/**
 * From this version on, Claude Code reports its own state: prompts as status "waiting", and
 * delegated work (background agents, workflows, teammates) by staying "busy". So prompts are not
 * guessed, and a subagent transcript left mid-turn after the session went idle is a leftover
 * (cut off by a usage limit, say), not work, unless the session says an agent is still out.
 */
const REPORTS_OWN_STATE_FROM = '2.1.325';

/** Tools that always wait for the user (value: what they wait for, a "what.<value>" text). */
const QUESTION_TOOLS: Record<string, string> = { AskUserQuestion: 'question', ExitPlanMode: 'plan' };
/** Tools that start a shell once allowed: no shell after the grace period = permission prompt. */
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
/** Tools that finish within seconds once allowed: still pending after the grace period = permission prompt. */
const INSTANT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Read', 'Grep', 'Glob']);
/** Claude Code's waitingFor values → "what.<value>" texts ("permission prompt" is handled apart). */
const WAITING_FOR: Record<string, string> = {
  'input needed': 'input',
  'dialog open': 'dialog',
  'sandbox request': 'sandbox',
  'goal proposal': 'goal',
  'worker request': 'worker',
};

/** -1, 0 or 1 for dotted version numbers ("2.1.325"); null when either cannot be read. */
export function compareVersions(a: string | undefined, b: string): number | null {
  if (!a) return null;
  const pa = a.split('.').map((n) => Number.parseInt(n, 10));
  const pb = b.split('.').map((n) => Number.parseInt(n, 10));
  if (pa.some((n) => !Number.isFinite(n))) return null;
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

const reportsOwnState = (file: SessionFile): boolean => (compareVersions(file.version, REPORTS_OWN_STATE_FROM) ?? -1) >= 0;

export function maxOf(...values: Array<number | null | undefined>): number | null {
  let max: number | null = null;
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v) && (max === null || v > max)) max = v;
  }
  return max;
}

const toolNames = (tools: readonly ProcInfo[]): string => [...new Set(tools.map((p) => p.name))].join(', ');

const result = (verdict: SessionVerdict, blocksShutdown: boolean, reason: Message, needsProcessCheck = false): Evaluation => ({
  verdict,
  blocksShutdown,
  reason,
  needsProcessCheck,
});

/** `what` holds the params of a "what.<value>" text: {what: 'permission', tool: 'Bash'}. */
type Waiting = { since: number; what: MessageParams } | 'check' | null;

function waitingForWhat(value: string | undefined, pending: readonly PendingTool[]): MessageParams {
  if (value === undefined) return { what: 'input' };
  if (value === 'permission prompt') {
    const tool = pending.at(-1)?.name;
    return tool ? { what: 'permission', tool } : { what: 'permissionAny' };
  }
  return WAITING_FOR[value] ? { what: WAITING_FOR[value] } : { what: 'other', value };
}

/** Is the session waiting for the user? 'check' = only a process snapshot can tell. */
function detectWaiting(input: EvaluateInput, busy: boolean, latest: number | null, toolsRunning: boolean | null): Waiting {
  const { file, now, processes } = input;
  // Claude Code says so itself (status "waiting"); statusUpdatedAt is written when it starts.
  if (file.status === 'waiting' || file.waitingFor !== undefined) {
    return { since: file.statusUpdatedAt ?? latest ?? now, what: waitingForWhat(file.waitingFor, input.pendingTools) };
  }
  if (!busy) return null;
  // A version that reports prompts itself is not waiting while it says "busy": a slow tool is
  // just slow. Older versions only show a prompt as a tool call that does not start.
  if (reportsOwnState(file)) return null;
  let needsCheck = false;
  for (const tool of input.pendingTools) {
    const at = tool.at ?? latest ?? now;
    const question = QUESTION_TOOLS[tool.name];
    if (question) return { since: at, what: { what: question } };
    if (now - at < PERMISSION_GRACE_MS) continue;
    if (!INSTANT_TOOLS.has(tool.name) && !SHELL_TOOLS.has(tool.name)) continue;
    if (processes === null || toolsRunning === null) {
      needsCheck = true;
      continue;
    }
    // An allowed tool shows up as processes: a shell, ripgrep, a hook it triggers. Anything
    // started since the call, or any helper activity, means it is running, not waiting.
    const newest = processes.newestChildAt ?? null;
    const startedSince = newest !== null && newest >= at - CHILD_TIME_SLACK_MS;
    if (!toolsRunning && !startedSince && processes.helpersActiveNow !== true) return { since: at, what: { what: 'permission', tool: tool.name } };
  }
  return needsCheck ? 'check' : null;
}

/** When Claude goes on after a usage limit (the reset time), if that is near; else null. */
function limitResume(input: EvaluateInput): number | null {
  const { now } = input;
  const agentsWait = input.file.status === 'busy' || input.tasks?.some((t) => t.kind === 'agent');
  const resets = [...(input.stoppedByError && input.limitResetsAt ? [input.limitResetsAt] : []), ...(agentsWait ? (input.agentLimitResets ?? []) : [])];
  return maxOf(...resets.filter((at) => at - now <= LIMIT_MAX_AHEAD_MS && now < at + LIMIT_GRACE_MS));
}

/**
 * Work that goes on without the turn: the wait for a usage limit to reset, and background tasks that
 * show no process (an MCP server's task, a WebSocket Monitor, a command this app cannot find).
 */
function workWithoutTurn(input: EvaluateInput, latest: number | null, quietCommandMs: number): Evaluation | null {
  const { now, processes } = input;
  const resumesAt = limitResume(input);
  if (resumesAt !== null) return result('scheduled', true, msg('reason.limitReset', { at: resumesAt }));
  const tasks = (input.tasks ?? []).filter((t) => t.endsAt === undefined || now < t.endsAt + TASK_END_GRACE_MS);
  const heardOf = (since: number): boolean => quietCommandMs <= 0 || now - Math.max(since, latest ?? since) < quietCommandMs;
  const unseen = tasks.filter((t) => (t.kind === 'mcp' || t.kind === 'socket') && heardOf(t.at));
  if (unseen.length > 0) return result('background', true, msg('reason.taskRunning', { names: [...new Set(unseen.map((t) => t.tool))].join(', ') }));
  if (processes === null) {
    // Only the process list can tell a server that has gone quiet from work still going on.
    return tasks.some((t) => t.kind === 'command') ? result('tool', true, msg('reason.commandsChecking'), true) : null;
  }
  const since = processes.missingCommandsSince ?? null;
  return since !== null && heardOf(since) ? result('tool', true, msg('reason.commandMissing')) : null;
}

export function evaluateSession(input: EvaluateInput): Evaluation {
  const { file, processes, now, settings } = input;
  const latest = maxOf(input.lastActivityAt, input.sideActivityAt);
  const quietMs = latest === null ? Number.POSITIVE_INFINITY : now - latest;
  // Without a status field, fall back to the transcript; an unreadable transcript counts as busy.
  const busy = file.status !== undefined ? file.status === 'busy' : input.transcriptState !== 'ended';

  const toolStallMs = settings.toolStallMinutes * MIN;
  const quietCommandMs = settings.quietCommandMinutes * MIN;
  const stalledMs = settings.stalledMinutes * MIN;

  // 0. A status this app does not know (Claude Code updated?) never counts as finished. After a
  // long silence, a process check still drops a file left behind by a process that has exited.
  if (file.status !== undefined && !KNOWN_STATUSES.has(file.status)) {
    const needsCheck = processes === null && stalledMs > 0 && quietMs >= stalledMs;
    return result('working', true, msg('reason.unknownStatus', { status: file.status }), needsCheck);
  }

  // 1. Commands Claude started, including background tasks. Each is judged by itself: one that is
  // going to finish is waited for even while it is quiet, a server only while it shows activity.
  const commands = processes?.commands ?? [];
  const waitedFor = commands.filter((c) => {
    const limit = c.ends ? quietCommandMs : toolStallMs;
    return limit <= 0 || now - c.activeAt < limit;
  });
  if (waitedFor.length > 0) {
    const names = toolNames(waitedFor.flatMap((c) => c.procs));
    const quiet = now - Math.max(...waitedFor.map((c) => c.activeAt));
    return result('tool', true, quiet >= QUIET_NOTE_MS ? msg('reason.toolQuiet', { names, ms: quiet }) : msg('reason.tool', { names }));
  }
  const hung = commands; // no CPU, I/O, output or process changes for too long

  // 1b. Claude Code itself says a shell is still running ("shell"), but none carries a known
  // marker (another shell, unreadable command lines...): judge by the activity of everything
  // under the session; with nothing to measure, fall back to the long-silence rule.
  let shellHungMs: number | null = null;
  if (file.status === 'shell' && (processes === null || processes.tools.length === 0)) {
    const reason = msg('reason.shellRunning');
    if (processes === null) return result('tool', true, reason, true);
    const activeAt = processes.shellActiveAt ?? null;
    if (activeAt !== null) {
      if (toolStallMs <= 0 || now - activeAt < toolStallMs) return result('tool', true, reason);
      shellHungMs = now - activeAt;
    } else {
      if (stalledMs <= 0 || quietMs < stalledMs) return result('tool', true, reason);
      shellHungMs = quietMs;
    }
  }
  const toolsRunning = processes === null ? null : processes.tools.length > 0 && hung.length === 0;

  // 2. Waiting for the user (permission prompt, question, dialog): finished after waitingMinutes.
  const waiting = detectWaiting(input, busy, latest, toolsRunning);
  if (waiting === 'check') return result('working', true, msg('reason.checkingPermission'), true);
  const waitMs = settings.waitingMinutes * MIN;
  // In a terminal the limit shows as a dialog; Claude goes on after the reset without an answer.
  if (waiting && input.stoppedByError) {
    const resumesAt = limitResume(input);
    if (resumesAt !== null) return result('scheduled', true, msg('reason.limitReset', { at: resumesAt }));
  }
  if (waiting && waitMs > 0) {
    return now - waiting.since >= waitMs
      ? result('stalled', false, msg('reason.waitedTooLong', { ...waiting.what, ms: waitMs }))
      : result('waiting', true, msg('reason.waiting', waiting.what));
  }

  const helperBusy =
    processes !== null && processes.helperCpuPercent !== null && processes.helperCpuPercent >= settings.backgroundCpuPercent;

  // 3. A turn in progress: finished only after a long silence. Helper CPU (an MCP call, say)
  // can stretch that, but not forever: a spinning helper must not keep the PC on all night.
  if (busy || waiting) {
    if (stalledMs > 0 && quietMs >= stalledMs) {
      if (processes === null) {
        return result(waiting ? 'waiting' : 'working', true, msg('reason.quietChecking', { ms: quietMs }), true);
      }
      // Still waiting for a tool's result (a long MCP call writes nothing until it is done). Only
      // versions that report prompts: on older ones this may be a prompt nobody answers.
      const pendingTool = input.pendingTools.at(-1)?.name ?? (input.subagentToolPending ? 'Agent' : null);
      if (pendingTool !== null && reportsOwnState(file) && (quietCommandMs <= 0 || quietMs < quietCommandMs)) {
        return result('working', true, msg('reason.toolPending', { tool: pendingTool, ms: quietMs }));
      }
      const elsewhere = workWithoutTurn(input, latest, quietCommandMs);
      if (elsewhere) return elsewhere;
      if (!helperBusy || quietMs >= HELPER_EXTENSION_MAX_MS) {
        return result('stalled', false, msg('reason.quietFinished', { ms: quietMs }));
      }
    }
    if (waiting) return result('waiting', true, msg('reason.waiting', waiting.what));
    return result('working', true, msg(file.status !== undefined ? 'reason.working' : 'reason.workingNoStatus'));
  }

  // 4. Turn over: is anything still going on in the background?
  if (input.scheduledWakeAt !== null && now < input.scheduledWakeAt + WAKE_GRACE_MS) {
    return result('scheduled', true, msg('reason.scheduled', { at: input.scheduledWakeAt }));
  }
  if (input.cronNextAt != null && input.cronUntil != null && now < input.cronUntil) {
    return result('scheduled', true, msg('reason.scheduled', { at: input.cronNextAt }));
  }
  // Remote Control: CI results, reviews or webhook deliveries wake the session as new turns, and
  // Claude ends its turn to wait for them. Nothing on this PC shows them coming, so wait a while.
  if (input.watching) {
    const until = Math.max(input.watching.since, latest ?? input.watching.since) + Math.max(EVENT_WAIT_MS, stalledMs);
    if (now < until) {
      const { prs } = input.watching;
      return prs.length > 0
        ? result('scheduled', true, msg('reason.watchingPr', { pr: prs.join(', '), at: until }))
        : result('scheduled', true, msg('reason.watchingUrl', { at: until }));
    }
  }
  const elsewhere = workWithoutTurn(input, latest, quietCommandMs);
  if (elsewhere) return elsewhere;
  // The turn ended with an API error (an overload, a weekly limit...): Claude stops there until someone
  // acts, so guesses about background work (subagent leftovers, helper CPU) no longer matter.
  if (input.stoppedByError) return result('stopped', false, msg('reason.stoppedByError', { detail: input.stoppedByError }));
  const agentsRun = !reportsOwnState(file) || input.tasks?.some((t) => t.kind === 'agent');
  if (agentsRun && input.runningSubagentAt !== null && (stalledMs <= 0 || now - input.runningSubagentAt < stalledMs)) {
    return result('background', true, msg('reason.subagent'));
  }
  if (input.sideActivityAt !== null && now - input.sideActivityAt < SIDE_ACTIVITY_WINDOW_MS) {
    return result('background', true, msg('reason.sideActivity'));
  }
  // Helper CPU after the turn (headless browser, busy MCP server...) counts only for a while.
  const turnOverForMs = now - (file.statusUpdatedAt ?? latest ?? now);
  if (helperBusy && turnOverForMs < (toolStallMs > 0 ? toolStallMs : HELPER_AFTER_TURN_DEFAULT_MS)) {
    return result('background', true, msg('reason.helperCpu', { cpu: processes!.helperCpuPercent!.toFixed(1) }));
  }
  if (hung.length > 0) {
    const params = { ms: now - Math.max(...hung.map((c) => c.activeAt)), names: toolNames(hung.flatMap((c) => c.procs)) };
    return result('stalled', false, msg(hung.some((c) => c.ends) ? 'reason.toolHung' : 'reason.leftRunning', params));
  }
  if (shellHungMs !== null) return result('stalled', false, msg('reason.shellHung', { ms: shellHungMs }));
  return result('idle', false, msg(processes ? 'reason.idle' : 'reason.idleUnchecked'));
}
