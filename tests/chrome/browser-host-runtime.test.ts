/**
 * Unit tests for src/chrome/browser-host-runtime.ts: the client resolver and
 * the host's browser-gone watcher.
 */

import type { BrokerMetadata } from '../../src/broker/discovery';
import { AutoConnectError } from '../../src/chrome/auto-connect';
import {
  BROWSER_HOST_DEFAULT_IDLE_TIMEOUT_MS,
  createBrowserHostResolver,
  createBrowserHostRuntime,
  runBrowserHostClient,
} from '../../src/chrome/browser-host-runtime';
import type { UserBrowserEndpoint, UserBrowserLocation } from '../../src/chrome/browser-target';

const location: UserBrowserLocation = { userDataDir: '/tmp/oc-runtime/user-data', channel: 'stable', isDefaultDir: true };
const endpoint: UserBrowserEndpoint = {
  wsEndpoint: 'ws://127.0.0.1:61000/devtools/browser/a',
  port: 61000,
  browserTargetPath: '/devtools/browser/a',
  userDataDir: location.userDataDir,
  launched: false,
};
const host: BrokerMetadata = {
  schemaVersion: 1, pid: 1, version: 't', startedAt: 'now', port: 0, userDataDir: location.userDataDir, endpoint: 'http://127.0.0.1:5/mcp',
};

describe('createBrowserHostResolver', () => {
  it('makes the browser reachable, then finds or starts the host, then reads its token', async () => {
    const order: string[] = [];
    const resolver = createBrowserHostResolver({
      spec: { kind: 'user', channel: 'stable' },
      location,
      serveArgs: ['--browser', 'user'],
      authToken: 'own-token',
      ensureEndpoint: async () => { order.push('endpoint'); return { ...endpoint, launched: true }; },
      ensureHost: async (dir, args, token) => { order.push(`host:${dir}:${args.join(' ')}:${token}`); return host; },
      readHostToken: () => { order.push('token'); return 'host-token'; },
      log: (m) => order.push(`log:${m}`),
    });
    await expect(resolver()).resolves.toEqual({ ...host, authToken: 'host-token' });
    expect(order[0]).toBe('endpoint');
    expect(order).toContain(`host:${location.userDataDir}:--browser user:own-token`);
    expect(order.indexOf('token')).toBeGreaterThan(order.findIndex((l) => l.startsWith('host:')));
    expect(order.some((l) => l.includes('Started Chrome'))).toBe(true);
  });

  it('falls back to the session token when the host has no token file', async () => {
    const resolver = createBrowserHostResolver({
      spec: { kind: 'user', channel: 'stable' },
      location,
      serveArgs: [],
      authToken: 'own-token',
      ensureEndpoint: async () => endpoint,
      ensureHost: async () => host,
      readHostToken: () => null,
      log: () => undefined,
    });
    await expect(resolver()).resolves.toMatchObject({ authToken: 'own-token' });
  });

  it('propagates endpoint failures without starting a host', async () => {
    const ensureHost = jest.fn();
    const resolver = createBrowserHostResolver({
      spec: { kind: 'user', channel: 'stable' },
      location,
      serveArgs: [],
      ensureEndpoint: async () => { throw new Error('toggle off'); },
      ensureHost,
      log: () => undefined,
    });
    await expect(resolver()).rejects.toThrow('toggle off');
    expect(ensureHost).not.toHaveBeenCalled();
  });
});

describe('runBrowserHostClient', () => {
  it('starts the bridge with the resolver and warms the browser up in the background', async () => {
    const start = jest.fn();
    let captured: (() => Promise<BrokerMetadata>) | null = null;
    const ensureEndpoint = jest.fn(async () => endpoint);
    await runBrowserHostClient({
      spec: { kind: 'user', channel: 'stable' },
      location,
      serveArgs: [],
      ensureEndpoint,
      ensureHost: async () => host,
      bridgeFactory: (resolver) => {
        captured = resolver;
        return { start, warmUp: async () => { await resolver().catch(() => undefined); } };
      },
      installParentWatcherImpl: jest.fn() as never,
      log: () => undefined,
    });
    expect(start).toHaveBeenCalledTimes(1);
    expect(captured).not.toBeNull();
    await new Promise((r) => setImmediate(r));
    expect(ensureEndpoint).toHaveBeenCalled();
  });
});

describe('createBrowserHostRuntime', () => {
  function makeClient() {
    const listeners: Array<(event: { type: string }) => void> = [];
    let connected = true;
    return {
      client: {
        addConnectionListener: (l: (event: { type: string }) => void) => { listeners.push(l); },
        isConnected: () => connected,
      },
      emit: (type: string) => listeners.forEach((l) => l({ type })),
      setConnected: (v: boolean) => { connected = v; },
    };
  }

  function makeTimers() {
    const timeouts: Array<() => void> = [];
    const intervals: Array<() => void> = [];
    return {
      setTimeoutImpl: ((fn: () => void) => { timeouts.push(fn); return { unref: () => undefined } as unknown as NodeJS.Timeout; }) as unknown as typeof setTimeout,
      setIntervalImpl: ((fn: () => void) => { intervals.push(fn); return { unref: () => undefined } as unknown as NodeJS.Timeout; }) as unknown as typeof setInterval,
      runTimeout: async () => { const fn = timeouts.shift(); fn?.(); await new Promise((r) => setImmediate(r)); },
      tickInterval: () => intervals.forEach((fn) => fn()),
    };
  }

  it('exposes the lock sentinel and default idle timeout', () => {
    const runtime = createBrowserHostRuntime({ kind: 'user', channel: 'stable' }, location, endpoint);
    expect(runtime.lockPort).toBe(0);
    expect(runtime.defaultIdleTimeoutMs).toBe(BROWSER_HOST_DEFAULT_IDLE_TIMEOUT_MS);
  });

  it('treats a 404 from the DevTools port as reachable', async () => {
    const runtime = createBrowserHostRuntime({ kind: 'user', channel: 'stable' }, location, endpoint, {
      probe: async () => ({ kind: 'http-error' }),
    });
    await expect(runtime.isBrowserReachable()).resolves.toBe(true);
    const down = createBrowserHostRuntime({ kind: 'user', channel: 'stable' }, location, endpoint, {
      probe: async () => ({ kind: 'network-error' }),
    });
    await expect(down.isBrowserReachable()).resolves.toBe(false);
  });

  it('ends the host when Chrome comes back on a different port', async () => {
    const timers = makeTimers();
    const { client, emit } = makeClient();
    const onGone = jest.fn();
    const runtime = createBrowserHostRuntime({ kind: 'user', channel: 'stable' }, location, endpoint, {
      discover: async () => ({ port: 61999 }),
      isRunning: () => true,
      ...timers,
    });
    runtime.watchBrowser(client, onGone);
    emit('disconnected');
    await timers.runTimeout();
    expect(onGone).toHaveBeenCalledWith(expect.stringContaining('61999'));
  });

  it('lets the CDP reconnect loop handle a same-port return', async () => {
    const timers = makeTimers();
    const { client, emit } = makeClient();
    const onGone = jest.fn();
    const runtime = createBrowserHostRuntime({ kind: 'user', channel: 'stable' }, location, endpoint, {
      discover: async () => ({ port: endpoint.port }),
      isRunning: () => true,
      ...timers,
    });
    runtime.watchBrowser(client, onGone);
    emit('disconnected');
    await timers.runTimeout();
    expect(onGone).not.toHaveBeenCalled();
  });

  it('ends the host when the endpoint stays down past the grace period', async () => {
    const timers = makeTimers();
    const { client, emit } = makeClient();
    const onGone = jest.fn();
    const realNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    try {
      const runtime = createBrowserHostRuntime({ kind: 'user', channel: 'stable' }, location, endpoint, {
        discover: async () => { throw new AutoConnectError('gone', 'devtools_active_port_missing'); },
      isRunning: () => true,
        ...timers,
      });
      runtime.watchBrowser(client, onGone);
      emit('disconnected');
      await timers.runTimeout();
      expect(onGone).not.toHaveBeenCalled();
      now += 31_000;
      await timers.runTimeout();
      expect(onGone).toHaveBeenCalledWith(expect.stringContaining('no longer serving'));
    } finally {
      Date.now = realNow;
    }
  });

  it('ends the host right away when no Chrome process holds the profile any more', async () => {
    const timers = makeTimers();
    const { client, emit } = makeClient();
    const onGone = jest.fn();
    const discover = jest.fn(async () => ({ port: endpoint.port }));
    const runtime = createBrowserHostRuntime({ kind: 'user', channel: 'stable' }, location, endpoint, {
      discover,
      isRunning: () => false,
      ...timers,
    });
    runtime.watchBrowser(client, onGone);
    emit('disconnected');
    await timers.runTimeout();
    expect(onGone).toHaveBeenCalledWith('Chrome quit');
    expect(discover).not.toHaveBeenCalled();
  });

  it('ends an idle, never-connected host after two liveness misses', () => {
    const timers = makeTimers();
    const { client, setConnected } = makeClient();
    setConnected(false);
    const onGone = jest.fn();
    const runtime = createBrowserHostRuntime({ kind: 'user', channel: 'stable' }, location, endpoint, {
      isRunning: () => false,
      ...timers,
    });
    runtime.watchBrowser(client, onGone);
    timers.tickInterval();
    expect(onGone).not.toHaveBeenCalled();
    timers.tickInterval();
    expect(onGone).toHaveBeenCalledWith('Chrome is not running');
  });
});
