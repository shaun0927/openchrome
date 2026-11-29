/// <reference types="jest" />
import { AvailableMemoryDeps, getAvailableMemoryBytes } from '../../src/utils/available-memory';

const GB = 1024 ** 3;

function deps(overrides: Partial<AvailableMemoryDeps>): AvailableMemoryDeps {
  return {
    platform: 'darwin',
    totalmem: () => 24 * GB,
    freemem: () => 89 * 1024 * 1024,
    readMemoryStatusLevel: async () => 25,
    ...overrides,
  };
}

describe('getAvailableMemoryBytes', () => {
  it('uses the macOS memory-status level instead of the cache-starved freemem figure', async () => {
    // Field values from a 24 GB Mac: freemem 89 MB, memorystatus_level 25 %.
    await expect(getAvailableMemoryBytes(deps({}))).resolves.toBe(6 * GB);
  });

  it('falls back to freemem when the macOS level cannot be read or is out of range', async () => {
    await expect(getAvailableMemoryBytes(deps({ readMemoryStatusLevel: async () => null }))).resolves.toBe(89 * 1024 * 1024);
    await expect(getAvailableMemoryBytes(deps({ readMemoryStatusLevel: async () => 140 }))).resolves.toBe(89 * 1024 * 1024);
  });

  it('keeps freemem on other platforms without touching sysctl', async () => {
    const readMemoryStatusLevel = jest.fn(async () => 25);
    await expect(getAvailableMemoryBytes(deps({ platform: 'linux', freemem: () => 3 * GB, readMemoryStatusLevel }))).resolves.toBe(3 * GB);
    expect(readMemoryStatusLevel).not.toHaveBeenCalled();
  });

  it('reads a real value on this machine', async () => {
    const bytes = await getAvailableMemoryBytes();
    expect(bytes).toBeGreaterThan(0);
  });
});
