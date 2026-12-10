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
7. With `--yes` and at least one step: **confirm** on live (see [Confirmation](#confirmation)).
8. **Check that the plan is still current**: read the live state again and plan again. If the
   steps are not the ones printed in step 6, nothing is written (see
   [The plan is checked again before the first write](#the-plan-is-checked-again-before-the-first-write)).
9. **Write** the steps one at a time, in order, and stop at the first step that fails or whose
   outcome is unknown.
10. **Report** and exit.

A `--yes` run always plans again from a fresh read. It never applies a plan that an earlier dry
run printed, and it prints the plan it is about to apply before it asks or writes.

### The plan is checked again before the first write

The plan on screen can be out of date by the time the writes start: on live, the run waits at the
prompt for as long as the person takes to type the name. So every `--yes` run with at least one
step, on the test profile as well, does this after the confirmation and before the first write:

1. It reads the live state again, with the same reads as step 3.
2. It plans and runs preflight again.
3. It compares the result with what was printed: the ordered steps (resource, action, target id
   and request body), the refused checks and the "not applied" list. The comparison never includes
   a password value, because a step holds only the reference.

If anything differs, apply writes nothing, prints `The project changed since the plan was printed.
Nothing was changed. Run the same command again to see the new plan.` and exits 1. It does not
print the new plan and ask again: the next run does that, with a new confirmation.

The second read costs one more set of GET requests per write run. It narrows the window between
the plan and the writes from minutes to the time of one read; it does not close it (see
[Concurrent edits](#concurrent-edits)).

## Identity

**One file per project.** One `ivora.yaml` describes one whole project, and a project is managed
from one file. Apply treats every live resource that carries an `ivora.key` as belonging to the
file it is given: a key the file does not declare is a delete. Two files applied to the same
project would each plan to delete what the other created. To split a description over several
files, merge them into one file before `ivora apply`; to manage several projects, use one file
per project (the `project` field ties each file to its project).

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
| Station   | update name, charger id, location, metadata | `stations_edit_a_station_s_name_location_or_metadata` (202)    |
| Station   | password, new station only                  | `stations_set_the_station_s_ocpp_connection_password` (202)    |
| Station   | delete                                      | `stations_delete_a_station_that_never_charged`                 |
| EVSE      | add, with its connectors                    | `stations_add_an_evse_with_its_connectors`                     |
| EVSE      | delete                                      | `stations_delete_an_evse_and_its_connectors`                   |
| Connector | add                                         | `stations_add_a_connector_to_an_evse`                          |
| Connector | update type and ratings                     | `stations_edit_a_connector_s_type_and_ratings`                 |
| Connector | delete                                      | `stations_delete_a_connector`                                  |
| Connector | assign a tariff                             | `stations_assign_a_tariff_to_a_connector`                      |

The two operations marked (202) answer with an operation record instead of the resource; see
[Operations that answer 202](#operations-that-answer-202). The other fifteen are synchronous: a
2xx response is the result.

During the write phase apply also sends these GET requests, and no others (the second read of the
plan, which repeats the reads of the first, comes before the write phase):

| Read                                                                    | Used for                                                                    |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `charging_and_operations_inspect_an_operation_without_redispatching_it` | The status of a 202 operation that is still `dispatching`.                  |
| `stations_read_station_and_connector_state`                             | The check before a station, EVSE or connector delete ([Deletes](#deletes)). |
| `locations_read_one_location`                                           | The check before a location delete.                                         |
| `tariffs_and_bills_read_one_tariff`                                     | The check before a tariff delete.                                           |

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
  that updates an existing station. The API numbers a new connector itself; see
  [Connector numbers](#connector-numbers).

### Operations that answer 202

The station update and the station password answer `202` with an operation record: an `id`, a
`status` (`dispatching`, `succeeded`, `rejected` or `unknown`) and a `result`. A `202` alone does
not mean the change was made. Apply reads the status and treats the step like this:

| Status                           | The step is                                                                                               |
| -------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `succeeded`                      | Applied. The station update's `result` is the updated station.                                            |
| `rejected`                       | Failed. The report gives the operation id and the error code in `result`, when there is one.              |
| `dispatching`                    | Not decided yet. Apply polls the operation read (below) until the status changes or the limit is reached. |
| `unknown`                        | Outcome unknown. The run stops.                                                                           |
| still `dispatching` at the limit | Outcome unknown. The run stops.                                                                           |

- **Polling.** `GET` the operation by its id once a second, at most 30 times (30 seconds). The
  read does not dispatch anything again. A poll that fails (network error, timeout, 5xx) counts as
  one of the 30. The step's request is never sent again to "check": only the read is repeated.
- **Outcome unknown** is its own status in the report, separate from "failed": apply does not know
  whether the change was made. The run stops there, nothing after it is attempted, and the exit
  code is 1. The report gives the operation id, so it can be looked up with
  `ivora operations get <id>`.
- **After an unknown station update**, run the same command again: the fresh read shows whether
  the change was made, and the plan contains it only if it was not.
- **After an unknown password**, a re-run cannot tell and will not send it again (see
  [Station passwords](#station-passwords)). The report says that the station's password is in an
  unknown state and must be set through the API or the dashboard.
- The same statuses can arrive as an error response instead of a `202` (for the password:
  `409 password_rejected`, `502 password_unconfirmed`). A `409` is a failed step; a `502` or `503`
  that says the outcome is not confirmed is "outcome unknown". Neither is expected for a station
  that has never connected, and both are handled all the same.

### Connector numbers

The plan matches a connector by its EVSE number and its number on that EVSE. The file chooses an
EVSE's number (the add-EVSE request carries it), but not a connector's: the API gives a new
connector "the next number on the EVSE", and a new EVSE's connectors are numbered 1, 2, and so on.
A file that asks for a number the API will not assign could never converge: the add would create a
connector under another number, and the next plan would show the declared one as still missing
and the new one as a removal.

So preflight refuses these, before any write:

- **A new connector on an existing EVSE whose number is not the next one**, where the next one is
  the highest connector number now on that EVSE plus one (counting connectors added earlier in the
  same run). This covers the replacement case: the EVSE has connectors 1 and 3 and the file
  declares 1 and 2, or the file drops connector 2 and a later version of the file brings it back.
- **A new EVSE whose connectors are not numbered 1 to n** without a gap.

The refusal names the number the API would assign and what to do: to change what a connector is,
change its type and ratings in place, which is an update and keeps the number; to really replace
it, declare the new connector under the next number and remove the old entry (the add runs first,
the delete last, with `--allow-deletes`).

Connectors are added in ascending order. After each add, apply checks that the number in the
response is the one the file declares. The OpenAPI document does not say whether a number freed by
a delete is used again, so this check stays even though preflight passed. If the numbers differ,
the step is failed, the run stops and the report names the connector that was created (its id and
its number) so it can be removed; apply does not remove it itself.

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
- The password step is applied only when its operation reports `succeeded` (see
  [Operations that answer 202](#operations-that-answer-202)).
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
  station first. Apply refuses to delete a station that is `online`, in preflight and again
  right before the delete (see [Deletes](#deletes)).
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
| A new connector whose number is not the one the API will assign, or a new EVSE whose connectors are not numbered 1 to n.                                | It could never converge. See [Connector numbers](#connector-numbers).           |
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

## Deletes

A delete is the one kind of step that does not fully come back, so each delete is checked once
more at the last moment. Immediately before a delete request, apply reads the resource again
(one GET, see [What apply writes](#what-apply-writes)) and refuses the step unless all of this
still holds:

| Delete of         | Re-read              | The step is refused when                                                                                                                                                             |
| ----------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Station           | the station          | it is now `online`; or its `metadata["ivora.key"]` is not the key the plan deleted it under.                                                                                         |
| EVSE or connector | the station it is on | the station's `ivora.key` is not the planned one; or the EVSE or connector is not there any more under the same id and number. (EVSEs and connectors have no metadata of their own.) |
| Location          | the location         | its `ivora.key` is not the planned one.                                                                                                                                              |
| Tariff            | the tariff           | its `ivora.key` is not the planned one; or it is already archived.                                                                                                                   |

- "Not the planned one" includes a key that was removed, a key that was changed, and a key the
  file now declares on another resource. In each case somebody changed the resource after the
  plan, and deleting it could remove something that is no longer apply's to remove.
- A resource that is gone (the read answers 404) is refused in the same way.
- A refused delete sends no delete request. It is a failed step: the run stops, the report says
  `changed since the plan: <what was found>`, and the exit code is 1. A re-run plans from the new
  state.
- The online check exists because the API disconnects a connected station before it deletes it.
  A charger that came online after the plan is a charger somebody is installing.
- The check and the delete are two requests, and the API offers no conditional delete, so a
  change in the moment between them is not caught. The window is one request long.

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

- The name is the `name` the API returns for the project, **cleaned before it is used**: a project
  name is text somebody typed into the account, and printed raw it could move the cursor, clear
  the line or reorder the prompt in a terminal. Apply removes every control character (C0, DEL
  and C1, which includes escape, carriage return, line feed and tab), the line and paragraph
  separators (U+2028, U+2029) and the bidirectional and zero-width format characters (U+200B to
  U+200F, U+202A to U+202E, U+2066 to U+2069, U+FEFF), then trims the ends. The cleaned name is
  what the prompt shows, what every other line of output shows, and what the typed text or
  `--confirm-project` is compared with, so the name on screen is always the name to type. The
  project id in the prompt is the API's own and is not affected.
- The comparison is exact after trimming the ends, as `confirmName` does today. Case matters.
- A wrong name ends the run with `The name did not match. Nothing was changed.` and exit 3.
- Without a terminal and without the flag: `Pass --confirm-project "<name>" to confirm applying
ivora.yaml to live project 42 non-interactively.` and exit 3.
- If the project's name cannot be read, or is empty after cleaning, a live `--yes` run is
  refused: there is nothing to confirm against.
- `--yes` never stands in for the typed name, and `--confirm-project` without `--yes` is still a
  dry run.
- With deletes, the counts in the prompt include them, and `--allow-deletes` is needed as well.
  The two are separate on purpose: the flag is chosen when the command is written, the name is
  typed when the plan is on screen.
- After the name is accepted, the plan is checked once more before the first write (see
  [The plan is checked again before the first write](#the-plan-is-checked-again-before-the-first-write)).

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

### Concurrent edits

Apply does not lock the project, and it cannot: `/v1` has no ETag, version number or conditional
request for these resources. What that means when somebody else (a person in the dashboard,
another key, a second apply) changes the project during a run:

- **Before the first write**, the second read catches it and the run writes nothing (see
  [The plan is checked again before the first write](#the-plan-is-checked-again-before-the-first-write)).
- **Before a delete**, the re-read catches a resource that changed owner or came online (see
  [Deletes](#deletes)).
- **During the writes, different fields.** An update is a PATCH with only the fields the plan
  shows as changed, and only the changed metadata keys. A concurrent edit to another field of the
  same resource is kept.
- **During the writes, the same field.** The last writer wins, and nobody is told. If apply writes
  after the other edit, the file's value stands; if the other edit lands after apply's, that value
  stands and the next plan shows it as a change again.
- **Tax lines** are set as a whole list (a PUT), so a concurrent edit to any tax line of that
  location is replaced by the file's list.
- The API's own rules still hold whatever the timing: a unique `charger_id`, and `409` for a
  location, tariff or connector that is in use.

Run one apply per project at a time, and do not edit the project by hand while one runs. After a
run that overlapped with other edits, a dry run shows where the project and the file differ.

## Partial failure

Apply stops at the first step that fails, or whose outcome is unknown, and attempts nothing after
it. It does not roll back and does not retry beyond what the HTTP client already does (rate limits
and unknown outcomes). The exit code is 1, whatever the cause: once the first write request has
been sent, a run ends with 0 or 1 and nothing else (see [Exit codes](#exit-codes)).

A step ends in one of four ways:

| Status          | When                                                                                                                                                                                                                             |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| applied         | A 2xx response; for a 202 operation, the status `succeeded`.                                                                                                                                                                     |
| failed          | An error response; a 202 operation with the status `rejected`; a delete refused by its re-read; a connector created under another number.                                                                                        |
| outcome unknown | The request timed out or the connection failed after the client's retries; a `503 outcome_unknown` or an unconfirmed `502` after the retries; a 202 operation with the status `unknown`, or still `dispatching` after the limit. |
| not attempted   | Every step after the first failed or unknown one.                                                                                                                                                                                |

The report has a list for each status that occurred, in execution order:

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
- **Failed**: the step, the API's error code, the HTTP status and the request id; for a rejected
  202 operation, the operation id as well.
- **Outcome unknown**: the step and what is known (the operation id for a 202 operation, or
  `timed out`), with the advice to run again. The re-run reads before it writes, so it sends the
  step again only if the change was not made. A password is the exception (see
  [Station passwords](#station-passwords)). For example:

  ```text
  Outcome unknown (1):
    ~ stations.cp-01: update: operation op_example is still dispatching after 30 s
  Stopped: the outcome of one step is unknown. 3 applied, 0 failed, 1 unknown, 2 not attempted.
  Check it with: ivora operations get op_example
  Then run the same command again: it reads the project first and continues from there.
  ```

- **Not attempted**: every step after the failed or unknown one.

**An operation this server does not have (version skew).** The CLI is built against one version of the API
(2026-10-15) and may talk to a server that is older, or to a base URL that is not the Ivora API.
When an allow-listed operation answers `405`, or `404` without an API error code that names a
missing resource (such as `location_not_found`), the route itself is missing. The step is failed with its own message instead of a bare status:

```text
Failed (1):
  ~ locations.site-1: set tax lines failed: this server does not offer the operation
    (PUT /v1/tenants/42/locations/12/tax answered HTTP 404, request req_example).
    This CLI expects API version 2026-10-15. Update the CLI, or check the profile's API address.
```

The run stops as for any failed step. Steps applied before it stay applied, and a re-run with a
matching CLI continues. A `404` that does carry such an error code means the resource went away
during the run: an ordinary failed step, and a re-run plans from the new state.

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
  "summary": { "applied": 1, "failed": 1, "unknown": 0, "not_attempted": 1, "pending": 0 }
}
```

`mode` is `dry-run` or `apply`. On a dry run every step has the status `pending`. On a write run
a step's status is `applied`, `failed`, `unknown` or `not_attempted`; a step that went through a
202 operation carries its `operation_id`, and `summary` has an `unknown` count next to the others.
When the plan changed before the first write, `steps` are all `not_attempted` and the object has
`"stale_plan": true`.

## Exit codes

| Code | Meaning                                                                                                                                                                                                                                                      |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0    | No changes, or every step was applied.                                                                                                                                                                                                                       |
| 2    | Dry run: changes are pending (including a plan that preflight would refuse).                                                                                                                                                                                 |
| 1    | Error: invalid file, wrong project, a refused plan with `--yes`, a plan that changed before the first write, an API or network error, a partial failure (a failed step or an unknown outcome, whatever caused it), or a usage error such as an unknown flag. |
| 3    | A confirmation was refused or could not be asked (CLI-wide). Always before any write.                                                                                                                                                                        |
| 4    | A read timed out after the client's retries (CLI-wide). Only before the first write.                                                                                                                                                                         |
| 5    | Authentication failed (CLI-wide). Only before the first write.                                                                                                                                                                                               |

**Once the first write request has been sent, the exit code is 0 or 1.** A timeout, a `401` or a
`403` in the middle of a run is a partial failure like any other: the step is failed or its outcome
is unknown, the report is printed, and the code is 1. The report names the cause, so nothing is
lost by not using 4 or 5 there, and a script needs only one rule: 1 after `--yes` means "read the
report, some steps may have been applied". Codes 3, 4 and 5 can only mean that nothing was
written.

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

The project's name is printed only in its cleaned form (see [Confirmation](#confirmation)).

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
- Applying a saved plan, or refusing when the plan changed since an earlier dry run (for example a
  plan digest that a later `--yes` run must match). Useful for CI on live; left out to keep the
  first write path small. The check inside one run is in (see
  [The plan is checked again before the first write](#the-plan-is-checked-again-before-the-first-write)).
- Locking a project against a second apply or a concurrent edit (see
  [Concurrent edits](#concurrent-edits)).
- Removing tax lines or tariff assignments that the file leaves out.
- Any charger command (IVP-520).

## Implementation plan

The follow-up implements this document without changing the behaviour of `ivora plan`. Like every change
that makes the CLI write, it needs the maintainer's review before it merges.

### Files

| File                                | Change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/commands/apply.ts` (new)       | The command: options, reading and validating the file (shared with `plan`), the project check, dry run or write, confirmation, output, exit codes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `src/lib/apply.ts` (new)            | `APPLY_OPERATIONS` (the allow-list); `buildSteps(plan, doc, live)`, pure: ordered steps plus `blocked` and `notApplied`; `preflight(...)`, pure; `executeSteps(session, steps)`: sequential, stops at the first failed or unknown step, returns applied, failed, unknown and not attempted; `awaitOperation(session, id)`: the 202 handling (poll once a second, at most 30 times, injectable sleep); `checkBeforeDelete(session, step)`: the re-read before each delete; `samePlan(a, b)`: the comparison for the second read; the connector-number checks; the version-skew message; request-body builders; secret resolution for new stations; `renderApplyReport`. |
| `src/lib/plan/diff.ts`              | Expose what apply needs and plan already computes: whether a station matched by key or by `charger_id`, the live record of each match, and connector-level changes as structured data (add, update, remove, tariff) instead of only display strings. No change to matching or to plan's output.                                                                                                                                                                                                                                                                                                                                                                        |
| `src/lib/plan/live.ts`              | `readLive` unchanged for plan. Add the project read (`name`) and return the key's scopes, used by apply only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `src/lib/plan/render.ts`            | An option for the header line and for listing deletes first; plan keeps its current output.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `src/lib/plan/types.ts`             | Types for the structured connector changes and the match kind.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `src/lib/confirm.ts`                | `confirmName` takes the name of the flag to mention (`--confirm-project`); default unchanged. New `printableName(text)`: removes control, separator and bidirectional format characters; apply passes the cleaned name as `expected`.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `src/lib/resource.ts`               | `callOperation` passes a per-call `idempotencyKey` through to the client.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `src/cli.ts`                        | Register `apply`; for `apply`, map usage errors to exit code 1, and every error after the first write to exit code 1.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `src/catalog.ts`                    | Add the write operations of `APPLY_OPERATIONS`, the project read and the single-resource reads used before a delete (station, location, tariff), each with `command: 'apply'`. The operations read (`charging_and_operations_inspect_an_operation_without_redispatching_it`) is already in the catalog for `ivora operations get`; apply calls the same entry. `ivora api` keeps calling GET operations only.                                                                                                                                                                                                                                                          |
| `test/mock-server.ts`               | A stateful mode: an in-memory project (locations, tariffs, stations with EVSEs and connectors) that answers the reads and the `APPLY_OPERATIONS` writes, so a second run sees what the first wrote. The station update and the password answer 202 with an operation record whose status a test can set (`succeeded` by default; `dispatching` for n reads, `rejected`, `unknown`), and the operations read serves it. A new connector gets the highest number on its EVSE plus one. A hook lets a test change the project between two requests (after the first plan, or right before a delete). The existing `enqueue` injects failures.                             |
| `test/commands/apply.test.ts` (new) | The tests below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `README.md`, `CHANGELOG.md`         | The `ivora apply` section and the status text ("no command writes" stops being true); a link to this document.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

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

Tests for the points added in review:

8. **202 operations.** With the mock's station update set to each status: `succeeded` is applied;
   `rejected` is a failed step and the run stops; `dispatching` for three reads, then `succeeded`,
   is applied after exactly three operation reads; `dispatching` for ever stops after 30 reads
   with "outcome unknown", exit 1, and the steps after it not attempted; `unknown` stops at once
   with "outcome unknown". The same for the password of a new station, where the report also says
   the password is in an unknown state. The step's own request is sent once in every case. The
   sleep is injected, so the test does not wait.
9. **A stale plan writes nothing.** The mock changes a resource after the first set of reads (for
   the live case: while the prompt is answered). The run sends no write request, prints the
   "changed since the plan was printed" message and exits 1; with `--json`, `stale_plan` is true.
   Run on the test profile and on live. A second case leaves the project alone and checks that
   the second read is made and the writes follow.
10. **A delete is checked again.** Between the plan check and the delete, the mock (a) puts the
    station online, (b) removes its `ivora.key`, (c) changes the key, (d) deletes the resource.
    In each case no DELETE request is sent, the step is failed with "changed since the plan",
    earlier steps stay applied, exit 1. The same for a location, a tariff (also: already archived)
    and a connector whose station lost its key. An unchanged resource is read once and deleted.
11. **Connector numbers.** An EVSE with connectors 1 and 3 and a file that declares 1 and 2: the
    run is refused in preflight, names the number 4, and sends no write. A new EVSE with
    connectors 1 and 3: refused. A connector declared under the next number while an older one is
    removed: add first, delete last, and the re-run gives no changes. A mock that answers an add
    with another number: failed step, the report names the created connector.
12. **The project name is cleaned.** A project whose name contains an escape sequence, a carriage
    return and a right-to-left override: none of those characters reach stdout or stderr, the
    cleaned name confirms, the raw name does not need to be typed, and a name that is empty after
    cleaning refuses a live `--yes` run. `printableName` has unit tests in `test/confirm.test.ts`.
13. **Exit code after writes began.** A timeout, a `401` and a `403` on the third step each give
    exit 1 with the report (the timeout as "outcome unknown"); the same errors on a read before
    the first write give 4 and 5.
14. **An operation the server does not have.** A `405`, and a `404` without the API's error body,
    on an allow-listed operation: failed step with the "does not offer the operation" message and
    the API version; a `404` with a `…_not_found` code is an ordinary failed step.
15. **Same-field and other-field edits.** An update's PATCH body holds only the changed fields and
    metadata keys (a field the mock changed on its own stays as it was).

Further tests in the same file:

- No takeover: a station matched only by `charger_id` blocks the run; an unmanaged resource is
  never updated or deleted; an equal `external_reference` does not match (the IVP-1141 cases, now
  for apply).
- Preflight refusals: an `external_reference` change on an existing resource, a new station
  without a location, a delete of an online station, a missing scope, a duplicate `ivora.key`,
  `--idempotency-key`.
- One file per project: a second file with other keys plans the first file's resources as
  deletes and is refused without `--allow-deletes`.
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
