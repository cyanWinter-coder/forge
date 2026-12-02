import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  commitCheckpoint,
  rollbackInit,
  snapshotDirectory,
} from '../../../src/init-scripts/init-checkpoint.js';

describe('init-checkpoint', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'forge-init-checkpoint-spec-'),
    );
  });

  afterEach(async () => {
    await fs.promises.rm(dir, { recursive: true, force: true });
  });

  describe('snapshotDirectory', () => {
    it('lists nested files and directories', async () => {
      await fs.promises.mkdir(path.join(dir, 'a', 'b'), { recursive: true });
      await fs.promises.writeFile(path.join(dir, 'a', 'b', 'c.txt'), 'x');
      await fs.promises.writeFile(path.join(dir, 'top.txt'), 'x');

      const snapshot = await snapshotDirectory(dir);

      expect(snapshot).toEqual(new Set(['a', 'a/b', 'a/b/c.txt', 'top.txt']));
    });

    it('returns an empty set for an empty directory', async () => {
      expect(await snapshotDirectory(dir)).toEqual(new Set());
    });
  });

  describe('commitCheckpoint', () => {
    it('commits everything in the directory and returns the commit ref', async () => {
      execSync('git init', { cwd: dir });
      await fs.promises.writeFile(path.join(dir, 'file.txt'), 'x');

      const ref = await commitCheckpoint(dir, 'chore: test checkpoint');

      expect(ref).toMatch(/^[0-9a-f]{40}$/);
      const log = execSync('git log --format=%s', { cwd: dir })
        .toString()
        .trim();
      expect(log).toEqual('chore: test checkpoint');
      const tracked = execSync('git ls-files', { cwd: dir }).toString().trim();
      expect(tracked).toEqual('file.txt');
    });

    it('returns undefined when the directory is not a git repository', async () => {
      await expect(
        commitCheckpoint(dir, 'chore: test checkpoint'),
      ).resolves.toBeUndefined();
    });
  });

  describe('rollbackInit', () => {
    it('removes only the paths that are not in the snapshot', async () => {
      await fs.promises.mkdir(path.join(dir, 'sub'), { recursive: true });
      await fs.promises.writeFile(path.join(dir, 'keep.txt'), 'user data');
      await fs.promises.writeFile(path.join(dir, 'sub', 'old.txt'), 'old');
      const snapshot = await snapshotDirectory(dir);

      await fs.promises.writeFile(path.join(dir, 'created.txt'), 'new');
      await fs.promises.writeFile(path.join(dir, 'sub', 'created.txt'), 'new');
      await fs.promises.mkdir(path.join(dir, 'created-dir'));
      await fs.promises.writeFile(
        path.join(dir, 'created-dir', 'nested.txt'),
        'new',
      );

      await rollbackInit(dir, snapshot);

      const remaining = await snapshotDirectory(dir);
      expect(remaining).toEqual(snapshot);
      expect(
        await fs.promises.readFile(path.join(dir, 'keep.txt'), 'utf-8'),
      ).toEqual('user data');
    });

    it('removes the whole directory when the snapshot is null', async () => {
      await fs.promises.writeFile(path.join(dir, 'created.txt'), 'new');

      await rollbackInit(dir, null);

      expect(fs.existsSync(dir)).toEqual(false);
    });

    it('does nothing when the snapshot is undefined', async () => {
      await fs.promises.writeFile(path.join(dir, 'created.txt'), 'new');

      await rollbackInit(dir, undefined);

      expect(fs.existsSync(path.join(dir, 'created.txt'))).toEqual(true);
    });

    it('restores modified pre-existing files from the baseline commit', async () => {
      execSync('git init', { cwd: dir });
      await fs.promises.writeFile(path.join(dir, 'file.txt'), 'original');
      const snapshot = await snapshotDirectory(dir);
      const ref = await commitCheckpoint(dir, 'chore: baseline');

      await fs.promises.writeFile(path.join(dir, 'file.txt'), 'modified');
      await fs.promises.writeFile(path.join(dir, 'created.txt'), 'new');

      await rollbackInit(dir, snapshot, ref);

      expect(
        await fs.promises.readFile(path.join(dir, 'file.txt'), 'utf-8'),
      ).toEqual('original');
      expect(fs.existsSync(path.join(dir, 'created.txt'))).toEqual(false);
    });
  });
});
