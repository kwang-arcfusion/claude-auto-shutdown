import { open, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { TranscriptState } from '../../shared/types';
import { remoteOps, remoteTool, type RemoteCall, type RemoteOp } from './remote';

/** System entries Claude Code writes once a turn has finished. */
const ENDED_SYSTEM_SUBTYPES = new Set(['stop_hook_summary', 'turn_duration']);
/** Entries written while a model request is in flight. */
const RUNNING_TYPES = new Set(['api-request', 'api-request-blob', 'progress']);
/** Assistant stop reasons that do not end the turn (max_tokens: Claude Code resumes by itself). */
const CONTINUING_STOP_REASONS = new Set(['tool_use', 'pause_turn', 'max_tokens']);
/** Tools whose input.command runs in a shell. */
const COMMAND_TOOLS = new Set(['Bash', 'PowerShell', 'Monitor']);
/** Timed waits are trusted only this far (same limit as a running `sleep` process). */
const MAX_TIMED_WAIT_SECONDS = 6 * 3600;
/** A wait with no set length (a polling loop, `gh run watch`) counts as active this long at most. */
export const MAX_OPEN_WAIT_SECONDS = 3 * 3600;

/** A command that waits on purpose, from when it was called until it should be over (ms). */
export interface TimedWait {
  at: number;
  endsAt: number;
}

/**
 * Commands that wait on purpose for something without a set length: a loop that sleeps between
 * checks (`while (...) { Start-Sleep 30 }`, `until [ -f x ]; do sleep 5; done`), `gh run watch`,
 * `Wait-Process`, `Wait-Job`, `docker wait`, `kubectl wait`. They can sit still for a long
 * time; Claude's own loops on this PC all had a deadline or a retry limit.
 */
export function openEndedWait(command: string): boolean {
  // Loop keywords as code ("for (", "for x in", "while", "until", "do"), not "for" in a message.
  const loop = /\b(?:while|until|do|foreach)\b|\bfor\s*\(|\bfor\s+\$?\w+\s+in\b/i.test(command);
  const sleeps = /\bStart-Sleep\b|(?:^|[\s;&|(])sleep\s+\d|\btimeout(?:\.exe)?\s+[/-]t\s+\d|\btime\.sleep\(/i.test(command);
  if (loop && sleeps) return true;
  return /\bgh\s+run\s+watch\b|\bgh\s+pr\s+checks\b[^\n]*--watch\b|\bWait-Process\b|\bWait-Job\b|\bReceive-Job\b[^\n]*-Wait\b|\b(?:docker|podman)(?:\.exe)?\s+wait\b|\bkubectl\s+wait\b/i.test(command);
}
const SECONDS_PER_UNIT: Record<string, number> = { '': 1, s: 1, m: 60, h: 3600, d: 86400 };

/**
 * Seconds a shell command deliberately waits: PowerShell `Start-Sleep 600` / `-Seconds 600` /
 * `-Milliseconds 500` and its `sleep` alias, `sleep 10m`, `timeout /t 60`, `time.sleep(5)`. Several
 * waits add up; the total is capped. 0 when there is none.
 */
export function timedWaitSeconds(command: string): number {
  let total = 0;
  for (const m of command.matchAll(/\bStart-Sleep\b\s*(?:-(\w+)\s*)?(\d+(?:\.\d+)?)/gi)) {
    total += /^m/i.test(m[1] ?? '') ? Number(m[2]) / 1000 : Number(m[2]);
  }
  for (const m of command.matchAll(/(?:^|[\s;&|(])sleep\s+(\d+(?:\.\d+)?)([smhd]?)(?![\w.])/gi)) {
    total += Number(m[1]) * SECONDS_PER_UNIT[m[2]!.toLowerCase()]!;
  }
  for (const m of command.matchAll(/\btimeout(?:\.exe)?\s+[/-]t\s+(\d+)/gi)) total += Number(m[1]);
  for (const m of command.matchAll(/\btime\.sleep\(\s*(\d+(?:\.\d+)?)\s*\)/g)) total += Number(m[1]);
  return Number.isFinite(total) ? Math.min(total, MAX_TIMED_WAIT_SECONDS) : 0;
}

/** A CronCreate job (fixed-interval /loop, reminder). Claude Code keeps it in memory only. */
export interface CronJob {
  id: string;
  cron: string;
  recurring: boolean;
  createdAt: number;
  /** When Claude Code deletes a recurring job (ms), if the result of CronCreate said so. */
  expiresAt?: number;
}

function resultText(block: Record<string, unknown>): string {
  const content = block.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (part !== null && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''))
    .join('\n');
}

type Entry = Record<string, unknown> & { type: string };

function parseEntry(line: string): Entry | null {
  const text = line.trim();
  if (!text) return null;
  try {
    const entry = JSON.parse(text) as unknown;
    return entry !== null && typeof entry === 'object' && typeof (entry as Entry).type === 'string' ? (entry as Entry) : null;
  } catch {
    return null; // a partial line at the edge of the read window
  }
}

const messageOf = (entry: Entry): Record<string, unknown> => (entry.message ?? {}) as Record<string, unknown>;

function blocksOf(entry: Entry): Array<Record<string, unknown>> {
  const content = messageOf(entry).content;
  return Array.isArray(content) ? (content.filter((b) => b !== null && typeof b === 'object') as Array<Record<string, unknown>>) : [];
}

function firstText(entry: Entry): string {
  const content = messageOf(entry).content;
  if (typeof content === 'string') return content;
  for (const block of blocksOf(entry)) if (block.type === 'text' && typeof block.text === 'string') return block.text;
  return '';
}

const isInterrupt = (entry: Entry): boolean => entry.type === 'user' && firstText(entry).startsWith('[Request interrupted by user');

/** Whether this entry marks the end of a turn. */
function endsTurn(entry: Entry): boolean {
  if (entry.type === 'system') return ENDED_SYSTEM_SUBTYPES.has(String(entry.subtype));
  if (entry.type === 'assistant') {
    const stop = messageOf(entry).stop_reason;
    return typeof stop === 'string' && !CONTINUING_STOP_REASONS.has(stop);
  }
  return isInterrupt(entry);
}

export interface PendingTool {
  id: string;
  name: string;
  /** When the call was written (ms), if the entry had a timestamp. */
  at: number | null;
}

/**
 * Work that goes on after its tool call returned, as the transcript announces it:
 * - "command": a background shell (Bash, PowerShell, a Monitor's script). Its processes are under the session;
 * - "socket": a Monitor on a WebSocket, inside Claude Code itself: no process;
 * - "mcp": an MCP call the server runs as a background task: no process on this PC, maybe;
 * - "agent": a background agent or workflow.
 */
export interface BackgroundTask {
  id: string;
  kind: 'command' | 'socket' | 'mcp' | 'agent';
  /** The tool that started it. */
  tool: string;
  at: number;
  /** A Monitor stops by itself at this time (ms). */
  endsAt?: number;
}

export interface TranscriptInfo {
  state: TranscriptState;
  /** Tool calls in the current turn without a result yet: running, or waiting for permission. */
  pendingTools: PendingTool[];
  /** When the latest ScheduleWakeup call will wake the session (ms), unless the loop was stopped. */
  scheduledWakeAt: number | null;
  /** Commands that wait on purpose: `Start-Sleep 3600` called at T waits until T plus an hour. */
  waits: TimedWait[];
  /** CronCreate jobs created and not deleted in the part that was read. */
  crons: CronJob[];
  /** Job ids deleted with CronDelete, or missing from a later CronList, in the part that was read. */
  deletedCrons: string[];
  /** Remote Control schedules and subscriptions made, changed or ended, in order. */
  remote: RemoteOp[];
  /** When the newest prompt (a message that starts a turn, not a tool result) was written. */
  lastPromptAt: number | null;
  /** The last turn ended with an API error (usage limit, overload...): its text. */
  endedWithError: string | null;
  /** That error is a usage limit: when it resets (ms). */
  limitResetsAt: number | null;
  /** Background work announced, with no end recorded yet. */
  tasks: BackgroundTask[];
}

export const emptyTranscriptInfo = (): TranscriptInfo => ({
  state: 'unknown',
  pendingTools: [],
  scheduledWakeAt: null,
  waits: [],
  crons: [],
  deletedCrons: [],
  remote: [],
  lastPromptAt: null,
  endedWithError: null,
  limitResetsAt: null,
  tasks: [],
});

const objectOf = (value: unknown): Record<string, unknown> => (value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {});

/**
 * When the usage limit behind an API error resets. Claude Code 2.1.358 writes it as a number (seconds):
 * {"apiError":"usage_limit_reached","apiErrorParams":{"rate_limit_info":{"resetsAt":1798476000,...}},
 *  "quotaLimits":{"resetsAt":1798476000,...}}. Without one, the text is read: "resets 11:40pm".
 */
function limitResetTime(entry: Entry, text: string, at: number | null): number | null {
  if (entry.error !== 'rate_limit' && entry.apiError !== 'usage_limit_reached') return null;
  for (const source of [objectOf(entry.quotaLimits), objectOf(objectOf(entry.apiErrorParams).rate_limit_info)]) {
    const value = source.resetsAt;
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value < 1e12 ? value * 1000 : value;
  }
  const match = /\bresets (\d{1,2})(?::(\d{2}))?\s*([ap])m\b/i.exec(text);
  if (!match || at === null) return null;
  const reset = new Date(at);
  reset.setHours((Number(match[1]) % 12) + (match[3]!.toLowerCase() === 'p' ? 12 : 0), Number(match[2] ?? 0), 0, 0);
  if (reset.getTime() <= at) reset.setDate(reset.getDate() + 1);
  return reset.getTime();
}

/** A background task's status in a notification that does not mean it is over. */
const TASK_GOES_ON = /^(?:running|working|pending|paused|in[_-]progress|input[_-]required)$/i;
/** Notifications without a status that still end a task: a copied conversation's work, a Monitor, an MCP task. */
const TASK_OVER = /belongs to the original conversation|\[WebSocket closed|\[Monitor expired|stopped checking on a background MCP task/;

/** The text of an entry that can carry a <task-notification>: queued, delivered mid-turn, or as a prompt. */
function noticeText(entry: Entry): string {
  let text = '';
  if (entry.type === 'queue-operation') text = typeof entry.content === 'string' ? entry.content : '';
  else if (entry.type === 'attachment') text = String(objectOf(entry.attachment).prompt ?? '');
  else if (entry.type === 'user') text = firstText(entry);
  return text.includes('<task-notification>') ? text : '';
}

/** Ids (of the task and of the call that started it) of background work that a notification ends. */
function endedTasks(text: string): string[] {
  const ids: string[] = [];
  for (const [, body = ''] of text.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
    const field = (name: string): string | undefined => new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`).exec(body)?.[1];
    const status = field('status');
    if (status !== undefined ? TASK_GOES_ON.test(status) : !TASK_OVER.test(body)) continue;
    for (const id of [field('task-id'), field('tool-use-id')]) if (id) ids.push(id);
  }
  return ids;
}

/** Entry types that matter here. Every other one is skipped, or known by its type alone. */
const READ_TYPES = new Set(['assistant', 'user', 'system', 'queue-operation', 'attachment']);

/** A tool call whose result has not been read yet. */
interface Call {
  name: string;
  input: Record<string, unknown>;
  at: number | null;
}

/** Follows a transcript entry by entry, in order. */
export class TranscriptAnalyzer {
  private state: TranscriptState = 'unknown';
  private readonly pending = new Map<string, PendingTool>();
  private readonly calls = new Map<string, Call>();
  private readonly remoteCalls = new Map<string, RemoteCall>();
  private readonly remote: RemoteOp[] = [];
  private readonly crons = new Map<string, CronJob>();
  private readonly deletedCrons = new Set<string>();
  private readonly tasks = new Map<string, BackgroundTask & { ids: string[] }>();
  /** Ended tasks and their calls: a quick one can end before its call's result is written. */
  private readonly ended = new Set<string>();
  private scheduledWakeAt: number | null = null;
  private waits: TimedWait[] = [];
  private lastError: string | null = null;
  private limitResetsAt: number | null = null;
  private lastPromptAt: number | null = null;

  /** Adds one line; false when it is not a complete entry (cut off, or still being written). */
  addLine(line: string): boolean {
    const entry = parseEntry(line);
    if (entry) this.add(entry);
    return entry !== null;
  }

  /**
   * Adds the line in `data` from `start` to `end`. The biggest entries by far (whole model requests)
   * start with their type, which is all that matters about them: they are not parsed.
   */
  addBytes(data: Buffer, start: number, end: number): boolean {
    const type = /^\{"type":"([\w-]+)"/.exec(data.toString('latin1', start, Math.min(end, start + 64)))?.[1];
    if (type !== undefined && !READ_TYPES.has(type)) {
      if (RUNNING_TYPES.has(type)) this.state = 'running';
      return true;
    }
    return this.addLine(data.toString('utf8', start, end));
  }

  private add(entry: Entry): void {
    if (RUNNING_TYPES.has(entry.type)) {
      this.state = 'running';
      return;
    }
    if (!READ_TYPES.has(entry.type)) return;
    const parsed = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : Number.NaN;
    const at = Number.isFinite(parsed) ? parsed : null;
    for (const id of endedTasks(noticeText(entry))) this.endTask(id);
    if (entry.type === 'queue-operation' || entry.type === 'attachment') return;

    const over = endsTurn(entry);
    if (entry.type === 'system') {
      if (over) this.state = 'ended';
    } else if (entry.type === 'assistant' || entry.isMeta !== true) {
      this.state = over ? 'ended' : 'running';
    }
    const hasResults = entry.type === 'user' && blocksOf(entry).some((b) => b.type === 'tool_result');
    // An API error ends the turn as an assistant entry (isApiErrorMessage, e.g. a 429 "You've hit
    // your 5-hour limit"); any later reply or prompt means Claude went on.
    if (entry.type === 'assistant' && entry.isApiErrorMessage === true) {
      const text = firstText(entry).replace(/\s+/g, ' ').trim();
      this.lastError = text.slice(0, 140) || 'API error';
      this.limitResetsAt = limitResetTime(entry, text, at);
    } else if (entry.type === 'assistant' || (entry.type === 'user' && entry.isMeta !== true && !hasResults)) {
      this.lastError = null;
      this.limitResetsAt = null;
    }
    const isPrompt = entry.type === 'user' && entry.isMeta !== true && entry.isCompactSummary !== true && !isInterrupt(entry) && !hasResults;
    if (isPrompt && at !== null) this.lastPromptAt = at;
    if (entry.type === 'assistant') this.addCalls(entry, at);
    else if (hasResults) this.addResults(entry, at);
    if (over) this.pending.clear(); // calls left from an interrupted turn no longer matter
  }

  private addCalls(entry: Entry, at: number | null): void {
    for (const block of blocksOf(entry)) {
      if (block.type !== 'tool_use' || typeof block.id !== 'string') continue;
      const name = typeof block.name === 'string' ? block.name : '';
      const input = objectOf(block.input);
      this.pending.set(block.id, { id: block.id, name, at });
      const remoteName = remoteTool(name);
      if (remoteName !== null) {
        this.remoteCalls.set(block.id, { tool: remoteName, input, at });
        continue;
      }
      if (name === 'ScheduleWakeup') {
        const delay = Number(input.delaySeconds);
        if (input.stop === true) this.scheduledWakeAt = null;
        else if (at !== null && Number.isFinite(delay)) this.scheduledWakeAt = at + Math.min(3600, Math.max(60, delay)) * 1000;
        continue;
      }
      if (name === 'CronDelete' && typeof input.id === 'string') {
        this.dropCron(input.id);
        continue;
      }
      // Kept until the result comes; of the input, only what is needed then.
      this.calls.set(block.id, { name, at, input: { cron: input.cron, ws: input.ws, task_id: input.task_id ?? input.shell_id } });
      if (COMMAND_TOOLS.has(name) && typeof input.command === 'string' && at !== null) {
        const seconds = Math.max(timedWaitSeconds(input.command), openEndedWait(input.command) ? MAX_OPEN_WAIT_SECONDS : 0);
        if (seconds > 0) {
          this.waits = this.waits.filter((w) => w.endsAt > at - 60 * 60_000); // a day-long session makes thousands
          this.waits.push({ at, endsAt: at + seconds * 1000 });
        }
      }
    }
  }

  private addResults(entry: Entry, at: number | null): void {
    const structured = objectOf(entry.toolUseResult); // one per entry, for its only result
    for (const block of blocksOf(entry)) {
      if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
      const id = block.tool_use_id;
      this.pending.delete(id);
      const failed = block.is_error === true;
      const remoteCall = this.remoteCalls.get(id);
      if (remoteCall) {
        this.remoteCalls.delete(id);
        this.remote.push(...remoteOps(remoteCall, resultText(block), failed, id));
        continue;
      }
      const call = this.calls.get(id);
      this.calls.delete(id);
      if (failed) continue;
      if (call?.name === 'CronCreate' && typeof call.input.cron === 'string') {
        // "Scheduled recurring job <id> (...)" / "Scheduled one-shot task <id> (...)"
        const match = /Scheduled (recurring job|one-shot task) (\S+) \(/.exec(resultText(block));
        const createdAt = call.at ?? at ?? 0;
        const maxAge = Number(structured.maxAgeMs);
        this.addCron({
          id: match?.[2] ?? id,
          cron: call.input.cron,
          recurring: match ? match[1] === 'recurring job' : true,
          createdAt,
          ...(maxAge > 0 ? { expiresAt: createdAt + maxAge } : {}),
        });
      } else if (call?.name === 'CronList' && Array.isArray(structured.jobs)) {
        this.syncCrons(structured.jobs.map(objectOf), at);
      } else if (call?.name === 'TaskStop' || call?.name === 'KillShell') {
        if (typeof call.input.task_id === 'string') this.endTask(call.input.task_id);
      } else {
        this.addTask(id, call, structured, block, call?.at ?? at);
      }
    }
  }

  private addCron(job: CronJob): void {
    this.crons.set(job.id, job);
    this.deletedCrons.delete(job.id);
  }

  private dropCron(id: string): void {
    this.crons.delete(id);
    this.deletedCrons.add(id);
  }

  /** CronList names every job there is: others were cancelled in Claude's own window, say. */
  private syncCrons(jobs: Array<Record<string, unknown>>, at: number | null): void {
    const listed = new Set(jobs.map((job) => job.id));
    for (const id of [...this.crons.keys()]) if (!listed.has(id)) this.dropCron(id);
    for (const { id, cron, recurring } of jobs) {
      if (typeof id !== 'string' || typeof cron !== 'string' || this.crons.has(id)) continue;
      this.addCron({ id, cron, recurring: recurring === true, createdAt: at ?? 0 });
    }
  }

  /** The result of a call that started background work: {"backgroundTaskId":"b6qryfu0o",...} and the like. */
  private addTask(callId: string, call: Call | undefined, structured: Record<string, unknown>, block: Record<string, unknown>, at: number | null): void {
    if (at === null) return;
    const tool = call?.name ?? '';
    const start = (ids: unknown[], task: Pick<BackgroundTask, 'kind' | 'endsAt'>): void => {
      const known = ids.filter((id): id is string => typeof id === 'string' && id !== '');
      if (known.length === 0 || [callId, ...known].some((id) => this.ended.has(id))) return;
      this.tasks.set(callId, { id: known[0]!, tool, at, ...task, ids: known });
    };
    if (tool === 'Monitor') {
      // {"taskId":"s1","timeoutMs":120000,"persistent":false}; "persistent" ones have no time limit.
      const timeout = Number(structured.timeoutMs);
      const endsAt = structured.persistent !== true && timeout > 0 ? { endsAt: at + timeout } : {};
      start([structured.taskId], { kind: call!.input.ws !== undefined ? 'socket' : 'command', ...endsAt });
    } else if (structured.backgroundTaskId !== undefined) {
      start([structured.backgroundTaskId], { kind: 'command' });
    } else if (structured.status === 'async_launched') {
      start([structured.taskId ?? structured.agentId], { kind: 'agent' });
    } else if (tool.startsWith('mcp__')) {
      // 'MCP tool "x" started server-side task <id>, running in the background as task <id>...'
      const text = resultText(block);
      if (/started server-side task \S+(?:\. It was moved|, running in the background)/.test(text)) {
        start([...text.matchAll(/\btask ([\w-]*\d[\w-]*)/g)].map((m) => m[1]).concat(callId), { kind: 'mcp' });
      }
    }
  }

  private endTask(id: string): void {
    this.ended.add(id);
    for (const [callId, task] of this.tasks) if (callId === id || task.ids.includes(id)) this.tasks.delete(callId);
  }

  info(): TranscriptInfo {
    return {
      state: this.state,
      pendingTools: [...this.pending.values()],
      scheduledWakeAt: this.scheduledWakeAt,
      waits: this.waits,
      crons: [...this.crons.values()],
      deletedCrons: [...this.deletedCrons],
      remote: this.remote,
      lastPromptAt: this.lastPromptAt,
      endedWithError: this.lastError,
      limitResetsAt: this.limitResetsAt,
      tasks: [...this.tasks.values()].map(({ ids: _ids, ...task }) => task),
    };
  }
}

export function analyzeTranscriptLines(lines: readonly string[]): TranscriptInfo {
  const analyzer = new TranscriptAnalyzer();
  for (const line of lines) analyzer.addLine(line);
  return analyzer.info();
}

/** Works out from the end of a transcript whether the last turn has finished. */
export const classifyTranscriptLines = (lines: readonly string[]): TranscriptState => analyzeTranscriptLines(lines).state;

async function readTail(file: string, size: number, maxBytes: number): Promise<string[]> {
  const handle = await open(file, 'r');
  try {
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf8').split('\n');
    if (start > 0) lines.shift(); // the first line is cut off
    return lines;
  } finally {
    await handle.close();
  }
}

export async function readTranscriptInfo(file: string, size: number): Promise<TranscriptInfo> {
  let info: TranscriptInfo = emptyTranscriptInfo();
  // Tool results can make single lines huge, so widen the window once if needed.
  for (const window of [256 * 1024, 4 * 1024 * 1024]) {
    info = analyzeTranscriptLines(await readTail(file, size, window));
    if (info.state !== 'unknown' || size <= window) break;
  }
  return info;
}

export async function readTranscriptState(file: string, size: number): Promise<TranscriptState> {
  return (await readTranscriptInfo(file, size)).state;
}

/** How much of a transcript is read at a time. */
const READ_CHUNK_BYTES = 4 * 1024 * 1024;
/** Bytes compared to make sure a transcript was only added to since the last look. */
const SAME_FILE_BYTES = 256;

interface FollowedFile {
  analyzer: TranscriptAnalyzer;
  /** Everything before this has been read. */
  offset: number;
  /** The last bytes before `offset`. */
  before: Buffer;
  mtimeMs: number;
  size: number;
  info: TranscriptInfo;
}

/**
 * Follows the transcripts of open sessions: the whole file on the first look, then only what was
 * added. The end of the file is not enough: right after Claude schedules a wake-up, one model
 * request can add hundreds of KB. A file that was rewritten is read again from the start.
 */
export class TranscriptReader {
  private readonly files = new Map<string, FollowedFile>();

  constructor(private readonly limit = 200) {}

  /** `mtimeMs` and `size` are the file's own. Calls for one file must not overlap. */
  async get(file: string, mtimeMs: number, size: number): Promise<TranscriptInfo> {
    let known = this.files.get(file);
    this.files.delete(file); // Map order = recency; and a failed read starts over next time
    if (!known || known.mtimeMs !== mtimeMs || known.size !== size) known = await this.read(file, known, mtimeMs, size);
    this.files.set(file, known);
    while (this.files.size > this.limit) this.files.delete(this.files.keys().next().value!);
    return known.info;
  }

  private async read(file: string, known: FollowedFile | undefined, mtimeMs: number, size: number): Promise<FollowedFile> {
    const handle = await open(file, 'r');
    try {
      const readAt = async (position: number, length: number): Promise<Buffer> => {
        const buffer = Buffer.allocUnsafe(length);
        const { bytesRead } = await handle.read(buffer, 0, length, position);
        return buffer.subarray(0, bytesRead);
      };
      const added = known !== undefined && size >= known.offset && (await readAt(known.offset - known.before.length, known.before.length)).equals(known.before);
      const analyzer = added ? known!.analyzer : new TranscriptAnalyzer();
      let offset = added ? known!.offset : 0;
      let rest: Buffer = Buffer.alloc(0); // the start of a line that goes on in the next chunk
      for (let position = offset; position < size; ) {
        const chunk = await readAt(position, Math.min(READ_CHUNK_BYTES, size - position));
        if (chunk.length === 0) break;
        position += chunk.length;
        const data = rest.length > 0 ? Buffer.concat([rest, chunk]) : chunk;
        let start = 0;
        for (let end = data.indexOf(10, rest.length); end >= 0; end = data.indexOf(10, start)) {
          analyzer.addBytes(data, start, end);
          start = end + 1;
        }
        offset += start;
        rest = data.subarray(start);
      }
      // A last line without its line break may still be being written: it is taken once it is whole.
      if (rest.length > 0 && analyzer.addLine(rest.toString('utf8'))) offset += rest.length;
      const length = Math.min(SAME_FILE_BYTES, offset);
      return { analyzer, offset, before: await readAt(offset - length, length), mtimeMs, size, info: analyzer.info() };
    } finally {
      await handle.close();
    }
  }
}

/**
 * Caches the analysis of the end of a transcript (subagents, sessions that are not open) by file size and modification time. Least recently used entries
 * are evicted one at a time, so a session with hundreds of subagents never forces a re-read
 * of everything.
 */
export class TranscriptInfoCache {
  private readonly entries = new Map<string, { mtimeMs: number; size: number; info: TranscriptInfo }>();

  constructor(private readonly limit = 2000) {}

  get size(): number {
    return this.entries.size;
  }

  async get(file: string, mtimeMs: number, size: number): Promise<TranscriptInfo> {
    const hit = this.entries.get(file);
    if (hit && hit.mtimeMs === mtimeMs && hit.size === size) {
      this.entries.delete(file); // Map order = recency
      this.entries.set(file, hit);
      return hit.info;
    }
    const info = await readTranscriptInfo(file, size);
    this.entries.delete(file);
    this.entries.set(file, { mtimeMs, size, info });
    while (this.entries.size > this.limit) this.entries.delete(this.entries.keys().next().value!);
    return info;
  }
}

/** Claude Code's project folder name for a working directory. */
export const projectSlug = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, '-');

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

/** How often to look again for copies of a session's transcript in other project folders. */
export const TRANSCRIPT_RESCAN_MS = 2 * 60_000;

export interface TranscriptCopy {
  file: string;
  mtimeMs: number;
  size: number;
}

/**
 * Finds `<claudeDir>/projects/<slug>/<sessionId>.jsonl`. One session can have copies in several
 * project folders: after it moves into a worktree, the status file's cwd names the worktree while
 * Claude keeps writing the transcript under the folder it started in (the copy it left ends with
 * a "relocated" entry). So every folder is searched, and the most recently written copy is the
 * live one; the cwd alone can point at a copy that stopped hours ago.
 */
export class TranscriptLocator {
  private readonly cache = new Map<string, { files: string[]; checkedAt: number }>();

  /** Every copy of the session's transcript, most recently written first. */
  async locateAll(projectsDir: string, sessionId: string, cwd: string | undefined, now: number): Promise<TranscriptCopy[]> {
    let entry = this.cache.get(sessionId);
    if (!entry || now - entry.checkedAt >= TRANSCRIPT_RESCAN_MS) {
      entry = { files: await this.search(projectsDir, sessionId, cwd), checkedAt: now };
      this.cache.delete(sessionId);
      this.cache.set(sessionId, entry);
      if (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value!);
    }
    const copies = await Promise.all(
      entry.files.map(async (file): Promise<TranscriptCopy | null> => {
        try {
          const stats = await stat(file);
          return { file, mtimeMs: stats.mtimeMs, size: stats.size };
        } catch {
          return null; // deleted since the search
        }
      }),
    );
    const found = copies.filter((c): c is TranscriptCopy => c !== null).sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (found.length < entry.files.length) this.cache.delete(sessionId); // search again next time
    return found;
  }

  /** The live copy (most recently written), or null. */
  async locate(projectsDir: string, sessionId: string, cwd: string | undefined, now: number): Promise<string | null> {
    return (await this.locateAll(projectsDir, sessionId, cwd, now))[0]?.file ?? null;
  }

  private async search(projectsDir: string, sessionId: string, cwd: string | undefined): Promise<string[]> {
    const name = `${sessionId}.jsonl`;
    let dirs: string[] = [];
    try {
      dirs = await readdir(projectsDir);
    } catch {
      dirs = [];
    }
    // The cwd's folder first (the usual place), then every other one.
    const first = cwd ? projectSlug(cwd) : null;
    const ordered = first ? [first, ...dirs.filter((d) => d !== first)] : dirs;
    const hits = await Promise.all(
      ordered.map(async (dir) => {
        const candidate = path.join(projectsDir, dir, name);
        return (await exists(candidate)) ? candidate : null;
      }),
    );
    return hits.filter((file): file is string => file !== null);
  }
}

/** Latest modification time of any file under `dir` (e.g. subagent transcripts). */
export async function latestMtimeUnder(dir: string, depth = 3): Promise<number | null> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  let latest: number | null = null;
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    let mtime: number | null = null;
    if (entry.isDirectory()) {
      if (depth > 0) mtime = await latestMtimeUnder(full, depth - 1);
    } else if (entry.isFile()) {
      try {
        mtime = (await stat(full)).mtimeMs;
      } catch {
        mtime = null;
      }
    }
    if (mtime !== null && (latest === null || mtime > latest)) latest = mtime;
  }
  return latest;
}
