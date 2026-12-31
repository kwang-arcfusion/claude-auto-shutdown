import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ActivitySampler, parseSnapshotJson, PowerShellSnapshotter, procKey, type ProcInfo } from '../src/main/detector/processes';
import {
  classifyDescendants,
  endsByItself,
  filetimeToMs,
  indexProcesses,
  isToolProcess,
  msToFiletime,
  processMatchesSession,
  sessionIdentity,
  sleepEndsAt,
} from '../src/main/detector/tree';

const MIN = 60_000;
const HOUR = 60 * MIN;

const P = (pid: number, ppid: number, name: string, cmd = '', created = 1000 + pid, cpuTicks = 0, ioBytes = 0): ProcInfo => ({
  pid,
  ppid,
  name,
  cmd,
  created,
  cpuTicks,
  ioBytes,
});

// Command lines as seen on Windows with Claude Code 2.1.325 (shortened).
const BASH_TOOL =
  '"C:\\Program Files\\Git\\bin\\bash.exe" -c "source /c/Users/me/.claude/shell-snapshots/snapshot-bash-1.sh 2>/dev/null || true && eval \'sleep 50\'"';
// Claude Code 2.1.358: the shell reads its command from a pipe (shortened).
const PIPED_BASH_TOOL =
  '"C:\\Program Files\\Git\\bin\\bash.exe" -c "(( BASH_VERSINFO[0] * 100 + BASH_VERSINFO[1] >= 404 )) && \\builtin printf . >> \\"$__CLAUDE_MARK_PATH\\" && IFS= \\builtin read -r -d \'\' __claude_bytes; eval \\"$__claude_line\\""';
const POWERSHELL_TOOL =
  'C:\\WINDOWS\\System32\\cmd.exe /d /s /c ""C:\\WINDOWS\\System32\\chcp.com" 65001 >nul & "powershell.exe" -NoProfile -Command "$__claudeCodeScript = $env:CLAUDE_CODE_SHELL_LAUNCHER_SCRIPT; Invoke-Expression -Command $__claudeCodeScript"';
const MCP_SERVER = 'C:\\Users\\me\\.pencil\\mcp\\out\\mcp-server-windows-x64.exe --app visual_studio_code';

test('tool signatures match the Bash and PowerShell tool shells but not MCP servers', () => {
  assert.equal(isToolProcess(P(1, 0, 'bash.exe', BASH_TOOL)), true);
  assert.equal(isToolProcess(P(1, 0, 'bash.exe', PIPED_BASH_TOOL)), true);
  assert.equal(isToolProcess(P(1, 0, 'cmd.exe', POWERSHELL_TOOL)), true);
  assert.equal(isToolProcess(P(1, 0, 'mcp-server-windows-x64.exe', MCP_SERVER)), false);
  assert.equal(isToolProcess(P(1, 0, 'cmd.exe', 'cmd.exe /c npx -y some-mcp-server')), false);
});

test('classifyDescendants splits tools (with their children) from helpers and skips conhost', () => {
  const root = P(100, 1, 'claude.exe', 'claude.exe --output-format stream-json');
  const procs = [
    root,
    P(101, 100, 'conhost.exe'),
    P(102, 100, 'mcp-server-windows-x64.exe', MCP_SERVER),
    P(103, 102, 'conhost.exe'),
    P(104, 100, 'bash.exe', BASH_TOOL),
    P(105, 104, 'bash.exe', BASH_TOOL),
    P(106, 105, 'node.exe', 'node build.js'),
    P(200, 1, 'unrelated.exe'),
  ];
  const { tools, helpers } = classifyDescendants(indexProcesses(procs), root);
  assert.deepEqual(tools.map((p) => p.pid).sort(), [104, 105, 106]);
  assert.deepEqual(helpers.map((p) => p.pid), [102]);
});

test('classifyDescendants ignores children whose parent PID was reused', () => {
  const root = P(100, 1, 'claude.exe', '', 5000);
  const older = P(300, 100, 'bash.exe', BASH_TOOL, 4000); // created before the root process
  const { tools, helpers } = classifyDescendants(indexProcesses([root, older]), root);
  assert.equal(tools.length + helpers.length, 0);
});

test('classifyDescendants trusts a link from the Git Bash table, even to a parent with a newer process', () => {
  const root = P(100, 1, 'claude.exe', '', 1000);
  const shell = P(104, 100, 'bash.exe', PIPED_BASH_TOOL, 3000);
  const node = { ...P(105, 104, 'node.exe', 'node test.js', 2000), linked: true };
  const { tools } = classifyDescendants(indexProcesses([root, shell, node]), root);
  assert.deepEqual(tools.map((p) => p.pid), [104, 105]);
});

test('classifyDescendants keeps commands apart, a detached program included', () => {
  const root = P(100, 1, 'claude.exe', '', 1000);
  const procs = [
    root,
    P(104, 100, 'bash.exe', BASH_TOOL, 1100),
    P(105, 104, 'node.exe', 'node build.js', 1200),
    P(106, 100, 'bash.exe', PIPED_BASH_TOOL, 1300),
    { ...P(107, 100, 'node.exe', 'node train.js', 1400), linked: true, detached: true },
    P(108, 107, 'python.exe', 'python step.py', 1500),
    P(109, 100, 'mcp.exe', MCP_SERVER, 1600),
  ];
  const { commands, helpers } = classifyDescendants(indexProcesses(procs), root);
  assert.deepEqual(commands.map((c) => [c.root.pid, c.procs.map((p) => p.pid)]).sort(), [[104, [104, 105]], [106, [106]], [107, [107, 108]]]);
  assert.deepEqual(helpers.map((p) => p.pid), [109]);
});

test('endsByItself tells tests and builds from servers, daemons and empty shells', () => {
  const shell = P(1, 0, 'bash.exe', PIPED_BASH_TOOL);
  const run = (...procs: ProcInfo[]): boolean => endsByItself({ root: procs[0]!, procs });
  const node = (cmd: string, more: Partial<ProcInfo> = {}): ProcInfo => ({ ...P(2, 1, 'node.exe', cmd), ...more });
  const vite = '"C:\\Program Files\\nodejs\\node.exe" "C:\\work\\my-test-app\\node_modules\\vite\\bin\\vite.js" --host';

  assert.equal(run(shell, node('node build.js')), true);
  assert.equal(run(P(1, 0, 'cmd.exe', POWERSHELL_TOOL), P(2, 1, 'powershell.exe', 'powershell -Command x')), true);
  assert.equal(run(shell, node(vite, { listening: true })), false); // a folder called test is no test
  assert.equal(run(shell), false);

  // Tests that open ports: known by a time limit or by name.
  assert.equal(run(shell, P(3, 1, 'timeout.exe', '"C:\\Program Files\\Git\\usr\\bin\\timeout.exe" 1500 node run.cjs'), node('node run.cjs', { listening: true })), true);
  for (const cmd of ['node scripts/smoke-teach-mode.cjs', 'node --test', 'node test/v2/git.test.ts', 'cmd /c pnpm test:e2e', 'python -m pytest']) {
    assert.equal(run(shell, node(cmd, { listening: true })), true, cmd);
  }
  for (const cmd of ['node scripts/dev.mjs', 'node latest.js', 'node server.js --contest', 'next start']) {
    assert.equal(run(shell, node(cmd, { listening: true })), false, cmd);
  }

  // Detached: usually a daemon, unless it is clearly a test.
  assert.equal(run(node('node daemon.js', { detached: true })), false);
  assert.equal(run(node('node --test', { detached: true })), true);
});

test('processMatchesSession compares procStart with the creation time', () => {
  const created = Number('134391962772404597');
  const proc = P(28348, 1, 'claude.exe', '', created);
  assert.equal(processMatchesSession({ procStart: '134391962772404597' }, proc), true);
  assert.equal(processMatchesSession({ procStart: String(created + 50_000_000) }, proc), false); // 5 s apart
  assert.equal(processMatchesSession({ procStart: '134391962772404597' }, undefined), false);
});

test('processMatchesSession falls back to startedAt: the process must not start after the session', () => {
  const startedAt = 1_794_723_026_534;
  // The desktop app keeps spare processes, so a process 6 minutes older than the session is normal.
  assert.equal(processMatchesSession({ startedAt }, P(1, 0, 'claude.exe', '', msToFiletime(startedAt - 349_294))), true);
  assert.equal(processMatchesSession({ startedAt }, P(1, 0, 'claude.exe', '', msToFiletime(startedAt + 60_000))), false);
});

test('sessionIdentity drops a session only with evidence that its file is stale', () => {
  const now = 1_800_000_000_000;
  const file = { procStart: String(msToFiletime(now - HOUR)), updatedAt: now - 10 * MIN };
  assert.equal(sessionIdentity(file, P(1, 0, 'claude.exe', '', msToFiletime(now - HOUR))), 'match');
  assert.equal(sessionIdentity(file, undefined), 'stale');
  // The PID now belongs to a process started after the file was last written: reused.
  assert.equal(sessionIdentity(file, P(1, 0, 'other.exe', '', msToFiletime(now - MIN))), 'stale');
  // A mismatch with no explanation (e.g. a new procStart format) is unsure, never silently stale.
  assert.equal(sessionIdentity({ ...file, procStart: '12345' }, P(1, 0, 'claude.exe', '', msToFiletime(now - HOUR))), 'unsure');
});

test('classifyDescendants reports the newest creation time, console hosts included', () => {
  const root = P(100, 1, 'claude.exe', '', msToFiletime(1_000_000));
  const procs = [root, P(101, 100, 'mcp.exe', '', msToFiletime(2_000_000)), P(102, 100, 'conhost.exe', '', msToFiletime(5_000_000))];
  assert.equal(Math.round(classifyDescendants(indexProcesses(procs), root).newestCreatedAt!), 5_000_000);
});

test('FILETIME conversions', () => {
  assert.equal(Math.round(filetimeToMs(Number('134391962772404597'))), 1_794_722_677_240);
  assert.equal(filetimeToMs(msToFiletime(1_800_000_000_000)), 1_800_000_000_000);
});

test('sleepEndsAt understands timed waits, and nothing else', () => {
  const start = 1_800_000_000_000;
  const at = (name: string, cmd: string): number | null => sleepEndsAt(P(1, 0, name, cmd, msToFiletime(start)));
  assert.equal(at('sleep.exe', 'C:\\Program Files\\Git\\usr\\bin\\sleep.exe 3600'), start + 3_600_000);
  assert.equal(at('sleep.exe', 'sleep 5m'), start + 300_000);
  assert.equal(at('sleep.exe', '"C:\\Program Files\\Git\\usr\\bin\\sleep.exe" 1.5h'), start + 5_400_000);
  assert.equal(at('timeout.exe', 'timeout /t 90 /nobreak'), start + 90_000);
  assert.equal(at('sleep.exe', 'sleep infinity'), null);
  assert.equal(at('node.exe', 'node sleep 3600'), null);
  // A huge wait is trusted for 6 hours at most.
  assert.equal(at('sleep.exe', 'sleep 999999'), start + 6 * 3_600_000);
});

test('parseSnapshotJson accepts an array or a single object, reads I/O and skips pid 0', () => {
  const json = JSON.stringify([
    { p: 0, pp: 0, n: 'System Idle Process', c: '0', t: '0', io: '0', cmd: '' },
    { p: 4, pp: 0, n: 'System', c: '0', t: '123', io: '99', cmd: null },
    { p: 28348, pp: 22772, n: 'claude.exe', c: '134391962772404597', t: '50000000', io: '2048', cmd: 'claude.exe --output-format stream-json' },
  ]);
  const procs = parseSnapshotJson(json);
  assert.deepEqual(
    procs.map((p) => p.pid),
    [4, 28348],
  );
  assert.equal(procs[1]!.cpuTicks, 50_000_000);
  assert.equal(procs[1]!.ioBytes, 2048);
  assert.equal(procs[0]!.cmd, '');
  const single = parseSnapshotJson(`\uFEFF${JSON.stringify({ p: 9, pp: 1, n: 'x.exe', c: '1', t: '2', cmd: 'x' })}`);
  assert.equal(single[0]!.pid, 9);
  assert.equal(single[0]!.ioBytes, 0);
});

test('ActivitySampler reports CPU (% of one core) and I/O rates between snapshots', () => {
  const sampler = new ActivitySampler();
  const a = P(1, 0, 'a.exe', '', 10, 0, 0);
  const b = P(2, 0, 'b.exe', '', 20, 0, 1_000);
  assert.equal(sampler.update({ at: 1_000, procs: [a, b] }, 60_000), null);
  // 2 s later: a used 1 s of CPU (50 %); b moved 4 KB (2 KB/s); c started in between with 0.2 s of CPU.
  const c = P(3, 0, 'c.exe', '', 30, 2_000_000, 0);
  const usage = sampler.update({ at: 3_000, procs: [{ ...a, cpuTicks: 10_000_000 }, { ...b, ioBytes: 5_096 }, c] }, 60_000);
  assert.ok(usage);
  assert.equal(Math.round(usage.get(procKey(a))!.cpuPercent), 50);
  assert.equal(usage.get(procKey(b))!.cpuPercent, 0);
  assert.equal(usage.get(procKey(b))!.ioBytesPerSec, 2_048);
  assert.equal(Math.round(usage.get(procKey(c))!.cpuPercent), 10);
});

test('ActivitySampler does not compare with a snapshot that is too old', () => {
  const sampler = new ActivitySampler();
  sampler.update({ at: 0, procs: [] }, 1_000);
  assert.equal(sampler.update({ at: 5_000, procs: [] }, 1_000), null);
});

const GIT_BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';
const scriptDir = (): string => mkdtempSync(path.join(os.tmpdir(), 'cas-snap-'));

test('the real snapshot finds a command under Git Bash whose Windows parent has exited', { skip: !existsSync(GIT_BASH) }, async () => {
  const busy = "process.stdout.write('ready');const t=Date.now();while(Date.now()-t<20000);";
  const shell = spawn(GIT_BASH, ['-c', `timeout 30 "$NODE" -e "$CODE"; echo end`], {
    env: { ...process.env, NODE: process.execPath, CODE: busy },
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  let nodePid = 0;
  try {
    await new Promise((resolve) => shell.stdout.once('data', resolve));
    const { procs } = await new PowerShellSnapshotter(scriptDir()).take([shell.pid!]);
    const root = procs.find((p) => p.pid === shell.pid)!;
    const { tools, helpers } = classifyDescendants(indexProcesses(procs), root);
    const under = [...tools, ...helpers];
    nodePid = under.find((p) => p.name === 'node.exe')?.pid ?? 0;
    assert.ok(nodePid > 0, `node.exe not found among ${under.map((p) => p.name).join(', ')}`);
    assert.ok(under.some((p) => p.name === 'timeout.exe' && p.linked), 'timeout.exe should be linked to its shell');
  } finally {
    if (nodePid) process.kill(nodePid);
    shell.kill();
  }
});

test('the real snapshot fails, rather than miss commands, when the Git Bash table cannot be read', { skip: process.platform !== 'win32' }, async () => {
  const dir = scriptDir();
  const exe = path.join(dir, 'ping.exe');
  copyFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'ping.exe'), exe);
  writeFileSync(path.join(dir, 'msys-2.0.dll'), ''); // looks like a Git Bash folder, but has no ps.exe
  const child = spawn(exe, ['-n', '30', '127.0.0.1'], { stdio: 'ignore', windowsHide: true });
  try {
    await assert.rejects(new PowerShellSnapshotter(scriptDir()).take([child.pid!]), /ps\.exe/);
  } finally {
    child.kill();
  }
});

test('the real snapshot finds detached work by the session it came from, but not windowed programs', { skip: process.platform !== 'win32' }, async () => {
  const sleeper = 'setTimeout(() => {}, 30000)';
  // Stands in for a Claude Code session: its commands inherit CLAUDE_PID.
  const session = spawn(process.execPath, ['-e', sleeper], { stdio: 'ignore', windowsHide: true });
  const env = { ...process.env, CLAUDE_PID: String(session.pid), CODE: sleeper, NODE: process.execPath };
  // Start-Process, from a shell that then exits: the program is left without a parent.
  const start = (program: string, args: string): Promise<number> =>
    new Promise((resolve, reject) => {
      const script = `(Start-Process -PassThru -WindowStyle Hidden ${program} ${args}).Id`;
      const shell = spawn('powershell.exe', ['-NoProfile', '-Command', script], { env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      let out = '';
      shell.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
      shell.on('close', () => (Number(out) > 0 ? resolve(Number(out)) : reject(new Error(`no pid: ${out}`))));
    });
  const started: number[] = [];
  try {
    const [detached, windowed] = await Promise.all([start('$env:NODE', `-ArgumentList '-e','"${sleeper}"'`), start('charmap.exe', '')]);
    started.push(detached, windowed);
    const { procs } = await new PowerShellSnapshotter(scriptDir()).take([session.pid!]);
    const root = procs.find((p) => p.pid === session.pid)!;
    const { commands } = classifyDescendants(indexProcesses(procs), root);
    assert.deepEqual(commands.map((c) => c.root.pid), [detached]);
    assert.equal(commands[0]!.root.detached, true);
    // Another session does not get it.
    const other = await new PowerShellSnapshotter(scriptDir()).take([process.pid]);
    assert.ok(!other.procs.some((p) => p.pid === detached));
  } finally {
    for (const pid of started) try { process.kill(pid); } catch { /* already gone */ }
    session.kill();
  }
});

test('the real snapshot sees which processes listen on a port', { skip: process.platform !== 'win32' }, async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const quiet = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true });
  try {
    const { procs } = await new PowerShellSnapshotter(scriptDir()).take([process.pid]);
    assert.equal(procs.find((p) => p.pid === process.pid)?.listening, true);
    assert.equal(procs.find((p) => p.pid === quiet.pid)?.listening, undefined);
  } finally {
    quiet.kill();
    server.close();
  }
});

test('a shell of an unknown form is known by CLAUDE_PID; MCP servers do not have it', () => {
  const root = P(100, 1, 'claude.exe');
  // As the form already in Claude Code 2.1.358 but not in use yet.
  const newShell = 'powershell.exe -NoProfile -Command "try { $__claudeCode = @{ Path = $env:CLAUDE_CODE_SHELL_HANDOVER_PATH } } catch {}; npm test"';
  const procs = [
    root,
    P(101, 100, 'mcp-server-windows-x64.exe', MCP_SERVER),
    { ...P(102, 100, 'powershell.exe', newShell), owner: 100 },
    { ...P(103, 102, 'node.exe', 'node build.js'), owner: 100 },
    { ...P(104, 100, 'node.exe', 'node other-session.js'), owner: 999 }, // inherited from the session that started Claude
  ];
  const { commands, helpers } = classifyDescendants(indexProcesses(procs), root);
  assert.deepEqual(commands.map((c) => c.procs.map((p) => p.pid)), [[102, 103]]);
  assert.deepEqual(helpers.map((p) => p.pid).sort(), [101, 104]);
  // The wrapper's own words ("npm test") say nothing about a server that runs under it.
  const [shell] = commands;
  assert.equal(endsByItself({ root: shell!.root, procs: [shell!.root, { ...P(105, 102, 'node.exe', 'node server.js'), owner: 100, listening: true }] }), false);
});

test('Docker Desktop is never work, detached or not; a docker client is', () => {
  const root = P(100, 1, 'claude.exe');
  const procs = [
    root,
    { ...P(101, 100, 'com.docker.backend.exe', '"C:\\Program Files\\Docker\\Docker\\resources\\com.docker.backend.exe" run'), detached: true, linked: true },
    P(102, 101, 'com.docker.build.exe'),
    P(103, 101, 'wsl.exe'),
    P(110, 100, 'bash.exe', PIPED_BASH_TOOL),
    P(111, 110, 'Docker Desktop.exe'),
    P(112, 110, 'docker.exe', 'docker run --rm app npm test'),
  ];
  const { commands, helpers } = classifyDescendants(indexProcesses(procs), root);
  assert.deepEqual(commands.map((c) => c.procs.map((p) => p.pid).sort()), [[110, 112]]);
  assert.deepEqual(helpers, []);
});

test('endsByItself: watch modes, test windows and report servers go on like a server', () => {
  const ends = (cmd: string, more: Partial<ProcInfo> = {}): boolean => {
    const shell = P(1, 0, 'bash.exe', PIPED_BASH_TOOL);
    return endsByItself({ root: shell, procs: [shell, { ...P(2, 1, 'node.exe', cmd), ...more }] });
  };
  for (const cmd of [
    'node node_modules/vitest/vitest.mjs --watch',
    'node node_modules/vitest/vitest.mjs watch',
    'node jest.js --watchAll',
    'node --test --watch',
    'node tsc --watch',
    'node npm-cli.js run test:watch',
    'node node_modules/playwright/cli.js test --ui',
    'node node_modules/playwright/cli.js show-report',
    'node node_modules/cypress/bin/cypress open',
  ]) assert.equal(ends(cmd), false, cmd);
  assert.equal(ends('node vite.js --mode test', { listening: true }), false);
  for (const cmd of [
    'node jest.js --watchAll=false',
    'node mocha.js --ui bdd',
    'node --test test/file-watch/watch.spec.ts',
    'node playwright/cli.js test --mode test',
    '"C:\\Program Files\\GitHub CLI\\gh.exe" run watch 123',
    'gh pr checks 12 --watch',
  ]) assert.equal(ends(cmd), true, cmd);
  const limited = P(3, 1, 'timeout.exe', 'timeout 900 npx vitest --watch');
  assert.equal(endsByItself({ root: limited, procs: [limited, P(4, 3, 'node.exe', 'node vitest.mjs --watch')] }), true);
});

test('the real snapshot tells commands from other programs under a session by CLAUDE_PID', { skip: process.platform !== 'win32' }, async () => {
  const wait = ['-n', '30', '127.0.0.1'];
  const command = spawn('ping.exe', wait, { env: { ...process.env, CLAUDE_PID: String(process.pid) }, stdio: 'ignore', windowsHide: true });
  const other = spawn('ping.exe', wait, { env: { ...process.env, CLAUDE_PID: '4' }, stdio: 'ignore', windowsHide: true });
  try {
    const { procs } = await new PowerShellSnapshotter(scriptDir()).take([process.pid]);
    assert.equal(procs.find((p) => p.pid === command.pid)?.owner, process.pid);
    assert.equal(procs.find((p) => p.pid === other.pid)?.owner, undefined);
    const { commands } = classifyDescendants(indexProcesses(procs), procs.find((p) => p.pid === process.pid)!);
    assert.deepEqual(commands.map((c) => c.root.pid), [command.pid]);
  } finally {
    command.kill();
    other.kill();
  }
});
