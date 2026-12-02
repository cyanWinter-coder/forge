import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { packager, Options as PackagerOptions } from '@electron/packager';
import { cancelActiveGeneration } from '@electron-forge/core-utils/cancellation';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import packageApp from '../../src/api/package';
import {
  registerForgeConfigForDirectory,
  unregisterForgeConfigForDirectory,
} from '../../src/util/forge-config';

vi.mock(import('@electron/packager'), async (importOriginal) => {
  const mod = await importOriginal();
  return {
    ...mod,
    packager: vi.fn(),
  };
});

vi.mock(import('@electron-forge/core-utils'), async (importOriginal) => {
  const mod = await importOriginal();
  return {
    ...mod,
    getElectronVersion: vi.fn().mockResolvedValue('1.0.0'),
    listrCompatibleRebuildHook: vi.fn(),
  };
});

describe('package', () => {
  const fixtureDir = path.resolve(import.meta.dirname, '../fixture');
  const appDir = path.join(fixtureDir, 'dummy_app');

  let packagerOptions: PackagerOptions | undefined;
  let buildPath: string;

  beforeEach(async () => {
    registerForgeConfigForDirectory(appDir, {});
    // A stand-in for the directory the packager builds the app in; the hooks
    // Forge registers read and rewrite its package.json.
    buildPath = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-package-spec-'));
    await fs.writeFile(
      path.join(buildPath, 'package.json'),
      JSON.stringify({ name: 'dummy', version: '1.0.0', main: 'src/index.js' }),
    );
  });

  afterEach(async () => {
    unregisterForgeConfigForDirectory(appDir);
    // The active-generation slot is process-wide, so every test has to give
    // it back.
    await cancelActiveGeneration();
    await fs.rm(buildPath, { recursive: true, force: true });
    if (packagerOptions?.tmpdir && typeof packagerOptions.tmpdir === 'string') {
      await fs.rm(packagerOptions.tmpdir, { recursive: true, force: true });
    }
    packagerOptions = undefined;
  });

  const ownedTempDir = () => {
    const { tmpdir } = packagerOptions!;
    expect(typeof tmpdir).toBe('string');
    return tmpdir as string;
  };

  it('builds in a Forge-owned temporary directory that is removed once packaging succeeds', async () => {
    vi.mocked(packager).mockImplementation(async (options) => {
      packagerOptions = options;
      const targets = [{ platform: 'linux', arch: 'x64' }] as const;
      for (const hook of options.afterFinalizePackageTargets ?? []) {
        await hook([...targets]);
      }
      // Give the Listr subtasks a chance to register their waits before the
      // hooks that satisfy them fire.
      await new Promise((resolve) => setTimeout(resolve, 100));
      const hookArgs = {
        buildPath,
        electronVersion: '1.0.0',
        platform: 'linux',
        arch: 'x64',
      } as const;
      for (const hook of options.afterCopy ?? []) {
        await hook(hookArgs);
      }
      for (const hook of options.afterComplete ?? []) {
        await hook(hookArgs);
      }
      return [path.join(buildPath, 'dummy-linux-x64')];
    });

    const results = await packageApp({
      dir: appDir,
      platform: 'linux',
      arch: 'x64',
    });

    expect(results).toEqual([
      {
        platform: 'linux',
        arch: 'x64',
        packagedPath: path.resolve(path.join(buildPath, 'dummy-linux-x64')),
      },
    ]);
    const tempDir = ownedTempDir();
    expect(path.basename(tempDir).startsWith('electron-forge-packager-')).toBe(
      true,
    );
    expect(path.dirname(tempDir)).toBe(os.tmpdir());
    // Everything the packager built has been moved out, so the temporary
    // base itself is gone too.
    await expect(fs.stat(tempDir)).rejects.toThrow();
  });

  it('removes the temporary output directory when the command is cancelled', async () => {
    vi.mocked(packager).mockImplementation(async (options) => {
      packagerOptions = options;
      // What the CLI does when Ctrl+C arrives in the middle of packaging.
      await cancelActiveGeneration({ signal: 'SIGINT' });
      throw new Error('interrupted');
    });

    await expect(
      packageApp({ dir: appDir, platform: 'linux', arch: 'x64' }),
    ).rejects.toThrow('interrupted');

    await expect(fs.stat(ownedTempDir())).rejects.toThrow();
  });

  it('leaves a user-configured tmpdir alone', async () => {
    registerForgeConfigForDirectory(appDir, {
      packagerConfig: { tmpdir: false },
    });
    vi.mocked(packager).mockImplementation(async (options) => {
      packagerOptions = options;
      throw new Error('stop at packager');
    });

    await expect(
      packageApp({ dir: appDir, platform: 'linux', arch: 'x64' }),
    ).rejects.toThrow('stop at packager');

    // The user's own setting is passed through, and no Forge-owned temporary
    // directory is created to track or clean up.
    expect(packagerOptions!.tmpdir).toBe(false);
  });
});
