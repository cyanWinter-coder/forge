import { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  beginCancellationGeneration,
  cancelActiveGeneration,
  CancellationGeneration,
  getActiveCancellationGeneration,
} from '../src/cancellation';

const fakeChild = () => {
  const child = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: vi.fn((signal: NodeJS.Signals = 'SIGTERM') => {
      child.signalCode = signal;
      queueMicrotask(() => child.emit('close', null, signal));
      return true;
    }),
  });
  return child as unknown as ChildProcess & {
    kill: ReturnType<typeof vi.fn>;
  };
};

const makeTempDir = () =>
  fs.mkdtemp(path.join(os.tmpdir(), 'forge-cancellation-spec-'));

describe('CancellationGeneration', () => {
  const leftoverDirs: string[] = [];
  const trackTempDir = async () => {
    const dir = await makeTempDir();
    leftoverDirs.push(dir);
    return dir;
  };

  afterEach(async () => {
    // The active-generation slot is process-wide, so every test has to give
    // it back.
    await cancelActiveGeneration();
    while (leftoverDirs.length) {
      await fs.rm(leftoverDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('signals tracked children and waits for them to close', async () => {
    const generation = new CancellationGeneration();
    const child = fakeChild();
    generation.trackProcess(child);

    await generation.terminate();

    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('does not resolve until a tracked child has closed', async () => {
    const generation = new CancellationGeneration();
    const child = Object.assign(new EventEmitter(), {
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => true),
    }) as unknown as ChildProcess;
    generation.trackProcess(child);

    let resolved = false;
    const termination = generation.terminate().then(() => {
      resolved = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(resolved).toBe(false);

    child.emit('close', null, 'SIGTERM');
    await termination;
    expect(resolved).toBe(true);
  });

  it('forwards the cancellation signal to tracked children', async () => {
    const generation = new CancellationGeneration();
    const child = fakeChild();
    generation.trackProcess(child);

    await generation.terminate({ signal: 'SIGINT' });

    expect(child.kill).toHaveBeenCalledWith('SIGINT');
  });

  it('removes tracked directories', async () => {
    const generation = new CancellationGeneration();
    const dir = await trackTempDir();
    generation.trackDirectory(dir);

    await generation.terminate();

    await expect(fs.stat(dir)).rejects.toThrow();
  });

  it('leaves untracked directories alone', async () => {
    const generation = new CancellationGeneration();
    const dir = await trackTempDir();
    generation.trackDirectory(dir);
    generation.untrackDirectory(dir);

    await generation.terminate();

    await expect(fs.stat(dir)).resolves.toBeDefined();
  });

  it('terminates only once, however often it is asked', async () => {
    const generation = new CancellationGeneration();
    const child = fakeChild();
    generation.trackProcess(child);

    const first = generation.terminate();
    const second = generation.terminate({ signal: 'SIGINT' });
    expect(second).toBe(first);
    await Promise.all([first, second]);

    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it('does not signal children that already exited', async () => {
    const generation = new CancellationGeneration();
    const child = fakeChild();
    child.exitCode = 0;
    generation.trackProcess(child);

    await generation.terminate();

    expect(child.kill).not.toHaveBeenCalled();
  });

  it('forgets children once they close', async () => {
    const generation = new CancellationGeneration();
    const child = fakeChild();
    generation.trackProcess(child);
    child.emit('close', 0, null);

    await generation.terminate();

    expect(child.kill).not.toHaveBeenCalled();
  });

  it('tears down resources tracked after termination immediately', async () => {
    const generation = new CancellationGeneration();
    await generation.terminate();
    expect(generation.terminated).toBe(true);

    const child = fakeChild();
    generation.trackProcess(child);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');

    const dir = await trackTempDir();
    generation.trackDirectory(dir);
    await vi.waitFor(async () => {
      await expect(fs.stat(dir)).rejects.toThrow();
    });
  });
});

describe('active cancellation generation', () => {
  afterEach(async () => {
    await cancelActiveGeneration();
  });

  it('has no active generation to cancel by default', async () => {
    await expect(cancelActiveGeneration()).resolves.toBe(false);
  });

  it('cancels the active generation and clears the slot', async () => {
    const generation = beginCancellationGeneration();
    expect(getActiveCancellationGeneration()).toBe(generation);
    const child = fakeChild();
    generation.trackProcess(child);

    await expect(cancelActiveGeneration({ signal: 'SIGINT' })).resolves.toBe(
      true,
    );

    expect(child.kill).toHaveBeenCalledWith('SIGINT');
    expect(getActiveCancellationGeneration()).toBeNull();
    await expect(cancelActiveGeneration()).resolves.toBe(false);
  });

  it('a new generation supersedes the previous one', async () => {
    const stale = beginCancellationGeneration();
    const staleChild = fakeChild();
    stale.trackProcess(staleChild);

    const current = beginCancellationGeneration();
    const currentChild = fakeChild();
    current.trackProcess(currentChild);

    await cancelActiveGeneration();

    expect(staleChild.kill).not.toHaveBeenCalled();
    expect(currentChild.kill).toHaveBeenCalledWith('SIGTERM');
  });
});
