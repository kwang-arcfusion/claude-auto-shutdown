import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextCronTime } from '../src/main/detector/cron';
import {
  applyRemoteOp,
  normalizeSessionId,
  parseFireTime,
  parseRemoteCron,
  REMOTE_CRON_GRACE_MS,
  REMOTE_ONCE_GRACE_MS,
  remoteOps,
  remoteSchedule,
  remoteTool,
  remoteWatching,
  type RemoteCall,
  type RemoteWake,
} from '../src/main/detector/remote';

const MIN = 60_000;
const HOUR = 60 * MIN;
/** 01:00 on 13 Dec 2026 in Bangkok. */
const T0 = Date.UTC(2026, 11, 12, 18, 0);
const call = (tool: string, input: Record<string, unknown>, at: number | null = T0): RemoteCall => ({ tool, input, at });

test('parseFireTime reads RFC 3339 and local times in a named zone, dropping seconds', () => {
  assert.equal(parseFireTime('2026-04-20T17:00:00Z'), Date.UTC(2026, 3, 20, 17, 0));
  assert.equal(parseFireTime('2026-04-20T17:00:59.250Z'), Date.UTC(2026, 3, 20, 17, 0));
  assert.equal(parseFireTime('2026-04-20T17:00:00+07:00'), Date.UTC(2026, 3, 20, 10, 0));
  assert.equal(parseFireTime('2026-04-20T17:00:00-0230'), Date.UTC(2026, 3, 20, 19, 30));
  assert.equal(parseFireTime('2026-04-20T09:00:00[America/Los_Angeles]'), Date.UTC(2026, 3, 20, 16, 0)); // PDT
  assert.equal(parseFireTime('2026-12-13T08:30:00[Asia/Bangkok]'), Date.UTC(2026, 11, 13, 1, 30));
  assert.equal(parseFireTime('2026-04-20T09:00+07:00[Asia/Bangkok]'), Date.UTC(2026, 3, 20, 2, 0)); // the offset wins
  assert.equal(parseFireTime('2026-04-20T17:00'), Date.UTC(2026, 3, 20, 17, 0)); // neither: UTC
  // Daylight saving in Los Angeles starts on 8 March 2026.
  assert.equal(parseFireTime('2026-03-07T09:00:00[America/Los_Angeles]'), Date.UTC(2026, 2, 7, 17, 0));
  assert.equal(parseFireTime('2026-03-09T09:00:00[America/Los_Angeles]'), Date.UTC(2026, 2, 9, 16, 0));
  assert.equal(parseFireTime('tomorrow at 9'), null);
  assert.equal(parseFireTime('2026-04-20T09:00:00[Mars/Olympus]'), null);
});

test('nextCronTime reads the fields in a time zone when one is given', () => {
  assert.equal(nextCronTime('30 8 * * *', T0, undefined, 'Asia/Bangkok'), Date.UTC(2026, 11, 13, 1, 30));
  assert.equal(nextCronTime('30 8 * * *', T0, undefined, 'UTC'), Date.UTC(2026, 11, 13, 8, 30));
  assert.equal(nextCronTime('0 * * * *', T0 + 10 * MIN, undefined, 'UTC'), T0 + HOUR);
  // 09:00 in Los Angeles: 17:00 UTC before the switch to daylight saving, 16:00 UTC after it.
  assert.equal(nextCronTime('0 9 * * *', Date.UTC(2026, 2, 7, 0, 0), undefined, 'America/Los_Angeles'), Date.UTC(2026, 2, 7, 17, 0));
  assert.equal(nextCronTime('0 9 * * *', Date.UTC(2026, 2, 8, 0, 0), undefined, 'America/Los_Angeles'), Date.UTC(2026, 2, 8, 16, 0));
  assert.equal(nextCronTime('0 9 * * *', T0, undefined, 'Nowhere/Land'), null);
});

test('parseRemoteCron: UTC fields unless CRON_TZ names a zone; unreadable ones are dropped', () => {
  assert.deepEqual(parseRemoteCron('0 */4 * * *'), { cron: '0 */4 * * *', zone: 'UTC' });
  assert.deepEqual(parseRemoteCron('CRON_TZ=Asia/Bangkok 37 8 * * 1-5'), { cron: '37 8 * * 1-5', zone: 'Asia/Bangkok' });
  assert.deepEqual(parseRemoteCron('TZ=America/Los_Angeles 0 9 * * *'), { cron: '0 9 * * *', zone: 'America/Los_Angeles' });
  assert.equal(parseRemoteCron('every morning'), null);
  assert.equal(parseRemoteCron('CRON_TZ=Nowhere/Land 0 9 * * *'), null);
});

test('remoteTool and normalizeSessionId', () => {
  assert.equal(remoteTool('mcp__claude-code-remote__send_later'), 'send_later');
  assert.equal(remoteTool('mcp__claude_code_remote__subscribe_pr_activity'), 'subscribe_pr_activity');
  assert.equal(remoteTool('mcp__github__send_later'), null);
  assert.equal(remoteTool('Bash'), null);
  assert.equal(normalizeSessionId('session_01TPj8BQoSWk'), '01TPj8BQoSWk');
  assert.equal(normalizeSessionId('cse_01TPj8BQoSWk'), '01TPj8BQoSWk');
});

test('send_later: a delay or a time; the trigger id comes from the result; failures add nothing', () => {
  const ok = '{"trigger_id":"trig_01Abc","name":"Re-check CI"}';
  assert.deepEqual(remoteOps(call('send_later', { message: 'check CI', delay_minutes: 90 }), ok, false, 'toolu_1'), [
    { op: 'add', wake: { kind: 'once', id: 'trig_01Abc', at: T0 + 90 * MIN } },
  ]);
  assert.deepEqual(remoteOps(call('send_later', { message: 'x', at: '2026-12-13T06:00:00[Asia/Bangkok]' }), 'Scheduled.', false, 'toolu_2'), [
    { op: 'add', wake: { kind: 'once', id: 'toolu_2', at: Date.UTC(2026, 11, 12, 23, 0) } },
  ]);
  // A time this app cannot read: the first time in the result after the call is used.
  assert.deepEqual(
    remoteOps(call('send_later', { message: 'x', at: 'in an hour' }), '{"trigger":{"id":"trig_9","created_at":"2026-12-12T18:00:01Z","run_once_at":"2026-12-12T19:00:00Z"}}', false, 'toolu_3'),
    [{ op: 'add', wake: { kind: 'once', id: 'trig_9', at: T0 + HOUR } }],
  );
  assert.deepEqual(remoteOps(call('send_later', { message: 'x', delay_minutes: 5 }), 'boom', true, 'toolu_4'), []);
  assert.deepEqual(remoteOps(call('send_later', { message: 'x', at: '2020-01-01T00:00:00Z' }), 'Error: at must be in the future', false, 'toolu_5'), []);
});

test('create_trigger: this session or a new one here counts; another environment does not', () => {
  const ok = '{"trigger":{"id":"trig_2","enabled":true}}';
  assert.deepEqual(remoteOps(call('create_trigger', { name: 'n', prompt: 'p', initiation: 'human_request', cron_expression: '0 * * * *' }), ok, false, 't1'), [
    { op: 'add', wake: { kind: 'cron', id: 'trig_2', cron: '0 * * * *', zone: 'UTC', target: undefined } },
  ]);
  assert.deepEqual(
    remoteOps(call('create_trigger', { name: 'n', prompt: 'p', initiation: 'own_followup', cron_expression: 'CRON_TZ=Asia/Bangkok 30 2 * * *', create_new_session_on_fire: true }), ok, false, 't2'),
    [{ op: 'add', wake: { kind: 'cron', id: 'trig_2', cron: '30 2 * * *', zone: 'Asia/Bangkok', target: undefined } }],
  );
  assert.deepEqual(remoteOps(call('create_trigger', { name: 'n', prompt: 'p', initiation: 'x', run_once_at: '2026-12-12T20:00:00Z', persistent_session_id: 'session_01Sib' }), ok, false, 't3'), [
    { op: 'add', wake: { kind: 'once', id: 'trig_2', at: T0 + 2 * HOUR, target: '01Sib' } },
  ]);
  assert.deepEqual(remoteOps(call('create_trigger', { name: 'n', prompt: 'p', initiation: 'x', cron_expression: '0 9 * * *', environment_id: 'env_01Cloud' }), ok, false, 't4'), []);
  assert.deepEqual(remoteOps(call('create_trigger', { name: 'n', prompt: 'p', initiation: 'x' }), ok, false, 't5'), []); // poke-only
  assert.deepEqual(remoteOps(call('create_trigger', { name: 'n', prompt: 'p', initiation: 'x', cron_expression: 'hourly' }), ok, false, 't6'), []);
});

test('update_trigger and delete_trigger change or end a scheduled task', () => {
  assert.deepEqual(remoteOps(call('update_trigger', { trigger_id: 'trig_2', enabled: false }), 'ok', false, 'u1'), [{ op: 'end', id: 'trig_2' }]);
  assert.deepEqual(remoteOps(call('update_trigger', { trigger_id: 'trig_2', run_once_at: '2026-12-12T21:00:00Z' }), 'ok', false, 'u2'), [
    { op: 'reschedule', id: 'trig_2', at: T0 + 3 * HOUR },
  ]);
  assert.deepEqual(remoteOps(call('update_trigger', { trigger_id: 'trig_2', cron_expression: '15 * * * *' }), 'ok', false, 'u3'), [
    { op: 'reschedule', id: 'trig_2', cron: { cron: '15 * * * *', zone: 'UTC' } },
  ]);
  assert.deepEqual(remoteOps(call('update_trigger', { trigger_id: 'trig_2', name: 'renamed' }), 'ok', false, 'u4'), []);
  assert.deepEqual(remoteOps(call('delete_trigger', { trigger_id: 'trig_2' }), 'deleted', false, 'd1'), [{ op: 'end', id: 'trig_2' }]);
  assert.deepEqual(remoteOps(call('delete_trigger', { trigger_id: 'trig_2' }), 'not found', true, 'd2'), []);
});

test('PR subscriptions and webhooks are watches; another session holding the PR is not', () => {
  const sub = call('subscribe_pr_activity', { owner: 'Kwang', repo: 'gsai', pullNumber: 12 });
  assert.deepEqual(remoteOps(sub, 'Subscribed to Kwang/gsai#12.', false, 's1'), [
    { op: 'add', wake: { kind: 'watch', id: 'pr:kwang/gsai#12', since: T0, pr: 'Kwang/gsai#12' } },
  ]);
  assert.equal(remoteOps(sub, 'This session is already watching Kwang/gsai#12.', false, 's2').length, 1); // idempotent
  assert.deepEqual(remoteOps(sub, 'Another Claude session is already watching this PR; events will not be delivered here.', false, 's3'), []);
  assert.deepEqual(remoteOps(call('unsubscribe_pr_activity', { owner: 'kwang', repo: 'gsai', pullNumber: 12 }), 'ok', false, 's4'), [
    { op: 'end', id: 'pr:kwang/gsai#12' },
  ]);
  assert.deepEqual(remoteOps(call('watch_url', {}), '{"url":"https://example.invalid/hook","trigger_id":"trig_W1"}', false, 'w1'), [
    { op: 'add', wake: { kind: 'watch', id: 'trig_W1', since: T0 } },
  ]);
  assert.deepEqual(remoteOps(call('unwatch_url', { trigger_id: 'trig_W1' }), 'ok', false, 'w2'), [{ op: 'end', id: 'trig_W1' }]);
  assert.deepEqual(remoteOps(call('list_triggers', {}), '[]', false, 'l1'), []);
});

test('applyRemoteOp: add, reschedule a known task, ignore unknown ones, end', () => {
  const wakes = new Map<string, RemoteWake>();
  applyRemoteOp(wakes, { op: 'add', wake: { kind: 'once', id: 'a', at: T0 + HOUR, target: 'x' } });
  applyRemoteOp(wakes, { op: 'reschedule', id: 'a', at: T0 + 2 * HOUR });
  assert.deepEqual(wakes.get('a'), { kind: 'once', id: 'a', at: T0 + 2 * HOUR, target: 'x' });
  applyRemoteOp(wakes, { op: 'reschedule', id: 'a', cron: { cron: '0 * * * *', zone: 'UTC' } });
  assert.deepEqual(wakes.get('a'), { kind: 'cron', id: 'a', cron: '0 * * * *', zone: 'UTC', target: 'x' });
  applyRemoteOp(wakes, { op: 'reschedule', id: 'unknown', at: T0 });
  assert.equal(wakes.has('unknown'), false);
  applyRemoteOp(wakes, { op: 'end', id: 'a' });
  assert.equal(wakes.size, 0);
});

test('remoteSchedule: runs within 6 hours keep the PC on, with slack for a late start', () => {
  const none = new Set<string>();
  const once = (at: number, target?: string): RemoteWake => ({ kind: 'once', id: `o${at}`, at, target });
  assert.deepEqual(remoteSchedule([once(T0 + 90 * MIN)], T0, none), { nextAt: T0 + 90 * MIN, until: T0 + 90 * MIN + REMOTE_ONCE_GRACE_MS });
  assert.equal(remoteSchedule([once(T0 + 7 * HOUR)], T0, none), null); // tomorrow's reminder
  assert.notEqual(remoteSchedule([once(T0 - 10 * MIN)], T0, none), null); // may still start late
  assert.equal(remoteSchedule([once(T0 - 20 * MIN)], T0, none), null);
  // Already delivered: a prompt came in at or after its time.
  assert.equal(remoteSchedule([once(T0 - 5 * MIN)], T0, none, T0 - 4 * MIN), null);
  assert.notEqual(remoteSchedule([once(T0 + 30 * MIN)], T0, none, T0 - 4 * MIN), null);
  // Into another session: only when that session runs on this PC.
  assert.equal(remoteSchedule([once(T0 + HOUR, 'sib')], T0, none), null);
  assert.notEqual(remoteSchedule([once(T0 + HOUR, 'sib')], T0, new Set(['sib'])), null);
  // Hourly in UTC: the next run, counting the one that may still start late.
  const hourly: RemoteWake = { kind: 'cron', id: 'c', cron: '0 * * * *', zone: 'UTC' };
  assert.deepEqual(remoteSchedule([hourly], T0 + 10 * MIN, none), { nextAt: T0, until: T0 + REMOTE_CRON_GRACE_MS });
  assert.deepEqual(remoteSchedule([hourly], T0 + 40 * MIN, none), { nextAt: T0 + HOUR, until: T0 + HOUR + REMOTE_CRON_GRACE_MS });
  assert.equal(remoteSchedule([{ kind: 'cron', id: 'd', cron: '0 9 * * *', zone: 'Asia/Bangkok' }], T0, none), null); // 8 hours ahead
  assert.equal(remoteSchedule([{ kind: 'watch', id: 'w', since: T0 }], T0, none), null);
});

test('remoteWatching lists the PRs watched and when the newest watch began', () => {
  assert.equal(remoteWatching([]), null);
  assert.deepEqual(
    remoteWatching([
      { kind: 'watch', id: 'pr:a/b#1', since: T0, pr: 'a/b#1' },
      { kind: 'watch', id: 'trig_W', since: T0 + MIN },
      { kind: 'once', id: 'o', at: T0 },
    ]),
    { prs: ['a/b#1'], since: T0 + MIN },
  );
});
