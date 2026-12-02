import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import debug from 'debug';

const d = debug('electron-forge:init:checkpoint');

const execFileAsync = promisify(execFile);

async function git(dir: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd: dir });
  return stdout.trim();
}

async function gitConfigValue(dir: string, key: string): Promise<string> {
  try {
    return await git(dir, ['config', key]);
  } catch {
    return '';
  }
}

/**
 * Recursively lists every path inside a directory, relative to that directory.
 */
export async function snapshotDirectory(dir: string): Promise<Set<string>> {
  const snapshot = new Set<string>();
  const walk = async (current: string): Promise<void> => {
    const entries = await fs.promises.readdir(path.join(dir, current), {
      withFileTypes: true,
    });
    for (const entry of entries) {
      const rel = current ? `${current}/${entry.name}` : entry.name;
      snapshot.add(rel);
      if (entry.isDirectory()) {
        await walk(rel);
      }
    }
  };
  await walk('');
  return snapshot;
}

/**
 * Commits the current state of the directory as a checkpoint and returns the
 * commit ref, or `undefined` if the commit could not be created.
 */
export async function commitCheckpoint(
  dir: string,
  message: string,
): Promise<string | undefined> {
  try {
    const identity: string[] = [];
    if (!(await gitConfigValue(dir, 'user.name'))) {
      identity.push('-c', 'user.name=Electron Forge');
    }
    if (!(await gitConfigValue(dir, 'user.email'))) {
      identity.push('-c', 'user.email=noreply@electronjs.org');
    }
    await git(dir, ['add', '-A']);
    await git(dir, [
      ...identity,
      'commit',
      '--allow-empty',
      '--no-verify',
      '-m',
      message,
    ]);
    return await git(dir, ['rev-parse', 'HEAD']);
  } catch (err) {
    d('failed to create checkpoint commit:', err);
    return undefined;
  }
}

/**
 * Rolls a failed init back to its pre-init state, removing only the content
 * that this run created. A `null` snapshot means the directory itself was
 * created by this run; an `undefined` snapshot means the pre-init state was
 * unknown, so nothing is touched.
 */
export async function rollbackInit(
  dir: string,
  preInitSnapshot: Set<string> | null | undefined,
  baselineRef?: string,
): Promise<void> {
  if (preInitSnapshot === undefined) {
    return;
  }

  if (baselineRef) {
    try {
      // Restores any pre-existing files that this run modified or deleted.
      await git(dir, ['reset', '--hard', baselineRef]);
    } catch (err) {
      d('failed to reset to the baseline commit:', err);
    }
  }

  if (preInitSnapshot === null) {
    // The directory itself was created by this run.
    await fs.promises.rm(dir, { recursive: true, force: true });
    return;
  }

  const current = await snapshotDirectory(dir);
  for (const rel of current) {
    if (!preInitSnapshot.has(rel)) {
      await fs.promises.rm(path.join(dir, rel), {
        recursive: true,
        force: true,
      });
    }
  }
}
