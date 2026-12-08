import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { COMMANDS, LIVE_DEFAULT_COMMANDS } from '../src/catalog.js';
import { run } from '../src/cli.js';
import { ExitCode } from '../src/lib/output.js';
import { saveConfig, type Profile } from '../src/lib/profiles.js';
import { MemorySecretStore } from '../src/lib/secrets.js';
import { startMockApi, type MockApi } from './mock-server.js';
import { CLI_VERSION } from '../src/version.js';

function capture(): { write(s: string): void; text: string } {
  return {
    text: '',
    write(s: string) {
      this.text += s;
    },
  };
}

describe('ivora entry point', () => {
  it('keeps CLI_VERSION equal to package.json', () => {
    const pkg = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { version: string };
    assert.equal(CLI_VERSION, pkg.version);
  });

  it('prints versions', async () => {
    const stdout = capture();
    assert.equal(await run(['--version'], { stdout, stderr: capture() }), ExitCode.Ok);
    assert.match(stdout.text, /^ivora \d+\.\d+\.\d+ \(API \d{4}-\d{2}-\d{2}\)\n$/);
  });

  it('returns exit code 2 for usage errors', async () => {
    const stderr = capture();
    assert.equal(await run(['--no-such-flag'], { stdout: capture(), stderr }), ExitCode.Usage);
    assert.match(stderr.text, /unknown option/);
    assert.equal(
      await run(['--api-version', '1999-01-01'], { stdout: capture(), stderr: capture() }),
      ExitCode.Usage,
    );
    assert.equal(
      await run(['--idempotency-key', 'short'], { stdout: capture(), stderr: capture() }),
      ExitCode.Usage,
    );
  });

  it('runs as a process', () => {
    const bin = fileURLToPath(new URL('../src/bin/ivora.js', import.meta.url));
    const out = execFileSync(process.execPath, [bin, '--help'], { encoding: 'utf8' });
    assert.match(out, /Usage: ivora/);
  });
});

describe('default to the only stored live profile', () => {
  // Obviously fake keys; the mock only checks their shape.
  const LIVE_KEY = 'iv_live_fakekey1234567890';
  const TEST_KEY = 'iv_test_fakekey1234567890';
  const NOTE = /^Using live profile live \(only stored profile\)$/m;
  const STATIONS = '/v1/tenants/42/stations';

  let api: MockApi;
  let dirs: string[] = [];
  before(async () => {
    api = await startMockApi();
  });
  after(() => api.close());
  afterEach(async () => {
    await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
    dirs = [];
    api.requests.length = 0;
  });

  async function setup(names: ('live' | 'test')[], extraEnv: NodeJS.ProcessEnv = {}) {
    const dir = await mkdtemp(join(tmpdir(), 'ivora-cli-default-'));
    dirs.push(dir);
    const env = { XDG_CONFIG_HOME: dir, ...extraEnv };
    const secrets = new MemorySecretStore();
    const profiles: Record<string, Profile> = {};
    for (const name of names) {
      profiles[name] = { name, environment: name, baseUrl: api.url, keyRef: `profile:${name}` };
      await secrets.set(`profile:${name}`, name === 'live' ? LIVE_KEY : TEST_KEY);
    }
    await saveConfig({ profiles }, env);
    const stdout = capture();
    const stderr = capture();
    const go = (argv: string[]): Promise<number> => {
      stdout.text = '';
      stderr.text = '';
      return run(argv, { stdout, stderr, env, secrets });
    };
    return { dir, stdout, stderr, go };
  }

  const bearers = (): string[] => [
    ...new Set(api.requests.map((r) => String(r.headers.authorization))),
  ];

  it('uses it for read-only commands and names it on stderr', async () => {
    const s = await setup(['live']);
    for (const argv of [
      ['whoami'],
      ['stations', 'list', '--tenant', '42'],
      ['stations', 'get', '1', '--tenant', '42'],
      ['operations', 'list', '--tenant', '42'],
      ['operations', 'get', '1', '--tenant', '42'],
      ['tariffs', 'list', '--tenant', '42'],
      ['tariffs', 'get', '1', '--tenant', '42'],
      ['webhooks', 'list', '--tenant', '42'],
      ['webhooks', 'get', '1', '--tenant', '42'],
      ['api', 'stations_list_tenant_charging_stations', '--tenant', '42'],
    ]) {
      api.requests.length = 0;
      await s.go(argv);
      assert.match(s.stderr.text, NOTE, argv.join(' '));
      assert.ok(api.requests.length > 0, argv.join(' '));
      assert.deepEqual(bearers(), [`Bearer ${LIVE_KEY}`], argv.join(' '));
      assert.ok(api.requests.every((r) => r.method === 'GET'));
    }
  });

  it('uses it for export, plan and the event log commands', async () => {
    const s = await setup(['live']);
    const file = join(s.dir, 'site.yaml');
    await writeFile(file, 'version: 1\nproject: "42"\n');
    api.handle('GET', '/v1/tenants/42/events', () => ({ status: 403 }));
    for (const argv of [
      ['export', '--tenant', '42', '-o', '-'],
      ['plan', '--tenant', '42', '-f', file],
      ['logs', 'tail', '--tenant', '42'],
      ['logs', 'export', '--tenant', '42', '--since', '1d', '--out', join(s.dir, 'e.jsonl')],
    ]) {
      api.requests.length = 0;
      await s.go(argv);
      assert.match(s.stderr.text, NOTE, argv.join(' '));
      assert.deepEqual(bearers(), [`Bearer ${LIVE_KEY}`], argv.join(' '));
    }
  });

  it('leaves --json stdout unchanged', async () => {
    const s = await setup(['live']);
    for (const argv of [['whoami'], ['stations', 'list', '--tenant', '42']]) {
      assert.equal(await s.go(['--json', '--live', ...argv]), ExitCode.Ok);
      const explicit = s.stdout.text;
      assert.doesNotMatch(s.stderr.text, /only stored profile/);
      assert.equal(await s.go(['--json', ...argv]), ExitCode.Ok);
      assert.equal(s.stdout.text, explicit);
      assert.doesNotThrow(() => JSON.parse(s.stdout.text));
      assert.equal(s.stderr.text, 'Using live profile live (only stored profile)\n');
    }
  });

  it('keeps the opt-in for commands that are not read-only', async () => {
    const s = await setup(['live']);
    const file = join(s.dir, 'input.json');
    await writeFile(file, '{}');
    for (const argv of [
      ['tariffs', 'quote', '1', '--session', file],
      ['tariffs', 'simulate', '--tariff', file, '--session', file],
    ]) {
      assert.equal(await s.go(argv), ExitCode.Auth);
      assert.match(s.stderr.text, /live profile "live" exists\. Add --live to the command/);
      assert.doesNotMatch(s.stderr.text, /only stored profile/);
    }
    assert.equal(await s.go(['logout']), ExitCode.Usage);
    assert.match(s.stderr.text, /No profile "test"/);
    assert.equal(api.requests.length, 0);
  });

  it('refuses listen without --live, with or without --forward', async () => {
    const s = await setup(['live'], { IVORA_WEBHOOK_SECRET: 'fake-local-secret' });
    api.handle('GET', '/v1/tenants/42/events', () => ({ status: 403 }));
    for (const argv of [
      ['listen', '--tenant', '42'],
      ['listen', '--tenant', '42', '--forward', 'http://127.0.0.1:9/webhooks'],
    ]) {
      assert.equal(await s.go(argv), ExitCode.Auth, argv.join(' '));
      assert.match(s.stderr.text, /live profile "live" exists\. Add --live to the command/);
      assert.doesNotMatch(s.stderr.text, /only stored profile/);
    }
    assert.equal(api.requests.length, 0);
    // With the explicit flag it reads the live event log (the mock's 403 ends the run).
    await s.go(['--live', 'listen', '--tenant', '42']);
    assert.deepEqual(bearers(), [`Bearer ${LIVE_KEY}`]);
  });

  it('never lists a command that sends anything but a GET', () => {
    for (const c of COMMANDS) {
      if (c.method !== 'GET') assert.ok(!LIVE_DEFAULT_COMMANDS.has(c.command), c.command);
    }
    for (const name of ['login', 'logout', 'listen', 'tariffs quote', 'tariffs simulate']) {
      assert.ok(!LIVE_DEFAULT_COMMANDS.has(name), name);
    }
  });

  it('prefers test when test and live are both stored', async () => {
    const s = await setup(['test', 'live']);
    assert.equal(await s.go(['stations', 'list', '--tenant', '42']), ExitCode.Ok);
    assert.deepEqual(bearers(), [`Bearer ${TEST_KEY}`]);
    assert.doesNotMatch(s.stderr.text, /only stored profile/);
  });

  it('still needs --live for a live key from the environment', async () => {
    const s = await setup(['live'], { IVORA_API_KEY: LIVE_KEY });
    assert.equal(await s.go(['whoami']), ExitCode.Usage);
    assert.match(s.stderr.text, /IVORA_API_KEY holds a live key: pass --live/);
    assert.equal(api.requests.length, 0);
    assert.equal(await s.go(['--live', 'whoami']), ExitCode.Ok);
  });

  it('does not use the stored live profile when the environment holds a test key', async () => {
    const s = await setup(['live'], { IVORA_API_KEY: TEST_KEY, IVORA_API_BASE: api.url });
    api.requests.length = 0;
    assert.equal(await s.go(['stations', 'list', '--tenant', '42']), ExitCode.Ok);
    assert.deepEqual(bearers(), [`Bearer ${TEST_KEY}`]);
    assert.equal(api.requests[0]?.path, STATIONS);
    assert.doesNotMatch(s.stderr.text, /only stored profile/);
  });
});
