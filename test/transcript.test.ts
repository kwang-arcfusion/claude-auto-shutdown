import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { rmSync } from 'node:fs';
import {
  analyzeTranscriptLines,
  classifyTranscriptLines,
  projectSlug,
  readTranscriptState,
  MAX_OPEN_WAIT_SECONDS,
  openEndedWait,
  timedWaitSeconds,
  TRANSCRIPT_RESCAN_MS,
  TranscriptInfoCache,
  TranscriptReader,
  TranscriptLocator,
} from '../src/main/detector/transcript';

const line = (entry: object): string => JSON.stringify(entry);
const user = (content: unknown, extra: object = {}): string => line({ type: 'user', message: { role: 'user', content }, ...extra });
const assistant = (stop: string | null, blocks: object[] = [{ type: 'text', text: 'x' }]): string =>
  line({ type: 'assistant', message: { role: 'assistant', stop_reason: stop, content: blocks } });
const meta = (type: string): string => line({ type });
const stopHooks = line({ type: 'system', subtype: 'stop_hook_summary' });

test('a finished turn ends with end_turn and stop_hook_summary', () => {
  assert.equal(classifyTranscriptLines([user('hi'), assistant('end_turn'), stopHooks, meta('custom-title'), meta('atis-latch')]), 'ended');
});

test('end_turn without the hook summary also counts as finished', () => {
  assert.equal(classifyTranscriptLines([user('hi'), assistant('end_turn')]), 'ended');
});

test('a tool call in progress is running', () => {
  assert.equal(classifyTranscriptLines([user('hi'), assistant('tool_use', [{ type: 'tool_use', name: 'Bash' }])]), 'running');
});

test('a tool result waiting for the model is running', () => {
  assert.equal(classifyTranscriptLines([assistant('tool_use'), user([{ type: 'tool_result', content: 'ok' }]), meta('agent-name')]), 'running');
});

test('an api-request entry after a finished turn means a new model call is in flight', () => {
  assert.equal(classifyTranscriptLines([assistant('end_turn'), stopHooks, meta('api-request')]), 'running');
});

test('an interrupted turn counts as finished', () => {
  assert.equal(
    classifyTranscriptLines([assistant('tool_use'), user([{ type: 'text', text: '[Request interrupted by user for tool use]' }])]),
    'ended',
  );
});

test('meta user entries are skipped', () => {
  assert.equal(classifyTranscriptLines([assistant('end_turn'), user('<local-command-caveat>', { isMeta: true })]), 'ended');
});

test('only metadata or broken lines give unknown', () => {
  assert.equal(classifyTranscriptLines([meta('custom-title'), '{"type":"assis', '']), 'unknown');
});

test('readTranscriptState widens the window when the last line is huge', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cas-transcript-'));
  const file = path.join(dir, 'session.jsonl');
  const hugeToolResult = user([{ type: 'tool_result', content: 'x'.repeat(300_000) }]);
  writeFileSync(file, `${[assistant('tool_use'), hugeToolResult].join('\n')}\n`);
  assert.equal(await readTranscriptState(file, statSync(file).size), 'running');
});

// ---- pending tool calls and scheduled wake-ups ------------------------------------------

const T0 = Date.parse('2026-11-16T01:00:00.000Z');
const at = (minutes: number): string => new Date(T0 + minutes * 60_000).toISOString();
const toolUse = (id: string, name: string, minute: number, input: object = {}): string =>
  line({ type: 'assistant', timestamp: at(minute), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input }] } });
const toolResult = (id: string, minute: number): string =>
  line({ type: 'user', timestamp: at(minute), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
const endTurn = (minute: number): string =>
  line({ type: 'assistant', timestamp: at(minute), message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } });

test('analyzeTranscriptLines lists tool calls that have no result yet, with their time', () => {
  const info = analyzeTranscriptLines([toolUse('a', 'Read', 0), toolResult('a', 0), toolUse('b', 'Bash', 1), toolUse('c', 'Edit', 1), toolResult('c', 2)]);
  assert.equal(info.state, 'running');
  assert.deepEqual(info.pendingTools, [{ id: 'b', name: 'Bash', at: T0 + 60_000 }]);
});

test('a finished or interrupted turn clears its pending calls', () => {
  assert.deepEqual(analyzeTranscriptLines([toolUse('a', 'Bash', 0), endTurn(1)]).pendingTools, []);
  const interrupted = user([{ type: 'text', text: '[Request interrupted by user for tool use]' }]);
  assert.deepEqual(analyzeTranscriptLines([toolUse('a', 'Bash', 0), interrupted]).pendingTools, []);
});

test('ScheduleWakeup sets the wake-up time; stop: true cancels it', () => {
  const scheduled = analyzeTranscriptLines([toolUse('w', 'ScheduleWakeup', 10, { delaySeconds: 1200 }), toolResult('w', 10), endTurn(10), stopHooks]);
  assert.equal(scheduled.state, 'ended');
  assert.equal(scheduled.scheduledWakeAt, T0 + 10 * 60_000 + 1_200_000);
  assert.deepEqual(scheduled.pendingTools, []);

  const clamped = analyzeTranscriptLines([toolUse('w', 'ScheduleWakeup', 0, { delaySeconds: 99_999 })]);
  assert.equal(clamped.scheduledWakeAt, T0 + 3_600_000); // the tool allows at most an hour

  const stopped = analyzeTranscriptLines([
    toolUse('w1', 'ScheduleWakeup', 0, { delaySeconds: 600 }),
    toolResult('w1', 0),
    toolUse('w2', 'ScheduleWakeup', 10, { stop: true }),
    toolResult('w2', 10),
  ]);
  assert.equal(stopped.scheduledWakeAt, null);
});

test('TranscriptInfoCache evicts only the least recently used entry when full', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cas-cache-'));
  const files = ['a', 'b', 'c'].map((name) => {
    const file = path.join(dir, `${name}.jsonl`);
    writeFileSync(file, `${assistant('end_turn')}\n`);
    return file;
  });
  const [a, b, c] = files as [string, string, string];
  const size = statSync(a).size;
  const cache = new TranscriptInfoCache(2);
  await cache.get(a, 1, size);
  await cache.get(b, 1, size);
  await cache.get(a, 1, size); // a is now the most recent
  await cache.get(c, 1, size); // evicts b, keeps a
  assert.equal(cache.size, 2);
  rmSync(a);
  rmSync(b);
  assert.equal((await cache.get(a, 1, size)).state, 'ended'); // served from the cache
  await assert.rejects(cache.get(b, 1, size)); // evicted, so it has to read the (deleted) file
});

test('projectSlug matches Claude Code project folder names', () => {
  assert.equal(projectSlug('C:\\Users\\me\\Desktop\\my-app'), 'C--Users-me-Desktop-my-app');
});

test('a session that moved into a worktree: the most recently written copy is the live one', async () => {
  // The status file's cwd names the worktree, but Claude keeps writing where the session started.
  const projects = mkdtempSync(path.join(os.tmpdir(), 'cas-projects-'));
  const worktree = 'C:\repo\.claude\worktrees\feature';
  const copy = (slug: string, ageMs: number): string => {
    mkdirSync(path.join(projects, slug), { recursive: true });
    const file = path.join(projects, slug, 's1.jsonl');
    writeFileSync(file, `${stopHooks}\n`);
    const at = (Date.now() - ageMs) / 1000;
    utimesSync(file, at, at);
    return file;
  };
  const left = copy(projectSlug(worktree), 4 * 60 * 60_000);
  const live = copy(projectSlug('C:\repo'), 1_000);

  const locator = new TranscriptLocator();
  const now = Date.now();
  const copies = await locator.locateAll(projects, 's1', worktree, now);
  assert.deepEqual(
    copies.map((c) => c.file),
    [live, left],
  );
  assert.equal(await locator.locate(projects, 's1', worktree, now), live);

  // A copy that appears in yet another folder is found on the next search.
  const moved = copy('C--elsewhere', 0);
  utimesSync(moved, new Date(now + 5_000), new Date(now + 5_000));
  assert.equal(await locator.locate(projects, 's1', worktree, now + 1_000), live); // cached list
  assert.equal(await locator.locate(projects, 's1', worktree, now + TRANSCRIPT_RESCAN_MS), moved);
});

test('max_tokens does not end a turn (Claude Code continues by itself)', () => {
  assert.equal(classifyTranscriptLines([assistant('max_tokens')]), 'running');
});

test('timedWaitSeconds reads deliberate waits in shell commands', () => {
  assert.equal(timedWaitSeconds('Start-Sleep -Seconds 3600; gh run view'), 3600);
  assert.equal(timedWaitSeconds('Start-Sleep 90'), 90);
  assert.equal(timedWaitSeconds('Start-Sleep -s 30'), 30);
  assert.equal(timedWaitSeconds('Start-Sleep -Milliseconds 500'), 0.5);
  assert.equal(timedWaitSeconds('sleep 10m && make'), 600);
  assert.equal(timedWaitSeconds('cmd /c timeout /t 120 /nobreak'), 120);
  assert.equal(timedWaitSeconds('python -c "import time; time.sleep(45)"'), 45);
  assert.equal(timedWaitSeconds('sleep 5; sleep 5'), 10);
  assert.equal(timedWaitSeconds('sleep 999999'), 6 * 3600); // capped like a running sleep
  assert.equal(timedWaitSeconds('npm test'), 0);
  assert.equal(timedWaitSeconds('Get-Process | Sort-Object CPU'), 0);
});

test('CronCreate / CronDelete jobs and timed waits are read from tool calls', () => {
  const t = '2026-11-15T16:00:00.000Z';
  const call = (id: string, name: string, input: object): string =>
    line({ type: 'assistant', timestamp: t, message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input }] } });
  const lines = [
    call('c1', 'CronCreate', { cron: '*/30 * * * *', prompt: 'check CI' }),
    user([{ type: 'tool_result', tool_use_id: 'c1', content: 'Scheduled recurring job a1b2c3 (every 30 minutes). Auto-expires after 7 days.' }], { timestamp: t }),
    call('c2', 'CronCreate', { cron: '0 9 * * *', prompt: 'remind me', recurring: false }),
    user([{ type: 'tool_result', tool_use_id: 'c2', content: [{ type: 'text', text: 'Scheduled one-shot task d4e5 (at 9:00). It will fire once then auto-delete.' }] }], { timestamp: t }),
    call('p1', 'PowerShell', { command: 'Start-Sleep -Seconds 600; gh run view', run_in_background: true }),
  ];
  const info = analyzeTranscriptLines(lines);
  assert.deepEqual(
    info.crons.map((c) => [c.id, c.cron, c.recurring, c.createdAt]),
    [
      ['a1b2c3', '*/30 * * * *', true, Date.parse(t)],
      ['d4e5', '0 9 * * *', false, Date.parse(t)],
    ],
  );
  assert.deepEqual(info.waits, [{ at: Date.parse(t), endsAt: Date.parse(t) + 600_000 }]);

  const deleted = analyzeTranscriptLines([...lines, call('d1', 'CronDelete', { id: 'a1b2c3' })]);
  assert.deepEqual(
    deleted.crons.map((c) => c.id),
    ['d4e5'],
  );
  assert.deepEqual(deleted.deletedCrons, ['a1b2c3']);
});

test('openEndedWait spots commands that wait on purpose with no set length', () => {
  assert.equal(openEndedWait('while (-not (Test-Path out.txt)) { Start-Sleep 30 }'), true);
  assert.equal(openEndedWait('$deadline = (Get-Date).AddMinutes(30); do { Start-Sleep -Seconds 20 } until ((Get-Date) -gt $deadline)'), true);
  assert.equal(openEndedWait('until [ -f build/done ]; do sleep 5; done'), true);
  assert.equal(openEndedWait('for i in $(seq 1 60); do gh run view 1 && break; sleep 30; done'), true);
  assert.equal(openEndedWait('for ($i = 0; $i -lt 60; $i++) { Start-Sleep 10 }'), true);
  assert.equal(openEndedWait('gh run watch 123 --exit-status > /dev/null 2>&1'), true);
  assert.equal(openEndedWait('gh pr checks 42 --watch'), true);
  assert.equal(openEndedWait('Wait-Process -Id 1234'), true);
  assert.equal(openEndedWait('docker wait my-job'), true);
  assert.equal(openEndedWait('npm test'), false);
  assert.equal(openEndedWait('Start-Sleep 5'), false); // a plain timed wait has its own length
  assert.equal(openEndedWait('for f in *.ts; do echo $f; done'), false); // a loop that does not wait
  assert.equal(openEndedWait('Write-Host "waiting for the server"; Start-Sleep 3; curl.exe localhost:3000'), false);
});

test('a polling loop counts as a wait of up to 3 hours from its call', () => {
  const t = '2026-11-15T16:00:00.000Z';
  const info = analyzeTranscriptLines([
    line({
      type: 'assistant',
      timestamp: t,
      message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'p1', name: 'PowerShell', input: { command: 'do { Start-Sleep 30 } until (Test-Path done.txt)', run_in_background: true } }] },
    }),
  ]);
  assert.deepEqual(info.waits, [{ at: Date.parse(t), endsAt: Date.parse(t) + MAX_OPEN_WAIT_SECONDS * 1000 }]);
});

test('Remote Control tool calls become schedule and watch changes, in order; failed calls change nothing', () => {
  const t = '2026-12-12T18:00:00.000Z';
  const at = Date.parse(t);
  const call = (id: string, tool: string, input: object): string =>
    line({ type: 'assistant', timestamp: t, message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name: `mcp__claude-code-remote__${tool}`, input }] } });
  const result = (id: string, text: string, isError = false): string =>
    user([{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }], ...(isError ? { is_error: true } : {}) }], { timestamp: t });
  const info = analyzeTranscriptLines([
    user('watch the PR and remind me', { timestamp: t }),
    call('a', 'send_later', { message: 'check CI', delay_minutes: 30 }),
    result('a', '{"trigger_id":"trig_01Q"}'),
    call('b', 'subscribe_pr_activity', { owner: 'o', repo: 'r', pullNumber: 3 }),
    result('b', 'Subscribed.'),
    call('c', 'send_later', { message: 'x', delay_minutes: 5 }),
    result('c', 'rate limited', true),
    call('d', 'delete_trigger', { trigger_id: 'trig_01Q' }),
    result('d', 'Deleted.'),
    call('e', 'send_later', { message: 'never answered', delay_minutes: 10 }), // no result yet
  ]);
  assert.deepEqual(info.remote, [
    { op: 'add', wake: { kind: 'once', id: 'trig_01Q', at: at + 30 * 60_000 } },
    { op: 'add', wake: { kind: 'watch', id: 'pr:o/r#3', since: at, pr: 'o/r#3' } },
    { op: 'end', id: 'trig_01Q' },
  ]);
  assert.equal(info.lastPromptAt, at);
});

test('lastPromptAt skips tool results, interrupts and meta entries', () => {
  const at = (m: number): string => new Date(Date.UTC(2026, 11, 12, 18, m)).toISOString();
  const info = analyzeTranscriptLines([
    user('first', { timestamp: at(0) }),
    user([{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }], { timestamp: at(1) }),
    user('[Request interrupted by user for tool use]', { timestamp: at(2) }),
    user('<command-name>/clear</command-name>', { timestamp: at(3), isMeta: true }),
  ]);
  assert.equal(info.lastPromptAt, Date.parse(at(0)));
});

// ---- following a transcript -------------------------------------------------------------

test('TranscriptReader reads the whole file once, then only what is added', async () => {
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'cas-reader-')), 's.jsonl');
  const reader = new TranscriptReader();
  let clock = 0;
  const read = () => reader.get(file, ++clock, statSync(file).size);
  const blob = `{"type":"api-request-blob","data":"${'x'.repeat(700_000)}"}`;
  const wake = [toolUse('w', 'ScheduleWakeup', 0, { delaySeconds: 1200 }), toolResult('w', 0)];
  writeFileSync(file, `${[...wake, blob, endTurn(1)].join('\n')}\n`);
  const first = await read();
  assert.equal(first.state, 'ended');
  assert.equal(first.scheduledWakeAt, T0 + 1_200_000); // far behind the last 256 KB

  // Added in pieces: a line still being written waits until it is whole.
  const call = toolUse('ก', 'Bash', 2, { command: 'echo สวัสดี' });
  appendFileSync(file, call.slice(0, 40));
  assert.deepEqual(await read(), first);
  appendFileSync(file, call.slice(40));
  assert.deepEqual((await read()).pendingTools.map((p) => p.id), ['ก']);
  appendFileSync(file, `\n${toolResult('ก', 3)}\n${blob}\n`);
  const running = await read();
  assert.deepEqual(running.pendingTools, []);
  assert.equal(running.state, 'running');
  assert.equal(running.scheduledWakeAt, first.scheduledWakeAt);

  // Rewritten, longer or shorter: read again from the start.
  writeFileSync(file, `${[endTurn(5), blob, blob, blob, endTurn(6)].join('\n')}\n`);
  assert.equal((await read()).scheduledWakeAt, null);
  writeFileSync(file, `${user('hi')}\n`);
  assert.equal((await read()).state, 'running');
});

test('TranscriptReader and one pass over the lines agree on lines longer than a chunk', async () => {
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'cas-reader-')), 's.jsonl');
  const long = line({ type: 'user', timestamp: at(1), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'ก'.repeat(3_000_000) }] } });
  const lines = [toolUse('a', 'Read', 0), long, toolUse('b', 'Bash', 2)];
  writeFileSync(file, lines.join('\n'));
  assert.deepEqual(await new TranscriptReader().get(file, 1, statSync(file).size), analyzeTranscriptLines(lines));
});

// ---- background work, as Claude Code 2.1.358 writes it ------------------------------------

const resultOf = (id: string, minute: number, content: string, toolUseResult?: object): string =>
  line({ type: 'user', timestamp: at(minute), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] }, toolUseResult });
const queued = (content: string): string => line({ type: 'queue-operation', operation: 'enqueue', content });
const notice = (id: string, body: string): string => queued(`<task-notification>\n<task-id>${id}</task-id>\n${body}\n</task-notification>`);
const taskIds = (lines: string[]): string[] => analyzeTranscriptLines(lines).tasks.map((t) => `${t.kind}:${t.id}`);

test('background commands, agents and workflows are followed until a notification ends them', () => {
  const started = [
    toolUse('c', 'Bash', 0),
    resultOf('c', 0, 'Command running in background with ID: b6q.', { stdout: '', backgroundTaskId: 'b6q' }),
    toolUse('w', 'Workflow', 1),
    resultOf('w', 1, 'Workflow launched in background. Task ID: w2l', { status: 'async_launched', taskId: 'w2l', taskType: 'local_workflow' }),
    toolUse('a', 'Agent', 2),
    resultOf('a', 2, 'Async agent launched successfully.', { isAsync: true, status: 'async_launched', agentId: 'a93' }),
  ];
  assert.deepEqual(analyzeTranscriptLines(started).tasks[0], { id: 'b6q', kind: 'command', tool: 'Bash', at: T0 });
  assert.deepEqual(taskIds(started), ['command:b6q', 'agent:w2l', 'agent:a93']);
  assert.deepEqual(taskIds([...started, notice('b6q', '<status>completed</status>'), notice('w2l', '<status>running</status>')]), ['agent:w2l', 'agent:a93']);
  assert.deepEqual(taskIds([...started, notice('b6q', '<note>This conversation is a copy. This background work belongs to the original conversation.</note>')]), ['agent:w2l', 'agent:a93']);
  // Delivered in the middle of a turn, or as a prompt; or stopped by Claude.
  const text = '<task-notification>\n<task-id>w2l</task-id>\n<status>failed</status>\n</task-notification>';
  assert.deepEqual(taskIds([...started, line({ type: 'attachment', attachment: { type: 'queued_command', prompt: text } })]), ['command:b6q', 'agent:a93']);
  assert.deepEqual(taskIds([...started, user(text)]), ['command:b6q', 'agent:a93']);
  assert.deepEqual(taskIds([...started, toolUse('s', 'TaskStop', 3, { task_id: 'a93' }), resultOf('s', 3, 'ok')]), ['command:b6q', 'agent:w2l']);
  // Over before the result of its call was written; and output that only quotes such texts.
  assert.deepEqual(taskIds([toolUse('c', 'Bash', 0), notice('b1', '<status>completed</status>'), resultOf('c', 0, 'x', { backgroundTaskId: 'b1' })]), []);
  assert.deepEqual(taskIds([toolUse('c', 'Bash', 0), resultOf('c', 0, 'Command running in background with ID: b6q.', { stdout: 'x' })]), []);
});

test('a Monitor on a WebSocket has no process, and ends when it closes or expires', () => {
  const monitor = (input: object): string[] => [
    toolUse('m', 'Monitor', 0, input),
    resultOf('m', 0, 'Monitor started (task sef, expires in 2m unless the source ends first)', { taskId: 'sef', timeoutMs: 120_000, persistent: false }),
  ];
  const socket = monitor({ ws: { url: 'ws://127.0.0.1:1' }, timeout_ms: 120_000 });
  assert.deepEqual(analyzeTranscriptLines(socket).tasks, [{ id: 'sef', kind: 'socket', tool: 'Monitor', at: T0, endsAt: T0 + 120_000 }]);
  assert.deepEqual(taskIds(monitor({ command: 'tail -f x' })), ['command:sef']);
  assert.deepEqual(taskIds([...socket, notice('sef', '<event>hello</event>')]), ['socket:sef']);
  assert.deepEqual(taskIds([...socket, notice('sef', '<event>[WebSocket closed: 1000]</event>')]), []);
  assert.deepEqual(taskIds([...socket, notice('sef', '<event>[Monitor expired after 8s with no events delivered.]</event>')]), []);
});

test('an MCP tool that runs as a background task is followed by its call or either of its ids', () => {
  const text = 'MCP tool "migrate" started server-side task srv-9f2, running in the background as task m4x81c; you can keep working in the meantime.';
  const started = [toolUse('m', 'mcp__db__migrate', 0), resultOf('m', 0, text)];
  assert.deepEqual(taskIds(started), ['mcp:srv-9f2']);
  assert.deepEqual(taskIds([...started, notice('m4x81c', '<status>completed</status>')]), []);
  assert.deepEqual(taskIds([...started, notice('other', '<tool-use-id>m</tool-use-id>\n<status>completed</status>')]), []);
  assert.deepEqual(taskIds([...started, notice('m4x81c', '<summary>Claude Code has stopped checking on a background MCP task. Its outcome is not known.</summary>')]), []);
  assert.deepEqual(taskIds([...started, notice('m4x81c', '<summary>Claude Code cannot follow a background MCP task on its server. It is still checking.</summary>')]), ['mcp:srv-9f2']);
  assert.deepEqual(taskIds([toolUse('b', 'Bash', 0), resultOf('b', 0, text)]), []); // only quoted
});

test('CronCreate says when a job expires; CronList drops jobs that are gone and adds unknown ones', () => {
  const created = [
    toolUse('c', 'CronCreate', 0, { cron: '*/20 * * * *' }),
    resultOf('c', 0, 'Scheduled recurring job aa8 (Every 20 minutes). Next run: Dec 31 12:27pm. Auto-expires after 30 days.', { id: 'aa8', recurring: true, maxAgeMs: 2_592_000_000 }),
  ];
  assert.deepEqual(analyzeTranscriptLines(created).crons, [{ id: 'aa8', cron: '*/20 * * * *', recurring: true, createdAt: T0, expiresAt: T0 + 2_592_000_000 }]);
  const listed = analyzeTranscriptLines([...created, toolUse('l', 'CronList', 5), resultOf('l', 5, '...', { jobs: [{ id: 'b3b', cron: '17 5 1 1 *' }] })]);
  assert.deepEqual(listed.crons, [{ id: 'b3b', cron: '17 5 1 1 *', recurring: false, createdAt: T0 + 5 * 60_000 }]);
  assert.deepEqual(listed.deletedCrons, ['aa8']);
  assert.deepEqual(analyzeTranscriptLines([...created, toolUse('l', 'CronList', 5), resultOf('l', 5, 'No scheduled jobs.', { jobs: [] })]).crons, []);
});
