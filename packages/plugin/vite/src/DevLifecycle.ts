import { viteDevServerUrls } from './config/vite.base.config.js';

import type { ChildProcess } from 'node:child_process';
import type { ViteDevServer } from 'vite';

/**
 * One running renderer dev server or main/preload watch subprocess, tagged
 * with the generation of the target that started it.
 *
 * A target's generation is bumped every time that target is (re)started. An
 * older resource keeps running until its replacement has taken over or the
 * whole lifecycle is torn down, but its callbacks must never touch the state
 * of a newer generation — for example, a watch subprocess left behind while
 * the Electron app it served is restarting must not push `full-reload`
 * messages into the replacement's dev servers.
 */
type ManagedResource<T> = {
  generation: number;
  resource: T;
};

type ServerResource = ManagedResource<ViteDevServer> & {
  /** Key of the renderer target this server belongs to. */
  target: string;
};

type WatcherResource = ManagedResource<ChildProcess> & {
  /** Key of the build target this watch subprocess belongs to. */
  target: string;
};

/**
 * Owns every long-lived resource the plugin starts during `electron-forge
 * start`: the renderer Vite dev servers and the main/preload watch
 * subprocesses.
 *
 * Start/stop is atomic per launch phase: a failure while starting any target
 * tears down everything the phase started, so a config-validation error or a
 * failed first build can never leave a listening port or an orphaned watcher
 * behind. Every resource is bound to a target generation, which makes
 * callbacks from superseded resources provably inert.
 */
export default class DevLifecycle {
  private servers: ServerResource[] = [];

  private watchers: WatcherResource[] = [];

  /**
   * The current generation of each target. Missing entries are treated as
   * generation zero, so the first `nextGeneration()` call always returns one.
   */
  private readonly generations = new Map<string, number>();

  nextGeneration(target: string): number {
    const generation = (this.generations.get(target) ?? 0) + 1;
    this.generations.set(target, generation);
    return generation;
  }

  isCurrentGeneration(target: string, generation: number): boolean {
    return this.generations.get(target) === generation;
  }

  addServer(target: string, generation: number, server: ViteDevServer): void {
    this.servers.push({ target, generation, resource: server });
  }

  addWatcher(target: string, generation: number, child: ChildProcess): void {
    this.watchers.push({ target, generation, resource: child });
  }

  /**
   * Sends a WebSocket message only from servers that still belong to the
   * current generation of their target.
   */
  reloadCurrentServers(payload: { type: 'full-reload' }): void {
    for (const entry of this.servers) {
      if (this.isCurrentGeneration(entry.target, entry.generation)) {
        entry.resource.ws.send(payload);
      }
    }
  }

  /**
   * Stops the given watch subprocess if it is still registered. A subprocess
   * whose first build failed is removed here even while its exit is still in
   * flight, so `stopAll` never tries to kill it twice.
   */
  async removeWatcher(child: ChildProcess): Promise<void> {
    const index = this.watchers.findIndex((entry) => entry.resource === child);
    if (index === -1) return;
    this.watchers.splice(index, 1);
    await killChild(child);
  }

  /**
   * Closes every dev server and kills every watch subprocess. Resources that
   * were started by a superseded generation are cleaned up here as well, which
   * is what makes the stop side of a restart atomic. Clearing the module-level
   * URL map as well keeps stale `*_VITE_DEV_SERVER_URL` defines out of any
   * later launch in the same process.
   */
  async stopAll(): Promise<void> {
    const watchers = this.watchers;
    this.watchers = [];
    const servers = this.servers;
    this.servers = [];

    const results = await Promise.allSettled([
      ...watchers.map((entry) => killChild(entry.resource)),
      ...servers.map((entry) => entry.resource.close()),
    ]);

    for (const key of Object.keys(viteDevServerUrls)) {
      delete viteDevServerUrls[key];
    }

    const failure = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (failure) throw failure.reason;
  }
}

async function killChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill();
  await new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    // The process may already be gone without us having observed the exit
    // event; don't hang the shutdown on that race.
    child.once('error', () => resolve());
  });
}
