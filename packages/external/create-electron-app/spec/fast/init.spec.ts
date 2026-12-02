import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { installDependencies } from '@electron-forge/core-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { init } from '../../src/init.js';
import { initNPM } from '../../src/init-scripts/init-npm.js';

// Stub out everything that would hit the network. Template files are still
// written to a real temporary directory, since `initializeTemplate` copies them.
vi.mock(import('@electron-forge/core-utils'), async (importOriginal) => ({
  ...(await importOriginal()),
  installDependencies: vi.fn(),
}));

vi.mock(
  import('../../src/init-scripts/init-npm.js'),
  async (importOriginal) => ({
    ...(await importOriginal()),
    initNPM: vi.fn(),
  }),
);

describe('init', () => {
  let dir: string;

  const runInit = () => init({ dir, skipGit: true, interactive: false });

  beforeEach(async () => {
    vi.clearAllMocks();
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'forge-init-spec-'));
  });

  afterEach(async () => {
    await fs.promises.rm(dir, { recursive: true, force: true });
  });

  it('should resolve when every dependency install succeeds', async () => {
    await expect(runInit()).resolves.toBeUndefined();
    expect(vi.mocked(initNPM)).toHaveBeenCalled();
  });

  // Regression test: these installs used to be marked `exitOnError: false`, so a
  // failure was swallowed by listr2 and `init` resolved successfully — leaving
  // behind a scaffolded app with missing dependencies and an exit code of 0.
  it('should reject when installing common dependencies fails', async () => {
    vi.mocked(initNPM).mockRejectedValue(new Error('initNPM exploded'));

    await expect(runInit()).rejects.toThrow('initNPM exploded');
  });

  it('should reject when installing template dependencies fails', async () => {
    vi.mocked(installDependencies).mockRejectedValue(
      new Error('registry unreachable'),
    );

    await expect(runInit()).rejects.toThrow('registry unreachable');
  });

  it('should reject an incompatible template before creating the directory', async () => {
    const newDir = path.join(dir, 'not-created');

    await expect(
      init({
        dir: newDir,
        skipGit: true,
        template: path.resolve(
          import.meta.dirname,
          '../fixture/template-sans-forge-version',
        ),
      }),
    ).rejects.toThrow(/it does not specify its required Forge version\.$/);

    expect(fs.existsSync(newDir)).toEqual(false);
  });

  describe('rollback on failure', () => {
    beforeEach(() => {
      // Earlier tests in this file leave rejections queued on these mocks.
      vi.mocked(installDependencies).mockResolvedValue(undefined);
      vi.mocked(initNPM).mockRejectedValue(new Error('initNPM exploded'));
    });

    it('should remove the files created during the failed run', async () => {
      await expect(runInit()).rejects.toThrow('initNPM exploded');

      expect(await fs.promises.readdir(dir)).toEqual([]);
    });

    it('should remove the directory entirely when the run created it', async () => {
      const newDir = path.join(dir, 'brand-new');

      await expect(init({ dir: newDir, skipGit: true })).rejects.toThrow(
        'initNPM exploded',
      );

      expect(fs.existsSync(newDir)).toEqual(false);
    });

    it('should keep pre-existing files when rolling back a forced init', async () => {
      await fs.promises.writeFile(path.join(dir, 'keep.txt'), 'user data');

      await expect(init({ dir, force: true, skipGit: true })).rejects.toThrow(
        'initNPM exploded',
      );

      expect(await fs.promises.readdir(dir)).toEqual(['keep.txt']);
      expect(
        await fs.promises.readFile(path.join(dir, 'keep.txt'), 'utf-8'),
      ).toEqual('user data');
    });

    it('should remove the created files and git repo when git was initialized', async () => {
      await expect(init({ dir })).rejects.toThrow('initNPM exploded');

      expect(await fs.promises.readdir(dir)).toEqual([]);
    });
  });

  describe('checkpoint commits', () => {
    beforeEach(() => {
      // Earlier tests in this file leave rejections queued on these mocks.
      vi.mocked(installDependencies).mockResolvedValue(undefined);
      vi.mocked(initNPM).mockResolvedValue(undefined);
    });

    const gitLog = () =>
      execSync('git log --format=%s', { cwd: dir }).toString();

    it('should commit each step to the new git repository', async () => {
      await init({ dir });

      const log = gitLog();
      expect(log).toContain('chore: initial commit');
      expect(log).toContain('chore: scaffold base template');
      expect(log).toContain('chore: install dependencies');
    });

    it('should not create commits when skipGit is set', async () => {
      await runInit();

      expect(fs.existsSync(path.join(dir, '.git'))).toEqual(false);
    });
  });
});
