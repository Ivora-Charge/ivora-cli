import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ExitCode } from '../../src/lib/output.js';
import { saveConfig } from '../../src/lib/profiles.js';
import type { TenantEvent } from '../../src/lib/stream.js';
import { eventFeed, startMockApi, type MockApi } from '../mock-server.js';
import { sandbox, TEST_KEY } from './helpers.js';

const EVENTS = '/v1/tenants/42/events';

let api: MockApi;
before(async () => {
  api = await startMockApi();
});
const methods = new Set<string>();
const record = (): void => api.requests.forEach((r) => methods.add(r.method));
after(async () => {
  record();
  await api.close();
  // Every request any of these tests made was a read.
  assert.deepEqual([...methods], ['GET']);
});

const feed: TenantEvent[] = [];

/** Event n is recorded n minutes after 2026-01-01T00:00Z; odd ones connect, even disconnect. */
function event(n: number, extra: Partial<TenantEvent> = {}): TenantEvent {
  return {
    id: `evt_${n}`,
    sequence: n,
    type: n % 2 ? 'station.connected' : 'station.disconnected',
    tenant_id: 42,
    resource_id: '5',
    created_at: new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString(),
    data: {},
    ...extra,
  };
}

const range = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_v, i) => from + i);

function fill(count: number): void {
  feed.splice(0, feed.length, ...range(1, count).map((n) => event(n)));
}

beforeEach(() => {
  fill(0);
  record();
  api.requests.length = 0;
  api.handle('GET', EVENTS, eventFeed(feed));
});

/** A sandbox whose polling waits run `steps` in turn; after the last one, "Ctrl-C". */
async function following(steps: (() => void)[] = [], env: NodeJS.ProcessEnv = {}) {
  const controller = new AbortController();
  const waits: number[] = [];
  const sleep = async (ms: number): Promise<void> => {
    waits.push(ms);
    // Only polling waits (--interval, 5s by default) advance the script.
    if (ms !== 5000) return;
    const step = steps.shift();
    if (step) step();
    else controller.abort();
  };
  const s = await sandbox(api, '', { signal: controller.signal, sleep, env });
  return { ...s, waits, controller };
}

const sequences = (jsonl: string): number[] =>
  jsonl
    .split('\n')
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as TenantEvent).sequence);

const asked = () => api.requests.filter((r) => r.path === EVENTS);

describe('ivora logs tail', () => {
  it('follows across pages and polls without duplicates or gaps', async () => {
    fill(250);
    const s = await following([
      () => feed.push(...range(251, 260).map((n) => event(n))),
      () => {},
      () => feed.push(event(261)),
    ]);
    assert.equal(await s.go(['--json', 'logs', 'tail', '--since', '2026-01-01']), ExitCode.Ok);
    assert.deepEqual(sequences(s.out.text), range(1, 261));
    assert.deepEqual(
      asked()
        .slice(0, 4)
        .map((r) => r.query.get('after')),
      ['0', '100', '200', '250'],
    );
    assert.match(s.err.text, /Using profile "test" \[TEST\], project 42\./);
    assert.match(s.err.text, /Stopped\. Resume with --after 261\./);
    await s.cleanup();
  });

  it('starts at the end of the log unless --since or --after is given', async () => {
    fill(150);
    const s = await following([() => feed.push(event(151))]);
    assert.equal(await s.go(['logs', 'tail']), ExitCode.Ok);
    assert.match(s.out.text, /^\S+ {2}#151 {2}station\.connected {2}5 {2}\{\}\n$/);
    assert.match(s.err.text, /Waiting for new events/);
    await s.cleanup();
  });

  it('filters by --type and --since, and resumes with --after', async () => {
    fill(10);
    let s = await following();
    const argv = ['--json', 'logs', 'tail', '--type', 'station.connected'];
    assert.equal(await s.go([...argv, '--since', '2026-01-01T00:05:00Z']), ExitCode.Ok);
    assert.deepEqual(sequences(s.out.text), [5, 7, 9]);
    assert.equal(asked()[0]?.query.get('type'), 'station.connected');
    await s.cleanup();

    s = await following();
    assert.equal(await s.go(['--json', 'logs', 'tail', '--after', '8']), ExitCode.Ok);
    assert.deepEqual(sequences(s.out.text), [9, 10]);
    await s.cleanup();
  });

  it('backs off on 429 as long as Retry-After says, then carries on', async () => {
    fill(2);
    for (let i = 0; i < 4; i++) {
      api.enqueue('GET', EVENTS, {
        status: 429,
        headers: { 'retry-after': '7' },
        body: { error: { code: 'rate_limited' } },
      });
    }
    const s = await following();
    assert.equal(await s.go(['--json', 'logs', 'tail', '--after', '0']), ExitCode.Ok);
    assert.deepEqual(sequences(s.out.text), [1, 2]);
    assert.deepEqual(s.waits.slice(0, 4), [7000, 7000, 7000, 7000]);
    assert.match(s.err.text, /HTTP 429: rate_limited; retrying in 7s\./);
    assert.deepEqual(
      asked()
        .slice(0, 5)
        .map((r) => r.query.get('after')),
      ['0', '0', '0', '0', '0'],
    );
    await s.cleanup();
  });

  it('retries a server error from the same cursor', async () => {
    fill(1);
    api.enqueue('GET', EVENTS, { status: 502 });
    const s = await following();
    assert.equal(await s.go(['--json', 'logs', 'tail', '--after', '0']), ExitCode.Ok);
    assert.deepEqual(sequences(s.out.text), [1]);
    await s.cleanup();
  });

  it('exits non-zero on authentication and permission errors', async () => {
    for (const status of [401, 403]) {
      api.enqueue('GET', EVENTS, { status, body: { error: { code: 'refused' } } });
      const s = await following();
      assert.equal(await s.go(['logs', 'tail']), ExitCode.Auth);
      assert.match(s.err.text, new RegExp(`HTTP ${status}: refused`));
      assert.deepEqual(s.waits, []);
      await s.cleanup();
    }
  });

  it('reads a live project only with --live, and names the profile', async () => {
    const s = await following([], { IVORA_API_KEY: 'iv_live_fakekey1234567890' });
    // A stored profile pins the mock's address: live profiles ignore IVORA_API_BASE.
    await saveConfig(
      { profiles: { live: { name: 'live', environment: 'live', baseUrl: api.url } } },
      s.env,
    );
    assert.equal(await s.go(['logs', 'tail']), ExitCode.Usage);
    assert.equal(api.requests.length, 0);
    assert.equal(await s.go(['--live', 'logs', 'tail']), ExitCode.Ok);
    assert.match(s.err.text, /Using profile "live" \[LIVE\], project 42\./);
    await s.cleanup();
  });

  it('refuses bad options before calling the API', async () => {
    const s = await following();
    for (const bad of [
      ['--since', 'yesterday'],
      ['--since', '2026-02-30'],
      ['--since', '2026-01-01T10:00:00'],
      ['--after', '-1'],
      ['--interval', '0'],
    ]) {
      assert.equal(await s.go(['logs', 'tail', ...bad]), ExitCode.Usage, bad.join(' '));
    }
    assert.equal(api.requests.length, 0);
    await s.cleanup();
  });
});

describe('Ctrl-C', () => {
  const bin = fileURLToPath(new URL('../../src/bin/ivora.js', import.meta.url));

  /** Runs the built CLI, sends SIGINT once stderr shows `ready`, and returns how it ended. */
  async function interrupt(argv: string[], ready: RegExp) {
    const s = await sandbox(api);
    const child = spawn(process.execPath, [bin, ...argv], {
      env: { ...s.env, IVORA_API_KEY: TEST_KEY },
      cwd: s.dir,
      timeout: 20_000,
    });
    let stderr = '';
    let sent = false;
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (!sent && ready.test(stderr)) sent = child.kill('SIGINT');
    });
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
    const files = await readdir(s.dir);
    await s.cleanup();
    return { code, stderr, files };
  }

  it('stops a tail that is waiting for events', async () => {
    const r = await interrupt(['logs', 'tail', '--interval', '3600'], /Waiting for new events/);
    assert.equal(r.code, ExitCode.Ok);
    assert.match(r.stderr, /Stopped\./);
    assert.doesNotMatch(r.stderr, /error/i);
  });

  it('stops during a long Retry-After wait', async () => {
    api.handle('GET', EVENTS, () => ({ status: 429, headers: { 'retry-after': '60' } }));
    const r = await interrupt(['--debug', 'logs', 'tail'], /< 429/);
    assert.equal(r.code, ExitCode.Ok);
    assert.match(r.stderr, /Stopped\./);
  });

  it('cancels an export and leaves no file behind', async () => {
    api.handle('GET', EVENTS, () => ({ status: 429, headers: { 'retry-after': '60' } }));
    const r = await interrupt(
      ['--debug', 'logs', 'export', '--since', '2026-01-01', '--out', 'x.jsonl'],
      /< 429/,
    );
    assert.equal(r.code, ExitCode.ConfirmRefused);
    assert.match(r.stderr, /Export cancelled/);
    assert.deepEqual(
      r.files.filter((f) => f.startsWith('x.')),
      [],
    );
  });
});

/** A small RFC 4180 reader, to check the CSV independently of the writer. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  for (const m of text.matchAll(/("(?:[^"]|"")*"|[^",\r\n]*)(,|\r\n)/g)) {
    const cell = m[1] as string;
    row.push(cell.startsWith('"') ? cell.slice(1, -1).replaceAll('""', '"') : cell);
    if (m[2] === '\r\n') {
      rows.push(row);
      row = [];
    }
  }
  return rows;
}

describe('ivora logs export', () => {
  it('writes the range to JSONL, since included and until excluded', async () => {
    fill(350);
    const s = await sandbox(api);
    const out = join(s.dir, 'events.jsonl');
    const code = await s.go([
      'logs',
      'export',
      ...['--since', '2026-01-01T01:39:00Z'],
      ...['--until', '2026-01-01T03:30:00Z'],
      ...['--out', out],
    ]);
    assert.equal(code, ExitCode.Ok);
    assert.deepEqual(sequences(await readFile(out, 'utf8')), range(99, 209));
    assert.match(s.err.text, /Using profile "test" \[TEST\]/);
    assert.match(s.err.text, /Wrote 111 events/);
    // The page after the range ends the export.
    assert.deepEqual(
      asked().map((r) => r.query.get('after')),
      ['0', '100', '200', '300'],
    );
    await s.cleanup();
  });

  it('writes valid CSV with quoting, and keeps formulas as text', async () => {
    feed.push(
      event(1, { data: { note: 'a "quoted", multi\nline value' }, station_id: 5 }),
      event(2, { resource_id: '=HYPERLINK("x")' }),
    );
    const s = await sandbox(api);
    const out = join(s.dir, 'events.csv');
    assert.equal(
      await s.go(['logs', 'export', '--since', '2026-01-01', '--out', out]),
      ExitCode.Ok,
    );
    const [header, first, second, ...rest] = parseCsv(await readFile(out, 'utf8'));
    assert.deepEqual(rest, []);
    const row = (cells: string[] | undefined) =>
      Object.fromEntries((header ?? []).map((name, i) => [name, cells?.[i]]));
    assert.equal(row(first).sequence, '1');
    assert.equal(row(first).station_id, '5');
    assert.deepEqual(JSON.parse(row(first).data ?? ''), feed[0]?.data);
    assert.equal(row(second).resource_id, '\'=HYPERLINK("x")');
    await s.cleanup();
  });

  it('refuses to overwrite without --force', async () => {
    fill(1);
    const s = await sandbox(api);
    const out = join(s.dir, 'events.jsonl');
    await writeFile(out, 'keep me\n');
    const argv = ['logs', 'export', '--since', '2026-01-01', '--out', out];
    assert.equal(await s.go(argv), ExitCode.Usage);
    assert.match(s.err.text, /exists: pass --force/);
    assert.equal(await readFile(out, 'utf8'), 'keep me\n');
    assert.equal(api.requests.length, 0);
    assert.equal(await s.go([...argv, '--force']), ExitCode.Ok);
    assert.deepEqual(sequences(await readFile(out, 'utf8')), [1]);
    await s.cleanup();
  });

  it('does not overwrite a file that appears while it runs', async () => {
    const s = await sandbox(api);
    const out = join(s.dir, 'events.jsonl');
    api.handle('GET', EVENTS, (query) => {
      void writeFile(out, 'someone else\n');
      return eventFeed(feed)(query);
    });
    assert.equal(
      await s.go(['logs', 'export', '--since', '2026-01-01', '--out', out]),
      ExitCode.Usage,
    );
    assert.equal(await readFile(out, 'utf8'), 'someone else\n');
    await s.cleanup();
  });

  it('leaves nothing behind when the API refuses part-way', async () => {
    fill(150);
    api.handle('GET', EVENTS, (query) =>
      query.get('after') === '0' ? eventFeed(feed)(query) : { status: 403 },
    );
    const s = await sandbox(api);
    const out = join(s.dir, 'events.jsonl');
    assert.equal(
      await s.go(['logs', 'export', '--since', '2026-01-01', '--out', out]),
      ExitCode.Auth,
    );
    await assert.rejects(access(out));
    assert.deepEqual(
      (await readdir(s.dir)).filter((f) => f.startsWith('events')),
      [],
    );
    await s.cleanup();
  });

  it('refuses a bad range or format', async () => {
    const s = await sandbox(api);
    const out = join(s.dir, 'e');
    for (const bad of [
      ['--since', '2026-01-02', '--until', '2026-01-01'],
      ['--since', '2026-01-01', '--format', 'xml'],
      [],
    ]) {
      assert.equal(await s.go(['logs', 'export', ...bad, '--out', out]), ExitCode.Usage);
    }
    assert.equal(api.requests.length, 0);
    await s.cleanup();
  });
});
