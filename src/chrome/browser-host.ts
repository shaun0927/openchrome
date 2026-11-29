/**
 * Browser host: one shared OpenChrome daemon per user browser.
 *
 * `openchrome serve --browser user` sessions do not attach to the user's Chrome
 * themselves. Each stdio session finds (or starts) the browser host for that
 * browser's user-data dir and proxies its MCP traffic there. One host means one
 * CDP connection — so Chrome asks "Allow remote debugging?" once, not once per
 * Claude session — and tabs opened by every session share the same browser,
 * profiles and cookies.
 *
 * The host is a detached `serve --browser <spec> --browser-host` process that
 * serves Streamable HTTP on a loopback port and publishes broker discovery
 * metadata keyed by the browser's user-data dir (port sentinel 0, because the
 * browser's own DevTools port changes every time Chrome restarts). It exits on
 * its own when the browser goes away or no session has used it for a while;
 * sessions then start a fresh host on their next request.
 */

import { spawn, type ChildProcess, type SpawnOptions } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import { getBrokerRegistryDir, resolveLiveBrokerMetadata, type BrokerMetadata } from '../broker/discovery';
import { controllerLockKey } from './controller-lock';
import { BrowserTargetError } from './browser-target';

/** Discovery/lock port for browser hosts: keyed by user-data dir only. */
export const BROWSER_HOST_LOCK_PORT = 0;

/** Internal flag that turns a `serve --browser` invocation into the host itself. */
export const BROWSER_HOST_FLAG = '--browser-host';

const DEFAULT_START_WAIT_MS = 25_000;
const POLL_MS = 250;

export function browserHostLogDir(): string {
  return path.join(os.homedir(), '.openchrome', 'logs');
}

export function browserHostLogPath(userDataDir: string): string {
  return path.join(browserHostLogDir(), `browser-host-${controllerLockKey(BROWSER_HOST_LOCK_PORT, userDataDir)}.log`);
}

export type ResolveLiveBroker = (port: number, userDataDir: string) => Promise<BrokerMetadata | null>;

export async function findLiveBrowserHost(
  userDataDir: string,
  resolveLive: ResolveLiveBroker = resolveLiveBrokerMetadata,
): Promise<BrokerMetadata | null> {
  return resolveLive(BROWSER_HOST_LOCK_PORT, userDataDir);
}

export interface BrowserHostStartOptions {
  /** The `serve` arguments of this session, forwarded so the host shares its policy flags. */
  serveArgs: string[];
  /** Script that implements `serve` (default: the running entrypoint). */
  entry?: string;
  /** Bearer token the host must use; handed over in its environment, never on argv. */
  authToken?: string;
  waitMs?: number;
  logPath?: string;
  spawnImpl?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  resolveLive?: ResolveLiveBroker;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (message: string) => void;
}

/** Drop flags that only make sense for the proxying session. */
/** Where a host stores the bearer token its sessions must present (owner-only file). */
export function browserHostTokenPath(userDataDir: string, rootDir?: string): string {
  return path.join(getBrokerRegistryDir(rootDir), `${controllerLockKey(BROWSER_HOST_LOCK_PORT, userDataDir)}.token`);
}

export function generateBrowserHostToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

/**
 * Persist the host's token for same-user sessions. The file is created
 * owner-read/write only, so another local account cannot drive the browser
 * through the host's loopback endpoint.
 */
export function writeBrowserHostToken(userDataDir: string, token: string, rootDir?: string): string {
  const file = browserHostTokenPath(userDataDir, rootDir);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, token, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

export function readBrowserHostToken(userDataDir: string, rootDir?: string): string | null {
  try {
    const token = fs.readFileSync(browserHostTokenPath(userDataDir, rootDir), 'utf8').trim();
    return token || null;
  } catch {
    return null;
  }
}

export function removeBrowserHostToken(userDataDir: string, rootDir?: string): void {
  try {
    fs.unlinkSync(browserHostTokenPath(userDataDir, rootDir));
  } catch {
    // already gone
  }
}

/**
 * The host's serve arguments: the session's own flags plus the host flag.
 * `--auth-token` is removed so the secret never appears on the host's
 * command line; it travels in the environment instead.
 */
export function hostServeArgs(serveArgs: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < serveArgs.length; i++) {
    const arg = serveArgs[i];
    if (arg === BROWSER_HOST_FLAG) continue;
    if (arg === '--auth-token') { i++; continue; }
    if (arg.startsWith('--auth-token=')) continue;
    out.push(arg);
  }
  out.push(BROWSER_HOST_FLAG);
  return out;
}

function tailOf(file: string, bytes = 2000): string {
  try {
    const stat = fs.statSync(file);
    const fd = fs.openSync(file, 'r');
    try {
      const start = Math.max(0, stat.size - bytes);
      const buffer = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buffer, 0, buffer.length, start);
      return buffer.toString('utf8').trim();
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

/**
 * Start a browser host for `userDataDir` and wait until it publishes live
 * discovery metadata. Several sessions may race here; the host's controller
 * lock keeps exactly one, the losers exit quietly, and every waiter sees the
 * winner's metadata.
 */
export async function startBrowserHost(userDataDir: string, options: BrowserHostStartOptions): Promise<BrokerMetadata> {
  const entry = options.entry ?? process.argv[1];
  const logPath = options.logPath ?? browserHostLogPath(userDataDir);
  const spawnImpl = options.spawnImpl ?? spawn;
  const resolveLive = options.resolveLive ?? resolveLiveBrokerMetadata;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const log = options.log ?? ((message: string) => console.error(message));
  const waitMs = options.waitMs ?? DEFAULT_START_WAIT_MS;

  // The log carries connection diagnostics for the user's browser: owner-only.
  fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
  const logFd = fs.openSync(logPath, 'a', 0o600);
  let child: ChildProcess;
  try {
    const args = [entry, 'serve', ...hostServeArgs(options.serveArgs)];
    child = spawnImpl(process.execPath, args, {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: {
        ...process.env,
        ...(options.authToken ? { OPENCHROME_AUTH_TOKEN: options.authToken } : {}),
        OPENCHROME_BROWSER_HOST_STARTED_BY: String(process.pid),
      },
    });
  } catch (err) {
    fs.closeSync(logFd);
    throw new BrowserTargetError(
      `Could not start the OpenChrome browser host: ${err instanceof Error ? err.message : String(err)}`,
      'host_start_failed',
      [`See ${logPath}`],
    );
  }
  fs.closeSync(logFd);
  child.unref();
  log(`[openchrome] browser host starting (pid ${child.pid ?? '?'}, log ${logPath})`);

  let exited: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  child.once('exit', (code, signal) => { exited = { code, signal }; });
  child.once('error', () => { exited = exited ?? { code: null, signal: null }; });

  const deadline = now() + waitMs;
  for (;;) {
    const live = await findLiveBrowserHost(userDataDir, resolveLive);
    if (live) return live;
    if (exited) {
      // Exit code 0 means another host already owns this browser; its
      // metadata should be visible on the next poll, so keep waiting briefly.
      const { code } = exited as { code: number | null };
      if (code !== 0) {
        const detail = tailOf(logPath);
        throw new BrowserTargetError(
          `The OpenChrome browser host exited with code ${code ?? 'null'} before it was ready.`,
          'host_start_failed',
          [detail ? `Last log lines (${logPath}):\n${detail}` : `See ${logPath}`],
        );
      }
    }
    if (now() >= deadline) {
      const detail = tailOf(logPath);
      throw new BrowserTargetError(
        `The OpenChrome browser host did not become reachable within ${Math.round(waitMs / 1000)}s.`,
        'host_unreachable',
        [detail ? `Last log lines (${logPath}):\n${detail}` : `See ${logPath}`],
      );
    }
    await sleep(POLL_MS);
  }
}

/** Find the live host for a browser, or start one. */
export async function ensureBrowserHost(userDataDir: string, options: BrowserHostStartOptions): Promise<BrokerMetadata> {
  const live = await findLiveBrowserHost(userDataDir, options.resolveLive);
  if (live) return live;
  return startBrowserHost(userDataDir, options);
}
