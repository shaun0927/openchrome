/**
 * How much RAM the system can hand out right now.
 *
 * `os.freemem()` is the wrong number on macOS: it counts only completely free
 * pages, and macOS keeps nearly all spare RAM busy as file cache (inactive and
 * purgeable pages it reclaims instantly). A 24 GB Mac with no pressure at all
 * routinely reports under 100 MB "free", so a threshold on freemem fires all
 * the time and sheds sessions for nothing. macOS publishes the figure its own
 * memory-pressure logic uses as `kern.memorystatus_level` (percent of RAM
 * available); `memory_pressure` prints the same value as "System-wide memory
 * free percentage". Elsewhere libuv already reads the right source
 * (MemAvailable on Linux), so freemem stays.
 */
import { execFile } from 'child_process';
import * as os from 'os';

export interface AvailableMemoryDeps {
  platform: NodeJS.Platform;
  totalmem: () => number;
  freemem: () => number;
  /** Percent of RAM available per macOS, or null when it cannot be read. */
  readMemoryStatusLevel: () => Promise<number | null>;
}

const SYSCTL_TIMEOUT_MS = 2000;

function readMemoryStatusLevel(): Promise<number | null> {
  return new Promise((resolve) => {
    execFile('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_level'], { timeout: SYSCTL_TIMEOUT_MS }, (err, stdout) => {
      if (err) return resolve(null);
      const level = Number.parseInt(String(stdout).trim(), 10);
      resolve(Number.isFinite(level) ? level : null);
    });
  });
}

const defaultDeps: AvailableMemoryDeps = {
  platform: process.platform,
  totalmem: () => os.totalmem(),
  freemem: () => os.freemem(),
  readMemoryStatusLevel,
};

/** Bytes of RAM available to new work; falls back to `os.freemem()` when the platform figure is unreadable. */
export async function getAvailableMemoryBytes(deps: AvailableMemoryDeps = defaultDeps): Promise<number> {
  if (deps.platform === 'darwin') {
    const level = await deps.readMemoryStatusLevel();
    if (level !== null && level >= 0 && level <= 100) {
      return Math.round((deps.totalmem() * level) / 100);
    }
  }
  return deps.freemem();
}
