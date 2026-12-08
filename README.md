# Ivora CLI

`ivora` is the command-line client for the public Ivora `/v1` API. It is meant for developers
and operators who manage charging stations, run OCPP diagnostics, test webhooks and migrate
charger networks from a terminal or a script.

`@ivora/cli` is published on npm, with the command `ivora`. This is v0.2: pre-alpha, and its
commands read from the API (`tariffs quote` and `tariffs simulate` are compute-only POSTs) and
change nothing on your account. `login` and `logout` write local config and the keychain, and
`logout` also revokes the OAuth token on the server. Start with a test key
(`iv_test_`) before pointing it at a live account.

## Quick start

```sh
npm install -g @ivora/cli     # install the `ivora` command
ivora --live login            # sign in to production (live is an explicit opt-in)
ivora --live whoami           # shows who you are signed in as: auth type and scopes
ivora --live stations list    # an example read command against production
```

Live is an explicit opt-in: pass `--live` on each command you run against production, not only on
`login`. There is one exception for reading, described under
[Only a live profile](#only-a-live-profile).

A plain `ivora login` uses the test profile. A fresh install has no test environment set up, so
without an address it stops with a usage error that says so, points you to `ivora --live login`
for production, and tells you to pass `--base-url` (or set `IVORA_API_BASE`) to use a test API,
for example `ivora login --base-url https://api.example.com`.

Browser sign-in appears only where the environment offers it. Otherwise the CLI asks for an API
key (a hidden prompt, stdin or `IVORA_API_KEY`). See [Authentication](#authentication).

## Install

```sh
npm install -g @ivora/cli     # install the `ivora` command
npx @ivora/cli --help         # or run it once without installing
ivora --version               # check the installed version
```

Requires Node.js 22.12 or later. To build from source instead, see
[Install from source](#install-from-source).

## Status

**v0.2 (pre-alpha).** Implemented: `ivora login` (browser OAuth or API key), `ivora logout`, `ivora profiles`, `ivora whoami`,
the read-only resource commands below (stations, operations, tariffs, webhooks, and `ivora api`
for GET operations), the event-log commands `ivora logs tail`, `ivora logs export` and
`ivora listen`, and the site-file commands `ivora validate`, `ivora export` and `ivora plan`.
No command writes to your account; `ivora export` and `ivora logs export` only write a local file. Behaviour and output may still change between releases.

Not yet available (planned for later releases; the CLI cannot change anything on your account):

- station commands that write: add, connect, decommission
- remote commands: trigger, reset, unlock, start, stop, with confirmations
- following a station's OCPP message log
- write operations through `ivora api`

The CLI only calls the public `/v1` API. It has no staff or admin commands.

## Authentication

```sh
ivora login                                 # browser sign-in (OAuth) where the environment offers it
printf '%s' "$KEY" | ivora login --with-key # API key from stdin, a hidden prompt or IVORA_API_KEY
ivora --live login                          # live is an explicit opt-in
ivora whoami                                # test profile (or the only profile, if it is live): auth type and scopes
ivora --live whoami                         # the same for the live profile
ivora logout                                # test profile: revoke the browser sign-in and clear stored credentials
ivora --live logout                         # the same for the live profile
ivora profiles list | use <name> | remove <name>
```

**Browser sign-in.** `ivora login` reads the environment's OAuth authorization-server metadata
(`/.well-known/oauth-authorization-server` under the API base). If it advertises the authorization
code flow with PKCE (S256) and an `ivora_cli` client entry, and its `issuer` is the API base origin,
the CLI opens your browser, and also prints the URL in case no browser opens. It listens for the
redirect on `127.0.0.1` only, on a random free port at `/callback`, checks the `state` (and `iss`,
when the server sends it), and exchanges the code. A callback with a wrong or missing `state`, or a
wrong `Host`, is answered with an error page and ignored; the CLI keeps waiting for the real one
(up to 5 minutes). **IPv6 loopback (`[::1]`) is refused:** the browser callback always uses
`127.0.0.1`. If the metadata is absent, does not offer PKCE S256 or has no `ivora_cli` entry
(production today), the CLI prints `OAuth not available on this environment; paste an API key` and
asks for an API key as before. Without an OS keychain, browser sign-in stops before opening the
browser; if storing the new tokens fails anyway, the CLI revokes them before exiting.

**API keys.** `ivora login --with-key` is the path for CI and scripts. It reads the key from stdin,
a hidden prompt or `IVORA_API_KEY`, and never contacts the OAuth endpoints. Keys are never accepted
as command-line arguments.

- Keys and OAuth tokens (access and refresh) are stored in the OS keychain only: the macOS Keychain,
  or on Linux the freedesktop Secret Service through `secret-tool` (libsecret). There is no
  plain-text file fallback, and tokens are never written to the config file, put in arguments, logs
  or error messages. On Windows, or anywhere without a keychain, `ivora login` refuses to save
  credentials; set `IVORA_API_KEY` instead and commands will use it directly.
- OAuth access tokens refresh silently before they expire, and once after a `401`. If the refresh
  fails, the CLI asks you to run `ivora login` again.
  Refresh tokens rotate, so two `ivora` processes refreshing the same profile at the same moment
  can trip the server's refresh-token reuse detection, which ends the sign-in and means running
  `ivora login` again. Avoid running many OAuth-profile commands in parallel right at token expiry;
  use an API key (`--with-key`) for parallel scripts.
- `ivora logout` revokes the OAuth tokens on the server and clears the keychain entries. If
  revocation fails, it says so (exit code 1) and still clears them locally. An API key cannot be
  revoked from the CLI: logout only removes it from the keychain.
- OAuth sign-ins are refused (HTTP 403) on imports and migration routes. If a command hits one, the
  CLI says so; use an API key (`ivora login --with-key`) for those.
- `ivora whoami` shows `auth` (`oauth` or `api_key`) and the granted `scopes`.
- The config file (`~/.config/ivora/config.toml`) holds profile names, environments, the auth type,
  the token expiry time and keychain references only, never keys or tokens.
- Test keys (`iv_test_`) work with test profiles and live keys (`iv_live_`) with live profiles.
  Pass `--live` (or `--profile <name>`) to use a live profile; the exception is below. This is the
  same for browser sign-in and `logout`.

### Only a live profile

When the only stored profile is live, read-only commands use it without `--live`, so after
`ivora --live login` a plain `ivora whoami` reads production. Each such run says so on stderr
(`Using live profile live (only stored profile)`); stdout, including `--json`, is the same as with
`--live`. This is newer than the published 0.2.0, which needs `--live` on every command.

- These commands do this: `whoami`, `stations list|get`, `operations list|get`,
  `tariffs list|get`, `webhooks list|get`, `api` (GET only), `export`, `plan`, `logs tail` and
  `logs export` (`validate` is offline and uses no profile).
- Everything else still needs `--live` or `--profile <name>`, including `listen` (it can forward
  events to a local receiver), `tariffs quote`, `tariffs simulate` and `logout`. The same will hold
  for any command that writes or controls a charger.
- Once a second profile is stored, such as a test profile, the exception no longer applies and
  commands use the test profile as before.
- It never applies to `IVORA_API_KEY`: a live key from the environment always follows the rules
  above.

Scripts that must not read production by accident should not rely on a machine having no test
profile: set `IVORA_API_KEY` to a test key, or name the profile with `--profile`.

## Read-only resources

```sh
ivora stations list [--name N] [--charger-id ID] [--limit N] [--after CURSOR] [--all]
ivora stations get <station-id>
ivora operations list [--status S] [--kind K] [--actor A] [--station-id ID] [--before CURSOR]
ivora operations get <operation-id>
ivora tariffs list [--include-archived] | get <tariff-id>
ivora tariffs quote <tariff-id> --session session.json     # a read-only price computation
ivora tariffs simulate --tariff tariff.json --session session.json
ivora webhooks list | get <webhook-id>
ivora api                                                   # list the callable operationIds
ivora api locations_read_one_location --path location_id=1
```

- Output is a table by default and JSON with `--json`. List commands show one page and print the
  next cursor on stderr; `--all` follows every page. In `--json` output `next_cursor` is `null`
  once the listing has reached its end.
- With `--json`, results go to stdout as JSON; errors stay plain text on stderr
  (`error: ...`), and the exit code tells scripts what happened.
- Commands use the key's only tenant, or `--tenant <id>` when it reaches several.
- `ivora api <operationId>` calls only GET operations from the built-in catalog and prints JSON.
  Anything that writes or controls a charger is refused in this release.
- Exit codes: 0 ok, 1 API or network error, 2 usage, 4 timeout, 5 authentication. Errors show the
  API's error code and request id.

## Events: logs and listen

```sh
ivora logs tail                                      # follow new events; Ctrl-C to stop
ivora logs tail --since 15m --type station.connected
ivora logs export --since 2026-01-01 --until 2026-02-01 --out january.jsonl
ivora logs export --since 7d --out week.csv
ivora listen                                         # print webhook events as they happen
ivora listen --forward http://localhost:3000/webhooks
```

These commands are newer than the published 0.2.0: until the next release,
[install from source](#install-from-source) to use them.

All three read the project's event log (`GET /v1/tenants/{tenant_id}/events`, the same events
webhooks deliver) and send only GET requests to `/v1`: they never register, change or test a
webhook. They use the test profile unless you pass `--live`, and print the profile and project
they read on stderr. `logs tail` and `logs export` also use a live profile without `--live` when it
is the [only stored profile](#only-a-live-profile); `listen` never does. `--tenant <id>` picks the
project when the key reaches several.

- The key needs `stations:read`. Events with billing data appear only with `billing:read`, and
  `station.ocpp_message` only with `stations:diagnostics`. The API keeps some event types for a
  limited time (`meter.sampled` 7 days, `station.ocpp_message` 3 days).
- `tail` and `listen` poll (every 5 seconds, or `--interval <seconds>`) and start with new events.
  `--since <time>` starts earlier, and `--after <sequence>` resumes where a previous run stopped
  (the command prints it on exit).
- Times are a date (`2026-01-31`, midnight UTC), a time with an offset (`2026-01-31T12:00:00Z`) or
  an age (`30s`, `15m`, `2h`, `7d`), compared with the event's `created_at`. The API cannot start
  reading at a time, so `--since`, `export` and a first `tail` or `listen` page through the older
  events first; on a busy project this takes a while.
- `--type <event-type>` keeps one event type. With `--json`, each event is one JSON line.
- On `429` the CLI waits as long as `Retry-After` says and continues from the same place. Server
  and network errors are retried too (`export` gives up after a few). Authentication and
  permission errors end the command with exit code 5.

`logs export` writes `[--since, --until)` (`--until` defaults to now) as JSONL, or as CSV when
`--out` ends in `.csv` (or with `--format`). In CSV, `data` is a JSON string, and a text cell that
would start a spreadsheet formula gets a leading `'`. An existing file is not overwritten unless
you pass `--force`, and a failed or cancelled export writes no file.

### Forwarding to a local receiver

```sh
export IVORA_WEBHOOK_SECRET=any-local-value   # your receiver verifies with the same value
ivora listen --forward http://localhost:3000/webhooks
```

Each event is POSTed with `Ivora-Event-Id`, `Ivora-Event-Type` and
`Ivora-Signature: t=<unix>,v1=<hex HMAC-SHA256 of '<t>.<body>'>`, the scheme Ivora webhooks use,
so your verification code runs unchanged. The signature is computed on your machine with your
local secret, not a server endpoint's. Only `localhost`, `127.0.0.1` and `[::1]` are accepted,
redirects are not followed, and a failed delivery is reported and not retried. The body is rebuilt
from the event log, so it is not byte-for-byte what a server delivery would send, and webhook
endpoint filters (stations, meter interval, OCPP actions) do not apply.

## Site file (`ivora.yaml`): validate, export and plan

```sh
ivora validate [-f ivora.yaml]   # check a project file offline; nothing is sent or changed
ivora validate --schema          # print the JSON Schema (for editors)
ivora plan [-f ivora.yaml]       # diff the file against the live project; read-only, applies nothing
```

`ivora.yaml` describes one project: `locations`, `stations` (with `evses` and `connectors`),
`tariffs` and the project `default_tariff`, `load_groups`, `grid`, `ocpi_publishing`, `webhooks`,
`displays` and `migration`. Each section is a map keyed by a local key you choose (`site-1`,
`cp-01`), and sections refer to each other by those keys. The schema is generated from the request
bodies of the published `/v1` OpenAPI document (vendored in `openapi/`, refreshed with
`node scripts/sync-openapi.mjs`); load groups, grid limits, migration and station passwords are
hand-written.

- Secrets are references, never values: `credentials: {secret: env:NAME}` or `{secret: file:path}`.
  A `file:` secret must be mode 600 and must not be inside a git work tree unless git ignores it.
  The secret file itself is never read.
- Placeholders (`TODO`, `<...>`, empty values) are errors. Prices are quoted decimal strings
  (`price: "0.45"`) and `*_minor` amounts are integers.
- `roaming_partners` needs a signed-in admin, and `apps` a signed-in user who has seen the consent
  screen, so both are skipped and the reason is printed.
- Exit code 0 means the file is valid and 2 means it is not. Errors go to stderr as
  `file: path: message`, and `--json` gives a machine-readable result.

`ivora plan` matches each live resource to the file entry whose local key equals its
`metadata["ivora.key"]`; a station without one also matches on `charger_id`, and a webhook on its
URL. Only a live resource that carries an `ivora.key` missing from the file is shown as a delete.
A resource without one is listed as unmanaged and never deleted; `external_reference` never decides
either. Adopt hints propose writing `ivora.key` on an existing resource and are never applied. The
`project` must be the project id (`42` or `proj_42`), and a key for another project is refused.

### `ivora export`

```sh
ivora export                          # write the whole project to ./ivora.yaml
ivora export --location 12 -o site.yaml
ivora export -o - > ivora.yaml        # print to stdout instead of a file
```

`ivora export` reads the live project through GET requests only and writes it as an `ivora.yaml`
that `ivora validate` accepts. It covers locations (tax, opening hours, default tariff), stations
with EVSEs and connectors, tariffs and the project default tariff, ocpi_publishing, webhooks and
displays. Nothing in your project is changed.

- `--project` exports the whole project (the default); `--location <id>` exports one location with
  its stations, tariffs and displays. The two cannot be combined.
- `-o, --output <file>` sets the file (default `ivora.yaml`, `-` for stdout). An existing file is
  not overwritten unless you pass `--force`.
- `--tenant <id>` picks the project when the key reaches several.
- Station passwords are exported as `{secret: env:NAME}` references, never values.
- `roaming_partners` (signed-in admin) and `apps` (signed-in user who has seen the consent screen)
  are not exported. Each skipped section
  is printed on stderr with the reason and noted in the file's header. If the exported file does
  not pass `ivora validate`, a warning says why.

## Troubleshooting

**`command not found: ivora` after `npm install -g`.** npm's global bin directory is not on
your `PATH`. Add it, for example in `~/.zshrc` or `~/.bashrc`:

```sh
export PATH="$(npm prefix -g)/bin:$PATH"
```

Then open a new terminal. Alternatively, use a Node.js installed with Homebrew or nvm, which
puts global commands on your `PATH` already.

## Install from source

Requirements: Node.js 22.12 or later and npm.

```sh
git clone https://github.com/Ivora-Charge/ivora-cli.git
cd ivora-cli
npm ci
npm run build
node dist/bin/ivora.js --help

# optional: put `ivora` on your PATH
npm link
ivora --version
```

The live API endpoint is `https://api.ivoracharge.com`. A test profile has no default address:
set `IVORA_API_BASE` (or use `ivora login --base-url`) to point it at a test environment. Live profiles ignore
`IVORA_API_BASE`, so a leftover test URL never receives a live key; a live profile uses the URL
stored with `ivora --live login --base-url` or the default.

## Development

```sh
npm ci          # install the locked dependencies
npm run build   # type-check and compile src/ to dist/
npm test        # unit tests and the mock /v1 server tests (no network)
npm run lint    # ESLint and Prettier checks
npm run format  # apply Prettier
```

Tests use the Node.js built-in test runner (`node:test`) against a local mock of the `/v1`
API in `test/mock-server.ts`. No test talks to a real API.

## Contributing

Issues and pull requests are welcome. Before you open a pull request:

- run `npm run build`, `npm test` and `npm run lint`;
- keep dependencies few, and do not add packages with install scripts;
- never include API keys, station passwords, webhook secrets or customer data in code, tests,
  fixtures or issues. Use obviously fake values in tests.

By contributing you agree that your contribution is licensed under the Apache License 2.0.

## Security

Please do not report security problems in public issues. See [SECURITY.md](SECURITY.md).

## License

Apache License 2.0. See [LICENSE](LICENSE).
