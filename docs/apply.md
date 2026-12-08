# `ivora apply`: design

Status: **design only**. Nothing in this document is implemented yet. `ivora apply` will be the
CLI's first command that writes to an account, so the design is reviewed before any code is
written. The [implementation plan](#implementation-plan) at the end names the files and tests of
the follow-up.

`ivora apply [file]` makes a project match an `ivora.yaml` file through the public `/v1` API, with
the caller's own key. It builds on `ivora validate` (the schema, `src/schema/*`) and `ivora plan`
(the diff, `src/lib/plan/*`). Every fact about the API below comes from the vendored OpenAPI
document (`openapi/v1.json`, version 2026-10-15).

## Open decisions

These five points either differ from the wording of the request for this design or are choices it leaves open.
The rest of the document assumes the recommendation in each.

1. **Identity is `metadata["ivora.key"]`, not `external_reference`.** The request says resources
   are "matched and created by `external_reference`". The shipped `ivora plan`, its README section
   and the IVP-1141 tests say the opposite: `external_reference` is the integrator's own field and
   never identifies a resource. This design follows the shipped rule. The part of the requested rule
   that both readings share is kept in full: apply never writes to a live resource that is not
   already marked as managed. If matching on `external_reference` is really wanted, `diff.ts` and
   its pinned tests change first, in a change of their own. See [Identity](#identity).
2. **Exit code 2 means "changes pending", so apply does not use 2 for usage errors.** Elsewhere in
   the CLI 2 is a usage error. For `ivora apply` every usage error exits 1, including an unknown
   flag. The CLI-wide codes 3 (confirmation refused), 4 (timeout) and 5 (authentication) stay as
   they are, because scripts already rely on them and none of them is 0 or 2. See
   [Exit codes](#exit-codes).
3. **Webhooks are not written in this phase.** `/v1` has no operation that updates a webhook
   endpoint, its create and delete take no `Idempotency-Key`, and a create returns the signing
   secret once, which the CLI has nowhere safe to put. Webhook differences are printed and left
   alone. See [What apply writes](#what-apply-writes).
4. **A station password is set only on a station that this run creates.** For a connected
   station, the password operation sends a configuration change to the charger, and the password
   is write-only, so it can never be compared. See [Station passwords](#station-passwords).
5. **There is no adopt command in this phase.** A live resource without an `ivora.key` is adopted
   by setting that metadata key yourself (the location, tariff and station update operations
   accept `metadata`). An explicit `--adopt` flag can follow once apply has been used for a while.

## Command

```sh
ivora apply [file]                      # dry run against the test profile: prints the plan
ivora apply [file] --yes                # writes to the test profile's project
ivora --live apply [file]               # dry run against the live project
ivora --live apply [file] --yes         # writes to live, after you type the project name
```

| Option                     | Meaning                                                                                                       |
| -------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `[file]`, `-f, --file`     | The file to apply. Default `ivora.yaml`. Giving both is an error.                                             |
| `-y, --yes`                | Write. Without it the command is a dry run. It never replaces the typed confirmation on live.                 |
| `--live`                   | Use the live profile (the existing global flag).                                                              |
| `--allow-deletes`          | Allow a plan that contains deletes.                                                                           |
| `--confirm-project <name>` | The live project's name, for runs without a terminal. It must equal the name the API reports.                 |
| `--tenant <id>`            | The project, when the key reaches several.                                                                    |
| `--json`                   | Machine-readable result on stdout (the existing global flag).                                                 |
| `--idempotency-key`        | Refused. One apply sends many writes, and each gets its own key (see [Idempotency](#idempotency-and-resume)). |

### The test profile comes first

- The default profile is `test`, as for every command. A live profile is never the default and
  `--live` (or `--profile <live profile>`) is needed on every run, including the dry run.
- Apply a change to a test project before the live one. The CLI cannot check this, because it
  does not know which test project mirrors which live project, so it is guidance and the
  [rollback section](#rollback-guidance) repeats it.
- If the server's `environment` (from `GET /v1/access`) does not match the profile's, apply stops
  before reading anything else.

## What a run does

Steps 1 to 6 send GET requests only. A dry run ends after step 6.

1. **Read and validate the file**, as `ivora plan` does: at most 1 MiB, and it must pass
   `ivora validate`. An invalid file is an error (exit 1) and nothing is sent.
2. **Check the project.** `project` must name the project id the key reaches, as in `ivora plan`.
3. **Read the live state** with the reads `ivora plan` uses, plus the project's name
   (`teams_read_a_project_s_name_and_team`) and the key's scopes (`GET /v1/access`).
4. **Plan.** The same diff as `ivora plan` (`diffSite`).
5. **Preflight.** The plan is turned into an ordered list of write steps, and the checks in
   [Preflight](#preflight) run. A failed check refuses the whole run.
6. **Print the plan**, deletes first (see [Output](#output)).
7. With `--yes` and at least one step: **confirm** on live, then **write** the steps one at a
   time, in order, and stop at the first failure.
8. **Report** and exit.

A `--yes` run always plans again from a fresh read. It never applies a plan that an earlier dry
run printed, and it prints the plan it is about to apply before it asks or writes.

## Identity

Apply uses the identity rule of `ivora plan` without change:

- A live location, tariff or station belongs to the file entry whose local key equals its
  `metadata["ivora.key"]`.
- A station without an `ivora.key` also matches a file entry on `charger_id`. That match is only a
  hint for adoption; apply does not write to it (see below).
- `external_reference` is compared like any other field and never decides identity or deletion
  (pinned by the IVP-1141 tests in `test/commands/plan.test.ts`).

What apply adds:

- **A create carries its key.** The body of every create includes `metadata["ivora.key"]` set to
  the local key, in the same request that creates the resource. A resource apply created is
  therefore always found again by the next plan, even when the run died right after the request.
- **Apply never takes over an unmanaged resource.** It sends an update or a delete only to a live
  resource that already carries an `ivora.key`. A station that the plan matched by `charger_id`
  only is _blocked_: apply refuses the run and prints the adopt hint. Creating it instead is not
  possible either, because the API refuses a second station with the same `charger_id`.
- **A look-alike is a risk, not a match.** When the file declares a location and an unmanaged live
  location has the same name (or a tariff has the same prices), the plan already shows the create
  with the risk "creating would duplicate it" and an adopt hint. Apply creates it if you go ahead;
  it does not touch the look-alike.
- **A renamed local key.** Renaming a station's key in the file relinks the same station (matched
  by `charger_id`, already managed): apply rewrites its `ivora.key`. Renaming a location's or a
  tariff's key plans as a delete of the old key and a create of the new one, and so needs
  `--allow-deletes`. To rename without that, change `metadata["ivora.key"]` on the live resource
  first.
- **Duplicate keys.** If two live resources carry the same `ivora.key`, the run is refused until
  one of them is fixed. The plan already reports this as a note.
- **Deletes.** Only a live resource that carries an `ivora.key` the file no longer declares is a
  delete. A resource without one is listed as unmanaged and never deleted.

## What apply writes

Every operation apply may call is in one allow-list in `src/lib/apply.ts`
(`APPLY_OPERATIONS`). The implementation calls operations by id through the catalog, so an
operation that is not in the list cannot be reached from apply.

| Resource  | Change                                      | Operation                                                      |
| --------- | ------------------------------------------- | -------------------------------------------------------------- |
| Tariff    | create                                      | `tariffs_and_bills_create_a_core_tariff_version_and_return_it` |
| Tariff    | update prices, rules, metadata              | `tariffs_and_bills_change_a_tariff_s_prices`                   |
| Tariff    | delete (the API archives it)                | `tariffs_and_bills_archive_a_tariff`                           |
| Location  | create                                      | `locations_create_a_tenant_charging_location_and_return_it`    |
| Location  | update                                      | `locations_update_a_location_s_details`                        |
| Location  | set tax lines                               | `locations_set_a_location_s_tax_lines`                         |
| Location  | delete                                      | `locations_delete_a_location_no_station_is_at`                 |
| Station   | create                                      | `stations_register_a_station_and_return_it`                    |
| Station   | update name, charger id, location, metadata | `stations_edit_a_station_s_name_location_or_metadata`          |
| Station   | password, new station only                  | `stations_set_the_station_s_ocpp_connection_password`          |
| Station   | delete                                      | `stations_delete_a_station_that_never_charged`                 |
| EVSE      | add, with its connectors                    | `stations_add_an_evse_with_its_connectors`                     |
| EVSE      | delete                                      | `stations_delete_an_evse_and_its_connectors`                   |
| Connector | add                                         | `stations_add_a_connector_to_an_evse`                          |
| Connector | update type and ratings                     | `stations_edit_a_connector_s_type_and_ratings`                 |
| Connector | delete                                      | `stations_delete_a_connector`                                  |
| Connector | assign a tariff                             | `stations_assign_a_tariff_to_a_connector`                      |

Not written in this phase. A difference in one of these is printed under "Not applied by
`ivora apply`" on every run, does not count as a pending change and does not change the exit code:

- **Webhooks** (decision 3). `ivora plan` still shows their differences.
- **`default_tariff`** (location and project), **`displays`**, **`ocpi_publishing`**,
  **`load_groups`**, **`grid`** and **`migration`**: `ivora plan` does not compare them yet, so
  apply has nothing to act on. Displays would also reach charger screens.
- **`roaming_partners`** and **`apps`**: they need a signed-in admin or user and are skipped, as in
  `validate` and `plan`.
- **Removing tax lines or a connector's tariff** because the file leaves them out: the plan
  compares only what the file sets, so leaving a field out never clears it.

### Request bodies

- **Create**: the file entry in the API's request shape (the schema is generated from these
  request bodies), with local keys replaced by ids (`location` becomes `location_id`), file-only
  fields removed (`tax`, `default_tariff`, `evses`, `credentials`), and `metadata["ivora.key"]`
  added.
- **Update**: a PATCH with only the fields the plan shows as changed. A PATCH merges `metadata`,
  so apply sends only the changed metadata keys and never deletes a metadata key the file does not
  mention.
- **Tariff price change**: when the file sets `tariff_alt_text`, it is sent in the same request,
  as the API requires, so drivers never read a stale price.
- **Station layout**: a station is created with the API's default layout (one connector on EVSE
  1), then its EVSEs and connectors are reconciled from the create response with the same routine
  that updates an existing station. The API numbers a new connector itself (the next number on the
  EVSE), so apply adds connectors in ascending order and checks that the number in the response is
  the one the file declares. A different number is a failed step.

### Station passwords

`credentials: { secret: env:NAME }` (or `file:path`) is applied **only to a station that this run
creates**, immediately after its create step:

- A new station has never connected, so the API stores the password for the charger's first
  connection and sends no message. Before the request, apply checks that the create response says
  `online: false`; if it does not, the password step is a failed step and nothing is sent.
- For an existing station apply never sends the password. It is write-only, so apply cannot tell
  whether it changed; sending it on every run would not be idempotent; and for a connected charger
  the API pushes it to the charger as a configuration change. The plan prints a note for each
  existing station that has `credentials` in the file.
- If the run stops between the create and the password step, the report says that the station
  exists without a password. A re-run will not set it (the station is no longer new): set it with
  the API or the dashboard.

Secret handling:

- References are resolved only in a `--yes` run and only for stations that are about to be
  created. A dry run resolves nothing and reads no secret file. This is the first code in the CLI
  that reads a secret file.
- A missing environment variable, an unreadable file or an empty value is a preflight error: the
  run is refused before any write.
- The value is sent in that one request body and nowhere else. It is never printed, never in
  `--json` output, never in an error message, and `--debug` shows the `password` field as
  `[redacted]`. A test pins each of these.

## What apply never does

- **No charger commands.** Apply never calls the commands operation (remote start and stop, reset,
  unlock, availability, firmware and the other maintenance commands), trigger, configuration,
  charging profiles, charging limits, charger displays or display messages. They are not in
  `APPLY_OPERATIONS`; a unit test checks the list against a deny-list of path patterns, and the
  command test checks that the mock server never received such a request. Remote commands stay
  with their own work item (IVP-520).
- **No message to a charger as a side effect.** The operations in the table state in the API
  reference that they send no charger message, with two exceptions that apply closes itself: the
  password (new stations only, see above) and the station delete, which disconnects a connected
  station first. Apply refuses to delete a station that is `online`.
- **No decommission.** Decommission is not a delete and stays a deliberate, separate action.
- **No takeover** of an unmanaged resource (see [Identity](#identity)).
- **No staff or admin route**, as for the whole CLI.
- **No local state.** Apply writes no state or lock file. Everything it needs on a re-run is read
  from the API.

One platform effect to know about: after a tariff price change, the platform uses the new price
for new bills and on charger displays that show prices. That is the platform reacting to the new
price, not a command from apply, and the plan prints it as a risk.

## Preflight

Preflight runs on every run and sends nothing. On a dry run a failed check is printed with the
plan. With `--yes` it refuses the run: nothing is written and the exit code is 1.

| Check                                                                                                                                                   | Why                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| The plan contains a delete and `--allow-deletes` is not given.                                                                                          | Deletes are opt-in, per run.                                                    |
| An entry matched a live station by `charger_id` that has no `ivora.key`.                                                                                | No takeover. Adopt it first.                                                    |
| Two live resources carry the same `ivora.key` and the file declares that key.                                                                           | The match would be a guess.                                                     |
| A change that `/v1` cannot make: `external_reference` on an existing location, tariff or station.                                                       | Their update operations do not take it; the change would stay pending for ever. |
| A new station without a `location`.                                                                                                                     | The API requires `location_id` on create.                                       |
| A station delete while the station is `online`.                                                                                                         | The API would disconnect the charger.                                           |
| A needed scope is missing from the key (`stations:write`, `tariffs:write`, and `stations:admin` for tax lines), when the server lists the key's scopes. | Fail before the first write instead of in the middle.                           |
| A secret reference of a station to create cannot be resolved (`--yes` only).                                                                            | See [Station passwords](#station-passwords).                                    |
| `--idempotency-key` was given.                                                                                                                          | One key cannot cover many writes.                                               |

Deletes include removing a connector or an EVSE from a station, although the plan shows those
inside a station's update.

## Ordering

Writes run one at a time, never in parallel, in this order. Creates and updates go from the
resources others depend on to the ones that depend on them; deletes go the other way and come
last.

1. Tariffs: create, then update.
2. Locations: create, then update, then tax lines.
3. Stations: create (followed at once by its password, when it has one), then update (rename,
   move to another location, metadata).
4. EVSEs and connectors: add EVSEs, add connectors, update connector ratings.
5. Connector tariffs: assign.
6. Deletes: connectors and EVSEs, then stations, then locations, then tariffs.

Why this order:

- A station needs its location's id and a connector needs its tariff's id, so tariffs and
  locations come first. Ids of resources created earlier in the run are taken from their
  responses.
- A location cannot be deleted while a station is at it (`409 location_in_use`), so stations are
  moved or deleted before locations are deleted.
- A tariff cannot be archived while a connector uses it (`409 tariff_in_use`), so connector
  tariffs are reassigned before tariffs are archived. Apply never sends `replacement_tariff_id`:
  it moves nothing that the file did not ask to move.
- Deletes come last so that a failure earlier in the run leaves the old resources in place.

Within a group, steps follow the order of the file.

The printed plan uses a different order from the execution: it **lists deletes first**, so they
are the first thing read.

## Confirmation

| Run                                       | Confirmation                                                          |
| ----------------------------------------- | --------------------------------------------------------------------- |
| Dry run, test or live                     | None. It only reads.                                                  |
| `--yes`, nothing to change                | None. It writes nothing and exits 0.                                  |
| `--yes`, test profile                     | None beyond `--yes` (and `--allow-deletes` for deletes).              |
| `--yes`, live profile, with a terminal    | Type the project's name.                                              |
| `--yes`, live profile, without a terminal | `--confirm-project "<name>"`; without it the run is refused (exit 3). |

On live the plan is printed first, then this prompt on stderr (`confirmName` in
`src/lib/confirm.ts`), here for a project named `Example Project` with id 42:

```text
[LIVE] Example Project Type "Example Project" to confirm applying ivora.yaml to live project 42 (2 to create, 1 to update, 1 to delete):
```

- The name is the `name` the API returns for the project. The comparison is exact after trimming
  the ends, as `confirmName` does today. Case matters.
- A wrong name ends the run with `The name did not match. Nothing was changed.` and exit 3.
- Without a terminal and without the flag: `Pass --confirm-project "<name>" to confirm applying
ivora.yaml to live project 42 non-interactively.` and exit 3.
- If the project's name cannot be read or is empty, a live `--yes` run is refused: there is
  nothing to confirm against.
- `--yes` never stands in for the typed name, and `--confirm-project` without `--yes` is still a
  dry run.
- With deletes, the counts in the prompt include them, and `--allow-deletes` is needed as well.
  The two are separate on purpose: the flag is chosen when the command is written, the name is
  typed when the plan is on screen.

## Idempotency and resume

**A re-run converges.** After a run that applied everything, the next plan shows no changes and
the exit code is 0. This holds because:

- apply writes only fields the plan compares, and sends the values the plan compared;
- a change the API cannot make is refused in preflight, so it is never "applied but still
  pending";
- sections apply does not write do not count as pending changes;
- a create carries its `ivora.key`, so the resource is matched on the next run.

The password is the one write the plan cannot see. It is sent once, with the create, and never
again.

**No duplicate after a lost response.** Each write step has its own random `Idempotency-Key`. The
HTTP client already repeats a write with the same key after a timeout, a network error or a
`503 outcome_unknown`, and the API answers a replay with the first result. If the process dies and
a create's outcome is unknown, the re-run reads the project first: when the create did happen, the
resource carries its `ivora.key`, is matched and is not created again.

Keys are not derived from the file. A derived key would make a later, intended re-create (after a
delete) replay the old answer instead of creating.

**Resume.** There is no resume flag and no saved state. A re-run reads the project, plans again
and continues with what is still different:

| The earlier run stopped after             | The re-run plans                                                                                            |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| a location's create, before its tax lines | an update of that location: the tax lines                                                                   |
| a station's create, before its EVSEs      | an update of that station: the missing connectors                                                           |
| a station's create, before its password   | nothing for the password (see [Station passwords](#station-passwords)); the report of the first run says so |
| a connector's create, before its tariff   | an update: the tariff assignment                                                                            |
| some deletes                              | the remaining deletes                                                                                       |

**Two applies at once** are not locked against each other. Each plans from its own read, and the
API's own rules (unique `charger_id`, `409` on a resource in use) are the guard. Run one apply per
project at a time.

## Partial failure

Apply stops at the first step that fails and attempts nothing after it. It does not roll back and
does not retry beyond what the HTTP client already does (rate limits and unknown outcomes). The
exit code is 1.

The report has three lists, in execution order:

```text
Applied (3):
  + tariffs.standard: created (id 31)
  + locations.site-1: created (id 12)
  ~ locations.site-1: tax lines set
Failed (1):
  + stations.cp-01: create failed: station_name_taken (HTTP 409, request req_example)
Not attempted (2):
  ~ stations.cp-01: add connector evses.1.connectors.2
  ~ stations.cp-01: assign tariff evses.1.connectors.1
Stopped after the first failure. 3 applied, 1 failed, 2 not attempted.
Nothing was rolled back. Fix the cause and run the same command again: it continues from here.
```

- **Applied**: the step, and the id for a create.
- **Failed**: the step, the API's error code, the HTTP status and the request id. An outcome that
  is still unknown after the client's retries is reported as `outcome unknown`, with the advice to
  run again (the re-run reads before it writes).
- **Not attempted**: every step after the failed one.

A failure of a `409` kind that the API documents is printed with what to do, for example
`station_has_history` (the station charged before and cannot be deleted; remove it from the
project by other means or put it back in the file), `location_in_use`, `tariff_in_use`,
`transaction_active` (a session is charging on the connector; run again when it ended).

With `--json`, stdout carries one object, on a dry run and on a write run:

```json
{
  "mode": "apply",
  "environment": "test",
  "project": { "id": "42", "name": "Example Project" },
  "plan": { "…": "the object `ivora plan --json` prints" },
  "blocked": [],
  "not_applied": [],
  "steps": [
    { "section": "tariffs", "key": "standard", "action": "create", "status": "applied", "id": 31 },
    {
      "section": "stations",
      "key": "cp-01",
      "action": "create",
      "status": "failed",
      "error": { "code": "station_name_taken", "status": 409, "request_id": "req_example" }
    },
    { "section": "stations", "key": "cp-01", "action": "add-connector", "status": "not_attempted" }
  ],
  "summary": { "applied": 1, "failed": 1, "not_attempted": 1, "pending": 0 }
}
```

`mode` is `dry-run` or `apply`. On a dry run every step has the status `pending`.

## Exit codes

| Code | Meaning                                                                                                                                                |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0    | No changes, or every step was applied.                                                                                                                 |
| 2    | Dry run: changes are pending (including a plan that preflight would refuse).                                                                           |
| 1    | Error: invalid file, wrong project, a refused plan with `--yes`, an API or network error, a partial failure, or a usage error such as an unknown flag. |
| 3    | A confirmation was refused or could not be asked (CLI-wide).                                                                                           |
| 4    | A request timed out after the client's retries (CLI-wide). After writes began, the report is still printed.                                            |
| 5    | Authentication failed (CLI-wide).                                                                                                                      |

Exit code 2 never comes from a `--yes` run, so `ivora apply; test $? -eq 2` is a safe "is there
anything to apply" check in a script. Because the rest of the CLI uses 2 for usage errors, the
implementation maps usage errors to 1 for this command only, including the ones the argument
parser raises.

## Output

The plan is printed on stdout in the format of `ivora plan`, with three differences:

- the first line says what the run is: `Dry run for ivora.yaml against project 42 (test): nothing
was changed. Run again with --yes to apply.` or `Applying ivora.yaml to project 42 (test).`;
- deletes are listed first, under their own heading, followed by creates and updates;
- two extra blocks when they are not empty: "Refused" (failed preflight checks, with what to do)
  and "Not applied by `ivora apply`" (see [What apply writes](#what-apply-writes)).

Progress during a write run goes to stderr, one line per step. The final report goes to stdout.
All output passes through the existing redaction, and webhook secrets are dropped on read as in
`ivora plan`.

## Rollback guidance

Apply has no automatic rollback. A half-applied or unwanted change is corrected by applying a file
that describes the state you want.

Before a live apply:

1. Apply the change to a test project first.
2. Keep the file in version control.
3. Take a snapshot: `ivora --live export -o before.yaml`. The export uses the same local keys, so
   it can be applied later.
4. Read the dry run, the risks in particular.

To roll back: restore the previous file (from version control or the snapshot), run a dry run,
then apply it. Some things do not come back the way they were:

| Change applied                    | What a rollback can and cannot do                                                                                                               |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Field updates                     | Reverted by applying the old values.                                                                                                            |
| Tariff price change               | Reverted for new bills. Bills created in between keep the price they snapshot.                                                                  |
| Tax lines                         | Reverted for new bills. A bill freezes its location's tax when it is created.                                                                   |
| Station moved to another location | Moved back. Sessions in between belong to the location the station was at.                                                                      |
| Tariff archived                   | Cannot be un-archived through `/v1`. Applying the old file creates a new tariff with a new id; connectors are assigned to it by the same apply. |
| Station deleted                   | Applying the old file registers a new station with a new id. The password must be set again. The API only deletes stations that never charged.  |
| Location deleted                  | Applying the old file creates a new location with a new id. Past transactions stay without a location.                                          |
| Connector or EVSE removed         | Added again, as a new connector. The API keeps an EVSE that transactions refer to as removed, and its number stays taken.                       |
| Station password                  | Apply cannot restore a previous password. Set it again.                                                                                         |

Because deletes are the changes that do not fully come back, they need `--allow-deletes` on every
run and are listed first in the plan.

## Not in this phase

- An adopt flag (decision 5).
- Webhook writes (decision 3), default tariffs, displays, OCPI publishing, load groups, grid and
  migration.
- Applying a saved plan, or refusing when the plan changed since a dry run (for example a plan
  digest that a later `--yes` run must match). Useful for CI on live; left out to keep the first
  write path small.
- Removing tax lines or tariff assignments that the file leaves out.
- Any charger command (IVP-520).

## Implementation plan

The follow-up implements this document without changing the behaviour of `ivora plan`. Like every change
that makes the CLI write, it needs the maintainer's review before it merges.

### Files

| File                                | Change                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/commands/apply.ts` (new)       | The command: options, reading and validating the file (shared with `plan`), the project check, dry run or write, confirmation, output, exit codes.                                                                                                                                                                                                  |
| `src/lib/apply.ts` (new)            | `APPLY_OPERATIONS` (the allow-list); `buildSteps(plan, doc, live)`, pure: ordered steps plus `blocked` and `notApplied`; `preflight(...)`, pure; `executeSteps(session, steps)`: sequential, stops at the first failure, returns applied, failed and not attempted; request-body builders; secret resolution for new stations; `renderApplyReport`. |
| `src/lib/plan/diff.ts`              | Expose what apply needs and plan already computes: whether a station matched by key or by `charger_id`, the live record of each match, and connector-level changes as structured data (add, update, remove, tariff) instead of only display strings. No change to matching or to plan's output.                                                     |
| `src/lib/plan/live.ts`              | `readLive` unchanged for plan. Add the project read (`name`) and return the key's scopes, used by apply only.                                                                                                                                                                                                                                       |
| `src/lib/plan/render.ts`            | An option for the header line and for listing deletes first; plan keeps its current output.                                                                                                                                                                                                                                                         |
| `src/lib/plan/types.ts`             | Types for the structured connector changes and the match kind.                                                                                                                                                                                                                                                                                      |
| `src/lib/confirm.ts`                | `confirmName` takes the name of the flag to mention (`--confirm-project`); default unchanged.                                                                                                                                                                                                                                                       |
| `src/lib/resource.ts`               | `callOperation` passes a per-call `idempotencyKey` through to the client.                                                                                                                                                                                                                                                                           |
| `src/cli.ts`                        | Register `apply`; for `apply`, map usage errors to exit code 1.                                                                                                                                                                                                                                                                                     |
| `src/catalog.ts`                    | Add the write operations of `APPLY_OPERATIONS` and the project read, each with `command: 'apply'`. `ivora api` keeps calling GET operations only.                                                                                                                                                                                                   |
| `test/mock-server.ts`               | A stateful mode: an in-memory project (locations, tariffs, stations with EVSEs and connectors) that answers the reads and the `APPLY_OPERATIONS` writes, so a second run sees what the first wrote. The existing `enqueue` injects failures.                                                                                                        |
| `test/commands/apply.test.ts` (new) | The tests below.                                                                                                                                                                                                                                                                                                                                    |
| `README.md`, `CHANGELOG.md`         | The `ivora apply` section and the status text ("no command writes" stops being true); a link to this document.                                                                                                                                                                                                                                      |

Order of work: (1) the `diff.ts` and types refactor with plan's tests unchanged and green; (2)
`src/lib/apply.ts` pure parts with unit tests; (3) the stateful mock; (4) the executor and the
command; (5) README and CHANGELOG.

### Tests

`test/commands/apply.test.ts`, against the stateful `test/mock-server.ts`. No test calls a real
API or needs a real credential.

The seven required tests:

1. **A dry run writes nothing.** Only GET requests reach the mock; exit 2 with pending changes and
   0 without; the plan is on stdout.
2. **`--yes` writes in dependency order.** The recorded requests are in the order of
   [Ordering](#ordering): tariff and location creates before the station create, connector tariff
   after both, deletes last and in reverse order. Each create body carries its `ivora.key`.
3. **A delete is refused without the flag.** With `--yes` and no `--allow-deletes`: exit 1 and no
   write request at all, not even the creates. With the flag the delete is sent. Deletes are
   listed first in the printed plan. Removing a connector counts as a delete.
4. **`--live` needs the typed confirmation.** No terminal and no `--confirm-project`: exit 3, no
   write. A wrong name: exit 3, no write. The right name, typed or by flag: writes. `--yes` alone
   is not enough. The test profile asks nothing.
5. **A re-run gives no changes.** Apply, then run again: the second run sends GET requests only
   and exits 0, as a dry run and with `--yes`.
6. **No charger-command endpoint is ever called.** Across every scenario in the file, no recorded
   request matches the deny-list (commands, trigger, configuration, charging profiles, charging
   limit, display, decommission, firmware), and the password operation is called only for a
   station created in that run. A unit test checks `APPLY_OPERATIONS` against the same deny-list.
7. **Partial failure reporting.** A queued `409` on the third step: the report lists what was
   applied, what failed (code, status, request id) and what was not attempted; exit 1; no request
   after the failed one. A re-run continues and finishes with exit 0.

Further tests in the same file:

- No takeover: a station matched only by `charger_id` blocks the run; an unmanaged resource is
  never updated or deleted; an equal `external_reference` does not match (the IVP-1141 cases, now
  for apply).
- Preflight refusals: an `external_reference` change on an existing resource, a new station
  without a location, a delete of an online station, a missing scope, a duplicate `ivora.key`,
  `--idempotency-key`.
- The password: sent once for a created station and never for an existing one; a missing
  environment variable refuses the run before any write; the value appears in no output, with
  `--json` and `--debug` included; a dry run reads no secret.
- Each write carries its own `Idempotency-Key`; a `503 outcome_unknown` is replayed with the same
  key and creates one resource.
- Resume after a failure between a station's create and its connectors.
- Wrong project, an invalid file and an unknown flag exit 1, never 2.
- `--json` output for a dry run, a full apply and a partial failure.
- Webhook differences are printed as not applied and no webhook request other than the list read
  is sent.

Existing tests that must stay green unchanged: `test/commands/plan.test.ts` (plan's output and the
IVP-1141 cases), `test/catalog.test.ts` (every catalog entry is in the spec; no staff path),
`test/confirm.test.ts`.

Checks for the follow-up: `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`,
`npm run check:package`.
