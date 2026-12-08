import { setTimeout as delay } from 'node:timers/promises';
import { ApiError, TransportError } from './http.js';
import { CliError, ExitCode, envTag } from './output.js';
import { callOperation, resolveTenant } from './resource.js';
import { openSession, type CommandContext, type Session } from './session.js';

/**
 * Reading the project's event log (`GET /v1/tenants/{tenant_id}/events`) for `logs` and
 * `listen`. The log is ordered by an integer `sequence` and paged with `after`; v0.1 polls it.
 * Everything here is a GET.
 */

const EVENTS_OPERATION = 'webhooks_and_events_poll_tenant_events_by_cursor';
export const PAGE_SIZE = 100;
const MAX_BACKOFF_MS = 60_000;

export interface TenantEvent {
  id: string;
  sequence: number;
  type: string;
  tenant_id: number;
  resource_id: string;
  created_at: string;
  data: Record<string, unknown>;
  station_id?: number | null;
  station_sequence?: number | null;
  occurred_at?: string | null;
}

export interface Reader {
  session: Session;
  tenant: string;
  signal: AbortSignal;
  sleep: (ms: number) => Promise<unknown>;
}

/**
 * Runs a long-running command until it finishes or the user presses Ctrl-C. An interrupt
 * cancels the request or wait in progress; `onInterrupt` then decides how the command ends.
 */
export async function untilInterrupted(
  ctx: CommandContext,
  body: (signal: AbortSignal) => Promise<void>,
  onInterrupt: () => void,
): Promise<void> {
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  // A closed pipe (`ivora logs tail | head`) ends the command like Ctrl-C does.
  const stdout = ctx.stdout === process.stdout ? process.stdout : undefined;
  if (ctx.signal) {
    if (ctx.signal.aborted) abort();
    else ctx.signal.addEventListener('abort', abort, { once: true });
  } else {
    // `once`: a second Ctrl-C ends the process the usual way.
    process.once('SIGINT', abort);
    process.once('SIGTERM', abort);
  }
  stdout?.on('error', abort);
  try {
    await body(controller.signal);
    if (controller.signal.aborted) onInterrupt();
  } catch (err) {
    if (!controller.signal.aborted) throw err;
    onInterrupt();
  } finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
    ctx.signal?.removeEventListener('abort', abort);
  }
}

/** Opens the session and project, and says on stderr which profile is being read. */
export async function openReader(
  ctx: CommandContext,
  tenantFlag: string | undefined,
  signal: AbortSignal,
): Promise<Reader> {
  const session = await openSession(ctx, { signal });
  const tenant = await resolveTenant(ctx, session, tenantFlag);
  const { name, environment } = session.profile;
  ctx.out().info(`Using profile "${name}" ${envTag(environment)}, project ${tenant}.`);
  const sleep = ctx.sleep ?? ((ms: number) => delay(ms, undefined, { signal }));
  return { session, tenant, signal, sleep };
}

export interface Page {
  events: TenantEvent[];
  /** Pass as `after` for the next page; never lower than the one asked for. */
  cursor: number;
}

/**
 * Reads one page after `after`. The client already retries a 429 a couple of times; when it
 * still fails, wait (Retry-After, else exponential) and ask again for the same cursor, so
 * nothing is skipped. Server and network errors are retried `maxFailures` times. Anything else,
 * including 401 and 403, ends the command.
 */
export async function readPage(
  ctx: CommandContext,
  reader: Reader,
  after: number,
  type: string | undefined,
  maxFailures = Infinity,
): Promise<Page> {
  let failures = 0;
  for (let attempt = 0; ; attempt++) {
    reader.signal.throwIfAborted();
    try {
      const res = await callOperation<{ data?: unknown; next_cursor?: unknown }>(
        reader.session,
        EVENTS_OPERATION,
        { tenant_id: reader.tenant },
        { query: { after, limit: PAGE_SIZE, type } },
      );
      const data = res.data?.data;
      if (!Array.isArray(data)) {
        throw new CliError('Unexpected response from the event log.', ExitCode.ApiError);
      }
      const events = (data as TenantEvent[]).filter((e) => e.sequence > after);
      const next = res.data?.next_cursor;
      const cursor = Math.max(
        after,
        typeof next === 'number' ? next : 0,
        ...events.map((e) => e.sequence),
      );
      return { events, cursor };
    } catch (err) {
      const limited = err instanceof ApiError && err.status === 429;
      const failed =
        err instanceof TransportError || (err instanceof ApiError && err.status >= 500);
      if (reader.signal.aborted || !(limited || (failed && ++failures <= maxFailures))) throw err;
      const backoff = Math.min(1000 * 2 ** attempt, MAX_BACKOFF_MS);
      const asked = limited ? ((err as ApiError).retryAfter ?? 0) * 1000 : 0;
      const wait = Math.max(backoff, asked);
      ctx.out().info(`${(err as Error).message}; retrying in ${Math.ceil(wait / 1000)}s.`);
      await reader.sleep(wait);
    }
  }
}

export interface FollowOptions {
  /** Start after this sequence. */
  after?: number;
  /** Only events recorded at or after this time (epoch ms). */
  since?: number;
  type?: string;
  intervalMs: number;
}

export interface Progress {
  /** Where to resume: everything up to here has been handled or skipped on purpose. */
  cursor?: number;
}

/**
 * Follows the log until interrupted, calling `handle` once per event in sequence order. With
 * neither `after` nor `since`, the events already in the log are read past silently.
 */
export async function follow(
  ctx: CommandContext,
  reader: Reader,
  opts: FollowOptions,
  progress: Progress,
  handle: (event: TenantEvent) => void | Promise<void>,
): Promise<void> {
  let cursor = opts.after ?? 0;
  let skipping = opts.after === undefined && opts.since === undefined;
  if (!skipping) progress.cursor = cursor;
  while (!reader.signal.aborted) {
    const page = await readPage(ctx, reader, cursor, opts.type);
    for (const event of page.events) {
      if (reader.signal.aborted) return;
      if (skipping || !atOrAfter(event, opts.since)) continue;
      await handle(event);
      progress.cursor = event.sequence;
    }
    const advanced = page.cursor > cursor;
    cursor = page.cursor;
    if (skipping && page.events.length < PAGE_SIZE) {
      skipping = false;
      ctx.out().info('Waiting for new events (Ctrl-C to stop).');
    }
    if (!skipping) progress.cursor = cursor;
    if (!advanced) await reader.sleep(opts.intervalMs);
  }
}

/** When Ivora recorded the event (epoch ms); a time without an offset is UTC. */
export function recordedAt(event: TenantEvent): number {
  const value = String(event.created_at);
  return Date.parse(/(Z|[+-]\d\d:?\d\d)$/i.test(value) ? value : `${value}Z`);
}

/** False only for an event known to be older: an unreadable time is never dropped. */
export function atOrAfter(event: TenantEvent, since: number | undefined): boolean {
  return since === undefined || !(recordedAt(event) < since);
}

const UNIT_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const TIME = /^(\d{4}-\d\d-\d\d)(T\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d))?$/;

/** `2026-01-31` (UTC midnight), an ISO 8601 time with an offset, or an age such as `15m`. */
export function parseTime(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const age = /^(\d{1,9})([smhd])$/.exec(value);
  if (age) return Date.now() - Number(age[1]) * (UNIT_MS[age[2] as string] as number);
  const match = TIME.exec(value);
  const ms = match ? Date.parse(value) : NaN;
  const day = match?.[1] as string;
  // Date.parse rolls 02-30 over into March; refuse it instead.
  if (Number.isNaN(ms) || new Date(Date.parse(day)).toISOString().slice(0, 10) !== day) {
    throw new CliError(
      `${name} must be a date (2026-01-31), a time with an offset (2026-01-31T12:00:00Z) ` +
        'or an age (30s, 15m, 2h, 7d).',
      ExitCode.Usage,
    );
  }
  return ms;
}

export function parseCursor(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new CliError('--after must be an event sequence number.', ExitCode.Usage);
  }
  return Number(value);
}

export function parseInterval(value: string): number {
  const seconds = Number(value);
  if (!/^\d+$/.test(value) || seconds < 1 || seconds > 3600) {
    throw new CliError('--interval must be 1 to 3600 seconds.', ExitCode.Usage);
  }
  return seconds * 1000;
}

/** Strips control characters so server-provided text cannot drive the terminal. */
function printable(value: unknown): string {
  // eslint-disable-next-line no-control-regex
  return String(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');
}

/** Prints one event: a compact JSON line with `--json`, otherwise a readable line. */
export function printEvent(ctx: CommandContext, event: TenantEvent): void {
  const out = ctx.out();
  if (out.json) {
    out.jsonLine(event);
    return;
  }
  out.line(
    [
      printable(event.created_at),
      `#${event.sequence}`,
      printable(event.type),
      printable(event.resource_id),
      printable(JSON.stringify(event.data ?? {})),
    ].join('  '),
  );
}
