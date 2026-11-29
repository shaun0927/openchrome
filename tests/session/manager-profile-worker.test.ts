/**
 * Profile workers in an attached browser (`serve --browser user`): when the
 * profile's host Chrome is the one the primary CDP client is attached to, the
 * worker must reuse that client instead of opening a second CDP connection
 * (each connection re-prompts Chrome's "Allow remote debugging?" dialog).
 */

const primaryClient = {
  connect: jest.fn().mockResolvedValue(undefined),
  isConnected: jest.fn().mockReturnValue(true),
  addConnectionListener: jest.fn(),
  addTargetDestroyedListener: jest.fn(),
  createBrowserContext: jest.fn(),
  closeBrowserContext: jest.fn().mockResolvedValue(undefined),
  getBrowser: jest.fn().mockReturnValue({ targets: jest.fn().mockReturnValue([]) }),
  getPageByTargetId: jest.fn().mockResolvedValue(null),
  closePage: jest.fn().mockResolvedValue(undefined),
  send: jest.fn(),
  createPage: jest.fn(),
  getPort: jest.fn().mockReturnValue(9333),
  getChromeLifecycleMode: jest.fn().mockReturnValue('attach'),
};
const secondaryClient = { ...primaryClient, getPort: jest.fn().mockReturnValue(9400), connect: jest.fn().mockResolvedValue(undefined), isConnected: jest.fn().mockReturnValue(true) };
const factory = {
  get: jest.fn().mockReturnValue(undefined),
  getOrCreate: jest.fn().mockReturnValue(secondaryClient),
  getAll: jest.fn().mockReturnValue([primaryClient]),
  disconnectAll: jest.fn().mockResolvedValue(undefined),
};

jest.mock('../../src/cdp/client', () => ({
  CDPClient: jest.fn().mockImplementation(() => primaryClient),
  getCDPClient: jest.fn().mockReturnValue(primaryClient),
  getCDPClientFactory: jest.fn().mockReturnValue(factory),
}));
jest.mock('../../src/cdp/connection-pool', () => ({
  CDPConnectionPool: jest.fn(),
  getCDPConnectionPool: jest.fn().mockReturnValue({}),
}));
jest.mock('../../src/session/request-queue', () => ({
  RequestQueueManager: jest.fn().mockImplementation(() => ({
    enqueue: jest.fn((_: string, fn: () => Promise<unknown>) => fn()),
    deleteQueue: jest.fn(),
  })),
}));
jest.mock('../../src/core/perception/ref-id-manager', () => ({
  getRefIdManager: jest.fn(() => ({ clearSessionRefs: jest.fn(), clearTargetRefs: jest.fn() })),
}));

const acquireInstanceForProfile = jest.fn();
jest.mock('../../src/chrome/pool', () => ({
  getChromePool: jest.fn(() => ({ acquireInstanceForProfile, releaseProfileInstance: jest.fn(), getInstances: () => new Map() })),
}));

import { SessionManager } from '../../src/session-manager';

function createManager(): SessionManager {
  return new SessionManager(undefined, { autoCleanup: false, useConnectionPool: false, useDefaultContext: true });
}

describe('profile workers in the attached browser', () => {
  beforeEach(() => {
    factory.getOrCreate.mockClear();
    primaryClient.connect.mockClear();
    acquireInstanceForProfile.mockReset();
  });

  test('reuses the primary CDP client when the profile lives in the attached Chrome', async () => {
    acquireInstanceForProfile.mockResolvedValue({ port: 9333, hostUserDataDir: '/Users/me/Library/Application Support/Google/Chrome', tabCount: 1 });
    const manager = createManager();
    await manager.createSession({ id: 's1' });

    const worker = await manager.getOrCreateWorker('s1', 'profile:Profile 3', { profileDirectory: 'Profile 3' });

    expect(worker.port).toBe(9333);
    expect(worker.profileDirectory).toBe('Profile 3');
    expect(worker.profileHostUserDataDir).toContain('Google/Chrome');
    expect(factory.getOrCreate).not.toHaveBeenCalled();
  });

  test('still opens its own connection for a profile hosted by another Chrome process', async () => {
    acquireInstanceForProfile.mockResolvedValue({ port: 9400, hostUserDataDir: undefined, tabCount: 1 });
    const manager = createManager();
    await manager.createSession({ id: 's2' });

    const worker = await manager.getOrCreateWorker('s2', 'profile:Profile 1', { profileDirectory: 'Profile 1' });

    expect(worker.port).toBe(9400);
    expect(factory.getOrCreate).toHaveBeenCalledWith(9400, expect.anything());
  });
});
