/**
 * Unit tests for src/chrome/browser-host.ts: finding and starting the shared
 * per-browser host.
 */

import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ChildProcess } from 'child_process';
import type { BrokerMetadata } from '../../src/broker/discovery';
import {
  BROWSER_HOST_FLAG,
  BROWSER_HOST_LOCK_PORT,
  browserHostLogPath,
  browserHostTokenPath,
  ensureBrowserHost,
  generateBrowserHostToken,
  hostServeArgs,
  readBrowserHostToken,
  removeBrowserHostToken,
  startBrowserHost,
  writeBrowserHostToken,
} from '../../src/chrome/browser-host';
import { BrowserTargetError } from '../../src/chrome/browser-target';
import { controllerLockKey } from '../../src/chrome/controller-lock';

const userDataDir = '/tmp/oc-host-test/user-data';
const live: BrokerMetadata = {
  schemaVersion: 1,
  pid: 4242,
  version: 'test',
  startedAt: 'now',
  port: BROWSER_HOST_LOCK_PORT,
  userDataDir,
  endpoint: 'http://127.0.0.1:50123/mcp',
};

class FakeChild extends EventEmitter {
  pid = 777;
  unref = jest.fn();
}

function tempLog(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-host-log-'));
  return path.join(dir, 'host.log');
}

describe('hostServeArgs', () => {
  it('forwards the session flags and appends the host flag once', () => {
    expect(hostServeArgs(['--browser', 'user', '--all-tools'])).toEqual(['--browser', 'user', '--all-tools', BROWSER_HOST_FLAG]);
    expect(hostServeArgs(['--browser', 'user', BROWSER_HOST_FLAG])).toEqual(['--browser', 'user', BROWSER_HOST_FLAG]);
  });

  it('keeps the bearer token off the host command line', () => {
    expect(hostServeArgs(['--browser', 'user', '--auth-token', 's3cret', '--minimal'])).toEqual(['--browser', 'user', '--minimal', BROWSER_HOST_FLAG]);
    expect(hostServeArgs(['--auth-token=s3cret', '--browser', 'user'])).toEqual(['--browser', 'user', BROWSER_HOST_FLAG]);
  });
});

describe('browser host token file', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-host-token-'));
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it('is stored owner-only next to the discovery metadata and round-trips', () => {
    const token = generateBrowserHostToken();
    expect(token.length).toBeGreaterThanOrEqual(40);
    const file = writeBrowserHostToken(userDataDir, token, root);
    expect(file).toBe(browserHostTokenPath(userDataDir, root));
    expect(path.dirname(file)).toBe(root);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(readBrowserHostToken(userDataDir, root)).toBe(token);
    removeBrowserHostToken(userDataDir, root);
    expect(readBrowserHostToken(userDataDir, root)).toBeNull();
  });
});

describe('browserHostLogPath', () => {
  it('is keyed like the controller lock, with the port-0 sentinel', () => {
    expect(browserHostLogPath(userDataDir)).toBe(
      path.join(os.homedir(), '.openchrome', 'logs', `browser-host-${controllerLockKey(0, userDataDir)}.log`),
    );
  });
});

describe('startBrowserHost', () => {
  it('spawns a detached host and resolves once discovery metadata is live', async () => {
    const child = new FakeChild();
    const spawnImpl = jest.fn(() => child as unknown as ChildProcess);
    let polls = 0;
    const resolveLive = jest.fn(async () => (++polls >= 3 ? live : null));
    const logPath = tempLog();

    const result = await startBrowserHost(userDataDir, {
      serveArgs: ['--browser', 'user', '--auth-token', 'from-cli'],
      authToken: 'from-cli',
      entry: '/opt/openchrome/dist/index.js',
      spawnImpl,
      resolveLive,
      logPath,
      sleep: async () => undefined,
      log: () => undefined,
    });

    expect(result).toBe(live);
    expect(spawnImpl).toHaveBeenCalledTimes(1);
    const [command, args, options] = spawnImpl.mock.calls[0] as unknown as [string, string[], { detached: boolean; stdio: unknown[]; env: Record<string, string> }];
    expect(command).toBe(process.execPath);
    expect(args).toEqual(['/opt/openchrome/dist/index.js', 'serve', '--browser', 'user', BROWSER_HOST_FLAG]);
    expect(options.env.OPENCHROME_AUTH_TOKEN).toBe('from-cli');
    expect(options.detached).toBe(true);
    expect(options.stdio[0]).toBe('ignore');
    expect(fs.statSync(logPath).mode & 0o777).toBe(0o600);
    expect(child.unref).toHaveBeenCalled();
    expect(resolveLive).toHaveBeenCalledWith(BROWSER_HOST_LOCK_PORT, userDataDir);
  });

  it('fails fast with the log tail when the host exits non-zero', async () => {
    const child = new FakeChild();
    const logPath = tempLog();
    fs.writeFileSync(logPath, '[openchrome] browser host: Chrome is running but remote debugging is not allowed\n');
    const spawnImpl = jest.fn(() => {
      setTimeout(() => child.emit('exit', 3, null), 0);
      return child as unknown as ChildProcess;
    });

    const err = await startBrowserHost(userDataDir, {
      serveArgs: [],
      entry: 'x.js',
      spawnImpl,
      resolveLive: async () => null,
      logPath,
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
      log: () => undefined,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(BrowserTargetError);
    expect(err.errorCode).toBe('host_start_failed');
    expect(err.remediation[0]).toContain('remote debugging is not allowed');
  });

  it('keeps waiting after a clean exit (another host already owns the browser)', async () => {
    const child = new FakeChild();
    const spawnImpl = jest.fn(() => {
      setTimeout(() => child.emit('exit', 0, null), 0);
      return child as unknown as ChildProcess;
    });
    let polls = 0;
    const result = await startBrowserHost(userDataDir, {
      serveArgs: [],
      entry: 'x.js',
      spawnImpl,
      resolveLive: async () => (++polls >= 4 ? live : null),
      logPath: tempLog(),
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
      log: () => undefined,
    });
    expect(result).toBe(live);
  });

  it('times out with host_unreachable when the host never publishes', async () => {
    let clock = 0;
    const err = await startBrowserHost(userDataDir, {
      serveArgs: [],
      entry: 'x.js',
      spawnImpl: () => new FakeChild() as unknown as ChildProcess,
      resolveLive: async () => null,
      logPath: tempLog(),
      waitMs: 2000,
      sleep: async (ms) => { clock += ms; },
      now: () => clock,
      log: () => undefined,
    }).catch((e) => e);
    expect(err.errorCode).toBe('host_unreachable');
  });
});

describe('ensureBrowserHost', () => {
  it('returns a live host without spawning', async () => {
    const spawnImpl = jest.fn();
    const result = await ensureBrowserHost(userDataDir, {
      serveArgs: [],
      spawnImpl: spawnImpl as never,
      resolveLive: async () => live,
      logPath: tempLog(),
    });
    expect(result).toBe(live);
    expect(spawnImpl).not.toHaveBeenCalled();
  });
});
