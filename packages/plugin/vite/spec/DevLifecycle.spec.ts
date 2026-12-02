import { EventEmitter } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { viteDevServerUrls } from '../src/config/vite.base.config';
import DevLifecycle from '../src/DevLifecycle';

import type { ChildProcess } from 'node:child_process';
import type { ViteDevServer } from 'vite';

type FakeServer = ViteDevServer & {
  close: ReturnType<typeof vi.fn>;
  ws: { send: ReturnType<typeof vi.fn> };
};

function fakeServer(): FakeServer {
  return {
    close: vi.fn().mockResolvedValue(undefined),
    ws: { send: vi.fn() },
  } as unknown as FakeServer;
}

type FakeChild = ChildProcess & {
  kill: ReturnType<typeof vi.fn>;
};

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.kill = vi.fn(() => {
    // Mirror `subprocess.kill()`: emit exit on the next turn so `stopAll`
    // awaits it the same way it awaits a real process.
    queueMicrotask(() => child.emit('exit', 0, null));
    return true;
  });
  Object.defineProperty(child, 'exitCode', {
    value: null,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(child, 'signalCode', {
    value: null,
    writable: true,
    configurable: true,
  });
  return child;
}

describe('DevLifecycle', () => {
  afterEach(() => {
    for (const key of Object.keys(viteDevServerUrls)) {
      delete viteDevServerUrls[key];
    }
  });

  describe('generations', () => {
    it('starts every target at generation one and tracks them independently', () => {
      const lifecycle = new DevLifecycle();

      expect(lifecycle.nextGeneration('renderer:0')).toBe(1);
      expect(lifecycle.nextGeneration('renderer:0')).toBe(2);
      expect(lifecycle.nextGeneration('build:0')).toBe(1);

      expect(lifecycle.isCurrentGeneration('renderer:0', 2)).toBe(true);
      expect(lifecycle.isCurrentGeneration('renderer:0', 1)).toBe(false);
      expect(lifecycle.isCurrentGeneration('build:0', 1)).toBe(true);
    });
  });

  describe('reloadCurrentServers', () => {
    it('only fans out reloads from the current generation of each target', () => {
      const lifecycle = new DevLifecycle();

      const firstGeneration = lifecycle.nextGeneration('renderer:0');
      const oldServer = fakeServer();
      lifecycle.addServer('renderer:0', firstGeneration, oldServer);

      const secondGeneration = lifecycle.nextGeneration('renderer:0');
      const newServer = fakeServer();
      lifecycle.addServer('renderer:0', secondGeneration, newServer);

      lifecycle.reloadCurrentServers({ type: 'full-reload' });

      expect(oldServer.ws.send).not.toHaveBeenCalled();
      expect(newServer.ws.send).toHaveBeenCalledOnce();
      expect(newServer.ws.send).toHaveBeenCalledWith({
        type: 'full-reload',
      });
    });
  });

  describe('removeWatcher', () => {
    it('kills the subprocess and drops it so stopAll does not kill it twice', async () => {
      const lifecycle = new DevLifecycle();
      const child = fakeChild();
      lifecycle.addWatcher('build:0', 1, child);

      await lifecycle.removeWatcher(child);

      expect(child.kill).toHaveBeenCalledOnce();
      await lifecycle.stopAll();
      expect(child.kill).toHaveBeenCalledOnce();
    });

    it('is a no-op for a subprocess that was already removed', async () => {
      const lifecycle = new DevLifecycle();
      const child = fakeChild();
      lifecycle.addWatcher('build:0', 1, child);
      await lifecycle.removeWatcher(child);

      await expect(lifecycle.removeWatcher(child)).resolves.toBeUndefined();
      expect(child.kill).toHaveBeenCalledOnce();
    });

    it('does not kill a subprocess that has already exited', async () => {
      const lifecycle = new DevLifecycle();
      const child = fakeChild();
      child.exitCode = 0;
      lifecycle.addWatcher('build:0', 1, child);

      await lifecycle.removeWatcher(child);

      expect(child.kill).not.toHaveBeenCalled();
    });
  });

  describe('stopAll', () => {
    it('closes every server and kills every watcher, including superseded generations', async () => {
      const lifecycle = new DevLifecycle();

      const oldServer = fakeServer();
      const newServer = fakeServer();
      lifecycle.addServer(
        'renderer:0',
        lifecycle.nextGeneration('renderer:0'),
        oldServer,
      );
      lifecycle.addServer(
        'renderer:0',
        lifecycle.nextGeneration('renderer:0'),
        newServer,
      );

      const oldWatcher = fakeChild();
      const newWatcher = fakeChild();
      lifecycle.addWatcher(
        'build:0',
        lifecycle.nextGeneration('build:0'),
        oldWatcher,
      );
      lifecycle.addWatcher(
        'build:0',
        lifecycle.nextGeneration('build:0'),
        newWatcher,
      );

      await lifecycle.stopAll();

      expect(oldServer.close).toHaveBeenCalledOnce();
      expect(newServer.close).toHaveBeenCalledOnce();
      expect(oldWatcher.kill).toHaveBeenCalledOnce();
      expect(newWatcher.kill).toHaveBeenCalledOnce();
    });

    it('is idempotent so overlapping exit handlers tear resources down once', async () => {
      const lifecycle = new DevLifecycle();
      const server = fakeServer();
      const child = fakeChild();
      lifecycle.addServer('renderer:0', 1, server);
      lifecycle.addWatcher('build:0', 1, child);

      await Promise.all([lifecycle.stopAll(), lifecycle.stopAll()]);

      expect(server.close).toHaveBeenCalledOnce();
      expect(child.kill).toHaveBeenCalledOnce();
    });

    it('clears stale dev server URL defines for later launches', async () => {
      const lifecycle = new DevLifecycle();
      viteDevServerUrls.MAIN_WINDOW_VITE_DEV_SERVER_URL =
        'http://localhost:5173';
      lifecycle.addServer('renderer:0', 1, fakeServer());

      await lifecycle.stopAll();

      expect(viteDevServerUrls).toEqual({});
    });

    it('rejects when a server fails to close but still clears every resource', async () => {
      const lifecycle = new DevLifecycle();
      const failingServer = fakeServer();
      failingServer.close.mockRejectedValueOnce(new Error('socket stuck'));
      const child = fakeChild();
      lifecycle.addServer('renderer:0', 1, failingServer);
      lifecycle.addWatcher('build:0', 1, child);

      await expect(lifecycle.stopAll()).rejects.toThrow('socket stuck');

      // The registries were cleared before awaiting, so nothing is left behind
      // for a retry to kill, and a later stop is a successful no-op.
      expect(child.kill).toHaveBeenCalledOnce();
      await expect(lifecycle.stopAll()).resolves.toBeUndefined();
    });
  });
});
