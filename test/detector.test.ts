import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ClaudeDetector } from '../src/main/detector/claude';
import type { ProcInfo, ProcessSnapshot, SnapshotSource } from '../src/main/detector/processes';
import { msToFiletime } from '../src/main/detector/tree';
import { render } from '../src/shared/i18n';
import { DEFAULT_SETTINGS } from '../src/shared/settings';
import type { DetectionResult } from '../src/shared/types';

const BASH_TOOL =
  '"C:\\Program Files\\Git\\bin\\bash.exe" -c "source /c/Users/me/.claude/shell-snapshots/snapshot-bash-1.sh && eval \'npm test\'"';
const MCP_SERVER = 'C:\\Users\\me\\.pencil\\mcp\\out\\mcp-server-windows-x64.exe';
const MIN = 60_000;
const HOUR = 60 * MIN;
const START = 1_800_000_000_000;
const settings = { ...DEFAULT_SETTINGS };

interface FakeSession {
  pid: number;
  sessionId: string;
  status?: string;
  procStart?: string;
  cwd?: string;
  statusUpdatedAt?: number;
  waitingFor?: string;
  entrypoint?: string;
  version?: string;
  bridgeSessionId?: string;
}

const tempDir = (prefix: string): string => mkdtempSync(path.join(os.tmpdir(), prefix));

function claudeDir(sessions: FakeSession[], transcripts: Record<string, string[]> = {}): string {
  const dir = tempDir('cas-claude-');
  mkdirSync(path.join(dir, 'sessions'));
  for (const s of sessions) writeFileSync(path.join(dir, 'sessions', `${s.pid}.json`), JSON.stringify(s));
  writeFileSync(path.join(dir, 'sessions', '11.0123abcd.key'), 'not a session file');
  for (const [sessionId, lines] of Object.entries(transcripts)) {
    const project = path.join(dir, 'projects', 'C--work-app');
    mkdirSync(project, { recursive: true });
    writeFileSync(path.join(project, `${sessionId}.jsonl`), `${lines.join('\n')}\n`);
  }
  return dir;
}

class FakeSnapshotter {
  calls = 0;
  constructor(private readonly procs: () => ProcInfo[]) {}
  async take(): Promise<ProcessSnapshot> {
    this.calls++;
    return { at: 1_000_000 + this.calls * 2_000, procs: this.procs() };
  }
}

const claudeProc = (pid: number, created = 5_000): ProcInfo => ({
  pid,
  ppid: 1,
  name: 'claude.exe',
  created,
  cpuTicks: 0,
  ioBytes: 0,
  cmd: 'claude.exe --output-format stream-json',
});
const child = (pid: number, ppid: number, name: string, cmd: string, created = 6_000): ProcInfo => ({
  pid,
  ppid,
  name,
  created,
  cpuTicks: 0,
  ioBytes: 0,
  cmd,
});

function detector(dir: string, snapshotter: SnapshotSource, alive: number[]): ClaudeDetector {
  return new ClaudeDetector({
    claudeDir: () => dir,
    snapshotter,
    tempRoot: tempDir('cas-tmp-'),
    isPidAlive: (pid) => alive.includes(pid),
    sleep: async () => {},
  });
}

/** A detector on a simulated clock; the fake 2 s sleep between snapshots moves the clock too. */
function clocked(dir: string, procs: () => ProcInfo[], alive: number[], tempRoot = tempDir('cas-tmp-')) {
  const state = { clock: START };
  const d = new ClaudeDetector({
    claudeDir: () => dir,
    snapshotter: { take: async () => ({ at: state.clock, procs: procs() }) },
    tempRoot,
    now: () => state.clock,
    isPidAlive: (pid) => alive.includes(pid),
    sleep: async (ms) => {
      state.clock += ms;
    },
  });
  /** Polls every 30 s for `minutes`, returning the last result. */
  const pollFor = async (minutes: number): Promise<DetectionResult> => {
    let r = await d.detect(settings);
    for (let i = 1; i < minutes * 2; i++) {
      state.clock += 30_000;
      r = await d.detect(settings);
    }
    return r;
  };
  return { state, d, pollFor };
}

// ---- basics ------------------------------------------------------------------------------

test('one busy session is enough: no process snapshot is taken', async () => {
  const now = Date.now();
  const dir = claudeDir([
    { pid: 11, sessionId: 'a', status: 'busy', procStart: '5000', statusUpdatedAt: now },
    { pid: 12, sessionId: 'b', status: 'idle', procStart: '5000', statusUpdatedAt: now },
  ]);
  const snap = new FakeSnapshotter(() => [claudeProc(11), claudeProc(12)]);
  const r = await detector(dir, snap, [11, 12]).detect(settings);
  assert.equal(r.aggregate, 'busy');
  assert.equal(r.usedProcessSnapshot, false);
  assert.equal(snap.calls, 0);
  assert.equal(r.sessions.length, 2);
  assert.equal(r.sessions[0]!.pid, 11); // blocking sessions first
});

test('all idle: processes are checked, with a second snapshot only for the first baseline', async () => {
  const dir = claudeDir([{ pid: 11, sessionId: 'a', status: 'idle', procStart: '5000', statusUpdatedAt: Date.now() }]);
  const snap = new FakeSnapshotter(() => [claudeProc(11), child(20, 11, 'mcp-server-windows-x64.exe', MCP_SERVER)]);
  const d = detector(dir, snap, [11]);
  const first = await d.detect(settings);
  assert.equal(first.aggregate, 'idle');
  assert.equal(first.usedProcessSnapshot, true);
  assert.equal(snap.calls, 2);
  assert.equal(first.sessions[0]!.helperCpuPercent, 0);
  await d.detect(settings);
  assert.equal(snap.calls, 3);
});

test('an idle session with a background tool shell keeps the machine on', async () => {
  const dir = claudeDir([{ pid: 11, sessionId: 'a', status: 'idle', procStart: '5000', statusUpdatedAt: Date.now() }]);
  const snap = new FakeSnapshotter(() => [claudeProc(11), child(21, 11, 'bash.exe', BASH_TOOL), child(22, 21, 'node.exe', 'node test.js')]);
  const r = await detector(dir, snap, [11]).detect(settings);
  assert.equal(r.aggregate, 'busy');
  assert.equal(r.sessions[0]!.verdict, 'tool');
  assert.deepEqual(r.sessions[0]!.toolProcesses, ['bash.exe', 'node.exe']);
});

test('processes that do not count as work are still reported, so the log can show them', async () => {
  const dir = claudeDir([{ pid: 11, sessionId: 'a', status: 'idle', procStart: '5000', statusUpdatedAt: Date.now() }]);
  const snap = new FakeSnapshotter(() => [claudeProc(11), child(21, 11, 'mcp-server.exe', MCP_SERVER)]);
  const r = await detector(dir, snap, [11]).detect(settings);
  assert.equal(r.aggregate, 'idle');
  assert.deepEqual(r.sessions[0]!.otherProcesses, ['mcp-server.exe']);
});

test('session files left by exited or replaced processes are ignored', async () => {
  const dir = claudeDir([
    { pid: 11, sessionId: 'dead', status: 'busy', procStart: '5000', statusUpdatedAt: Date.now() },
    // Busy but silent for 3 hours, and PID 12 now belongs to a process started just now.
    { pid: 12, sessionId: 'reused', status: 'busy', procStart: '5000', statusUpdatedAt: Date.now() - 3 * HOUR },
  ]);
  const snap = new FakeSnapshotter(() => [claudeProc(12, msToFiletime(Date.now()))]);
  const r = await detector(dir, snap, [12]).detect(settings);
  assert.equal(r.aggregate, 'idle');
  assert.equal(r.sessions.length, 0);
});

test('a live session whose process identity does not add up keeps the PC on (never guessed idle)', async () => {
  // procStart does not match, yet the process is older than the file: no evidence of PID reuse.
  const dir = claudeDir([{ pid: 11, sessionId: 'a', status: 'idle', procStart: '5000', statusUpdatedAt: Date.now() }]);
  const r = await detector(dir, new FakeSnapshotter(() => [claudeProc(11, 99_000_000_000)]), [11]).detect(settings);
  assert.equal(r.aggregate, 'busy');
  assert.equal(r.sessions[0]!.reason.code, 'reason.identityUnsure');
});

test('status "shell" with a shell we do not recognise: judged by its I/O, then hung once it is quiet', async () => {
  const dir = claudeDir([{ pid: 11, sessionId: 'a', status: 'shell', procStart: '5000', statusUpdatedAt: START }]);
  let io = 0;
  const download = (): ProcInfo => ({ ...child(21, 11, 'bash.exe', 'bash.exe -c "curl -O big.iso"'), ioBytes: io });
  const { state, d, pollFor } = clocked(dir, () => [claudeProc(11), download()], [11]);
  let r = await d.detect(settings);
  for (let i = 0; i < 40; i++) {
    io += 1_000_000; // about 33 KB/s
    state.clock += 30_000;
    r = await d.detect(settings);
  }
  assert.equal(r.sessions[0]!.verdict, 'tool');
  assert.equal(r.aggregate, 'busy');
  r = await pollFor(21); // finished, but the shell stays open doing nothing
  assert.equal(r.sessions[0]!.verdict, 'stalled');
  assert.equal(r.aggregate, 'idle');
});

test('a missing sessions folder gives unknown', async () => {
  const r = await detector(path.join(os.tmpdir(), 'cas-does-not-exist-123'), new FakeSnapshotter(() => []), []).detect(settings);
  assert.equal(r.aggregate, 'unknown');
  assert.equal(r.error?.code, 'error.noSessionsDir');
  assert.match(render('en', r.error!), /Folder not found: .*cas-does-not-exist-123/);
});

test('a failing process snapshot gives unknown, never idle', async () => {
  const dir = claudeDir([{ pid: 11, sessionId: 'a', status: 'idle', procStart: '5000', statusUpdatedAt: Date.now() }]);
  const failing = {
    take: async (): Promise<ProcessSnapshot> => {
      throw new Error('powershell timed out');
    },
  };
  const r = await detector(dir, failing, [11]).detect(settings);
  assert.equal(r.aggregate, 'unknown');
  assert.equal(r.error?.code, 'error.snapshot');
  assert.match(render('en', r.error!), /^Cannot read the process list: powershell timed out/);
});

test('an unreadable session file for a live process gives unknown', async () => {
  const dir = claudeDir([]);
  writeFileSync(path.join(dir, 'sessions', '13.json'), '{"pid":13,"sessionId":');
  const r = await detector(dir, new FakeSnapshotter(() => []), [13]).detect(settings);
  assert.equal(r.aggregate, 'unknown');
});

test('without a status field the transcript decides', async () => {
  const running = JSON.stringify({ type: 'assistant', message: { stop_reason: 'tool_use', content: [] } });
  const ended = JSON.stringify({ type: 'system', subtype: 'stop_hook_summary' });
  const dirRunning = claudeDir([{ pid: 11, sessionId: 'c', procStart: '5000', cwd: 'C:\\work\\app' }], { c: [running] });
  const busy = await detector(dirRunning, new FakeSnapshotter(() => [claudeProc(11)]), [11]).detect(settings);
  assert.equal(busy.aggregate, 'busy');
  assert.equal(busy.sessions[0]!.transcriptState, 'running');

  const dirEnded = claudeDir([{ pid: 11, sessionId: 'c', procStart: '5000', cwd: 'C:\\work\\app' }], { c: [running, ended] });
  const idle = await detector(dirEnded, new FakeSnapshotter(() => [claudeProc(11)]), [11]).detect(settings);
  assert.equal(idle.aggregate, 'idle');
});

// ---- cost control -------------------------------------------------------------------------

test('files-only checks never take a process snapshot and mark an unverified idle result as partial', async () => {
  const snap = new FakeSnapshotter(() => [claudeProc(11)]);
  const idleDir = claudeDir([{ pid: 11, sessionId: 'a', status: 'idle', procStart: '5000', statusUpdatedAt: Date.now() }]);
  const idle = await detector(idleDir, snap, [11]).detect(settings, { skipProcesses: true });
  assert.equal(snap.calls, 0);
  assert.equal(idle.partial, true);
  assert.equal(idle.aggregate, 'idle');

  // A clearly busy session needs no process check, so that result is complete.
  const busyDir = claudeDir([{ pid: 11, sessionId: 'a', status: 'busy', procStart: '5000', statusUpdatedAt: Date.now() }]);
  const busy = await detector(busyDir, snap, [11]).detect(settings, { skipProcesses: true });
  assert.equal(busy.partial, undefined);
  assert.equal(busy.aggregate, 'busy');
});

test('the process snapshot is asked only for the live session processes', async () => {
  const now = Date.now();
  const dir = claudeDir([
    { pid: 11, sessionId: 'a', status: 'idle', procStart: '5000', statusUpdatedAt: now },
    { pid: 12, sessionId: 'b', status: 'idle', procStart: '5000', statusUpdatedAt: now },
    { pid: 13, sessionId: 'dead', status: 'idle', procStart: '5000', statusUpdatedAt: now },
  ]);
  const asked: number[][] = [];
  let calls = 0;
  const snap = {
    take: async (roots: readonly number[]): Promise<ProcessSnapshot> => {
      asked.push([...roots].sort());
      return { at: 1_000_000 + ++calls * 2_000, procs: [claudeProc(11), claudeProc(12)] };
    },
  };
  await detector(dir, snap, [11, 12]).detect(settings);
  assert.deepEqual(asked[0], [11, 12]);
});

test('hundreds of finished subagents and fresh tool-results do not count; one running subagent does', async () => {
  const done = JSON.stringify({ type: 'system', subtype: 'stop_hook_summary' });
  const dir = claudeDir([{ pid: 11, sessionId: 's', status: 'idle', procStart: '5000', cwd: 'C:\\work\\app', statusUpdatedAt: START }], { s: [done] });
  const sessionDir = path.join(dir, 'projects', 'C--work-app', 's');
  const subagents = path.join(sessionDir, 'subagents');
  mkdirSync(subagents, { recursive: true });
  const ended = JSON.stringify({ type: 'assistant', message: { stop_reason: 'end_turn', content: [] } });
  for (let i = 0; i < 300; i++) {
    const file = path.join(subagents, `agent-${i}.jsonl`);
    writeFileSync(file, `${ended}\n`);
    utimesSync(file, new Date(START - 20 * MIN), new Date(START - 20 * MIN));
  }
  mkdirSync(path.join(sessionDir, 'tool-results'));
  const toolResult = path.join(sessionDir, 'tool-results', 'out.txt');
  writeFileSync(toolResult, 'large tool output');
  utimesSync(toolResult, new Date(START - 10_000), new Date(START - 10_000)); // 10 s ago
  const { state, d } = clocked(dir, () => [claudeProc(11)], [11]);
  assert.equal((await d.detect(settings)).aggregate, 'idle');

  const live = path.join(subagents, 'agent-live.jsonl');
  writeFileSync(live, `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] } })}\n`);
  utimesSync(live, new Date(START - 10 * MIN), new Date(START - 10 * MIN));
  state.clock += 30_000;
  assert.equal((await d.detect(settings)).sessions[0]!.verdict, 'background');
});

// ---- hung, quiet and sleeping background commands -----------------------------------------

test('a shell with nothing under it counts as hung after 20 quiet minutes; CPU use wakes it up', async () => {
  const dir = claudeDir([{ pid: 11, sessionId: 'a', status: 'idle', procStart: '5000', statusUpdatedAt: START }]);
  let cpu = 0;
  const { state, d, pollFor } = clocked(dir, () => [claudeProc(11), { ...child(21, 11, 'bash.exe', BASH_TOOL), cpuTicks: cpu }], [11]);
  assert.equal((await pollFor(19)).sessions[0]!.verdict, 'tool');
  const hung = await pollFor(2);
  assert.equal(hung.sessions[0]!.verdict, 'stalled');
  assert.equal(hung.aggregate, 'idle');

  cpu += 10_000_000; // 1 s of CPU within the next 30 s = 3.3 %
  state.clock += 30_000;
  assert.equal((await d.detect(settings)).sessions[0]!.verdict, 'tool');
});

test('output written by a background task counts as activity', async () => {
  const dir = claudeDir([{ pid: 11, sessionId: 'a', status: 'idle', procStart: '5000', statusUpdatedAt: START }]);
  const temp = tempDir('cas-tmp-');
  const tasks = path.join(temp, '75999069b0a08cfc', 'a', 'tasks');
  mkdirSync(tasks, { recursive: true });
  const output = path.join(tasks, 'b1.output');
  writeFileSync(output, 'starting\n');
  utimesSync(output, new Date(START), new Date(START));
  const { state, d, pollFor } = clocked(dir, () => [claudeProc(11), child(21, 11, 'bash.exe', BASH_TOOL)], [11], temp);
  assert.equal((await pollFor(21)).sessions[0]!.verdict, 'stalled');

  appendFileSync(output, 'still going\n');
  state.clock += 30_000;
  utimesSync(output, new Date(state.clock), new Date(state.clock));
  assert.equal((await d.detect(settings)).sessions[0]!.verdict, 'tool');
});

test('a timed sleep keeps waiting until it should end, then counts as hung after 3 quiet hours', async () => {
  const dir = claudeDir([{ pid: 11, sessionId: 'a', status: 'idle', procStart: '5000', statusUpdatedAt: START }]);
  const procs = (): ProcInfo[] => [
    claudeProc(11),
    child(21, 11, 'bash.exe', BASH_TOOL),
    child(22, 21, 'sleep.exe', 'C:\\Program Files\\Git\\usr\\bin\\sleep.exe 3600', msToFiletime(START)),
  ];
  const { pollFor } = clocked(dir, procs, [11]);
  assert.equal((await pollFor(59)).sessions[0]!.verdict, 'tool');
  assert.equal((await pollFor(170)).sessions[0]!.verdict, 'tool'); // sleep ended ~61 min, quiet < 3 h
  assert.equal((await pollFor(15)).sessions[0]!.verdict, 'stalled');
});

// ---- waiting for the user, subagents, scheduled wake-ups ----------------------------------

test('an unanswered Bash call with no shell is a permission prompt: waits 5 minutes, then counts as finished', async () => {
  const prompt = JSON.stringify({ type: 'user', timestamp: new Date(START).toISOString(), message: { role: 'user', content: 'go' } });
  const bash = JSON.stringify({
    type: 'assistant',
    timestamp: new Date(START).toISOString(),
    message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'npm publish' } }] },
  });
  const dir = claudeDir([{ pid: 11, sessionId: 'p', status: 'busy', procStart: '5000', cwd: 'C:\\work\\app', statusUpdatedAt: START }], {
    p: [prompt, bash],
  });
  const { state, d } = clocked(dir, () => [claudeProc(11)], [11]);

  state.clock = START + 30_000; // the shell may still be starting
  assert.equal((await d.detect(settings)).sessions[0]!.verdict, 'working');
  state.clock = START + 2 * MIN;
  const waiting = await d.detect(settings);
  assert.equal(waiting.sessions[0]!.verdict, 'waiting');
  assert.equal(waiting.aggregate, 'busy');
  state.clock = START + 6 * MIN;
  const late = await d.detect(settings);
  assert.equal(late.sessions[0]!.verdict, 'stalled');
  assert.equal(late.aggregate, 'idle');
});

test('a subagent still mid-turn keeps an idle session busy', async () => {
  const done = JSON.stringify({ type: 'system', subtype: 'stop_hook_summary' });
  const dir = claudeDir([{ pid: 11, sessionId: 's', status: 'idle', procStart: '5000', cwd: 'C:\\work\\app', statusUpdatedAt: START }], { s: [done] });
  const subagents = path.join(dir, 'projects', 'C--work-app', 's', 'subagents');
  mkdirSync(subagents, { recursive: true });
  const agent = path.join(subagents, 'agent-a1.jsonl');
  writeFileSync(agent, `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] } })}\n`);
  utimesSync(agent, new Date(START - 10 * MIN), new Date(START - 10 * MIN));
  const { state, d } = clocked(dir, () => [claudeProc(11)], [11]);
  const busy = await d.detect(settings);
  assert.equal(busy.sessions[0]!.verdict, 'background');
  assert.equal(busy.aggregate, 'busy');
  state.clock = START + 50 * MIN; // silent for an hour: stuck or killed
  assert.equal((await d.detect(settings)).aggregate, 'idle');
});

test('a scheduled wake-up keeps an idle session on until it is due', async () => {
  const iso = new Date(START).toISOString();
  const lines = [
    JSON.stringify({
      type: 'assistant',
      timestamp: iso,
      message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'w1', name: 'ScheduleWakeup', input: { delaySeconds: 1800 } }] },
    }),
    JSON.stringify({ type: 'user', timestamp: iso, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'w1', content: 'scheduled' }] } }),
    JSON.stringify({ type: 'assistant', timestamp: iso, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'see you' }] } }),
  ];
  const dir = claudeDir([{ pid: 11, sessionId: 'w', status: 'idle', procStart: '5000', cwd: 'C:\\work\\app', statusUpdatedAt: START }], { w: lines });
  const { state, d } = clocked(dir, () => [claudeProc(11)], [11]);
  state.clock = START + 10 * MIN;
  const scheduled = await d.detect(settings);
  assert.equal(scheduled.sessions[0]!.verdict, 'scheduled');
  assert.equal(scheduled.aggregate, 'busy');
  state.clock = START + 36 * MIN; // due at +30 min, plus 5 min grace
  assert.equal((await d.detect(settings)).aggregate, 'idle');
});

// ---- formats this app does not know (Claude Code updated?) ------------------------------

test('an unknown session status keeps the PC on and says why', async () => {
  const dir = claudeDir([{ pid: 11, sessionId: 'a', status: 'thinking', procStart: '5000', statusUpdatedAt: Date.now() }]);
  const r = await detector(dir, new FakeSnapshotter(() => [claudeProc(11)]), [11]).detect(settings);
  assert.equal(r.aggregate, 'busy');
  assert.equal(r.sessions[0]!.reason.code, 'reason.unknownStatus');
  assert.equal(r.error?.code, 'error.unknownStatus');
  assert.match(render('en', r.error!), /Unknown session status "thinking": not shutting down/);
});

test('no session file, but a transcript still mid-turn: never idle (status files may have moved)', async () => {
  const running = JSON.stringify({ type: 'assistant', message: { stop_reason: 'tool_use', content: [] } });
  const ended = JSON.stringify({ type: 'assistant', message: { stop_reason: 'end_turn', content: [] } });
  const snapshotter = new FakeSnapshotter(() => []);

  const working = claudeDir([], { '1234abcd-0000': [ended, running] });
  const r = await detector(working, snapshotter, []).detect(settings);
  assert.equal(r.aggregate, 'unknown');
  assert.equal(r.error?.code, 'error.noStatusFile');
  assert.match(render('en', r.error!), /Session 1234abcd is mid-turn but has no status file/);

  // A finished transcript, or one mid-turn but silent for longer than "max silence": no sessions.
  assert.equal((await detector(claudeDir([], { s: [running, ended] }), snapshotter, []).detect(settings)).aggregate, 'idle');
  const old = claudeDir([], { s: [running] });
  const oldFile = path.join(old, 'projects', 'C--work-app', 's.jsonl');
  const longAgo = (Date.now() - 50 * MIN) / 1000;
  utimesSync(oldFile, longAgo, longAgo);
  assert.equal((await detector(old, snapshotter, []).detect(settings)).aggregate, 'idle');

  // A crashed session leaves its file behind: that explains its transcript, so it is not a sign.
  const crashed = claudeDir([{ pid: 12, sessionId: 'crashed', status: 'busy', procStart: '5000' }], { crashed: [running] });
  assert.equal((await detector(crashed, snapshotter, []).detect(settings)).aggregate, 'idle');

  // Display-only checks (not watching) skip the scan.
  assert.equal((await detector(working, snapshotter, []).detect(settings, { skipProcesses: true })).aggregate, 'idle');
});

test('a busy session that moved into a worktree is judged by the transcript Claude writes now', async () => {
  // Real case: status file cwd = worktree; the copy there stopped hours ago ("relocated"), while
  // the live copy under the original folder is written every few seconds. Not "stuck".
  const worktree = 'C:\work\app\.claude\worktrees\feature';
  const dir = claudeDir([{ pid: 11, sessionId: 'w', status: 'busy', procStart: '5000', cwd: worktree, statusUpdatedAt: Date.now() - 4 * HOUR }]);
  const old = path.join(dir, 'projects', 'C--work-app--claude-worktrees-feature');
  mkdirSync(old, { recursive: true });
  writeFileSync(path.join(old, 'w.jsonl'), `${JSON.stringify({ type: 'assistant', message: { stop_reason: 'end_turn', content: [] } })}\n${JSON.stringify({ type: 'relocated', relocatedCwd: worktree, sessionId: 'w' })}\n`);
  const longAgo = (Date.now() - 4 * HOUR) / 1000;
  utimesSync(path.join(old, 'w.jsonl'), longAgo, longAgo);
  const live = path.join(dir, 'projects', 'C--work-app');
  mkdirSync(live, { recursive: true });
  writeFileSync(path.join(live, 'w.jsonl'), `${JSON.stringify({ type: 'assistant', message: { stop_reason: 'tool_use', content: [] } })}\n`);

  const r = await detector(dir, new FakeSnapshotter(() => [claudeProc(11)]), [11]).detect(settings);
  assert.equal(r.sessions[0]!.verdict, 'working');
  assert.equal(r.sessions[0]!.transcriptState, 'running');
  assert.equal(r.aggregate, 'busy');
});

test('background task output in any of the session\'s temp folders counts (one per project folder)', async () => {
  const dir = claudeDir([{ pid: 11, sessionId: 'a', status: 'idle', procStart: '5000', statusUpdatedAt: START }]);
  const temp = tempDir('cas-tmp-');
  const stale = path.join(temp, '0000aaaa', 'a', 'tasks'); // listed first, quiet
  const active = path.join(temp, 'ffff9999', 'a', 'tasks');
  mkdirSync(stale, { recursive: true });
  mkdirSync(active, { recursive: true });
  writeFileSync(path.join(stale, 'old.output'), 'done\n');
  utimesSync(path.join(stale, 'old.output'), new Date(START - HOUR), new Date(START - HOUR));
  const output = path.join(active, 'b1.output');
  writeFileSync(output, 'starting\n');
  utimesSync(output, new Date(START), new Date(START));
  const { state, d, pollFor } = clocked(dir, () => [claudeProc(11), child(21, 11, 'bash.exe', BASH_TOOL)], [11], temp);
  assert.equal((await pollFor(21)).sessions[0]!.verdict, 'stalled');

  state.clock += 30_000;
  utimesSync(output, new Date(state.clock), new Date(state.clock));
  assert.equal((await d.detect(settings)).sessions[0]!.verdict, 'tool');
});

test('a session that cannot be matched to its process also shows a warning', async () => {
  const dir = claudeDir([{ pid: 11, sessionId: 'a', status: 'idle', procStart: '5000', statusUpdatedAt: Date.now() }]);
  const r = await detector(dir, new FakeSnapshotter(() => [claudeProc(11, 99_000_000_000)]), [11]).detect(settings);
  assert.equal(r.aggregate, 'busy');
  assert.equal(r.error?.code, 'error.identityUnsure');
  assert.match(render('en', r.error!), /Cannot match session 11 to its process/);
});

test('a process started after the turn ended (an async hook) is watched like a command', async () => {
  const dir = claudeDir([{ pid: 11, sessionId: 'a', status: 'idle', procStart: '5000', statusUpdatedAt: START }]);
  const hook = child(31, 11, 'node.exe', 'node hooks/wait-for-ci.js', msToFiletime(START + MIN));
  const { pollFor } = clocked(dir, () => [claudeProc(11), hook], [11]);
  assert.equal((await pollFor(10)).sessions[0]!.verdict, 'tool');
  assert.equal((await pollFor(12)).sessions[0]!.verdict, 'stalled'); // quiet for 20 minutes: hung
});

test('time spent asleep is not silence: a quiet busy session just after waking is still working', async () => {
  const dir = claudeDir([{ pid: 11, sessionId: 'a', status: 'busy', procStart: '5000', statusUpdatedAt: Date.now() - 3 * HOUR }]);
  const d = detector(dir, new FakeSnapshotter(() => [claudeProc(11)]), [11]);
  assert.equal((await d.detect(settings)).sessions[0]!.verdict, 'stalled');
  assert.equal((await d.detect(settings, { activeSince: Date.now() - 5 * MIN })).sessions[0]!.verdict, 'working');
});


test('a background polling loop keeps its own shell active; a later process is not covered by it', async () => {
  const at = new Date(START).toISOString();
  const lines = [
    JSON.stringify({
      type: 'assistant',
      timestamp: at,
      message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'PowerShell', input: { command: 'do { Start-Sleep 30 } until (Test-Path C:\\ci\\done.txt)', run_in_background: true } }] },
    }),
    JSON.stringify({ type: 'user', timestamp: at, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Command running in background with ID: b1' }] } }),
    JSON.stringify({ type: 'assistant', timestamp: at, message: { stop_reason: 'end_turn', content: [] } }),
  ];
  const dir = claudeDir([{ pid: 11, sessionId: 'a', status: 'idle', procStart: '5000', cwd: 'C:\\work\\app', statusUpdatedAt: START }], { a: lines });
  const launcher = 'powershell.exe -Command "& ([scriptblock]::Create($env:CLAUDE_CODE_SHELL_LAUNCHER_SCRIPT))"';
  let procs: ProcInfo[] = [claudeProc(11), child(21, 11, 'powershell.exe', launcher, msToFiletime(START))];
  const { state, pollFor } = clocked(dir, () => procs, [11]);
  // An hour of quiet polling (no CPU, no output): still a command Claude is waiting on.
  assert.equal((await pollFor(60)).sessions[0]!.verdict, 'tool');

  // The loop is done; a quiet process started later is judged on its own: hung after 20 minutes.
  procs = [claudeProc(11), child(31, 11, 'bash.exe', BASH_TOOL, msToFiletime(state.clock))];
  assert.equal((await pollFor(10)).sessions[0]!.verdict, 'tool');
  assert.equal((await pollFor(12)).sessions[0]!.verdict, 'stalled');
});

// ---- Remote Control (claude rc) ------------------------------------------------------------

/** A session started by `claude rc` on Claude Code 2.1.337. */
const rcSession = (pid: number, sessionId: string, bridge: string, extra: Partial<FakeSession> = {}): FakeSession => ({
  pid,
  sessionId,
  status: 'idle',
  procStart: '5000',
  cwd: 'C:\\work\\app',
  statusUpdatedAt: START,
  entrypoint: 'sdk-cli',
  version: '2.1.337',
  bridgeSessionId: bridge,
  ...extra,
});

function remoteTurn(tool: string, input: object, result: string, at = START): string[] {
  const iso = new Date(at).toISOString();
  return [
    JSON.stringify({ type: 'user', timestamp: iso, message: { role: 'user', content: 'keep going' } }),
    JSON.stringify({
      type: 'assistant',
      timestamp: iso,
      message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `r-${tool}`, name: `mcp__claude-code-remote__${tool}`, input }] },
    }),
    JSON.stringify({ type: 'user', timestamp: iso, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `r-${tool}`, content: [{ type: 'text', text: result }] }] } }),
    JSON.stringify({ type: 'assistant', timestamp: iso, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'I will check back.' }] } }),
  ];
}

test('Remote Control: send_later keeps an idle session on until the message is due', async () => {
  const lines = remoteTurn('send_later', { message: 'check the deploy', delay_minutes: 90 }, '{"trigger_id":"trig_01A"}');
  const dir = claudeDir([rcSession(11, 'rc1', 'session_01AAA')], { rc1: lines });
  const { state, d } = clocked(dir, () => [claudeProc(11)], [11]);
  state.clock = START + 60 * MIN;
  const before = await d.detect(settings);
  assert.equal(before.sessions[0]!.verdict, 'scheduled');
  assert.equal(before.aggregate, 'busy');
  state.clock = START + 106 * MIN; // due at +90 min, plus 15 min of slack
  assert.equal((await d.detect(settings)).aggregate, 'idle');
});

test('Remote Control: a task fired into another session counts only if that session runs here', async () => {
  const at = new Date(START + HOUR).toISOString();
  const input = { name: 'wake sibling', prompt: 'continue', initiation: 'own_followup', run_once_at: at, persistent_session_id: 'session_01BBB' };
  const lines = remoteTurn('create_trigger', input, '{"trigger":{"id":"trig_02"}}');
  const here = claudeDir([rcSession(11, 'rc1', 'session_01AAA'), rcSession(12, 'rc2', 'session_01BBB')], { rc1: lines, rc2: [] });
  const { state, d } = clocked(here, () => [claudeProc(11), claudeProc(12)], [11, 12]);
  state.clock = START + 10 * MIN;
  assert.equal((await d.detect(settings)).aggregate, 'busy');

  const elsewhere = claudeDir([rcSession(11, 'rc1', 'session_01AAA')], { rc1: lines });
  const other = clocked(elsewhere, () => [claudeProc(11)], [11]);
  other.state.clock = START + 10 * MIN;
  assert.equal((await other.d.detect(settings)).aggregate, 'idle');
});

test('Remote Control: a PR watch keeps it on for an hour after the last activity; unsubscribing ends it', async () => {
  const sub = remoteTurn('subscribe_pr_activity', { owner: 'kwang', repo: 'gsai', pullNumber: 7 }, 'Subscribed to kwang/gsai#7.');
  const dir = claudeDir([rcSession(11, 'rc1', 'session_01AAA')], { rc1: sub });
  const transcript = path.join(dir, 'projects', 'C--work-app', 'rc1.jsonl');
  utimesSync(transcript, new Date(START), new Date(START));
  const { state, d } = clocked(dir, () => [claudeProc(11)], [11]);
  state.clock = START + 50 * MIN;
  const watching = await d.detect(settings);
  assert.equal(watching.sessions[0]!.verdict, 'scheduled');
  assert.match(render('en', watching.sessions[0]!.reason), /kwang\/gsai#7/);
  state.clock = START + 61 * MIN;
  assert.equal((await d.detect(settings)).aggregate, 'idle');

  // The PR merged: Claude stops watching, and nothing is waited for.
  appendFileSync(transcript, `${remoteTurn('unsubscribe_pr_activity', { owner: 'kwang', repo: 'gsai', pullNumber: 7 }, 'Unsubscribed.', START + 62 * MIN).join('\n')}\n`);
  utimesSync(transcript, new Date(START + 62 * MIN), new Date(START + 62 * MIN));
  state.clock = START + 63 * MIN;
  assert.equal((await d.detect(settings)).aggregate, 'idle');
});

test('Remote Control: a permission prompt sent to the phone is status "waiting", like the desktop app', async () => {
  const dir = claudeDir([rcSession(11, 'rc1', 'session_01AAA', { status: 'waiting', waitingFor: 'permission prompt', statusUpdatedAt: START })]);
  const { state, d } = clocked(dir, () => [claudeProc(11)], [11]);
  state.clock = START + 2 * MIN;
  assert.equal((await d.detect(settings)).sessions[0]!.verdict, 'waiting');
  state.clock = START + 6 * MIN;
  assert.equal((await d.detect(settings)).aggregate, 'idle');
});

// ---- background work without a process, and transcripts read from start to end ---------------------

const PIPED_SHELL = 'bash.exe -c "... >> \\"$__CLAUDE_MARK_PATH\\" ..."';
const entryAt = (ms: number, entry: object): string => JSON.stringify({ timestamp: new Date(ms).toISOString(), ...entry });
/** A background command as the transcript shows it: the call, and a result that names the task. */
const backgroundCommand = (id: string, ms: number): string[] => [
  entryAt(ms, { type: 'assistant', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `t-${id}`, name: 'Bash', input: { command: 'x' } }] } }),
  entryAt(ms, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t-${id}`, content: 'x' }] }, toolUseResult: { backgroundTaskId: id } }),
];
const turnOver = (ms: number): string => entryAt(ms, { type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] } });

/** One idle session with this transcript, last written `quietMinutes` ago. */
function idleSession(lines: string[], procs: ProcInfo[], options: { quietMinutes?: number; procStart?: number; status?: string } = {}) {
  const wroteAt = START - (options.quietMinutes ?? 10) * MIN;
  const created = options.procStart ?? msToFiletime(START - 100 * HOUR);
  const dir = claudeDir([{ pid: 11, sessionId: 'a', status: options.status ?? 'idle', version: '2.1.358', procStart: String(created), statusUpdatedAt: wroteAt }], { a: lines });
  utimesSync(path.join(dir, 'projects', 'C--work-app', 'a.jsonl'), wroteAt / 1000, wroteAt / 1000);
  return { dir, ...clocked(dir, () => [claudeProc(11, created), ...procs], [11]) };
}
const shellOf = (pid: number, cmd: string, more: Partial<ProcInfo> = {}): ProcInfo => ({ ...child(pid, 11, 'bash.exe', cmd, msToFiletime(START - HOUR)), ...more });

test('a background command with no shell to show for it keeps the PC on, for 3 quiet hours at most', async () => {
  const lines = [...backgroundCommand('b1', START - 30 * MIN), turnOver(START - 10 * MIN)];
  const { d, state } = idleSession(lines, []);
  const r = await d.detect(settings);
  assert.equal(r.aggregate, 'busy');
  assert.equal(render('en', r.sessions[0]!.reason), 'Claude has a background command running that the process list does not show');
  assert.equal((await d.detect(settings, { skipProcesses: true })).sessions[0]!.reason.code, 'reason.commandsChecking');
  state.clock = START + 2.9 * HOUR - 10 * MIN;
  assert.equal((await d.detect(settings)).aggregate, 'busy');
  state.clock = START + 3 * HOUR;
  assert.equal((await d.detect(settings)).aggregate, 'idle');
});

test('a background command is judged by its shell when there is one; one shell too few still counts', async () => {
  const server = [shellOf(20, PIPED_SHELL), { ...child(21, 20, 'node.exe', 'node server.js', msToFiletime(START - HOUR)), listening: true }];
  const one = idleSession([...backgroundCommand('b1', START - HOUR), turnOver(START - 50 * MIN)], server, { quietMinutes: 50 });
  assert.equal((await one.pollFor(21)).aggregate, 'idle'); // an idle dev server
  const two = idleSession([...backgroundCommand('b1', START - HOUR), ...backgroundCommand('b2', START - HOUR), turnOver(START - 50 * MIN)], server, { quietMinutes: 50 });
  assert.equal((await two.pollFor(21)).sessions[0]!.reason.code, 'reason.commandMissing');
  // A shell of an unknown form counts once CLAUDE_PID names the session.
  const unknown = idleSession([...backgroundCommand('b1', START - HOUR), turnOver(START - 50 * MIN)], [shellOf(20, 'bash.exe --new-form', { owner: 11 }), child(21, 20, 'node.exe', 'node build.js', msToFiletime(START - HOUR))], { quietMinutes: 50 });
  const r = await unknown.d.detect(settings);
  assert.deepEqual([r.sessions[0]!.verdict, r.sessions[0]!.toolProcesses], ['tool', ['bash.exe', 'node.exe']]);
});

test('commands of an earlier Claude process are over, whatever the transcript says', async () => {
  const lines = [...backgroundCommand('b1', START - 5 * HOUR), turnOver(START - 5 * HOUR)];
  const { d } = idleSession(lines, [], { procStart: msToFiletime(START - 2 * HOUR) });
  assert.equal((await d.detect(settings)).aggregate, 'idle');
});

test('a /loop counts for 30 days, and wherever it is in the transcript', async () => {
  const loop = (ageHours: number): string[] => [
    entryAt(START - ageHours * HOUR, { type: 'assistant', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'c', name: 'CronCreate', input: { cron: '*/20 * * * *' } }] } }),
    entryAt(START - ageHours * HOUR, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c', content: 'Scheduled recurring job ab12 (Every 20 minutes).' }] } }),
    JSON.stringify({ type: 'api-request-blob', data: 'x'.repeat(5_000_000) }),
    turnOver(START - 10 * MIN),
  ];
  const created = msToFiletime(START - 1000 * HOUR);
  for (const [age, expected] of [[8 * 24, 'busy'], [29 * 24, 'busy'], [31 * 24, 'idle']] as const) {
    assert.equal((await idleSession(loop(age), [], { procStart: created }).d.detect(settings)).aggregate, expected, `${age / 24} days old`);
  }
});

test('a transcript that cannot be read fails the check instead of counting as finished', async () => {
  const { d, dir } = idleSession([turnOver(START - 10 * MIN)], []);
  const { reader } = d as unknown as { reader: { get(): Promise<never> } };
  reader.get = () => Promise.reject(Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }));
  await assert.rejects(d.detect(settings), /EBUSY/);
  // Gone between finding and reading it: nothing to read, as for a session without a transcript.
  reader.get = () => Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
  rmSync(path.join(dir, 'projects', 'C--work-app', 'a.jsonl'));
  assert.equal((await d.detect(settings)).aggregate, 'idle');
});

test('a /loop run that did not come because the PC slept, or the usage limit was reached, does not end the loop', async () => {
  const call = entryAt(START - 10 * MIN, { type: 'assistant', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'c', name: 'CronCreate', input: { cron: '0 * * * *' } }] } });
  const made = entryAt(START - 10 * MIN, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c', content: 'Scheduled recurring job ab12 (Every hour).' }] } });
  const poll = async (s: ReturnType<typeof idleSession>, minutes: number) => {
    for (let i = 0; i < minutes * 2; i++) {
      s.state.clock += 30_000;
      await s.d.detect(settings);
    }
    return (await s.d.detect(settings)).sessions[0]!;
  };
  // Asleep for 5 hours; the first check comes before Windows tells the app that the PC woke up.
  const slept = idleSession([call, made, turnOver(START - 10 * MIN)], []);
  await poll(slept, 5);
  slept.state.clock += 5 * HOUR;
  assert.equal((await slept.d.detect(settings)).sessions[0]!.verdict, 'scheduled');
  assert.equal((await poll(slept, 30)).verdict, 'scheduled');
  assert.equal((await poll(slept, 80)).verdict, 'idle'); // awake all the time, and no run came

  const resetsAt = START + 4 * HOUR;
  const limit = entryAt(START - 10 * MIN, { type: 'assistant', isApiErrorMessage: true, error: 'rate_limit', quotaLimits: { resetsAt: resetsAt / 1000 }, message: { stop_reason: 'stop_sequence', content: [{ type: 'text', text: 'limit' }] } });
  const limited = idleSession([call, made, limit], []);
  assert.equal((await poll(limited, 4 * 60 + 20)).verdict, 'scheduled');
  assert.equal((await poll(limited, 100)).verdict, 'stopped');
});

test('processes are inspected next to a busy session when the end of a watched one must be certain', async () => {
  const now = Date.now();
  const dir = claudeDir([
    { pid: 11, sessionId: 'a', status: 'busy', procStart: '5000', statusUpdatedAt: now },
    { pid: 12, sessionId: 'b', status: 'idle', procStart: '5000', statusUpdatedAt: now - 60 * MIN },
  ]);
  const snap = new FakeSnapshotter(() => [claudeProc(11), claudeProc(12), child(20, 12, 'bash.exe', BASH_TOOL), child(21, 20, 'node.exe', 'node test.js')]);
  const d = detector(dir, snap, [11, 12]);
  const verdictOf = async (confirmEnd: string[], skipProcesses = false) => {
    const r = await d.detect(settings, { confirmEnd: new Set(confirmEnd), skipProcesses });
    assert.equal(r.aggregate, 'busy');
    const b = r.sessions.find((s) => s.sessionId === 'b')!;
    return [b.verdict, b.processesChecked];
  };
  assert.deepEqual(await verdictOf([]), ['idle', false]);
  assert.deepEqual(await verdictOf(['a']), ['idle', false]); // a is clearly at work
  assert.deepEqual(await verdictOf(['b'], true), ['idle', false]); // files only: asked not to look
  assert.equal(snap.calls, 0);
  assert.deepEqual(await verdictOf(['b']), ['tool', true]);
  assert.ok(snap.calls > 0);
});
