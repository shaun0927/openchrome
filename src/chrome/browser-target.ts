/**
 * Explicit browser targeting for `openchrome serve --browser <spec>`.
 *
 * The operator names the browser OpenChrome works in instead of letting the
 * server guess:
 *
 *   --browser user              the everyday Chrome of the current user (stable)
 *   --browser user:canary       same, for another release channel
 *   --browser <user-data-dir>   a Chrome whose profile directory is known
 *   --browser port:9222         a Chrome already exposing --remote-debugging-port
 *
 * For `user` and `<user-data-dir>` targets the browser is reached through
 * `<dir>/DevToolsActivePort`, which Chrome 144+ writes once the operator has
 * turned on "Allow remote debugging" at chrome://inspect/#remote-debugging.
 * This module resolves the spec, checks the preference in `Local State`,
 * starts the browser when it is not running, and turns every failure into a
 * `BrowserTargetError` whose remediation a host LLM (or a human) can act on.
 *
 * Nothing here closes, restarts or otherwise touches a running Chrome.
 */

import { execFile, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  AutoConnectError,
  defaultUserDataDir,
  discoverActiveDevToolsPort,
  pathsEqual,
  type AutoConnectResult,
  type ChromeChannel,
} from './auto-connect';
import { isPidAlive } from './controller-lock';
import { findChromePath } from './launcher-chrome-paths';
import { detectRunningChromes } from './process-detector';
import { readSingletonLockPid } from './profile-users';

export type BrowserTargetSpec =
  | { kind: 'user'; channel: ChromeChannel }
  | { kind: 'user-data-dir'; userDataDir: string }
  | { kind: 'port'; port: number };

export type BrowserTargetErrorCode =
  | 'invalid_spec'
  | 'unsupported_platform'
  | 'remote_debugging_disabled'
  | 'chrome_launch_failed'
  | 'devtools_endpoint_unavailable'
  | 'host_start_failed'
  | 'host_unreachable';

/**
 * A failure to reach the named browser, with the steps that fix it. The
 * stdio bridge forwards `errorCode` and `remediation` in JSON-RPC error data.
 */
export class BrowserTargetError extends Error {
  readonly errorCode: BrowserTargetErrorCode;
  readonly remediation: string[];

  constructor(message: string, code: BrowserTargetErrorCode, remediation: string[] = []) {
    super(message);
    this.name = 'BrowserTargetError';
    this.errorCode = code;
    this.remediation = remediation;
  }
}

const CHANNELS: ReadonlySet<string> = new Set(['stable', 'beta', 'dev', 'canary']);

/** The spec grammar, repeated in every invalid-spec error. */
export const BROWSER_SPEC_HELP =
  'user | user:<stable|beta|dev|canary> | <chrome user-data dir> | port:<remote-debugging port>';

export function parseBrowserTargetSpec(raw: string): BrowserTargetSpec {
  const value = raw.trim();
  if (value === '') {
    throw new BrowserTargetError(`--browser needs a value (${BROWSER_SPEC_HELP})`, 'invalid_spec');
  }
  if (value === 'user') return { kind: 'user', channel: 'stable' };
  const userMatch = /^user:([a-z]+)$/i.exec(value);
  if (userMatch) {
    const channel = userMatch[1].toLowerCase();
    if (!CHANNELS.has(channel)) {
      throw new BrowserTargetError(
        `Unknown Chrome channel "${userMatch[1]}" in --browser ${value}; use stable, beta, dev or canary.`,
        'invalid_spec',
      );
    }
    return { kind: 'user', channel: channel as ChromeChannel };
  }
  const portMatch = /^port:(\d+)$/.exec(value);
  if (portMatch) {
    const port = parseInt(portMatch[1], 10);
    if (port <= 0 || port > 65535) {
      throw new BrowserTargetError(`Invalid port in --browser ${value}`, 'invalid_spec');
    }
    return { kind: 'port', port };
  }
  const looksLikePath = value.startsWith('~') || path.isAbsolute(value) || value.startsWith('.')
    || value.includes(path.sep) || value.includes('/');
  if (looksLikePath) {
    const expanded = value.startsWith('~') ? path.join(os.homedir(), value.slice(1)) : value;
    return { kind: 'user-data-dir', userDataDir: path.resolve(expanded) };
  }
  throw new BrowserTargetError(
    `Unrecognised --browser value "${value}". Expected ${BROWSER_SPEC_HELP}.`,
    'invalid_spec',
  );
}

export function describeBrowserTarget(spec: BrowserTargetSpec): string {
  switch (spec.kind) {
    case 'user':
      return spec.channel === 'stable' ? "the user's Chrome" : `the user's Chrome ${spec.channel}`;
    case 'user-data-dir':
      return `Chrome at ${spec.userDataDir}`;
    case 'port':
      return `Chrome on debug port ${spec.port}`;
  }
}

/** Where a `user` / `user-data-dir` target lives on disk and how to start it. */
export interface UserBrowserLocation {
  userDataDir: string;
  channel: ChromeChannel;
  /** True when `userDataDir` is the channel's platform default (no --user-data-dir needed). */
  isDefaultDir: boolean;
}

export function resolveUserBrowserLocation(spec: BrowserTargetSpec): UserBrowserLocation | null {
  if (spec.kind === 'port') return null;
  if (spec.kind === 'user') {
    const dir = defaultUserDataDir(spec.channel);
    if (!dir) {
      throw new BrowserTargetError(
        `Chrome ${spec.channel} has no default user-data dir on ${os.platform()}; pass --browser <user-data-dir> instead.`,
        'unsupported_platform',
      );
    }
    return { userDataDir: dir, channel: spec.channel, isDefaultDir: true };
  }
  const channel = (['stable', 'beta', 'dev', 'canary'] as ChromeChannel[])
    .find((c) => { const d = defaultUserDataDir(c); return d ? pathsEqual(d, spec.userDataDir) : false; });
  return {
    userDataDir: spec.userDataDir,
    channel: channel ?? 'stable',
    isDefaultDir: channel !== undefined,
  };
}

/** Facts read from `<userDataDir>/Local State`; every field is best-effort. */
export interface LocalStateFacts {
  exists: boolean;
  /** `devtools.remote_debugging.user-enabled`; undefined when the key is absent. */
  remoteDebuggingAllowed: boolean | undefined;
  lastUsedProfile?: string;
  lastActiveProfiles: string[];
  profiles: string[];
}

export function readLocalStateFacts(userDataDir: string): LocalStateFacts {
  const empty: LocalStateFacts = { exists: false, remoteDebuggingAllowed: undefined, lastActiveProfiles: [], profiles: [] };
  let parsed: any;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(userDataDir, 'Local State'), 'utf8'));
  } catch {
    return empty;
  }
  const allowed = parsed?.devtools?.remote_debugging?.['user-enabled'];
  const infoCache = parsed?.profile?.info_cache;
  const lastActive = parsed?.profile?.last_active_profiles;
  return {
    exists: true,
    remoteDebuggingAllowed: typeof allowed === 'boolean' ? allowed : undefined,
    ...(typeof parsed?.profile?.last_used === 'string' && { lastUsedProfile: parsed.profile.last_used }),
    lastActiveProfiles: Array.isArray(lastActive) ? lastActive.filter((p: unknown) => typeof p === 'string') : [],
    profiles: infoCache && typeof infoCache === 'object' ? Object.keys(infoCache) : [],
  };
}

/** The chrome://inspect toggle that makes Chrome write DevToolsActivePort. */
export const REMOTE_DEBUGGING_SETTINGS_URL = 'chrome://inspect/#remote-debugging';

export function remoteDebuggingRemediation(location: UserBrowserLocation, settingsOpened: boolean): string[] {
  return [
    settingsOpened
      ? `Chrome was opened at ${REMOTE_DEBUGGING_SETTINGS_URL}; turn on "Allow remote debugging for this browser" (Chrome 144+).`
      : `In that Chrome open ${REMOTE_DEBUGGING_SETTINGS_URL} and turn on "Allow remote debugging for this browser" (Chrome 144+).`,
    `Chrome then writes ${path.join(location.userDataDir, 'DevToolsActivePort')}; if it does not appear within a few seconds, quit and reopen Chrome.`,
    'Retry the browser action. Chrome asks "Allow remote debugging?" once per OpenChrome connection — click Allow.',
  ];
}

function macChromeAppName(channel: ChromeChannel): string {
  switch (channel) {
    case 'beta': return 'Google Chrome Beta';
    case 'dev': return 'Google Chrome Dev';
    case 'canary': return 'Google Chrome Canary';
    default: return 'Google Chrome';
  }
}

function runDetached(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, { detached: true, stdio: 'ignore' });
    } catch (err) {
      reject(err);
      return;
    }
    child.once('error', reject);
    child.once('spawn', () => { child!.unref(); resolve(); });
  });
}

function runOpen(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('open', args, (err) => (err ? reject(err) : resolve()));
  });
}

/**
 * Start (or bring forward) the user's Chrome exactly as the Dock would: no
 * debugging flags, no profile flags. `urls` open as tabs in the last-used
 * profile. Never fails loudly for a running Chrome — Chrome's process
 * singleton just forwards the request.
 */
export async function openUserChrome(location: UserBrowserLocation, urls: string[] = []): Promise<void> {
  if (process.platform === 'darwin' && location.isDefaultDir) {
    try {
      await runOpen(['-a', macChromeAppName(location.channel), ...urls]);
      return;
    } catch (err) {
      if (location.channel !== 'stable') {
        throw new BrowserTargetError(
          `Could not open ${macChromeAppName(location.channel)}: ${err instanceof Error ? err.message : String(err)}`,
          'chrome_launch_failed',
          [`Install Google Chrome ${location.channel} or use --browser user for the stable channel.`],
        );
      }
      // Fall through to the binary path for stable.
    }
  }
  const binary = findChromePath();
  if (!binary) {
    throw new BrowserTargetError(
      'Google Chrome is not installed in a known location.',
      'chrome_launch_failed',
      ['Install Google Chrome, or set CHROME_PATH to its executable.'],
    );
  }
  const args = location.isDefaultDir ? [] : [`--user-data-dir=${location.userDataDir}`];
  try {
    await runDetached(binary, [...args, ...urls]);
  } catch (err) {
    throw new BrowserTargetError(
      `Could not start Chrome (${binary}): ${err instanceof Error ? err.message : String(err)}`,
      'chrome_launch_failed',
      ['Start Chrome yourself, then retry.'],
    );
  }
}

/**
 * Bring the user's Chrome to the front so its "Allow remote debugging?"
 * dialog is visible. Best-effort and opt-out via
 * OPENCHROME_CONSENT_ACTIVATE_CHROME=0; only macOS has a safe way to do it.
 */
export async function activateUserChromeForConsent(location: UserBrowserLocation): Promise<void> {
  if (process.env.OPENCHROME_CONSENT_ACTIVATE_CHROME === '0') return;
  if (process.platform !== 'darwin' || !location.isDefaultDir) return;
  try {
    await runOpen(['-a', macChromeAppName(location.channel)]);
  } catch {
    // Purely cosmetic; the dialog still exists behind other windows.
  }
}

/** Is a Chrome currently running on this user-data dir? */
export function isUserChromeRunning(location: UserBrowserLocation): boolean {
  if (process.platform !== 'win32') {
    const pid = readSingletonLockPid(location.userDataDir);
    if (pid !== null) return isPidAlive(pid);
  }
  try {
    return detectRunningChromes().some((chrome) => {
      if (chrome.userDataDir) return pathsEqual(chrome.userDataDir, location.userDataDir);
      return location.isDefaultDir;
    });
  } catch {
    return false;
  }
}

export interface UserBrowserEndpoint extends AutoConnectResult {
  /** True when this call started Chrome. */
  launched: boolean;
}

export interface EnsureUserBrowserOptions {
  /** Start Chrome when it is not running (default true). */
  launch?: boolean;
  /** How long to wait for DevToolsActivePort after starting Chrome (default 20 s). */
  launchTimeoutMs?: number;
  /** How long to wait for a running Chrome that has not written the file yet (default 3 s). */
  runningTimeoutMs?: number;
  /** Test seams. */
  deps?: Partial<UserBrowserDeps>;
}

export interface UserBrowserDeps {
  discover: (opts: { userDataDir: string; timeoutMs: number }) => Promise<AutoConnectResult>;
  readLocalState: (userDataDir: string) => LocalStateFacts;
  isRunning: (location: UserBrowserLocation) => boolean;
  open: (location: UserBrowserLocation, urls?: string[]) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Modification time of <dir>/DevToolsActivePort on the `now()` clock, or null when unknown. */
  activePortMtime?: (userDataDir: string) => number | null;
}

const defaultDeps: UserBrowserDeps = {
  activePortMtime: (userDataDir) => {
    try {
      return fs.statSync(path.join(userDataDir, 'DevToolsActivePort')).mtimeMs;
    } catch {
      return null;
    }
  },
  discover: (opts) => discoverActiveDevToolsPort(opts),
  readLocalState: readLocalStateFacts,
  isRunning: isUserChromeRunning,
  open: openUserChrome,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: Date.now,
};

const NOT_READY_CODES: ReadonlySet<string> = new Set([
  'devtools_active_port_missing',
  'port_not_bound',
  'stale_active_port_file',
]);

/**
 * Poll for a live DevToolsActivePort endpoint until `deadline`. Treats a
 * missing file and a stale file from the previous Chrome run as "not yet".
 */
/**
 * Poll for the browser's DevTools endpoint until `deadline`. With
 * `writtenAfter`, a DevToolsActivePort older than that is ignored: Chrome does
 * not delete the file when it exits, so right after a launch the port can be
 * bound by the new Chrome while the file still names the dead one's browser
 * id — an endpoint that would only produce 404s.
 */
async function waitForEndpoint(
  location: UserBrowserLocation,
  deadline: number,
  deps: UserBrowserDeps,
  writtenAfter?: number,
): Promise<AutoConnectResult | null> {
  for (;;) {
    let found: AutoConnectResult | null = null;
    try {
      found = await deps.discover({ userDataDir: location.userDataDir, timeoutMs: 0 });
    } catch (err) {
      if (!(err instanceof AutoConnectError) || !NOT_READY_CODES.has(err.errorCode)) throw err;
    }
    if (found) {
      if (writtenAfter === undefined) return found;
      const mtime = deps.activePortMtime?.(location.userDataDir) ?? null;
      if (mtime === null || mtime >= writtenAfter) return found;
    }
    if (deps.now() >= deadline) return null;
    await deps.sleep(250);
  }
}

/**
 * Make the user's browser reachable over CDP:
 *   1. a running Chrome that already advertises DevToolsActivePort → done;
 *   2. a running Chrome without the file → wait briefly, then explain the
 *      chrome://inspect toggle;
 *   3. no Chrome → start it (when the toggle is on) and wait for the file;
 *      when the toggle is off, start it on the settings page and explain.
 */
export async function ensureUserBrowserEndpoint(
  location: UserBrowserLocation,
  options: EnsureUserBrowserOptions = {},
): Promise<UserBrowserEndpoint> {
  const deps: UserBrowserDeps = { ...defaultDeps, ...options.deps };
  const launch = options.launch ?? true;
  const facts = deps.readLocalState(location.userDataDir);

  const existing = await waitForEndpoint(location, deps.now(), deps);
  if (existing) return { ...existing, launched: false };

  if (deps.isRunning(location)) {
    if (facts.remoteDebuggingAllowed) {
      const found = await waitForEndpoint(location, deps.now() + (options.runningTimeoutMs ?? 3000), deps);
      if (found) return { ...found, launched: false };
      throw new BrowserTargetError(
        `Chrome is running on ${location.userDataDir} and remote debugging is allowed, but it is not serving a DevTools endpoint.`,
        'devtools_endpoint_unavailable',
        [
          `Quit and reopen Chrome so it rewrites ${path.join(location.userDataDir, 'DevToolsActivePort')}.`,
          `Check that chrome://inspect/#remote-debugging still shows "Allow remote debugging for this browser" as on.`,
        ],
      );
    }
    throw new BrowserTargetError(
      `Chrome is running on ${location.userDataDir} but remote debugging is not allowed for it.`,
      'remote_debugging_disabled',
      remoteDebuggingRemediation(location, false),
    );
  }

  if (!launch) {
    throw new BrowserTargetError(
      `Chrome is not running on ${location.userDataDir}.`,
      'devtools_endpoint_unavailable',
      ['Start Chrome and retry.'],
    );
  }

  if (facts.exists && !facts.remoteDebuggingAllowed) {
    // Starting Chrome without the toggle gives nothing to attach to; start it
    // on the settings page so the one-time fix is one click away.
    await deps.open(location, [REMOTE_DEBUGGING_SETTINGS_URL]);
    throw new BrowserTargetError(
      `Started Chrome on ${location.userDataDir}, but remote debugging is not allowed for it yet.`,
      'remote_debugging_disabled',
      remoteDebuggingRemediation(location, true),
    );
  }

  const launchedAt = deps.now();
  await deps.open(location);
  const found = await waitForEndpoint(location, deps.now() + (options.launchTimeoutMs ?? 20_000), deps, launchedAt);
  if (found) return { ...found, launched: true };
  throw new BrowserTargetError(
    `Started Chrome on ${location.userDataDir}, but it did not advertise a DevTools endpoint in time.`,
    'devtools_endpoint_unavailable',
    facts.exists
      ? [`Check chrome://inspect/#remote-debugging in that Chrome, then retry.`]
      : [
          `This looks like a fresh user-data dir (no Local State yet). Finish Chrome's first run, then ` +
            `turn on "Allow remote debugging for this browser" at chrome://inspect/#remote-debugging and retry.`,
        ],
  );
}

/** Format a BrowserTargetError for logs and tool results. */
export function formatBrowserTargetError(err: unknown): string {
  if (err instanceof BrowserTargetError) {
    const steps = err.remediation.map((step, i) => `  ${i + 1}. ${step}`).join('\n');
    return steps ? `${err.message}\n${steps}` : err.message;
  }
  return err instanceof Error ? err.message : String(err);
}
