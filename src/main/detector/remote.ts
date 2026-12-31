/**
 * Remote Control (`claude rc`, or a session started from claude.ai/code on this PC) gives Claude
 * tools that wake the session later from outside, through the cloud. Nothing on this PC shows
 * they are pending, so they are read from the tool calls in the transcript. Seen in Claude Code
 * 2.1.337 (MCP server "claude-code-remote"):
 *
 * - send_later {message, at | delay_minutes}: one message back into THIS session. Returns a
 *   trigger id (trig_…); delete_trigger cancels it. If a turn is running when it is due, it is
 *   delivered after that turn.
 * - create_trigger {name, prompt, cron_expression | run_once_at, persistent_session_id?,
 *   create_new_session_on_fire?, environment_id?}: a scheduled task. By default it fires into
 *   this session (or, with create_new_session_on_fire, starts a new session in this
 *   environment); persistent_session_id fires into another session; environment_id runs it in
 *   another environment. Cron fields are UTC unless prefixed with "CRON_TZ=<zone> ".
 *   update_trigger {trigger_id, enabled?, cron_expression?, run_once_at?} and
 *   delete_trigger {trigger_id} change or remove it.
 * - subscribe_pr_activity {owner, repo, pullNumber}: CI results, reviews and comments arrive as
 *   new turns. Claude is told to end its turn and wait for them, not to poll.
 *   unsubscribe_pr_activity stops them.
 * - watch_url {}: an inbound webhook whose deliveries wake the session; unwatch_url {trigger_id}.
 *
 * Times: "2026-04-20T09:00:00[America/Los_Angeles]" (local time in a zone) or RFC 3339.
 */
import { missedRun, nextCronTime, parseCron, wallToUtc, zoneOffsetMs } from './cron';

/** Tool names of Remote Control's MCP server: mcp__claude-code-remote__send_later. */
const REMOTE_TOOL = /^mcp__claude[-_]code[-_]remote__(\w+)$/;
const TRIGGER_ID = /\btrig_[A-Za-z0-9]+/;

/** A one-shot run is polled once a minute in the cloud and can be delayed by traffic: some slack. */
export const REMOTE_ONCE_GRACE_MS = 15 * 60_000;
/** A recurring run: same slack as a CronCreate job. */
export const REMOTE_CRON_GRACE_MS = 35 * 60_000;
/** A run further ahead than this (tomorrow's reminder) is not tonight's work. */
export const REMOTE_MAX_AHEAD_MS = 6 * 60 * 60_000;

/** Something outside this PC will wake the session: a scheduled message or a subscription. */
export type RemoteWake =
  /** One message at `at`. `target`: another session it fires into (normalized id). */
  | { kind: 'once'; id: string; at: number; target?: string }
  /** A recurring scheduled task; `zone` is the time zone of the cron fields. */
  | { kind: 'cron'; id: string; cron: string; zone: string; target?: string }
  /** Events (PR activity, webhook deliveries) can arrive any time. `pr`: "owner/repo#12". */
  | { kind: 'watch'; id: string; since: number; pr?: string };

/** What a tool call did, in transcript order. Applying the same ops again changes nothing. */
export type RemoteOp =
  | { op: 'add'; wake: RemoteWake }
  | { op: 'reschedule'; id: string; at?: number; cron?: { cron: string; zone: string } }
  | { op: 'end'; id: string };

export interface RemoteCall {
  tool: string;
  input: Record<string, unknown>;
  at: number | null;
}

/** The Remote Control tool a call uses ("send_later"), or null for any other tool. */
export function remoteTool(name: string): string | null {
  return REMOTE_TOOL.exec(name)?.[1] ?? null;
}

/** "session_01AB…" and "cse_01AB…" name the same cloud session. */
export function normalizeSessionId(id: string): string {
  return id.trim().replace(/^[a-z]+_/i, '');
}

/**
 * A fire time as Remote Control takes it: "2026-04-20T09:00:00[America/Los_Angeles]" (local
 * time in that zone) or RFC 3339 ("2026-04-20T17:00:00Z", "...+07:00"). Seconds are dropped, as
 * the scheduler does. A time with neither zone nor offset is read as UTC. null if unreadable.
 */
export function parseFireTime(text: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?\s*(?:\[([^\]]+)\])?$/i.exec(text.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, , offset, zone] = m;
  const wall = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi));
  if (!Number.isFinite(wall)) return null;
  if (offset) {
    if (/^z$/i.test(offset)) return wall;
    const sign = offset.startsWith('-') ? -1 : 1;
    const digits = offset.replace(/[^0-9]/g, '');
    return wall - sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4))) * 60_000;
  }
  if (zone) return wallToUtc(wall, zone.trim());
  return wall;
}

/** "CRON_TZ=Asia/Bangkok 30 8 * * *" → the fields and their zone; fields without one are UTC. */
export function parseRemoteCron(expression: string): { cron: string; zone: string } | null {
  const m = /^\s*(?:(?:CRON_)?TZ=(\S+)\s+)?(.+?)\s*$/i.exec(expression);
  if (!m) return null;
  const zone = m[1] ?? 'UTC';
  // Checked here so an unreadable schedule is dropped once, not on every check.
  return parseCron(m[2]!) === null || zoneOffsetMs(zone, 0) === null ? null : { cron: m[2]!, zone };
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value : null);

/** The fire time of a one-shot call; falls back to the first time in the result after the call. */
function onceTime(value: unknown, call: RemoteCall, result: string): number | null {
  const given = text(value);
  const parsed = given === null ? null : parseFireTime(given);
  if (parsed !== null) return parsed;
  for (const m of result.matchAll(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})/g)) {
    const at = parseFireTime(m[0]);
    if (at !== null && (call.at === null || at > call.at + 30_000)) return at;
  }
  return null;
}

/**
 * What a finished Remote Control call changed. `toolUseId` names a schedule whose result shows
 * no trigger id. Failed calls change nothing.
 */
export function remoteOps(call: RemoteCall, result: string, isError: boolean, toolUseId: string): RemoteOp[] {
  if (isError || /^\s*(?:error|failed)\b/i.test(result)) return [];
  const { input } = call;
  const triggerId = TRIGGER_ID.exec(result)?.[0] ?? toolUseId;
  const since = call.at ?? 0;
  switch (call.tool) {
    case 'send_later': {
      const delay = Number(input.delay_minutes);
      const at =
        text(input.at) === null && Number.isFinite(delay) && delay > 0 && call.at !== null
          ? call.at + delay * 60_000
          : onceTime(input.at, call, result);
      return at === null ? [] : [{ op: 'add', wake: { kind: 'once', id: triggerId, at } }];
    }
    case 'create_trigger': {
      // Another environment (a cloud one, most likely) does not need this PC.
      if (text(input.environment_id) !== null) return [];
      const targetId = text(input.persistent_session_id);
      const target = targetId === null ? undefined : normalizeSessionId(targetId);
      if (text(input.run_once_at) !== null) {
        const at = onceTime(input.run_once_at, call, result);
        return at === null ? [] : [{ op: 'add', wake: { kind: 'once', id: triggerId, at, target } }];
      }
      const cronText = text(input.cron_expression);
      const cron = cronText === null ? null : parseRemoteCron(cronText);
      // Neither: a "poke-only" task that never fires on its own.
      return cron === null ? [] : [{ op: 'add', wake: { kind: 'cron', id: triggerId, ...cron, target } }];
    }
    case 'update_trigger': {
      const id = text(input.trigger_id);
      if (id === null) return [];
      if (input.enabled === false) return [{ op: 'end', id }];
      if (text(input.run_once_at) !== null) {
        const at = onceTime(input.run_once_at, call, result);
        return at === null ? [] : [{ op: 'reschedule', id, at }];
      }
      const cronText = text(input.cron_expression);
      const cron = cronText === null ? null : parseRemoteCron(cronText);
      return cron === null ? [] : [{ op: 'reschedule', id, cron }];
    }
    case 'delete_trigger':
    case 'unwatch_url': {
      const id = text(input.trigger_id);
      return id === null ? [] : [{ op: 'end', id }];
    }
    case 'subscribe_pr_activity': {
      const pr = prName(input);
      // Another Claude session already holds this PR's events: none will come here. (The same
      // session subscribing again is fine: the call is idempotent.)
      const heldElsewhere = /already\s+(?:being\s+)?watch/i.test(result) && /\b(?:another|other|different)\b|\blabel/i.test(result);
      if (pr === null || heldElsewhere) return [];
      return [{ op: 'add', wake: { kind: 'watch', id: `pr:${pr.toLowerCase()}`, since, pr } }];
    }
    case 'unsubscribe_pr_activity': {
      const pr = prName(input);
      return pr === null ? [] : [{ op: 'end', id: `pr:${pr.toLowerCase()}` }];
    }
    case 'watch_url':
      return [{ op: 'add', wake: { kind: 'watch', id: triggerId, since } }];
    default:
      return [];
  }
}

function prName(input: Record<string, unknown>): string | null {
  const owner = text(input.owner);
  const repo = text(input.repo);
  const n = Number(input.pullNumber);
  return owner !== null && repo !== null && Number.isInteger(n) && n > 0 ? `${owner.trim()}/${repo.trim()}#${n}` : null;
}

export function applyRemoteOp(wakes: Map<string, RemoteWake>, op: RemoteOp): void {
  if (op.op === 'add') {
    wakes.set(op.wake.id, op.wake);
  } else if (op.op === 'end') {
    wakes.delete(op.id);
  } else {
    // A task this session did not create (or one read before this app started) is unknown:
    // where it fires cannot be told, so it is left alone.
    const old = wakes.get(op.id);
    if (!old || old.kind === 'watch') return;
    if (op.at !== undefined) wakes.set(op.id, { kind: 'once', id: op.id, at: op.at, target: old.target });
    else if (op.cron) wakes.set(op.id, { kind: 'cron', id: op.id, ...op.cron, target: old.target });
  }
}

/**
 * The next scheduled run that needs this PC, and until when it may still start. `liveTargets`:
 * the cloud ids of the Remote Control sessions running on this PC; a task that fires into any
 * other session runs elsewhere. `lastPromptAt`: when this session last got a prompt; a one-shot
 * message is delivered as one, so a prompt at or after its time means it has arrived.
 * `idleSince`: see missedRun; a recurring task that let a run go by since then no longer exists.
 */
export function remoteSchedule(
  wakes: Iterable<RemoteWake>,
  now: number,
  liveTargets: ReadonlySet<string>,
  lastPromptAt: number | null = null,
  idleSince: number | null = null,
): { nextAt: number; until: number } | null {
  let nextAt: number | null = null;
  let until = 0;
  for (const wake of wakes) {
    if (wake.kind === 'watch') continue;
    if (wake.target !== undefined && !liveTargets.has(wake.target)) continue;
    if (wake.kind === 'once' && wake.target === undefined && lastPromptAt !== null && lastPromptAt >= wake.at) continue;
    const grace = wake.kind === 'once' ? REMOTE_ONCE_GRACE_MS : REMOTE_CRON_GRACE_MS;
    const run = wake.kind === 'once' ? wake.at : nextCronTime(wake.cron, now - grace, 8 * 24 * 60 * 60_000, wake.zone);
    if (run === null || now > run + grace || run - now > REMOTE_MAX_AHEAD_MS) continue;
    if (wake.kind === 'cron' && wake.target === undefined && missedRun(wake.cron, idleSince, now, grace, wake.zone)) continue;
    nextAt = nextAt === null ? run : Math.min(nextAt, run);
    until = Math.max(until, run + grace);
  }
  return nextAt === null ? null : { nextAt, until };
}

/** Subscriptions that can wake the session: the PRs watched, and when the newest one began. */
export function remoteWatching(wakes: Iterable<RemoteWake>): { prs: string[]; since: number } | null {
  const prs: string[] = [];
  let since: number | null = null;
  for (const wake of wakes) {
    if (wake.kind !== 'watch') continue;
    if (wake.pr) prs.push(wake.pr);
    since = since === null ? wake.since : Math.max(since, wake.since);
  }
  return since === null ? null : { prs, since };
}
