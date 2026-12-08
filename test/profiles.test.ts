import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ExitCode } from '../src/lib/output.js';
import {
  missingProfileMessage,
  onlyLiveProfile,
  PRODUCTION_API_BASE,
  assertKeyMatchesProfile,
  configDir,
  environmentForKey,
  resolveBaseUrl,
  selectProfileName,
  validateBaseUrl,
  type Profile,
} from '../src/lib/profiles.js';

const test: Profile = { name: 'test', environment: 'test' };
const live: Profile = { name: 'live', environment: 'live' };

describe('profiles', () => {
  it('reads the environment from the key prefix', () => {
    assert.equal(environmentForKey('iv_test_x'), 'test');
    assert.equal(environmentForKey('iv_live_x'), 'live');
    assert.equal(environmentForKey('ivk_test_x'), undefined);
  });

  it('refuses a key from the other environment', () => {
    assert.doesNotThrow(() => assertKeyMatchesProfile('iv_test_x', test));
    assert.throws(() => assertKeyMatchesProfile('iv_live_x', test), { exitCode: ExitCode.Usage });
    assert.throws(() => assertKeyMatchesProfile('iv_test_x', live), { exitCode: ExitCode.Usage });
    assert.throws(() => assertKeyMatchesProfile('nope', test), { exitCode: ExitCode.Usage });
  });

  it('resolves base URLs', () => {
    assert.equal(resolveBaseUrl(live, {}), PRODUCTION_API_BASE);
    assert.equal(
      resolveBaseUrl({ ...test, baseUrl: 'https://sandbox.example.com/' }, {}),
      'https://sandbox.example.com',
    );
    assert.equal(
      resolveBaseUrl(test, { IVORA_API_BASE: 'http://127.0.0.1:4010' }),
      'http://127.0.0.1:4010',
    );
    assert.throws(() => resolveBaseUrl(test, {}), { exitCode: ExitCode.Usage });
  });

  it('tells a user with only a live profile to add --live', () => {
    const config = { profiles: { live } };
    const msg = missingProfileMessage('test', config);
    assert.match(msg, /No profile "test"/);
    assert.match(msg, /live profile "live" exists/);
    assert.match(msg, /Add --live to the command/);
    assert.doesNotMatch(msg, /ivora login/);
    const empty = missingProfileMessage('test', { profiles: {} });
    assert.match(empty, /Run `ivora login` first/);
    assert.match(empty, /`ivora --live login` for production/);
    assert.match(
      missingProfileMessage('live', { profiles: {} }, true),
      /No profile "live"\. Run `ivora --live login` first/,
    );
  });

  it('explains a test profile without an API base URL', () => {
    assert.throws(
      () => resolveBaseUrl(test, {}),
      (err: Error & { exitCode?: number }) => {
        assert.equal(err.exitCode, ExitCode.Usage);
        assert.match(err.message, /No API base URL for the test profile "test"/);
        assert.match(err.message, /no test environment is set up/);
        assert.match(err.message, /`ivora --live login`/);
        assert.match(err.message, /--base-url/);
        assert.match(err.message, /IVORA_API_BASE/);
        return true;
      },
    );
  });

  it('ignores IVORA_API_BASE for live profiles, with one note', () => {
    const notes: string[] = [];
    const env = { IVORA_API_BASE: 'http://127.0.0.1:4010' };
    assert.equal(
      resolveBaseUrl(live, env, (n) => notes.push(n)),
      PRODUCTION_API_BASE,
    );
    assert.equal(
      resolveBaseUrl({ ...live, baseUrl: 'https://api.example.com' }, env),
      'https://api.example.com',
    );
    assert.equal(notes.length, 1);
    assert.match(notes[0] ?? '', /IVORA_API_BASE is ignored/);
    resolveBaseUrl(live, {}, (n) => notes.push(n));
    assert.equal(notes.length, 1);
  });

  it('accepts only https origins (http for loopback)', () => {
    assert.throws(() => validateBaseUrl('http://api.example.com'));
    assert.throws(() => validateBaseUrl('https://user:pw@api.example.com'));
    assert.throws(() => validateBaseUrl('https://api.example.com/v1'));
    assert.throws(() => validateBaseUrl('not a url'));
    assert.equal(validateBaseUrl('http://localhost:3000'), 'http://localhost:3000');
  });

  it('selects the profile name', () => {
    assert.equal(selectProfileName({}, { profiles: {} }), 'test');
    assert.equal(selectProfileName({ live: true }, { profiles: {} }), 'live');
    assert.equal(selectProfileName({ profile: 'ci' }, { current: 'live', profiles: {} }), 'ci');
    assert.equal(selectProfileName({}, { current: 'staging', profiles: {} }), 'staging');
  });

  it('offers a default only for a single stored live profile and no flags', () => {
    const only = { profiles: { live } };
    assert.equal(onlyLiveProfile({}, only), live);
    const prod: Profile = { name: 'prod', environment: 'live' };
    assert.equal(onlyLiveProfile({}, { profiles: { prod } }), prod);
    assert.equal(onlyLiveProfile({ live: true }, only), undefined);
    assert.equal(onlyLiveProfile({ profile: 'live' }, only), undefined);
    assert.equal(onlyLiveProfile({ profile: '' }, only), undefined);
    assert.equal(onlyLiveProfile({}, { profiles: {} }), undefined);
    assert.equal(onlyLiveProfile({}, { profiles: { test } }), undefined);
    assert.equal(onlyLiveProfile({}, { profiles: { test, live } }), undefined);
    assert.equal(onlyLiveProfile({}, { profiles: { live, prod } }), undefined);
  });

  it('places the config under XDG, APPDATA or ~/.config', () => {
    assert.equal(configDir({ XDG_CONFIG_HOME: '/x' }, 'linux', '/h'), join('/x', 'ivora'));
    assert.equal(
      configDir({ APPDATA: 'C:\\AppData' }, 'win32', '/h'),
      join('C:\\AppData', 'ivora'),
    );
    assert.equal(configDir({}, 'darwin', '/h'), join('/h', '.config', 'ivora'));
  });
});
