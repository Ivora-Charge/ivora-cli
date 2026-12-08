import { Command, CommanderError, InvalidArgumentError, Option } from 'commander';
import { CliError, ExitCode, Output, type Writable } from './lib/output.js';
import { ttyPrompter, type Prompter } from './lib/confirm.js';
import { openSecretStore, type SecretStore } from './lib/secrets.js';
import { openInBrowser, type OpenUrl } from './lib/oauth.js';
import type { CommandContext } from './lib/session.js';
import { loginCommand } from './commands/login.js';
import { logoutCommand } from './commands/logout.js';
import { profilesCommand } from './commands/profiles.js';
import { whoamiCommand } from './commands/whoami.js';
import { stationsCommand } from './commands/stations.js';
import { operationsCommand } from './commands/operations.js';
import { tariffsCommand } from './commands/tariffs.js';
import { webhooksCommand } from './commands/webhooks.js';
import { exportCommand } from './commands/export.js';
import { planCommand } from './commands/plan.js';
import { validateCommand } from './commands/validate.js';
import { apiCommand } from './commands/api.js';
import { logsCommand } from './commands/logs.js';
import { listenCommand } from './commands/listen.js';
import { LIVE_DEFAULT_COMMANDS } from './catalog.js';
import { validateIdempotencyKey } from './lib/http.js';
import {
  CLI_VERSION,
  DEFAULT_API_VERSION,
  SUPPORTED_API_VERSIONS,
  isSupportedApiVersion,
} from './version.js';

export interface GlobalOptions {
  profile?: string;
  live?: boolean;
  json?: boolean;
  yes?: boolean;
  idempotencyKey?: string;
  apiVersion: string;
  debug?: boolean;
}

export interface RunIo {
  stdout?: Writable;
  stderr?: Writable;
  env?: NodeJS.ProcessEnv;
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean };
  prompter?: Prompter;
  /** Replaces the OS keychain (tests). */
  secrets?: SecretStore;
  readSecret?: (prompt: string) => Promise<string>;
  fetch?: typeof fetch;
  /** Replaces opening the browser (tests). */
  openUrl?: OpenUrl;
  /** Shortens the wait for the browser callback (tests). */
  loginTimeoutMs?: number;
  /** Stands in for Ctrl-C (tests). */
  signal?: AbortSignal;
  /** Replaces waiting between polls and retries (tests). */
  sleep?: (ms: number) => Promise<unknown>;
}

/** Reads a line from the terminal without echoing it. */
function readHiddenLine(
  input: NodeJS.ReadStream,
  stderr: Writable,
  prompt: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    stderr.write(prompt);
    let line = '';
    const finish = (fn: () => void): void => {
      input.setRawMode(false);
      input.pause();
      input.off('data', onData);
      stderr.write('\n');
      fn();
    };
    const onData = (chunk: Buffer): void => {
      for (const ch of chunk.toString('utf8')) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') return finish(() => resolve(line));
        if (ch === '\u0003')
          return finish(() => reject(new CliError('Cancelled.', ExitCode.ConfirmRefused)));
        if (ch === '\u007f' || ch === '\b') line = line.slice(0, -1);
        else line += ch;
      }
    };
    input.setRawMode(true);
    input.resume();
    input.on('data', onData);
  });
}

export function versionText(): string {
  return `ivora ${CLI_VERSION} (API ${DEFAULT_API_VERSION})`;
}

function parseApiVersion(value: string): string {
  if (!isSupportedApiVersion(value)) {
    throw new InvalidArgumentError(`supported versions: ${SUPPORTED_API_VERSIONS.join(', ')}`);
  }
  return value;
}

function parseIdempotencyKey(value: string): string {
  try {
    return validateIdempotencyKey(value);
  } catch (err) {
    throw new InvalidArgumentError((err as Error).message);
  }
}

/** Subcommands do not inherit exitOverride and output settings; without them they exit the process. */
function inheritSettings(parent: Command): void {
  for (const sub of parent.commands) {
    sub.copyInheritedSettings(parent);
    inheritSettings(sub);
  }
}

export function buildProgram(
  io: Required<Pick<RunIo, 'stdout' | 'stderr'>> & Omit<RunIo, 'stdout' | 'stderr'> = {
    stdout: process.stdout,
    stderr: process.stderr,
  },
): Command {
  const program = new Command('ivora')
    .description('Command-line client for the public Ivora /v1 API (pre-alpha).')
    .version(versionText(), '-v, --version', 'print the CLI and API versions')
    .option('--profile <name>', 'profile to use (default: the current profile, else "test")')
    .option(
      '--live',
      'use the live profile (read-only commands default to it if it is the only one)',
    )
    .option('--json', 'machine-readable output on stdout')
    .option(
      '-y, --yes',
      'skip confirmation prompts (required for writes that ask when not on a TTY)',
    )
    .addOption(
      new Option('--idempotency-key <key>', 'Idempotency-Key for the write request').argParser(
        parseIdempotencyKey,
      ),
    )
    .addOption(
      new Option('--api-version <date>', 'dated API version to send as Ivora-Version')
        .default(DEFAULT_API_VERSION)
        .argParser(parseApiVersion),
    )
    .option('--debug', 'print requests and responses to stderr, with credentials redacted')
    .showHelpAfterError('(run "ivora --help" for usage)')
    .exitOverride()
    .configureOutput({
      writeOut: (s) => io.stdout.write(s),
      writeErr: (s) => io.stderr.write(s),
    })
    .action(function (this: Command) {
      io.stdout.write(this.helpInformation());
    });

  const env = io.env ?? process.env;
  const stdin = io.stdin ?? process.stdin;
  let store: SecretStore | undefined = io.secrets;
  // The running command's name below `ivora`, e.g. "stations list".
  let running = '';
  program.hook('preAction', (_program, action) => {
    const names: string[] = [];
    for (let c: Command = action; c.parent; c = c.parent) names.unshift(c.name());
    running = names.join(' ');
  });
  const ctx: CommandContext = {
    stdout: io.stdout,
    stderr: io.stderr,
    stdin,
    env,
    prompter: io.prompter ?? ttyPrompter(),
    readSecret:
      io.readSecret ?? ((prompt) => readHiddenLine(stdin as NodeJS.ReadStream, io.stderr, prompt)),
    secrets: async () => (store ??= await openSecretStore()),
    ...(io.fetch ? { fetch: io.fetch } : {}),
    openUrl: io.openUrl ?? openInBrowser,
    ...(io.loginTimeoutMs !== undefined ? { loginTimeoutMs: io.loginTimeoutMs } : {}),
    ...(io.signal ? { signal: io.signal } : {}),
    ...(io.sleep ? { sleep: io.sleep } : {}),
    globals: () => program.opts<GlobalOptions>(),
    readOnly: () => LIVE_DEFAULT_COMMANDS.has(running),
    out: () =>
      new Output({
        stdout: io.stdout,
        stderr: io.stderr,
        env,
        json: program.opts<GlobalOptions>().json,
      }),
  };
  program
    .addCommand(loginCommand(ctx))
    .addCommand(logoutCommand(ctx))
    .addCommand(profilesCommand(ctx))
    .addCommand(whoamiCommand(ctx))
    .addCommand(stationsCommand(ctx))
    .addCommand(operationsCommand(ctx))
    .addCommand(tariffsCommand(ctx))
    .addCommand(webhooksCommand(ctx))
    .addCommand(exportCommand(ctx));
  program.addCommand(apiCommand(ctx));
  program.addCommand(validateCommand(ctx));
  program.addCommand(planCommand(ctx));
  program.addCommand(logsCommand(ctx));
  program.addCommand(listenCommand(ctx));
  inheritSettings(program);
  return program;
}

/** Runs the CLI and returns the exit code. Never calls process.exit. */
export async function run(argv: string[], io: RunIo = {}): Promise<number> {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const program = buildProgram({ ...io, stdout, stderr });
  try {
    await program.parseAsync(argv, { from: 'user' });
    return ExitCode.Ok;
  } catch (err) {
    if (err instanceof CommanderError) {
      if (
        err.code === 'commander.version' ||
        err.code === 'commander.helpDisplayed' ||
        err.code === 'commander.help'
      ) {
        return ExitCode.Ok;
      }
      return ExitCode.Usage;
    }
    const out = new Output({
      stdout,
      stderr,
      env: io.env,
      json: program.opts<GlobalOptions>().json,
    });
    if (err instanceof CliError) {
      out.error(err.message);
      return err.exitCode;
    }
    out.error(err instanceof Error ? err.message : String(err));
    return ExitCode.ApiError;
  }
}
