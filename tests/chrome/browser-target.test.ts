/**
 * Unit tests for src/chrome/browser-target.ts (`serve --browser <spec>`).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  BrowserTargetError,
  REMOTE_DEBUGGING_SETTINGS_URL,
  ensureUserBrowserEndpoint,
  formatBrowserTargetError,
  parseBrowserTargetSpec,
  readLocalStateFacts,
  resolveUserBrowserLocation,
  type UserBrowserDeps,
  type UserBrowserLocation,
} from '../../src/chrome/browser-target';
import { AutoConnectError, defaultUserDataDir, type AutoConnectResult } from '../../src/chrome/auto-connect';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'oc-browser-target-'));
}

describe('parseBrowserTargetSpec', () => {
  it('parses user targets with and without a channel', () => {
    expect(parseBrowserTargetSpec('user')).toEqual({ kind: 'user', channel: 'stable' });
    expect(parseBrowserTargetSpec('user:canary')).toEqual({ kind: 'user', channel: 'canary' });
    expect(parseBrowserTargetSpec(' USER:Beta ')).toEqual({ kind: 'user', channel: 'beta' });
  });

  it('parses port targets', () => {
    expect(parseBrowserTargetSpec('port:9222')).toEqual({ kind: 'port', port: 9222 });
  });

  it('parses user-data dirs, expanding ~', () => {
    expect(parseBrowserTargetSpec('/tmp/chrome-profile')).toEqual({ kind: 'user-data-dir', userDataDir: path.resolve('/tmp/chrome-profile') });
    expect(parseBrowserTargetSpec('~/chrome-x')).toEqual({ kind: 'user-data-dir', userDataDir: path.join(os.homedir(), 'chrome-x') });
  });

  it.each(['', 'user:firefox', 'port:0', 'port:70000', 'whatever'])('rejects %j', (raw) => {
    expect(() => parseBrowserTargetSpec(raw)).toThrow(BrowserTargetError);
    try {
      parseBrowserTargetSpec(raw);
    } catch (err) {
      expect((err as BrowserTargetError).errorCode).toBe('invalid_spec');
    }
  });
});

describe('resolveUserBrowserLocation', () => {
  it('maps user to the platform default dir', () => {
    const location = resolveUserBrowserLocation({ kind: 'user', channel: 'stable' });
    expect(location).toEqual({ userDataDir: defaultUserDataDir('stable'), channel: 'stable', isDefaultDir: true });
  });

  it('recognises the default dir given explicitly and keeps custom dirs non-default', () => {
    const asDir = resolveUserBrowserLocation({ kind: 'user-data-dir', userDataDir: defaultUserDataDir('beta')! });
    expect(asDir).toEqual({ userDataDir: defaultUserDataDir('beta'), channel: 'beta', isDefaultDir: true });
    const custom = resolveUserBrowserLocation({ kind: 'user-data-dir', userDataDir: '/tmp/custom-chrome' });
    expect(custom).toEqual({ userDataDir: '/tmp/custom-chrome', channel: 'stable', isDefaultDir: false });
  });

  it('returns null for port targets', () => {
    expect(resolveUserBrowserLocation({ kind: 'port', port: 9222 })).toBeNull();
  });
});

describe('readLocalStateFacts', () => {
  const dir = makeTempDir();
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('reports a missing file', () => {
    expect(readLocalStateFacts(dir)).toEqual({ exists: false, remoteDebuggingAllowed: undefined, lastActiveProfiles: [], profiles: [] });
  });

  it('reads the remote-debugging toggle and profile facts', () => {
    fs.writeFileSync(path.join(dir, 'Local State'), JSON.stringify({
      devtools: { remote_debugging: { 'user-enabled': true } },
      profile: { last_used: 'Profile 3', last_active_profiles: ['Default', 'Profile 3'], info_cache: { Default: {}, 'Profile 3': {} } },
    }));
    expect(readLocalStateFacts(dir)).toEqual({
      exists: true,
      remoteDebuggingAllowed: true,
      lastUsedProfile: 'Profile 3',
      lastActiveProfiles: ['Default', 'Profile 3'],
      profiles: ['Default', 'Profile 3'],
    });
  });

  it('treats an absent toggle as undefined (older Chrome)', () => {
    fs.writeFileSync(path.join(dir, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: {} } } }));
    expect(readLocalStateFacts(dir).remoteDebuggingAllowed).toBeUndefined();
  });
});

describe('ensureUserBrowserEndpoint', () => {
  const location: UserBrowserLocation = { userDataDir: '/tmp/oc-test-user-data', channel: 'stable', isDefaultDir: true };
  const endpoint: AutoConnectResult = { wsEndpoint: 'ws://127.0.0.1:50000/devtools/browser/x', port: 50000, browserTargetPath: '/devtools/browser/x', userDataDir: location.userDataDir };

  function deps(overrides: Partial<UserBrowserDeps>): { deps: UserBrowserDeps; open: jest.Mock } {
    let clock = 0;
    const open = jest.fn(async () => undefined);
    return {
      open,
      deps: {
        discover: jest.fn(async () => { throw new AutoConnectError('missing', 'devtools_active_port_missing'); }),
        readLocalState: () => ({ exists: true, remoteDebuggingAllowed: true, lastActiveProfiles: [], profiles: ['Default'] }),
        isRunning: () => false,
        open,
        sleep: async (ms: number) => { clock += ms; },
        now: () => clock,
        ...overrides,
      },
    };
  }

  it('returns a live endpoint without touching Chrome', async () => {
    const { deps: d, open } = deps({ discover: async () => endpoint });
    await expect(ensureUserBrowserEndpoint(location, { deps: d })).resolves.toEqual({ ...endpoint, launched: false });
    expect(open).not.toHaveBeenCalled();
  });

  it('starts Chrome when it is not running and waits for the endpoint', async () => {
    let calls = 0;
    const { deps: d, open } = deps({
      discover: async () => {
        calls++;
        if (calls < 4) throw new AutoConnectError('stale', calls === 2 ? 'stale_active_port_file' : 'port_not_bound');
        return endpoint;
      },
    });
    await expect(ensureUserBrowserEndpoint(location, { deps: d })).resolves.toEqual({ ...endpoint, launched: true });
    expect(open).toHaveBeenCalledWith(location);
  });

  it('ignores a DevToolsActivePort left behind by the previous Chrome after launching a new one', async () => {
    // Chrome keeps the file on exit; the new Chrome rewrites it shortly after
    // binding the port. Until then the file names a dead browser id.
    let mtime = -5_000;
    let discovers = 0;
    const { deps: d } = deps({
      discover: async () => {
        discovers++;
        if (discovers === 1) throw new AutoConnectError('missing', 'devtools_active_port_missing'); // pre-launch probe
        if (discovers >= 4) mtime = 10_000; // the new Chrome finally rewrites the file
        return endpoint; // port already bound, file still stale
      },
      activePortMtime: () => mtime,
    });
    await expect(ensureUserBrowserEndpoint(location, { deps: d })).resolves.toEqual({ ...endpoint, launched: true });
    expect(discovers).toBe(4);
  });

  it('explains the chrome://inspect toggle when Chrome runs without remote debugging', async () => {
    const { deps: d, open } = deps({
      isRunning: () => true,
      readLocalState: () => ({ exists: true, remoteDebuggingAllowed: false, lastActiveProfiles: [], profiles: [] }),
    });
    const err = await ensureUserBrowserEndpoint(location, { deps: d }).catch((e) => e);
    expect(err).toBeInstanceOf(BrowserTargetError);
    expect(err.errorCode).toBe('remote_debugging_disabled');
    expect(err.remediation.join(' ')).toContain(REMOTE_DEBUGGING_SETTINGS_URL);
    expect(open).not.toHaveBeenCalled();
  });

  it('opens Chrome on the settings page when the toggle is off and Chrome is closed', async () => {
    const { deps: d, open } = deps({
      readLocalState: () => ({ exists: true, remoteDebuggingAllowed: undefined, lastActiveProfiles: [], profiles: [] }),
    });
    const err = await ensureUserBrowserEndpoint(location, { deps: d }).catch((e) => e);
    expect(err.errorCode).toBe('remote_debugging_disabled');
    expect(open).toHaveBeenCalledWith(location, [REMOTE_DEBUGGING_SETTINGS_URL]);
    expect(formatBrowserTargetError(err)).toMatch(/1\. Chrome was opened at chrome:\/\/inspect/);
  });

  it('waits briefly for a running Chrome that has the toggle on', async () => {
    let calls = 0;
    const { deps: d } = deps({
      isRunning: () => true,
      discover: async () => {
        calls++;
        if (calls < 3) throw new AutoConnectError('missing', 'devtools_active_port_missing');
        return endpoint;
      },
    });
    await expect(ensureUserBrowserEndpoint(location, { deps: d })).resolves.toEqual({ ...endpoint, launched: false });
  });

  it('gives up on a running Chrome that never serves the endpoint', async () => {
    const { deps: d } = deps({ isRunning: () => true });
    const err = await ensureUserBrowserEndpoint(location, { deps: d, runningTimeoutMs: 1000 }).catch((e) => e);
    expect(err.errorCode).toBe('devtools_endpoint_unavailable');
    expect(err.remediation[0]).toMatch(/Quit and reopen Chrome/);
  });

  it('does not start Chrome when launch is disabled', async () => {
    const { deps: d, open } = deps({});
    const err = await ensureUserBrowserEndpoint(location, { deps: d, launch: false }).catch((e) => e);
    expect(err.errorCode).toBe('devtools_endpoint_unavailable');
    expect(open).not.toHaveBeenCalled();
  });

  it('propagates discovery errors that are not "not yet" conditions', async () => {
    const { deps: d } = deps({
      discover: async () => { throw new AutoConnectError('managed', 'managed_profile_refused'); },
    });
    await expect(ensureUserBrowserEndpoint(location, { deps: d })).rejects.toMatchObject({ errorCode: 'managed_profile_refused' });
  });
});
