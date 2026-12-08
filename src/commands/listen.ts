import { createHmac } from 'node:crypto';
import { Command } from 'commander';
import { CliError, ExitCode } from '../lib/output.js';
import { addTenantOption } from '../lib/resource.js';
import type { CommandContext } from '../lib/session.js';
import {
  follow,
  openReader,
  parseCursor,
  parseInterval,
  parseTime,
  printEvent,
  untilInterrupted,
  type Progress,
  type TenantEvent,
} from '../lib/stream.js';
import { CLI_VERSION } from '../version.js';

export const SECRET_VARIABLE = 'IVORA_WEBHOOK_SECRET';
const FORWARD_TIMEOUT_MS = 15_000;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The `Ivora-Signature` header of a webhook delivery: `t=<unix>,v1=<hex>`, where `v1` is the
 * HMAC-SHA256 of `<t>.<body>` keyed with the endpoint secret.
 */
export function signWebhook(secret: string, timestamp: number, body: string): string {
  const mac = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  return `t=${timestamp},v1=${mac}`;
}

/** The delivery body for an event of the log: compact JSON with the fields webhooks send. */
export function deliveryBody(event: TenantEvent): string {
  const { id, type, tenant_id, resource_id, created_at, data } = event;
  const charger =
    event.station_id === null || event.station_id === undefined
      ? {}
      : {
          station_id: event.station_id,
          station_sequence: event.station_sequence,
          occurred_at: event.occurred_at,
        };
  return JSON.stringify({ id, type, tenant_id, resource_id, created_at, data, ...charger });
}

/** Forwarding stays on this machine: events are never sent to another host. */
export function parseForwardUrl(value: string): URL {
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    url = undefined;
  }
  if (
    !url ||
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    !LOCAL_HOSTS.has(url.hostname) ||
    url.username ||
    url.password
  ) {
    throw new CliError(
      '--forward takes a local URL such as http://localhost:3000/webhooks ' +
        '(localhost, 127.0.0.1 or [::1]).',
      ExitCode.Usage,
    );
  }
  return url;
}

/** POSTs one event to the local receiver and reports the outcome; it does not retry. */
async function forward(
  ctx: CommandContext,
  url: URL,
  secret: string,
  event: TenantEvent,
  signal: AbortSignal,
): Promise<void> {
  const body = deliveryBody(event);
  let outcome: string;
  try {
    const res = await (ctx.fetch ?? fetch)(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': `ivora-cli/${CLI_VERSION}`,
        'Ivora-Event-Id': event.id,
        'Ivora-Event-Type': event.type,
        'Ivora-Signature': signWebhook(secret, Math.floor(Date.now() / 1000), body),
      },
      body,
      redirect: 'manual',
      signal: AbortSignal.any([signal, AbortSignal.timeout(FORWARD_TIMEOUT_MS)]),
    });
    await res.body?.cancel();
    outcome = String(res.status);
  } catch (err) {
    if (signal.aborted) throw err;
    const cause = (err as { cause?: { code?: string } }).cause?.code;
    outcome = `failed (${cause ?? (err as Error).name})`;
  }
  ctx.out().info(`  -> #${event.sequence} POST ${url.origin}${url.pathname}: ${outcome}`);
}

interface ListenOptions {
  tenant?: string;
  forward?: string;
  since?: string;
  after?: string;
  type?: string;
  interval: string;
}

export function listenCommand(ctx: CommandContext): Command {
  return addTenantOption(new Command('listen'))
    .description('print webhook events as they happen, and optionally POST them to a local URL')
    .option('--forward <url>', `POST each event to a local URL, signed with ${SECRET_VARIABLE}`)
    .option('--since <time>', 'start with events from this time or age (e.g. 15m)')
    .option('--after <sequence>', 'resume after this event sequence')
    .option('--type <event-type>', 'only this event type')
    .option('--interval <seconds>', 'wait between polls', '5')
    .action(async (opts: ListenOptions) => {
      const follows = {
        since: parseTime('--since', opts.since),
        after: parseCursor(opts.after),
        type: opts.type,
        intervalMs: parseInterval(opts.interval),
      };
      const url = opts.forward === undefined ? undefined : parseForwardUrl(opts.forward);
      // From the environment only, so the secret stays out of shell history and process lists.
      const secret = ctx.env[SECRET_VARIABLE] || undefined;
      if (url && secret === undefined) {
        throw new CliError(
          `--forward signs each event: set ${SECRET_VARIABLE} to the secret your local ` +
            'receiver verifies with (any value you choose).',
          ExitCode.Usage,
        );
      }
      const progress: Progress = {};
      await untilInterrupted(
        ctx,
        async (signal) => {
          const reader = await openReader(ctx, opts.tenant, signal);
          await follow(ctx, reader, follows, progress, async (event) => {
            printEvent(ctx, event);
            if (url) await forward(ctx, url, secret as string, event, signal);
          });
        },
        () => {
          const resume =
            progress.cursor === undefined ? '' : ` Resume with --after ${progress.cursor}.`;
          ctx.out().info(`Stopped.${resume}`);
        },
      );
    });
}
