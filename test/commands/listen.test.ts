import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import { deliveryBody, signWebhook } from '../../src/commands/listen.js';
import { ExitCode } from '../../src/lib/output.js';
import type { TenantEvent } from '../../src/lib/stream.js';
import { eventFeed, startMockApi, type MockApi } from '../mock-server.js';
import { sandbox } from './helpers.js';

const fixture = JSON.parse(
  readFileSync(new URL('../../../test/fixtures/webhook-signature.json', import.meta.url), 'utf8'),
) as {
  secret: string;
  timestamp: number;
  event: TenantEvent;
  body: string;
  signature: string;
};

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
  // listen only ever reads from the API: it registers and changes nothing.
  assert.deepEqual([...methods], ['GET']);
});

const second: TenantEvent = {
  id: 'evt_2',
  sequence: 42,
  type: 'tariff.updated',
  tenant_id: 42,
  resource_id: '7',
  created_at: '2026-01-01T00:00:01Z',
  data: {},
};

beforeEach(() => {
  record();
  api.requests.length = 0;
  api.handle('GET', EVENTS, eventFeed([fixture.event, second]));
});

interface Delivery {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

async function receiver(status = 200, headers: Record<string, string> = {}) {
  const deliveries: Delivery[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      deliveries.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(status, headers).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/hooks`,
    deliveries,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Runs `ivora listen` until it is caught up and waits, then "presses Ctrl-C". */
async function listen(argv: string[], env: NodeJS.ProcessEnv = {}) {
  const controller = new AbortController();
  const s = await sandbox(api, '', {
    env,
    signal: controller.signal,
    sleep: async () => controller.abort(),
  });
  const code = await s.go([...argv]);
  await s.cleanup();
  return { code, out: s.out.text, err: s.err.text };
}

describe('webhook signature', () => {
  it('matches the fixture built from the published scheme', () => {
    assert.equal(deliveryBody(fixture.event), fixture.body);
    assert.equal(signWebhook(fixture.secret, fixture.timestamp, fixture.body), fixture.signature);
  });

  it('adds charger fields only to charger events', () => {
    assert.deepEqual(Object.keys(JSON.parse(deliveryBody(second)) as object), [
      'id',
      'type',
      'tenant_id',
      'resource_id',
      'created_at',
      'data',
    ]);
  });
});

describe('ivora listen', () => {
  const env = { IVORA_WEBHOOK_SECRET: fixture.secret };

  it('prints each event and names the profile', async () => {
    const r = await listen(['--json', 'listen', '--after', '0']);
    assert.equal(r.code, ExitCode.Ok);
    assert.deepEqual(
      r.out
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as TenantEvent),
      [fixture.event, second],
    );
    assert.match(r.err, /Using profile "test" \[TEST\], project 42\./);
    assert.match(r.err, /Stopped\. Resume with --after 42\./);
  });

  it('passes --type to the feed', async () => {
    const r = await listen(['listen', '--after', '0', '--type', 'tariff.updated']);
    assert.match(r.out, /#42 {2}tariff\.updated/);
    assert.doesNotMatch(r.out, /station\.connected/);
  });

  it('forwards each event to the local URL, signed, without the API key', async () => {
    const local = await receiver();
    const started = Math.floor(Date.now() / 1000);
    const r = await listen(['listen', '--after', '0', '--forward', local.url], env);
    await local.close();
    assert.equal(r.code, ExitCode.Ok);
    assert.equal(local.deliveries.length, 2);
    const [first] = local.deliveries as [Delivery];
    assert.equal(first.method, 'POST');
    assert.equal(first.url, '/hooks');
    assert.equal(first.body, fixture.body);
    assert.equal(first.headers['content-type'], 'application/json');
    assert.equal(first.headers['ivora-event-id'], fixture.event.id);
    assert.equal(first.headers['ivora-event-type'], 'station.connected');
    assert.equal(first.headers.authorization, undefined);
    // Verify as a receiver would, from the bytes that arrived.
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(
      String(first.headers['ivora-signature']),
    ) as RegExpExecArray;
    assert.ok(Number(t) >= started && Number(t) <= started + 60);
    assert.equal(
      v1,
      createHmac('sha256', fixture.secret).update(`${t}.${first.body}`).digest('hex'),
    );
    assert.match(r.err, /-> #41 POST \S+\/hooks: 200/);
    assert.ok(!(r.out + r.err).includes(fixture.secret));
  });

  it('keeps listening when the receiver fails, and follows no redirect', async () => {
    const elsewhere = await receiver();
    const local = await receiver(302, { location: elsewhere.url });
    let r = await listen(['listen', '--after', '0', '--forward', local.url], env);
    assert.equal(r.code, ExitCode.Ok);
    assert.equal(local.deliveries.length, 2);
    assert.equal(elsewhere.deliveries.length, 0);
    assert.match(r.err, /: 302/);
    await local.close();
    await elsewhere.close();

    r = await listen(['listen', '--after', '0', '--forward', local.url], env);
    assert.equal(r.code, ExitCode.Ok);
    assert.match(r.err, /#42 POST \S+: failed \(ECONNREFUSED\)/);
  });

  it('refuses a non-local URL or a missing secret before calling the API', async () => {
    for (const url of [
      'http://example.com/hooks',
      'http://localhost.example.com:3000',
      'http://user:pw@localhost:3000',
      'ftp://localhost/x',
      '3000',
    ]) {
      const r = await listen(['listen', '--forward', url], env);
      assert.equal(r.code, ExitCode.Usage, url);
    }
    const r = await listen(['listen', '--forward', 'http://localhost:3000']);
    assert.equal(r.code, ExitCode.Usage);
    assert.match(r.err, /set IVORA_WEBHOOK_SECRET/);
    assert.equal(api.requests.length, 0);
  });

  it('exits non-zero on an auth error', async () => {
    api.enqueue('GET', EVENTS, { status: 401 });
    const r = await listen(['listen']);
    assert.equal(r.code, ExitCode.Auth);
  });
});
