import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { allocateHostStartupFixture, HostStartupExit } from '../research/coding-audit-20261007/web-startup-fixture.mjs';

// Only the initial, disposable doctor check can choose a fresh data directory.
// Never retry a partially completed check, change a live lease, or reuse its data.
export function runPortableDoctor(launcher, cwd, env, cleanroom) {
  return allocateHostStartupFixture(dataDir => {
    const result = spawnSync(process.execPath, [launcher, 'doctor'], {
      cwd, env: { ...env, HARNESS_DATA_DIR: dataDir }, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024, windowsHide: true,
    });
    if (result.error) throw result.error;
    if (result.status === 0) return result.stdout;
    if (result.stdout) throw new Error(`Portable doctor failed (${result.status ?? result.signal}):\n${result.stdout}\n${result.stderr}`);
    throw new HostStartupExit('Portable doctor', {
      code: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr,
    });
  }, join(cleanroom, 'doctor-data'), attempt => join(cleanroom, 'doctor-data-' + attempt), true);
}
