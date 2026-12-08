import { constants } from 'node:fs';
import { copyFile, lstat, open, rename, rm } from 'node:fs/promises';
import { Command } from 'commander';
import { CliError, ExitCode } from '../lib/output.js';
import { addTenantOption } from '../lib/resource.js';
import { redact } from '../lib/secrets.js';
import type { CommandContext } from '../lib/session.js';
import {
  atOrAfter,
  follow,
  openReader,
  parseCursor,
  parseInterval,
  parseTime,
  printEvent,
  readPage,
  recordedAt,
  untilInterrupted,
  type Progress,
  type TenantEvent,
} from '../lib/stream.js';

const CSV_COLUMNS = [
  'sequence',
  'id',
  'type',
  'created_at',
  'occurred_at',
  'station_id',
  'station_sequence',
  'tenant_id',
  'resource_id',
  'data',
] as const;

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  // Spreadsheets run a cell that starts like a formula; a leading quote keeps it text.
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

const csvRow = (cells: readonly unknown[]): string => cells.map(csvCell).join(',') + '\r\n';

type Format = 'jsonl' | 'csv';

function formatFor(out: string, flag: string | undefined): Format {
  const format = flag ?? (out.toLowerCase().endsWith('.csv') ? 'csv' : 'jsonl');
  if (format !== 'jsonl' && format !== 'csv') {
    throw new CliError('--format must be jsonl or csv.', ExitCode.Usage);
  }
  return format;
}

function formatEvent(format: Format, event: TenantEvent): string {
  const text =
    format === 'csv'
      ? csvRow(CSV_COLUMNS.map((column) => event[column]))
      : JSON.stringify(event) + '\n';
  return redact(text);
}

const exists = (path: string): Promise<boolean> =>
  lstat(path).then(
    () => true,
    () => false,
  );

const refuseOverwrite = (path: string): CliError =>
  new CliError(`${path} exists: pass --force to overwrite it.`, ExitCode.Usage);

interface TailOptions {
  tenant?: string;
  since?: string;
  after?: string;
  type?: string;
  interval: string;
}

interface ExportOptions {
  tenant?: string;
  since: string;
  until?: string;
  type?: string;
  out: string;
  format?: string;
  force?: boolean;
}

/** Writes the events in [since, until) to a new file; a failed export leaves nothing behind. */
async function exportEvents(ctx: CommandContext, opts: ExportOptions): Promise<void> {
  const since = parseTime('--since', opts.since) as number;
  const until = parseTime('--until', opts.until) ?? Date.now();
  if (since >= until) throw new CliError('--since must be before --until.', ExitCode.Usage);
  const format = formatFor(opts.out, opts.format);
  if (!opts.force && (await exists(opts.out))) throw refuseOverwrite(opts.out);

  let written = false;
  await untilInterrupted(
    ctx,
    async (signal) => {
      const reader = await openReader(ctx, opts.tenant, signal);
      const partial = `${opts.out}.${process.pid}.partial`;
      const cannotWrite = (): never => {
        throw new CliError(`Cannot write ${opts.out}.`, ExitCode.Usage);
      };
      const file = await open(partial, 'wx').catch(cannotWrite);
      let count = 0;
      try {
        if (format === 'csv') await file.write(csvRow(CSV_COLUMNS));
        for (let cursor = 0; ;) {
          const page = await readPage(ctx, reader, cursor, opts.type, 5);
          const wanted = page.events.filter(
            (e) => atOrAfter(e, since) && !(recordedAt(e) >= until),
          );
          if (wanted.length > 0) {
            await file.write(wanted.map((e) => formatEvent(format, e)).join(''));
            count += wanted.length;
          }
          // A whole page past the range ends it, so a busy project does not run for ever.
          const past = page.events.length > 0 && page.events.every((e) => recordedAt(e) >= until);
          if (past || page.cursor <= cursor) break;
          cursor = page.cursor;
        }
        await file.close();
        signal.throwIfAborted();
        if (opts.force) await rename(partial, opts.out).catch(cannotWrite);
        else {
          await copyFile(partial, opts.out, constants.COPYFILE_EXCL).catch(
            (err: NodeJS.ErrnoException) => {
              if (err.code === 'EEXIST') throw refuseOverwrite(opts.out);
              cannotWrite();
            },
          );
        }
      } finally {
        await file.close();
        await rm(partial, { force: true });
      }
      written = true;
      ctx.out().info(`Wrote ${count} events to ${opts.out} (${format}).`);
    },
    () => {
      // A Ctrl-C that arrives after the file is in place cancels nothing.
      if (written) return;
      throw new CliError('Export cancelled; no file was written.', ExitCode.ConfirmRefused);
    },
  );
}

export function logsCommand(ctx: CommandContext): Command {
  const cmd = new Command('logs').description('follow or export the project’s event log');
  addTenantOption(cmd.command('tail'))
    .description('follow new events (polls the event log)')
    .option('--since <time>', 'start with events from this time or age (e.g. 15m, 2026-01-31)')
    .option('--after <sequence>', 'resume after this event sequence')
    .option('--type <event-type>', 'only this event type, e.g. station.connected')
    .option('--interval <seconds>', 'wait between polls', '5')
    .action(async (opts: TailOptions) => {
      const follows = {
        since: parseTime('--since', opts.since),
        after: parseCursor(opts.after),
        type: opts.type,
        intervalMs: parseInterval(opts.interval),
      };
      const progress: Progress = {};
      await untilInterrupted(
        ctx,
        async (signal) => {
          const reader = await openReader(ctx, opts.tenant, signal);
          await follow(ctx, reader, follows, progress, (e) => printEvent(ctx, e));
        },
        () => {
          const resume =
            progress.cursor === undefined ? '' : ` Resume with --after ${progress.cursor}.`;
          ctx.out().info(`Stopped.${resume}`);
        },
      );
    });
  addTenantOption(cmd.command('export'))
    .description('write a date range of events to a JSONL or CSV file')
    .requiredOption('--since <time>', 'start of the range, included (date, time or age)')
    .option('--until <time>', 'end of the range, excluded (default: now)')
    .option('--type <event-type>', 'only this event type')
    .requiredOption('--out <file>', 'file to write')
    .option('--format <format>', 'jsonl or csv (default: csv for a .csv file, else jsonl)')
    .option('--force', 'overwrite the file if it exists')
    .action((opts: ExportOptions) => exportEvents(ctx, opts));
  return cmd;
}
