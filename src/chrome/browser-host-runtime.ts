/**
 * Runtime glue for `serve --browser <user|dir>`: the stdio client side and the
 * host side. Kept out of `src/index.ts` so both halves are unit-testable.
 */

import { installParentWatcher } from '../core/process/parent-watcher';
import type { BrokerMetadata } from '../broker/discovery';
import { BrokerProxyStdioBridge } from '../transports/broker-proxy';
import { AutoConnectError, discoverActiveDevToolsPort } from './auto-connect';
import { pinAttachUserDataDir, setAutoConnectState } from './auto-connect-state';
import { ensureBrowserHost, readBrowserHostToken, BROWSER_HOST_LOCK_PORT } from './browser-host';
import {
  ensureUserBrowserEndpoint,
  formatBrowserTargetError,
  isUserChromeRunning,
  type BrowserTargetSpec,
  type UserBrowserEndpoint,
  type UserBrowserLocation,
} from './browser-target';
import { probeDebugPort } from './launcher-debug-port';

/** How long a host with no sessions stays up before exiting (15 min). */
export const BROWSER_HOST_DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000;
/** After a CDP disconnect, how long the host waits for the same endpoint to return. */
const BROWSER_GONE_GRACE_MS = 30_000;
const BROWSER_GONE_POLL_MS = 2_000;
/** Idle liveness check for a host that never connected (Chrome quit before first use). */
const BROWSER_LIVENESS_INTERVAL_MS = 15_000;

export interface BrowserHostClientOptions {
  spec: BrowserTargetSpec;
  location: UserBrowserLocation;
  serveArgs: string[];
  authToken?: string;
  /** Test seams. */
  ensureEndpoint?: (location: UserBrowserLocation) => Promise<UserBrowserEndpoint>;
  ensureHost?: (userDataDir: string, serveArgs: string[], authToken?: string) => Promise<BrokerMetadata>;
  readHostToken?: (userDataDir: string) => string | null;
  bridgeFactory?: (resolver: () => Promise<BrowserHostBroker>, authToken?: string) => Pick<BrokerProxyStdioBridge, 'start' | 'warmUp'>;
  installParentWatcherImpl?: typeof installParentWatcher;
  log?: (message: string) => void;
}

/** A browser host plus the bearer token its sessions must present. */
export type BrowserHostBroker = BrokerMetadata & { authToken?: string };

/**
 * Build the broker resolver a `--browser` stdio session uses: make the browser
 * reachable (starting Chrome if needed), find or start its shared host, and
 * pick up the host's token from its owner-only token file.
 */
export function createBrowserHostResolver(options: BrowserHostClientOptions): () => Promise<BrowserHostBroker> {
  const ensureEndpoint = options.ensureEndpoint ?? ((location: UserBrowserLocation) => ensureUserBrowserEndpoint(location));
  const ensureHost = options.ensureHost
    ?? ((userDataDir: string, serveArgs: string[], authToken?: string) => ensureBrowserHost(userDataDir, { serveArgs, authToken }));
  const readHostToken = options.readHostToken ?? ((userDataDir: string) => readBrowserHostToken(userDataDir));
  const log = options.log ?? ((message: string) => console.error(message));
  return async () => {
    const endpoint = await ensureEndpoint(options.location);
    if (endpoint.launched) log(`[openchrome] Started Chrome for ${options.location.userDataDir}`);
    const host = await ensureHost(options.location.userDataDir, options.serveArgs, options.authToken);
    const authToken = readHostToken(options.location.userDataDir) ?? options.authToken;
    if (!authToken) log('[openchrome] --browser: no token file for the browser host; requests will be sent unauthenticated.');
    log(`[openchrome] --browser: forwarding to browser host ${host.endpoint} (pid ${host.pid})`);
    return { ...host, authToken };
  };
}

/**
 * Run this process as a `--browser` stdio session: a bridge that forwards the
 * host's MCP traffic to the browser host and re-binds when the host changes.
 */
export async function runBrowserHostClient(options: BrowserHostClientOptions): Promise<void> {
  const resolver = createBrowserHostResolver(options);
  const log = options.log ?? ((message: string) => console.error(message));
  const bridge = options.bridgeFactory
    ? options.bridgeFactory(resolver, options.authToken)
    : new BrokerProxyStdioBridge(null, {
        authToken: options.authToken,
        brokerResolver: resolver,
        onBrokerBound: (broker, previous) => {
          if (previous) log(`[openchrome] --browser: browser host changed ${previous.endpoint} -> ${broker.endpoint}`);
        },
      });

  // Same orphan protection as a direct stdio server: when the launching host
  // dies without closing stdin, exit instead of lingering.
  if (process.env.OPENCHROME_PPID_WATCH !== '0' && process.ppid > 1) {
    (options.installParentWatcherImpl ?? installParentWatcher)({ parentPid: process.ppid });
  }

  log(`[openchrome] --browser ${describeSpec(options.spec)}: sessions share one browser host for ${options.location.userDataDir}`);
  bridge.start();

  // Connect eagerly so the user sees Chrome start without waiting for the
  // host's first request. Shares the bridge's in-flight resolution, so a
  // request arriving meanwhile cannot start a second host. A failure here is
  // not fatal: the first request reports it with remediation.
  void bridge.warmUp((err) => {
    log(`[openchrome] --browser: browser not ready yet: ${formatBrowserTargetError(err)}`);
  });
}

function describeSpec(spec: BrowserTargetSpec): string {
  if (spec.kind === 'user') return spec.channel === 'stable' ? 'user' : `user:${spec.channel}`;
  if (spec.kind === 'user-data-dir') return spec.userDataDir;
  return `port:${spec.port}`;
}

export interface BrowserHostRuntime {
  spec: BrowserTargetSpec;
  location: UserBrowserLocation;
  endpoint: UserBrowserEndpoint;
  /** Lock/discovery port sentinel (hosts are keyed by user-data dir). */
  lockPort: number;
  defaultIdleTimeoutMs: number;
  /** Heartbeat probe: the browser answers on its DevTools port (404 counts). */
  isBrowserReachable(): Promise<boolean>;
  /**
   * Exit the host when its browser goes away or comes back on another port,
   * so sessions reconnect to a fresh host instead of a dead endpoint.
   */
  watchBrowser(
    cdpClient: { addConnectionListener(listener: (event: { type: string }) => void): void; isConnected(): boolean },
    onGone: (reason: string) => void,
  ): void;
}

/** What `oc_get_connection_info host=openchrome` reports for a browser host. */
export interface BrowserHostState {
  mode: 'browser-host';
  browser: string;
  userDataDir: string;
  port: number;
  wsEndpoint: string;
  startedAt: string;
  launchedChrome: boolean;
}

let browserHostState: BrowserHostState | null = null;

export function getBrowserHostState(): BrowserHostState | null {
  return browserHostState;
}

export interface PrepareBrowserHostOptions {
  spec: BrowserTargetSpec;
  location: UserBrowserLocation;
  ensureEndpoint?: (location: UserBrowserLocation) => Promise<UserBrowserEndpoint>;
}

/**
 * Host side: make the browser reachable and register its endpoint as this
 * process's attach target. The CDP connection itself is made lazily.
 */
export async function prepareBrowserHost(options: PrepareBrowserHostOptions): Promise<BrowserHostRuntime> {
  const ensureEndpoint = options.ensureEndpoint ?? ((location: UserBrowserLocation) => ensureUserBrowserEndpoint(location));
  const endpoint = await ensureEndpoint(options.location);
  setAutoConnectState(endpoint);
  pinAttachUserDataDir(endpoint.port, options.location.userDataDir);
  browserHostState = {
    mode: 'browser-host',
    browser: describeSpec(options.spec),
    userDataDir: options.location.userDataDir,
    port: endpoint.port,
    wsEndpoint: endpoint.wsEndpoint,
    startedAt: new Date().toISOString(),
    launchedChrome: endpoint.launched,
  };
  return createBrowserHostRuntime(options.spec, options.location, endpoint);
}

export function createBrowserHostRuntime(
  spec: BrowserTargetSpec,
  location: UserBrowserLocation,
  endpoint: UserBrowserEndpoint,
  deps: {
    discover?: (opts: { userDataDir: string; timeoutMs: number }) => Promise<{ port: number }>;
    isRunning?: (location: UserBrowserLocation) => boolean;
    probe?: (port: number) => Promise<{ kind: string }>;
    setIntervalImpl?: typeof setInterval;
    setTimeoutImpl?: typeof setTimeout;
  } = {},
): BrowserHostRuntime {
  const discover = deps.discover ?? ((opts) => discoverActiveDevToolsPort(opts));
  const isRunning = deps.isRunning ?? isUserChromeRunning;
  const probe = deps.probe ?? ((port: number) => probeDebugPort(port, 1500));
  const setIntervalImpl = deps.setIntervalImpl ?? setInterval;
  const setTimeoutImpl = deps.setTimeoutImpl ?? setTimeout;

  return {
    spec,
    location,
    endpoint,
    lockPort: BROWSER_HOST_LOCK_PORT,
    defaultIdleTimeoutMs: BROWSER_HOST_DEFAULT_IDLE_TIMEOUT_MS,
    async isBrowserReachable() {
      const result = await probe(endpoint.port);
      return result.kind !== 'network-error' && result.kind !== 'timeout';
    },
    watchBrowser(cdpClient, onGone) {
      let gone = false;
      let disconnectPoll: ReturnType<typeof setTimeout> | null = null;
      const fire = (reason: string) => {
        if (gone) return;
        gone = true;
        onGone(reason);
      };
      const stopDisconnectPoll = () => {
        if (disconnectPoll) { clearTimeout(disconnectPoll); disconnectPoll = null; }
      };

      // After a disconnect, the same endpoint may come back (Chrome hiccup);
      // a different port means Chrome restarted and this host is obsolete.
      const startDisconnectPoll = () => {
        if (disconnectPoll || gone) return;
        const deadline = Date.now() + BROWSER_GONE_GRACE_MS;
        const tick = async () => {
          disconnectPoll = null;
          if (gone) return;
          if (!isRunning(location)) {
            // No Chrome process holds the profile: nothing to wait for.
            fire('Chrome quit');
            return;
          }
          try {
            const current = await discover({ userDataDir: location.userDataDir, timeoutMs: 0 });
            if (current.port !== endpoint.port) {
              fire(`Chrome restarted on DevTools port ${current.port} (was ${endpoint.port})`);
              return;
            }
            // Same endpoint is back; the CDP client's own reconnect loop takes over.
            return;
          } catch (err) {
            if (!(err instanceof AutoConnectError) && !(err instanceof Error)) {
              fire('browser endpoint check failed');
              return;
            }
          }
          if (Date.now() >= deadline) {
            fire('Chrome is no longer serving its DevTools endpoint');
            return;
          }
          disconnectPoll = setTimeoutImpl(() => { void tick(); }, BROWSER_GONE_POLL_MS);
          (disconnectPoll as { unref?: () => void }).unref?.();
        };
        disconnectPoll = setTimeoutImpl(() => { void tick(); }, BROWSER_GONE_POLL_MS);
        (disconnectPoll as { unref?: () => void }).unref?.();
      };

      cdpClient.addConnectionListener((event) => {
        if (event.type === 'disconnected' || event.type === 'reconnect_failed') startDisconnectPoll();
        else if (event.type === 'connected' || event.type === 'reconnected') stopDisconnectPoll();
      });

      // A host that has not connected yet learns about a quit Chrome only by
      // looking: two consecutive misses (30 s) end it.
      let misses = 0;
      const liveness = setIntervalImpl(() => {
        if (gone || cdpClient.isConnected()) { misses = 0; return; }
        if (isRunning(location)) { misses = 0; return; }
        misses++;
        if (misses >= 2) fire('Chrome is not running');
      }, BROWSER_LIVENESS_INTERVAL_MS);
      (liveness as { unref?: () => void }).unref?.();
    },
  };
}
