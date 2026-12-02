import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import { Listr } from 'listr2';
import { afterEach, describe, expect, it } from 'vitest';

import { VitePluginConfig } from '../src/Config';
import { VitePlugin } from '../src/VitePlugin';

const projectDir = path.join(import.meta.dirname, 'fixtures', 'rollback');

function pluginConfig(): VitePluginConfig {
  return {
    build: [
      {
        entry: 'src/main.js',
        config: path.join(projectDir, 'vite.main.invalid.config.mjs'),
        target: 'main',
      },
    ],
    renderer: [
      {
        name: 'renderer_a',
        config: path.join(projectDir, 'vite.renderer-a.config.mjs'),
      },
      {
        name: 'renderer_b',
        config: path.join(projectDir, 'vite.renderer-b.config.mjs'),
      },
    ],
  };
}

/**
 * The second renderer fails while its server is being created, so the first
 * renderer's already-listening server is the one that must be rolled back.
 */
function rendererFailureConfig(): VitePluginConfig {
  return {
    build: [],
    renderer: [
      {
        name: 'renderer_a',
        config: path.join(projectDir, 'vite.renderer-a.config.mjs'),
      },
      {
        name: 'renderer_throw',
        config: path.join(projectDir, 'vite.renderer-throw.config.mjs'),
      },
    ],
  };
}

/**
 * Runs the plugin's preStart hook the way Forge does: inside a Listr task so
 * the hook can build its own nested task list from the task wrapper.
 */
async function runPreStart(plugin: VitePlugin): Promise<void> {
  const preStart = plugin.getHooks().preStart[0] as (
    this: unknown,
  ) => Promise<unknown>;

  await new Listr(
    [
      {
        title: 'test preStart',
        // In listr2 the second task argument is the task wrapper itself, which
        // the named hook reads as its `this`.
        task: (_ctx, wrapper) => preStart.call(wrapper),
      },
    ],
    { renderer: 'silent' },
  ).run();
}

/**
 * Checks whether something accepts TCP connections on the port. Used to prove
 * the rollback really released the dev server ports.
 */
function isPortInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

async function listeningPorts(ports: number[]): Promise<number[]> {
  const checks = await Promise.all(
    ports.map(async (port) => [port, await isPortInUse(port)] as const),
  );
  return checks.filter(([, inUse]) => inUse).map(([port]) => port);
}

describe('VitePlugin dev lifecycle rollback', () => {
  afterEach(() => {
    fs.rmSync(path.join(projectDir, '.vite'), {
      recursive: true,
      force: true,
    });
    // The class-level guard is meant for one `start()` per process; tests run
    // several launches in the same process, so reset it between them.
    (VitePlugin as unknown as { alreadyStarted: boolean }).alreadyStarted =
      false;
  });

  it('closes every renderer dev server when a build target fails validation', async () => {
    const plugin = new VitePlugin(pluginConfig());
    plugin.setDirectories(projectDir);

    // In watch mode the worker fails while resolving the config and exits
    // before sending its first IPC message, so the parent reports the
    // subprocess exit; the validator's own message is covered by the
    // subprocess-worker specs.
    await expect(runPreStart(plugin)).rejects.toThrow(
      /Vite watch subprocess exited with code 1/,
    );

    // Give the operating system a moment to finish releasing the sockets.
    await new Promise((resolve) => setTimeout(resolve, 200));

    // Vite's default ports. Both renderer servers came up before the build
    // phase ran, so a leak would show up as ports still accepting connections.
    const leaked = await listeningPorts([5173, 5174]);
    expect(leaked).toEqual([]);
  }, 30000);

  it('leaves no watch subprocess or server registered after a failed launch', async () => {
    const plugin = new VitePlugin(pluginConfig());
    plugin.setDirectories(projectDir);

    await expect(runPreStart(plugin)).rejects.toThrow();

    // stopAll must be a successful no-op once the rollback has run: every
    // watcher was killed and every server closed by the failure path itself.
    const lifecycle = (
      plugin as unknown as {
        devLifecycle: {
          stopAll: () => Promise<void>;
        };
      }
    ).devLifecycle;
    await expect(lifecycle.stopAll()).resolves.toBeUndefined();
  }, 30000);

  it('rolls back a renderer server that already listened when a later server fails to start', async () => {
    const plugin = new VitePlugin(rendererFailureConfig());
    plugin.setDirectories(projectDir);

    await expect(runPreStart(plugin)).rejects.toThrow(/renderer config boom/);

    await new Promise((resolve) => setTimeout(resolve, 200));

    // The first renderer got its default port before the second one threw; a
    // leak would leave 5173 accepting connections.
    expect(await listeningPorts([5173])).toEqual([]);
  }, 30000);

  it('releases the one-shot start guard after a rollback so a retry can launch', async () => {
    const plugin = new VitePlugin(pluginConfig());
    plugin.setDirectories(projectDir);

    await expect(runPreStart(plugin)).rejects.toThrow();

    const guard = () =>
      (VitePlugin as unknown as { alreadyStarted: boolean }).alreadyStarted;
    expect(guard()).toBe(false);

    // A second preStart attempt actually runs instead of being swallowed by
    // the guard, and fails the same way.
    await expect(runPreStart(plugin)).rejects.toThrow();
    expect(guard()).toBe(false);
  }, 30000);
});
