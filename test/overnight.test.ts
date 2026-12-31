// Accelerated overnight runs. The real detector reads a fake ~/.claude folder and a fake
// process list while simulated time moves forward; the controller polls every 30 s (15 s
// during the countdown) and ticks every second, like the app. A night takes ~1 s to run.
import assert from 'node:assert/strict';
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Controller } from '../src/main/controller';
import { ClaudeDetector } from '../src/main/detector/claude';
import type { ProcInfo, ProcessSnapshot } from '../src/main/detector/processes';
import { projectSlug } from '../src/main/detector/transcript';
import { msToFiletime } from '../src/main/detector/tree';
import { render, renderEntry } from '../src/shared/i18n';
import { DEFAULT_SETTINGS } from '../src/shared/settings';
import type { LogEntry, Phase, Settings } from '../src/shared/types';

const SEC = 1_000;
const MIN = 60 * SEC;
const NIGHT_START = new Date(2026, 10, 15, 23, 0, 0).getTime();

/** "02:40" → that time in the simulated night (times before noon are after midnight). */
function T(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number) as [number, number];
  const day = new Date(NIGHT_START);
  if (h < 12) day.setDate(day.getDate() + 1);
  day.setHours(h, m, 0, 0);
  return day.getTime();
}

const clock = (ms: number): string => new Date(ms).toTimeString().slice(0, 8);
const bashTool = (cmd: string): string =>
  `"C:\\Program Files\\Git\\bin\\bash.exe" -c "source /c/Users/me/.claude/shell-snapshots/snapshot-bash-1.sh && eval '${cmd}'"`;

/** Claude Code 2.1.358: the shell reads its command from a pipe, so the command line does not show it. */
const PIPED_BASH_TOOL = '"C:\\Program Files\\Git\\bin\\bash.exe" -c "... >> \\"$__CLAUDE_MARK_PATH\\" && ... eval \\"$__claude_line\\""';

type Status = 'busy' | 'idle' | 'shell' | 'waiting';

interface FakeSession {
  sessionId: string;
  cwd: string;
  status: Status;
  statusUpdatedAt: number;
  transcript: string;
  /** Only with status "waiting": "permission prompt", "input needed", ... */
  waitingFor?: string;
  /** A session under Remote Control (`claude rc`): its cloud session id. */
  bridgeSessionId?: string;
}

/** A process Claude started: it keeps cpuShare of a core busy and moves ioPerSec bytes a second. */
interface FakeTool {
  proc: Omit<ProcInfo, 'cpuTicks' | 'ioBytes'>;
  cpuShare: number;
  ioPerSec: number;
  cpuTicks: number;
  ioBytes: number;
  lastAt: number;
}

class Night {
  now = NIGHT_START;
  /** Seconds since the last mouse/keyboard input: asleep by default. */
  userIdleSec = 8 * 3600;
  snapshotFails = false;
  readonly actions: number[] = [];
  readonly log: LogEntry[] = [];
  readonly transitions: Array<{ at: number; phase: Phase }> = [];
  readonly controller: Controller;
  private readonly dir = mkdtempSync(path.join(os.tmpdir(), 'cas-night-'));
  private readonly sessions = new Map<number, FakeSession>();
  private readonly tools = new Map<number, FakeTool[]>();
  private readonly helperCpu = new Map<number, { share: number; ticks: number; lastAt: number }>();
  private readonly lastToolUse = new Map<number, string>();
  private readonly events: Array<{ at: number; run: () => void }> = [];
  private readonly settings: Settings;
  private nextPid = 50_000;
  private nextId = 1;
  private nextPollAt = NIGHT_START;

  constructor(
    overrides: Partial<Settings> = {},
    /** Claude Code version in the status files; without one, prompts are guessed. */
    private readonly version?: string,
  ) {
    mkdirSync(path.join(this.dir, 'sessions'));
    // The expected times below were worked out with a 10-minute confirm and a 20-minute countdown.
    this.settings = { ...DEFAULT_SETTINGS, idleConfirmMinutes: 10, countdownMinutes: 20, ...overrides };
    const detector = new ClaudeDetector({
      claudeDir: () => this.dir,
      snapshotter: { take: async () => this.snapshot() },
      tempRoot: mkdtempSync(path.join(os.tmpdir(), 'cas-night-tmp-')),
      now: () => this.now,
      isPidAlive: (pid) => this.sessions.has(pid),
      sleep: async (ms) => {
        this.now += ms;
      },
    });
    this.controller = new Controller(
      {
        now: () => this.now,
        // Same wiring as main.ts: thorough checks inspect processes, the rest read files only.
        detect: (settings, thorough, working) => detector.detect(settings, { skipProcesses: !thorough, confirmEnd: working }),
        runAction: async () => {
          this.actions.push(this.now);
          return { ok: true, command: 'shutdown /s /f /t 0' };
        },
        describeAction: () => 'shutdown /s /f /t 0',
        systemIdleSeconds: () => this.userIdleSec,
        setPreventSleep: () => {},
        notify: () => {},
        saveSettings: () => {},
        persistLog: (entry) => this.log.push(entry),
        onChange: () => {},
        defaultClaudeDir: this.dir,
      },
      this.settings,
    );
  }

  // ---- timeline ----------------------------------------------------------------
  at(hhmm: string, run: () => void): this {
    this.events.push({ at: T(hhmm), run });
    return this;
  }

  /** A busy stretch: one finished tool step every 2 minutes. */
  working(pid: number, from: string, to: string): this {
    for (let t = T(from); t < T(to); t += 2 * MIN) this.events.push({ at: t, run: () => this.step(pid) });
    return this;
  }

  /** A subagent that writes a step every 2 minutes. */
  subagentWorking(pid: number, agent: string, from: string, to: string): this {
    for (let t = T(from); t < T(to); t += 2 * MIN) this.events.push({ at: t, run: () => this.subagentStep(pid, agent) });
    return this;
  }

  // ---- what Claude does ------------------------------------------------------------
  open(pid: number, project: string): void {
    const cwd = `C:\\work\\${project}`;
    const transcript = path.join(this.dir, 'projects', projectSlug(cwd), `session-${pid}.jsonl`);
    mkdirSync(path.dirname(transcript), { recursive: true });
    writeFileSync(transcript, '');
    this.sessions.set(pid, { sessionId: `session-${pid}`, cwd, status: 'idle', statusUpdatedAt: this.now, transcript });
    this.writeSessionFile(pid);
    this.touch(transcript);
  }

  /** A session started by `claude rc` (Claude Code 2.1.337): driven from the phone or claude.ai. */
  openRemote(pid: number, project: string): void {
    this.open(pid, project);
    this.sessions.get(pid)!.bridgeSessionId = `session_01Remote${pid}`;
    this.writeSessionFile(pid);
  }

  /** A Remote Control tool call (mcp__claude-code-remote__<tool>) and its result. */
  remoteCall(pid: number, tool: string, input: object, result: string): void {
    const id = this.callTool(pid, `mcp__claude-code-remote__${tool}`, input);
    this.toolResult(pid, id, result);
  }

  /** A new turn: typed by the user, or (Remote Control) a reminder or PR event arriving. */
  prompt(pid: number): void {
    this.setStatus(pid, 'busy');
    this.append(pid, { type: 'user', message: { role: 'user', content: 'continue the task' } });
  }

  /** One complete tool step: the call and its result. */
  step(pid: number): void {
    const id = this.callTool(pid, 'Edit');
    this.toolResult(pid, id);
  }

  reply(pid: number): void {
    this.append(pid, { type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } });
    this.append(pid, { type: 'system', subtype: 'stop_hook_summary' });
    this.setStatus(pid, 'idle');
  }

  /** A foreground command; cpuShare 0.5 = a build keeping half a core busy. */
  toolStart(pid: number, cmd: string, cpuShare = 0.5): void {
    this.callTool(pid, 'Bash');
    this.addTool(pid, cmd, cpuShare);
  }

  toolEnd(pid: number): void {
    this.tools.delete(pid);
    this.toolResult(pid, this.lastToolUse.get(pid)!);
  }

  /** Asks for permission to run a command, and nobody is awake to answer. */
  waitForPermission(pid: number): void {
    this.callTool(pid, 'Bash');
  }

  /** Asks the user a question (AskUserQuestion), and nobody answers. */
  askUser(pid: number): void {
    this.callTool(pid, 'AskUserQuestion');
  }

  /** A run_in_background command that keeps going after the turn ends. */
  backgroundStart(
    pid: number,
    cmd: string,
    options: { cpuShare?: number; ioPerSec?: number; sleepSeconds?: number; marker?: boolean } = {},
  ): void {
    const id = this.callTool(pid, 'Bash');
    const shell = this.addTool(pid, cmd, options.cpuShare ?? 0, { ioPerSec: options.ioPerSec, marker: options.marker });
    if (options.sleepSeconds !== undefined) {
      this.tools.get(pid)!.push({
        proc: { pid: this.nextPid++, ppid: shell.pid, name: 'sleep.exe', created: msToFiletime(this.now), cmd: `sleep ${options.sleepSeconds}` },
        cpuShare: 0,
        ioPerSec: 0,
        cpuTicks: 0,
        ioBytes: 0,
        lastAt: this.now,
      });
    }
    this.toolResult(pid, id, 'Command running in background');
  }

  /**
   * As on Claude Code 2.1.358: a quiet shell that shows neither marker nor command, with the real
   * work in a program below it that only the Git Bash table links to that shell.
   */
  pipedBackgroundStart(pid: number, program: string, cpuShare: number, more: Partial<ProcInfo> = {}): void {
    const id = this.callTool(pid, 'Bash');
    const created = msToFiletime(this.now);
    const idle = { ioPerSec: 0, cpuTicks: 0, ioBytes: 0, lastAt: this.now };
    const shell = { pid: this.nextPid++, ppid: pid, name: 'bash.exe', created, cmd: PIPED_BASH_TOOL };
    const work = { pid: this.nextPid++, ppid: shell.pid, name: 'node.exe', created, cmd: program, linked: true, ...more };
    this.tools.set(pid, [...(this.tools.get(pid) ?? []), { proc: shell, cpuShare: 0, ...idle }, { proc: work, cpuShare, ...idle }]);
    this.toolResult(pid, id, 'Command running in background');
  }

  /** A program a command detached (`nohup … &`, `Start-Process`): the turn goes on without it. */
  detachedStart(pid: number, program: string, cpuShare: number): void {
    const proc = { pid: this.nextPid++, ppid: pid, name: 'python.exe', created: msToFiletime(this.now), cmd: program, linked: true, detached: true };
    this.tools.set(pid, [...(this.tools.get(pid) ?? []), { proc, cpuShare, ioPerSec: 0, cpuTicks: 0, ioBytes: 0, lastAt: this.now }]);
  }

  /** One background command ends; the others keep running. */
  endProgram(pid: number, program: string): void {
    const tools = this.tools.get(pid) ?? [];
    const shell = tools.find((t) => t.proc.cmd === program)!.proc.ppid;
    this.tools.set(pid, tools.filter((t) => t.proc.pid !== shell && t.proc.ppid !== shell));
  }

  /** An MCP tool call that writes nothing until its result arrives. */
  slowToolStart(pid: number): void {
    this.callTool(pid, 'mcp__db__migrate');
  }

  slowToolEnd(pid: number): void {
    this.toolResult(pid, this.lastToolUse.get(pid)!);
  }

  backgroundEnd(pid: number): void {
    this.tools.delete(pid);
  }

  /** Changes how busy a session's commands are from now on. */
  setToolActivity(pid: number, activity: { cpuShare?: number; ioPerSec?: number }): void {
    for (const tool of this.tools.get(pid) ?? []) {
      this.advance(tool);
      if (activity.cpuShare !== undefined) tool.cpuShare = activity.cpuShare;
      if (activity.ioPerSec !== undefined) tool.ioPerSec = activity.ioPerSec;
    }
  }

  /** Claude Code reports "shell": the turn is over but a shell is still running. */
  shellStatus(pid: number): void {
    this.setStatus(pid, 'shell');
  }

  /** Starts a background agent: the main turn can end while the subagent keeps working. */
  spawnBackgroundAgent(pid: number, agent: string): void {
    const id = this.callTool(pid, 'Agent');
    this.toolResult(pid, id, 'Agent running in background');
    this.subagentStep(pid, agent);
  }

  subagentStep(pid: number, agent: string): void {
    const id = `toolu_${this.nextId++}`;
    this.subagentAppend(pid, agent, { type: 'assistant', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name: 'Read' }] } });
    this.subagentAppend(pid, agent, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
  }

  subagentEnd(pid: number, agent: string): void {
    this.subagentAppend(pid, agent, { type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'report' }] } });
  }

  /** ScheduleWakeup (as /loop does), then ends the turn. stop: true ends the loop. */
  scheduleWakeup(pid: number, input: { delaySeconds?: number; stop?: boolean }): void {
    const id = this.callTool(pid, 'ScheduleWakeup', input);
    this.toolResult(pid, id, 'scheduled');
    this.reply(pid);
  }

  /**
   * Claude Code moves the transcript to another project folder (seen after a worktree switch on
   * 2.1.325): the copy under the status file's cwd stops with a "relocated" entry, and writing
   * carries on in the other folder while the status file keeps its cwd.
   */
  relocateTranscript(pid: number, toProject: string): void {
    const s = this.sessions.get(pid)!;
    const moved = path.join(this.dir, 'projects', projectSlug(`C:\\work\\${toProject}`), `${s.sessionId}.jsonl`);
    mkdirSync(path.dirname(moved), { recursive: true });
    copyFileSync(s.transcript, moved);
    appendFileSync(s.transcript, `${JSON.stringify({ type: 'relocated', relocatedCwd: s.cwd, sessionId: s.sessionId })}\n`);
    this.touch(s.transcript);
    s.transcript = moved;
    this.touch(moved);
  }

  /** Claude Code 2.1.325 reports an open prompt itself: status "waiting" plus waitingFor. */
  promptWaiting(pid: number, waitingFor: 'permission prompt' | 'input needed', tool = 'Bash'): void {
    this.callTool(pid, waitingFor === 'input needed' ? 'AskUserQuestion' : tool);
    this.sessions.get(pid)!.waitingFor = waitingFor;
    this.setStatus(pid, 'waiting');
  }

  /** A Workflow run: its agents write under <session>/subagents/workflows/<run>/; status stays busy. */
  workflowWorking(pid: number, run: string, from: string, to: string): this {
    for (let t = T(from); t < T(to); t += 2 * MIN) this.events.push({ at: t, run: () => this.workflowStep(pid, run) });
    return this;
  }

  workflowStep(pid: number, run: string): void {
    const s = this.sessions.get(pid)!;
    const file = path.join(path.dirname(s.transcript), s.sessionId, 'subagents', 'workflows', run, 'agent-a1.jsonl');
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify({ type: 'assistant', timestamp: new Date(this.now).toISOString(), message: { stop_reason: 'tool_use', content: [] } })}\n`);
    this.touch(file);
  }

  /** The workflow agent finishes its turn. */
  workflowEnd(pid: number, run: string): void {
    const s = this.sessions.get(pid)!;
    const file = path.join(path.dirname(s.transcript), s.sessionId, 'subagents', 'workflows', run, 'agent-a1.jsonl');
    appendFileSync(file, `${JSON.stringify({ type: 'assistant', timestamp: new Date(this.now).toISOString(), message: { stop_reason: 'end_turn', content: [] } })}\n`);
    this.touch(file);
  }

  /** A run_in_background PowerShell command that just waits (Start-Sleep): no CPU, no I/O, no output. */
  backgroundWait(pid: number, command: string): void {
    const id = this.callTool(pid, 'PowerShell', { command, run_in_background: true });
    const proc = {
      pid: this.nextPid++,
      ppid: pid,
      name: 'powershell.exe',
      created: msToFiletime(this.now),
      cmd: 'powershell.exe -NoProfile -Command "& ([scriptblock]::Create($env:CLAUDE_CODE_SHELL_LAUNCHER_SCRIPT))"',
    };
    this.tools.set(pid, [...(this.tools.get(pid) ?? []), { proc, cpuShare: 0, ioPerSec: 0, cpuTicks: 0, ioBytes: 0, lastAt: this.now }]);
    this.toolResult(pid, id, 'Command running in background with ID: b1');
  }

  /** CronCreate (fixed-interval /loop or a reminder), then the turn ends. */
  cronCreate(pid: number, jobId: string, cron: string, recurring = true): void {
    const id = this.callTool(pid, 'CronCreate', { cron, prompt: 'check the build', recurring });
    const kind = recurring ? 'recurring job' : 'one-shot task';
    this.toolResult(pid, id, `Scheduled ${kind} ${jobId} (${cron}). Session-only (not written to disk, dies when Claude exits).`);
    this.reply(pid);
  }

  cronDelete(pid: number, jobId: string): void {
    const id = this.callTool(pid, 'CronDelete', { id: jobId });
    this.toolResult(pid, id, `Cancelled job ${jobId}.`);
    this.reply(pid);
  }

  /** The session's MCP server keeps `share` of a core busy from now on. */
  setHelperCpu(pid: number, share: number): void {
    const ticks = this.helperTicks(pid);
    this.helperCpu.set(pid, { share, ticks, lastAt: this.now });
  }

  /** The turn ends with an API error, as a usage limit does on Claude Code 2.1.325. */
  apiError(pid: number, text: string): void {
    this.append(pid, {
      type: 'assistant',
      isApiErrorMessage: true,
      error: 'rate_limit',
      apiErrorStatus: 429,
      message: { model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text }] },
    });
    this.setStatus(pid, 'idle');
  }

  /** A usage limit as Claude Code 2.1.358 writes it, with the reset time as a number. */
  usageLimit(pid: number, resetsAt: number, rateLimitType = 'five_hour'): void {
    this.append(pid, {
      type: 'assistant',
      isApiErrorMessage: true,
      error: 'rate_limit',
      apiError: 'usage_limit_reached',
      quotaLimits: { status: 'rejected', resetsAt: resetsAt / 1000, rateLimitType },
      message: { model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text: "You've hit your limit" }] },
    });
    this.setStatus(pid, 'idle');
  }

  /** One model request, written to the transcript in full: hundreds of KB in a long session. */
  bigRequest(pid: number, kb = 600): void {
    this.append(pid, { type: 'api-request-blob', data: 'x'.repeat(kb * 1024) });
  }

  /** An MCP call its server runs as a background task: the turn can end, and no process here shows it. */
  mcpTaskStart(pid: number, task: string): void {
    const id = this.callTool(pid, 'mcp__db__migrate');
    this.toolResult(pid, id, `MCP tool "migrate" started server-side task srv-9f2, running in the background as task ${task}; the result arrives as a task notification.`);
  }

  /** A background command that this app cannot find among the processes. */
  hiddenBackgroundStart(pid: number, task: string): void {
    const id = this.callTool(pid, 'Bash');
    this.toolResult(pid, id, `Command running in background with ID: ${task}.`, { stdout: '', backgroundTaskId: task });
  }

  /** Background work ends: Claude is told, and starts a new turn. */
  taskEnds(pid: number, task: string): void {
    const content = `<task-notification>\n<task-id>${task}</task-id>\n<status>completed</status>\n</task-notification>`;
    this.append(pid, { type: 'queue-operation', operation: 'enqueue', content });
    this.setStatus(pid, 'busy');
    this.append(pid, { type: 'user', message: { role: 'user', content } });
  }

  private helperTicks(pid: number): number {
    const helper = this.helperCpu.get(pid);
    if (!helper) return 0;
    helper.ticks += (this.now - helper.lastAt) * 10_000 * helper.share;
    helper.lastAt = this.now;
    return Math.round(helper.ticks);
  }

  /** The process dies and leaves its session file behind (still saying busy). */
  crash(pid: number): void {
    this.sessions.delete(pid);
    this.tools.delete(pid);
  }

  // ---- simulation loop ------------------------------------------------------------
  async run(until = '07:00'): Promise<void> {
    const end = T(until);
    this.events.sort((a, b) => a.at - b.at);
    this.controller.arm();
    this.record();
    while (this.now < end && this.actions.length === 0) {
      while (this.events.length > 0 && this.events[0]!.at <= this.now) this.events.shift()!.run();
      if (this.now >= this.nextPollAt) {
        await this.controller.poll();
        const every = this.settings.pollIntervalSec * SEC;
        this.nextPollAt = this.now + (this.controller.getPhase() === 'countdown' ? Math.min(every, 15 * SEC) : every);
        this.record();
      }
      this.controller.tick();
      await this.controller.settled();
      this.record();
      if (this.actions.length > 0) break; // the machine is off
      const nextEvent = this.events[0]?.at ?? Number.POSITIVE_INFINITY;
      const inCountdown = this.controller.getPhase() === 'countdown';
      this.now += inCountdown ? SEC : Math.max(SEC, Math.min(this.nextPollAt, nextEvent) - this.now);
    }
  }

  // ---- assertions ---------------------------------------------------------------
  expectShutdownBetween(from: string, to: string): void {
    assert.equal(this.actions.length, 1, `expected one shutdown, got: ${this.actions.map(clock).join(', ') || 'none'}`);
    const at = this.actions[0]!;
    assert.ok(at >= T(from) && at <= T(to), `shut down at ${clock(at)}, expected between ${from} and ${to}`);
  }

  expectNoShutdown(): void {
    assert.equal(this.actions.length, 0, `unexpected shutdown at ${this.actions.map(clock).join(', ')}`);
  }

  expectNoCountdownBefore(hhmm: string): void {
    const early = this.transitions.find((t) => t.phase === 'countdown' && t.at < T(hhmm));
    assert.equal(early, undefined, `countdown started too early, at ${early ? clock(early.at) : ''}`);
  }

  /** What the log says about single chats, with the time of each entry. */
  chatLog(): string[] {
    return this.log.filter((e) => e.code?.startsWith('log.session')).map((e) => `${clock(e.at).slice(0, 5)} ${renderEntry('en', e)}`);
  }

  countdownStarts(): string[] {
    return this.transitions.filter((t) => t.phase === 'countdown').map((t) => clock(t.at));
  }

  // ---- internals ------------------------------------------------------------------
  private record(): void {
    const phase = this.controller.getPhase();
    if (this.transitions.at(-1)?.phase !== phase) this.transitions.push({ at: this.now, phase });
  }

  private callTool(pid: number, name: string, input: object = {}): string {
    const id = `toolu_${this.nextId++}`;
    this.lastToolUse.set(pid, id);
    this.append(pid, { type: 'assistant', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input }] } });
    return id;
  }

  private toolResult(pid: number, id: string, content = 'ok', toolUseResult?: object): void {
    this.append(pid, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] }, toolUseResult });
  }

  private writeSessionFile(pid: number): void {
    const s = this.sessions.get(pid)!;
    writeFileSync(
      path.join(this.dir, 'sessions', `${pid}.json`),
      JSON.stringify({
        pid,
        sessionId: s.sessionId,
        cwd: s.cwd,
        name: path.win32.basename(s.cwd),
        procStart: String(pid * 1_000),
        status: s.status,
        ...(s.status === 'waiting' && s.waitingFor ? { waitingFor: s.waitingFor } : {}),
        statusUpdatedAt: s.statusUpdatedAt,
        updatedAt: s.statusUpdatedAt,
        ...(s.bridgeSessionId
          ? { entrypoint: 'sdk-cli', version: '2.1.337', bridgeSessionId: s.bridgeSessionId }
          : { entrypoint: 'claude-desktop', version: this.version }),
        kind: 'interactive',
      }),
    );
  }

  private setStatus(pid: number, status: Status): void {
    const s = this.sessions.get(pid)!;
    s.status = status;
    s.statusUpdatedAt = this.now;
    this.writeSessionFile(pid);
  }

  private append(pid: number, entry: object): void {
    const s = this.sessions.get(pid)!;
    appendFileSync(s.transcript, `${JSON.stringify({ ...entry, timestamp: new Date(this.now).toISOString() })}\n`);
    this.touch(s.transcript);
  }

  private subagentAppend(pid: number, agent: string, entry: object): void {
    const s = this.sessions.get(pid)!;
    const file = path.join(path.dirname(s.transcript), s.sessionId, 'subagents', `agent-${agent}.jsonl`);
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify({ ...entry, timestamp: new Date(this.now).toISOString() })}\n`);
    this.touch(file);
  }

  private touch(file: string): void {
    const time = new Date(this.now);
    utimesSync(file, time, time);
  }

  /** marker: false = a shell without Claude Code's command-line marker. */
  private addTool(
    pid: number,
    cmd: string,
    cpuShare: number,
    options: { ioPerSec?: number; marker?: boolean } = {},
  ): Omit<ProcInfo, 'cpuTicks' | 'ioBytes'> {
    const commandLine = options.marker === false ? `bash.exe -c "${cmd}"` : bashTool(cmd);
    const proc = { pid: this.nextPid++, ppid: pid, name: 'bash.exe', created: msToFiletime(this.now), cmd: commandLine };
    const tool: FakeTool = { proc, cpuShare, ioPerSec: options.ioPerSec ?? 0, cpuTicks: 0, ioBytes: 0, lastAt: this.now };
    this.tools.set(pid, [...(this.tools.get(pid) ?? []), tool]);
    return proc;
  }

  private advance(tool: FakeTool): void {
    const elapsed = this.now - tool.lastAt;
    tool.cpuTicks += elapsed * 10_000 * tool.cpuShare;
    tool.ioBytes += (elapsed / 1000) * tool.ioPerSec;
    tool.lastAt = this.now;
  }

  private snapshot(): ProcessSnapshot {
    if (this.snapshotFails) throw new Error('powershell.exe failed to start');
    const procs: ProcInfo[] = [];
    for (const pid of this.sessions.keys()) {
      procs.push({ pid, ppid: 1, name: 'claude.exe', created: pid * 1_000, cpuTicks: 0, ioBytes: 0, cmd: 'claude.exe --output-format stream-json' });
      procs.push({ pid: pid + 1, ppid: pid, name: 'mcp-server.exe', created: pid * 1_000 + 1, cpuTicks: this.helperTicks(pid), ioBytes: 0, cmd: 'mcp-server.exe --stdio' });
      for (const tool of this.tools.get(pid) ?? []) {
        this.advance(tool);
        procs.push({ ...tool.proc, cpuTicks: Math.round(tool.cpuTicks), ioBytes: Math.round(tool.ioBytes) });
      }
    }
    return { at: this.now, procs };
  }
}

const start = (night: Night, pid = 100, project = 'app'): void => {
  night.open(pid, project);
  night.prompt(pid);
};

// ---- the original scenarios -----------------------------------------------------------

test('normal night: a 60-minute build keeps it on; shutdown 30 min after the last session', async () => {
  const night = new Night();
  night
    .at('23:00', () => {
      start(night, 100, 'api');
      start(night, 200, 'web');
    })
    .working(100, '23:00', '00:10')
    .at('00:10', () => night.toolStart(100, 'npm run build:all')) // transcript silent for an hour, CPU busy
    .at('01:10', () => night.toolEnd(100))
    .working(100, '01:10', '02:10')
    .at('02:10', () => night.reply(100))
    .working(200, '23:00', '00:30')
    .at('00:30', () => night.reply(200));
  await night.run();
  night.expectNoCountdownBefore('02:10');
  night.expectShutdownBetween('02:40', '02:42');
});

test('a busy background task keeps the machine on after the turn ends, and Claude resumes by itself', async () => {
  const night = new Night();
  night
    .at('23:00', () => start(night))
    .working(100, '23:00', '00:00')
    .at('00:00', () => night.backgroundStart(100, 'python train.py', { cpuShare: 0.8 }))
    .at('00:01', () => night.reply(100))
    .at('01:20', () => {
      night.backgroundEnd(100);
      night.prompt(100); // woken by the finished task
    })
    .working(100, '01:20', '01:40')
    .at('01:40', () => night.reply(100));
  await night.run();
  night.expectNoCountdownBefore('01:40');
  night.expectShutdownBetween('02:10', '02:12');
});

test('a long test run in a piped shell (Claude Code 2.1.358) keeps the machine on after the turn ends', async () => {
  const night = new Night();
  night
    .at('23:00', () => start(night))
    .working(100, '23:00', '00:00')
    .at('00:00', () => night.pipedBackgroundStart(100, 'node --test work-git-submodules.test.ts', 0.5))
    .at('00:01', () => night.reply(100))
    .at('01:20', () => {
      night.backgroundEnd(100);
      night.prompt(100);
    })
    .at('01:25', () => night.reply(100));
  await night.run();
  night.expectNoCountdownBefore('01:25');
  night.expectShutdownBetween('01:55', '01:57');
  // The log says what was still open when Claude was called idle.
  const seen = night.controller.state().log.find((entry) => entry.code === 'log.idleProcesses');
  assert.equal(seen?.params?.names, 'mcp-server.exe');
});

test('Claude starting again during the countdown cancels it', async () => {
  const night = new Night();
  night
    .at('23:00', () => start(night))
    .working(100, '23:00', '00:30')
    .at('00:30', () => night.reply(100))
    .at('00:50', () => night.prompt(100)) // a queued follow-up starts mid-countdown
    .working(100, '00:50', '01:15')
    .at('01:15', () => night.reply(100));
  await night.run();
  const starts = night.countdownStarts();
  assert.equal(starts.length, 2, `countdowns started at: ${starts.join(', ')}`);
  assert.ok(starts[0]! >= '00:40:00' && starts[0]! <= '00:42:00', `first countdown at ${starts[0]}`);
  night.expectShutdownBetween('01:45', '01:47');
});

test('someone using the computer during the countdown disarms for the night', async () => {
  const night = new Night();
  night
    .at('23:00', () => start(night))
    .working(100, '23:00', '00:30')
    .at('00:30', () => night.reply(100))
    .at('00:45', () => {
      night.userIdleSec = 0; // the mouse moved
    });
  await night.run('07:00');
  assert.equal(night.countdownStarts().length, 1);
  assert.equal(night.controller.getPhase(), 'disarmed');
  night.expectNoShutdown();
});

test('if process inspection breaks, the machine stays on (never guesses idle)', async () => {
  const night = new Night();
  night
    .at('23:00', () => start(night))
    .working(100, '23:00', '00:30')
    .at('00:20', () => {
      night.snapshotFails = true;
    })
    .at('00:30', () => night.reply(100));
  await night.run('07:00');
  night.expectNoShutdown();
  const last = night.controller.state().lastDetection;
  assert.equal(last?.aggregate, 'unknown');
  assert.match(last?.error ? render('en', last.error) : '', /powershell/);
});

test('if the Claude process dies mid-turn, its leftover "busy" file is ignored', async () => {
  const night = new Night();
  night
    .at('23:00', () => start(night))
    .working(100, '23:00', '01:00')
    .at('01:00', () => night.crash(100));
  await night.run();
  night.expectShutdownBetween('01:30', '01:32');
});

test('25 minutes of silent thinking is not treated as finished', async () => {
  const night = new Night();
  night
    .at('23:00', () => start(night))
    .working(100, '23:00', '23:30')
    .working(100, '23:55', '00:30') // nothing written between 23:30 and 23:55
    .at('00:30', () => night.reply(100));
  await night.run();
  night.expectNoCountdownBefore('00:30');
  night.expectShutdownBetween('01:00', '01:02');
});

// ---- waiting for an answer ----------------------------------------------------------------

test('an unanswered permission prompt counts as finished after 5 minutes', async () => {
  const night = new Night();
  night
    .at('23:00', () => start(night))
    .working(100, '23:00', '00:30')
    .at('00:30', () => night.waitForPermission(100));
  await night.run();
  night.expectNoCountdownBefore('00:45');
  night.expectShutdownBetween('01:05', '01:07');
});

test('an unanswered question counts as finished after 5 minutes', async () => {
  const night = new Night();
  night
    .at('23:00', () => start(night))
    .working(100, '23:00', '00:30')
    .at('00:30', () => night.askUser(100));
  await night.run();
  night.expectShutdownBetween('01:05', '01:07');
});

test('with every timeout turned off, an unanswered prompt keeps the machine on all night', async () => {
  const night = new Night({ waitingMinutes: 0, stalledMinutes: 0 });
  night
    .at('23:00', () => start(night))
    .working(100, '23:00', '00:30')
    .at('00:30', () => night.waitForPermission(100));
  await night.run('07:00');
  night.expectNoShutdown();
});

// ---- background tasks ----------------------------------------------------------------------

test('a test run that is silent for two hours is waited for until it ends, next to an idle dev server', async () => {
  const night = new Night();
  night
    .at('23:00', () => start(night))
    .working(100, '23:00', '23:30')
    .at('23:30', () => {
      night.pipedBackgroundStart(100, 'node node_modules/vite/bin/vite.js', 0, { listening: true });
      night.pipedBackgroundStart(100, 'node wait-for-results.js', 0);
    })
    .at('23:31', () => night.reply(100))
    .at('01:30', () => {
      night.endProgram(100, 'node wait-for-results.js');
      night.prompt(100);
    })
    .at('01:32', () => night.reply(100));
  await night.run();
  night.expectNoCountdownBefore('01:32');
  // Then only the server is left, which counts for 20 idle minutes after the turn.
  night.expectShutdownBetween('02:22', '02:24');
});

test('a command that hangs for good keeps it on for 3 quiet hours, not all night', async () => {
  const night = new Night();
  night
    .at('23:00', () => start(night))
    .at('23:10', () => night.pipedBackgroundStart(100, 'node stuck.js', 0))
    .at('23:11', () => night.reply(100));
  await night.run();
  night.expectShutdownBetween('02:40', '02:43');
});

test('work detached from Claude (nohup, Start-Process) is waited for while it is active', async () => {
  const night = new Night();
  night
    .at('23:00', () => start(night))
    .at('23:10', () => night.detachedStart(100, 'python train.py', 0.9))
    .at('23:11', () => night.reply(100))
    .at('02:00', () => night.backgroundEnd(100));
  await night.run();
  night.expectNoCountdownBefore('02:00');
  night.expectShutdownBetween('02:30', '02:32');
});

test('an MCP call that takes 90 silent minutes is waited for', async () => {
  const night = new Night({}, '2.1.358');
  night
    .at('23:00', () => start(night))
    .at('23:10', () => night.slowToolStart(100))
    .at('00:40', () => night.slowToolEnd(100))
    .at('00:41', () => night.reply(100));
  await night.run();
  night.expectNoCountdownBefore('00:41');
  night.expectShutdownBetween('01:11', '01:13');
});

test('a background dev server that just sits there stops counting after 20 quiet minutes', async () => {
  const night = new Night();
  night
    .at('23:00', () => start(night))
    .working(100, '23:00', '23:30')
    .at('23:30', () => night.pipedBackgroundStart(100, 'node node_modules/vite/bin/vite.js', 0, { listening: true }))
    .at('23:31', () => night.reply(100));
  await night.run();
  night.expectNoCountdownBefore('23:51');
  night.expectShutdownBetween('00:21', '00:23');
});

test('a timed background sleep is waited out; Claude then carries on and finishes', async () => {
  const night = new Night();
  night
    .at('23:00', () => start(night))
    .working(100, '23:00', '23:30')
    .at('23:30', () => night.backgroundStart(100, 'sleep 3600 && gh run view', { sleepSeconds: 3600 }))
    .at('23:31', () => night.reply(100))
    .at('00:30', () => {
      night.backgroundEnd(100);
      night.prompt(100);
    })
    .working(100, '00:30', '00:40')
    .at('00:40', () => night.reply(100));
  await night.run();
  night.expectNoCountdownBefore('00:40');
  night.expectShutdownBetween('01:10', '01:12');
});

test('a background agent keeps working (with a 40-minute silence) after the main turn ends', async () => {
  const night = new Night();
  night
    .at('23:00', () => start(night))
    .working(100, '23:00', '00:30')
    .at('00:30', () => {
      night.spawnBackgroundAgent(100, 'a1');
      night.reply(100);
    })
    .subagentWorking(100, 'a1', '00:32', '01:00')
    .subagentWorking(100, 'a1', '01:40', '02:00') // silent 01:00–01:40 while it thinks
    .at('02:00', () => night.subagentEnd(100, 'a1'));
  await night.run();
  night.expectNoCountdownBefore('02:00');
  night.expectShutdownBetween('02:31', '02:33');
});

test('a background download in a shell without our marker (status "shell") keeps it on, then counts as hung', async () => {
  const night = new Night();
  night
    .at('23:00', () => start(night))
    .working(100, '23:00', '23:30')
    .at('23:30', () => night.backgroundStart(100, 'curl -O big.iso', { marker: false, ioPerSec: 50_000 }))
    .at('23:31', () => {
      night.reply(100);
      night.shellStatus(100);
    })
    .at('01:00', () => night.setToolActivity(100, { ioPerSec: 0 })); // done, but the shell stays open
  await night.run();
  night.expectNoCountdownBefore('01:20');
  night.expectShutdownBetween('01:50', '01:52');
});

// ---- loops ---------------------------------------------------------------------------------

test('a /loop with scheduled wake-ups keeps the machine on until the loop stops', async () => {
  const night = new Night();
  night
    .at('23:00', () => start(night))
    .working(100, '23:00', '23:30')
    .at('23:30', () => night.scheduleWakeup(100, { delaySeconds: 1800 })) // wakes at 00:00
    .at('00:00', () => night.prompt(100))
    .working(100, '00:00', '00:10')
    .at('00:10', () => night.scheduleWakeup(100, { delaySeconds: 1200 })) // wakes at 00:30
    .at('00:30', () => night.prompt(100))
    .working(100, '00:30', '00:40')
    .at('00:40', () => night.scheduleWakeup(100, { stop: true }));
  await night.run();
  night.expectNoCountdownBefore('00:40');
  night.expectShutdownBetween('01:10', '01:12');
});

// ---- Claude Code moving things around --------------------------------------------------------

test('a transcript moved to another project folder (worktree switch) is followed; no early shutdown', async () => {
  const night = new Night();
  night
    .at('23:00', () => start(night))
    .working(100, '23:00', '03:00')
    .at('00:30', () => night.relocateTranscript(100, 'app-main'))
    .at('03:00', () => night.reply(100));
  await night.run();
  night.expectNoCountdownBefore('03:00');
  night.expectShutdownBetween('03:30', '03:32');
});

// ---- Claude Code 2.1.325 behaviour found in the binary --------------------------------------

test('desktop: a permission prompt (status "waiting") counts as finished after 5 minutes', async () => {
  const night = new Night();
  night
    .at('23:00', () => start(night))
    .working(100, '23:00', '00:00')
    .at('00:00', () => night.promptWaiting(100, 'permission prompt'));
  await night.run();
  night.expectNoCountdownBefore('00:15');
  night.expectShutdownBetween('00:35', '00:37');
});

test('a long workflow keeps the machine on while its agents work, even with a quiet main transcript', async () => {
  const night = new Night();
  night
    .at('23:00', () => start(night))
    .working(100, '23:00', '23:10')
    .workflowWorking(100, 'wf_1', '23:10', '01:00')
    .at('01:00', () => {
      night.workflowEnd(100, 'wf_1');
      night.reply(100);
    });
  await night.run();
  night.expectNoCountdownBefore('01:00');
  night.expectShutdownBetween('01:30', '01:33');
});

test('a background PowerShell Start-Sleep is waited out (no CPU, no output), then Claude carries on', async () => {
  const night = new Night();
  night
    .at('23:00', () => start(night))
    .working(100, '23:00', '23:10')
    .at('23:10', () => {
      night.backgroundWait(100, 'Start-Sleep -Seconds 3600; gh run view');
      night.reply(100);
    })
    .at('00:10', () => {
      night.backgroundEnd(100);
      night.prompt(100);
    })
    .working(100, '00:10', '00:20')
    .at('00:20', () => night.reply(100));
  await night.run();
  night.expectNoCountdownBefore('00:20');
  night.expectShutdownBetween('00:50', '00:52');
});

test('an hourly /loop (CronCreate) keeps the machine on between runs until it is deleted', async () => {
  const night = new Night();
  night
    .at('23:00', () => start(night))
    .working(100, '23:00', '23:20')
    .at('23:20', () => night.cronCreate(100, 'job1', '0 * * * *')) // next run 00:00
    .at('00:00', () => night.prompt(100))
    .working(100, '00:00', '00:06')
    .at('00:06', () => night.cronDelete(100, 'job1'));
  await night.run();
  night.expectNoCountdownBefore('00:06');
  night.expectShutdownBetween('00:36', '00:38');
});

test('a weekly limit ends the turn for days: a busy MCP server does not delay the shutdown', async () => {
  // Real night, 16 Nov: a limit hit at 04:47 and an MCP server kept the session "Background"
  // for 20 more minutes before the countdown.
  const night = new Night();
  night
    .at('23:00', () => start(night))
    .working(100, '23:00', '00:00')
    .at('00:00', () => {
      night.setHelperCpu(100, 0.4);
      night.apiError(100, "You've hit your weekly limit · resets Nov 19, 6:20am (Asia/Bangkok)");
    });
  await night.run();
  night.expectShutdownBetween('00:30', '00:32');
});

test('a background PowerShell polling loop waiting for CI is waited out, then Claude carries on', async () => {
  const night = new Night();
  night
    .at('23:00', () => start(night))
    .working(100, '23:00', '23:10')
    .at('23:10', () => {
      night.backgroundWait(
        100,
        '$deadline = (Get-Date).AddHours(2); do { Start-Sleep 30; $s = gh run view 1 --json status } until ($s -match "completed" -or (Get-Date) -gt $deadline)',
      );
      night.reply(100);
    })
    .at('00:30', () => {
      night.backgroundEnd(100); // CI finished: Claude is told and carries on
      night.prompt(100);
    })
    .working(100, '00:30', '00:40')
    .at('00:40', () => night.reply(100));
  await night.run();
  night.expectNoCountdownBefore('00:40');
  night.expectShutdownBetween('01:10', '01:12');
});

// ---- Remote Control (claude rc) ------------------------------------------------------------

const startRemote = (night: Night, pid = 100, project = 'app'): void => {
  night.openRemote(pid, project);
  night.prompt(pid);
};

test('Remote Control: Claude watches its PR and ends its turn; CI results wake it until it is green', async () => {
  // Claude is told to end its turn and let PR events wake it, not to poll. Before this was read,
  // the PC shut down at 00:00, before the first CI result came in.
  const night = new Night();
  night
    .at('23:00', () => startRemote(night))
    .working(100, '23:00', '23:30')
    .at('23:30', () => {
      night.remoteCall(100, 'subscribe_pr_activity', { owner: 'me', repo: 'app', pullNumber: 7 }, 'Subscribed to me/app#7.');
      night.reply(100);
    })
    .at('00:05', () => night.prompt(100)) // CI failed: the event starts a turn
    .working(100, '00:05', '00:20')
    .at('00:20', () => night.reply(100)) // a fix is pushed
    .at('00:45', () => night.prompt(100)) // CI passed
    .working(100, '00:45', '00:47')
    .at('00:47', () => night.reply(100));
  await night.run();
  night.expectNoCountdownBefore('01:47'); // an hour after the last activity
  night.expectShutdownBetween('02:17', '02:19');
});

test('Remote Control: a reminder sent with send_later keeps the PC on until it arrives', async () => {
  const night = new Night();
  night
    .at('23:00', () => startRemote(night))
    .working(100, '23:00', '23:30')
    .at('23:30', () => {
      night.remoteCall(100, 'send_later', { message: 'check the deploy', delay_minutes: 90 }, '{"trigger_id":"trig_01R"}');
      night.reply(100);
    })
    .at('01:00', () => night.prompt(100)) // the reminder arrives as a new turn
    .working(100, '01:00', '01:10')
    .at('01:10', () => night.reply(100));
  await night.run();
  night.expectNoCountdownBefore('01:10');
  night.expectShutdownBetween('01:40', '01:42');
});

test('Remote Control: an hourly scheduled task keeps the PC on until it is turned off', async () => {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone; // whole hours wherever the test runs
  const night = new Night();
  night
    .at('23:00', () => startRemote(night))
    .working(100, '23:00', '23:20')
    .at('23:20', () => {
      const input = { name: 'check CI', prompt: 'check CI', initiation: 'human_request', cron_expression: `CRON_TZ=${zone} 0 * * * *` };
      night.remoteCall(100, 'create_trigger', input, '{"trigger":{"id":"trig_01H","enabled":true}}');
      night.reply(100);
    })
    .at('00:00', () => night.prompt(100))
    .working(100, '00:00', '00:06')
    .at('00:06', () => {
      night.remoteCall(100, 'update_trigger', { trigger_id: 'trig_01H', enabled: false }, 'Updated.');
      night.reply(100);
    });
  await night.run();
  night.expectNoCountdownBefore('00:06');
  night.expectShutdownBetween('00:36', '00:38');
});

test('Remote Control: a scheduled task for tomorrow morning does not keep the PC on tonight', async () => {
  const night = new Night();
  night
    .at('23:00', () => startRemote(night))
    .working(100, '23:00', '23:30')
    .at('23:30', () => {
      const input = { name: 'standup notes', prompt: 'write the notes', initiation: 'human_request', run_once_at: new Date(T('09:00')).toISOString() };
      night.remoteCall(100, 'create_trigger', input, '{"trigger":{"id":"trig_01M"}}');
      night.reply(100);
    });
  await night.run();
  night.expectShutdownBetween('00:00', '00:02');
});

test('Remote Control: a permission prompt on the phone (status "waiting") counts as finished after 5 minutes', async () => {
  const night = new Night();
  night
    .at('23:00', () => startRemote(night))
    .working(100, '23:00', '00:00')
    .at('00:00', () => night.promptWaiting(100, 'permission prompt'));
  await night.run();
  night.expectNoCountdownBefore('00:15');
  night.expectShutdownBetween('00:35', '00:37');
});

test('a 5-hour limit: the PC stays on until it resets, Claude continues, and the work is finished', async () => {
  // Real night, 28 Dec: the limit hit at 22:00, reset at 23:40, and Claude went on by itself at 23:41.
  const night = new Night();
  night
    .at('23:00', () => start(night))
    .working(100, '23:00', '23:30')
    .at('23:30', () => night.usageLimit(100, T('03:40')))
    .at('03:41', () => night.prompt(100)) // "I hit my usage limit ... it has reset now. Please continue"
    .working(100, '03:41', '04:30')
    .at('04:30', () => night.reply(100));
  await night.run();
  night.expectNoCountdownBefore('04:40');
  night.expectShutdownBetween('05:00', '05:02');
});

test('a 5-hour limit that nothing continues after: shutdown soon after the reset', async () => {
  const night = new Night();
  night
    .at('23:00', () => start(night))
    .at('23:30', () => night.usageLimit(100, T('01:40')));
  await night.run();
  night.expectShutdownBetween('02:15', '02:17'); // reset, 5 min of grace, 10 to confirm, 20 of countdown
});

test('a /loop or wake-up is not lost behind a big model request', async () => {
  const night = new Night();
  night
    .at('23:00', () => start(night))
    .at('23:05', () => night.cronCreate(100, 'ab12', '0 * * * *'))
    .at('23:06', () => night.bigRequest(100))
    .at('23:07', () => night.reply(100));
  // The hourly run works for 5 minutes each time, until 04:00.
  for (const run of ['00:00', '01:00', '02:00', '03:00']) {
    night.at(run, () => night.prompt(100)).at(run.replace(':00', ':04'), () => night.bigRequest(100)).at(run.replace(':00', ':05'), () => night.reply(100));
  }
  night.at('04:00', () => night.prompt(100)).at('04:05', () => night.cronDelete(100, 'ab12'));
  await night.run();
  night.expectNoCountdownBefore('04:14');
  night.expectShutdownBetween('04:35', '04:37');
});

test('a /loop stopped in Claude\'s own window: given up once a run does not come', async () => {
  const night = new Night();
  night
    .at('23:00', () => start(night))
    .at('23:05', () => night.cronCreate(100, 'ab12', '0 * * * *'))
    .at('00:00', () => night.prompt(100))
    .at('00:05', () => night.reply(100)); // then stopped with Esc: nothing in the transcript says so
  await night.run();
  night.expectShutdownBetween('02:05', '02:07'); // the 01:00 run, 35 min of grace, 10 + 20
});

test('an MCP tool the server runs as a background task is waited for, though no process shows it', async () => {
  const night = new Night({}, '2.1.358');
  night
    .at('23:00', () => start(night))
    .at('23:10', () => {
      night.mcpTaskStart(100, 'm4x81c');
      night.reply(100);
    })
    .at('01:20', () => night.taskEnds(100, 'm4x81c'))
    .at('01:25', () => night.reply(100));
  await night.run();
  night.expectNoCountdownBefore('01:35');
  night.expectShutdownBetween('01:55', '01:57');
});

test('a background command this app cannot find (Claude Code changed its shells) still keeps the PC on', async () => {
  const night = new Night({}, '2.1.400');
  night
    .at('23:00', () => start(night))
    .at('23:10', () => {
      night.hiddenBackgroundStart(100, 'b77k');
      night.reply(100);
    })
    .at('01:50', () => night.taskEnds(100, 'b77k'))
    .at('01:55', () => night.reply(100));
  await night.run();
  night.expectNoCountdownBefore('02:05');
  night.expectShutdownBetween('02:25', '02:27');
});

// ---- the log: which chat finished when ------------------------------------------------------

test('the log says when each chat finished, also while another one is still working', async () => {
  const night = new Night();
  night
    .at('23:00', () => {
      start(night, 100, 'short');
      start(night, 200, 'tests');
      start(night, 300, 'long');
      start(night, 500, 'server');
      night.open(400, 'untouched'); // did nothing tonight: not in the log
    })
    .working(100, '23:00', '23:40')
    .at('23:40', () => night.reply(100))
    .at('23:10', () => {
      night.pipedBackgroundStart(200, 'node smoke-test.js', 0);
      night.reply(200); // its turn is over, but its test goes on without a sound
    })
    .at('01:20', () => night.backgroundEnd(200))
    .at('23:12', () => {
      night.pipedBackgroundStart(500, 'node server.js', 0, { listening: true });
      night.reply(500);
    })
    .working(300, '23:00', '02:00')
    .at('02:00', () => night.reply(300));
  await night.run();
  assert.deepEqual(night.chatLog(), [
    '23:32 Chat “server” is over: Only a server or detached program is left, idle for 20 min (bash.exe, node.exe)',
    '23:40 Chat “short” finished at 23:40',
    '01:20 Chat “tests” finished at 01:20',
    '02:00 Chat “long” finished at 02:00',
  ]);
  // The quiet server counts for 20 more minutes once nothing else is going on.
  night.expectShutdownBetween('02:50', '02:52');
});

test('the log tells a chat that was given up, one that went on and one that was closed from a finished one', async () => {
  const night = new Night({}, '2.1.358');
  night
    .at('23:00', () => {
      start(night, 100, 'asks');
      start(night, 200, 'again');
      start(night, 300, 'closed');
    })
    .working(100, '23:00', '23:30')
    .at('23:30', () => night.promptWaiting(100, 'permission prompt'))
    .at('23:20', () => night.reply(200))
    .at('00:10', () => night.prompt(200))
    .working(200, '00:10', '01:00')
    .at('01:00', () => night.reply(200))
    .working(300, '23:00', '23:50')
    .at('23:50', () => night.crash(300));
  await night.run();
  assert.deepEqual(night.chatLog(), [
    '23:20 Chat “again” finished at 23:20',
    '23:35 Chat “asks” is over: Waited over 5 min for you to allow Bash, so it counts as finished',
    '23:50 Chat “closed” was closed',
    '00:10 Chat “again” is working again',
    '01:00 Chat “again” finished at 01:00',
  ]);
});
