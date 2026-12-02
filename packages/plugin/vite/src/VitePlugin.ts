/**
 * @module VitePlugin
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { styleText } from 'node:util';

import { readJson, writeJson } from '@electron-forge/core-utils';
import { namedHookWithTaskFn, PluginBase } from '@electron-forge/plugin-base';
import debug from 'debug';
import { Listr, PRESET_TIMER } from 'listr2';
import * as vite from 'vite';

import { viteDevServerUrls } from './config/vite.base.config.js';
import DevLifecycle from './DevLifecycle.js';
import ViteConfigGenerator from './ViteConfig.js';

import type { VitePluginBuildConfig, VitePluginConfig } from './Config.js';
import type {
  ForgeListrTask,
  ForgeMultiHookMap,
  ResolvedForgeConfig,
} from '@electron-forge/shared-types';
import type { ChildProcess } from 'node:child_process';
import type { AddressInfo } from 'node:net';

const d = debug('electron-forge:plugin:vite');

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Main and preload bundles are emitted with a `.cjs` extension so that Electron
 * parses them as CommonJS even when the project's `package.json` has
 * `"type": "module"`. Projects created before that change still point `main`
 * at the old `.js` filename, so fail with a precise message instead of letting
 * Electron fail with "Cannot find module".
 */
async function assertMainEntryExists(dir: string, main: string): Promise<void> {
  if (await exists(path.resolve(dir, main))) return;

  const cjsMain = main.replace(/\.js$/, '.cjs');
  if (cjsMain !== main && (await exists(path.resolve(dir, cjsMain)))) {
    throw new Error(
      `The "main" entry point in "package.json" is ${JSON.stringify(main)}, but the Vite plugin now emits
the main process bundle as ${JSON.stringify(cjsMain)}. Update "main" in "package.json" to
${JSON.stringify(cjsMain)}, and any preload script paths in your main process code to end in ".cjs".`,
    );
  }
}

const subprocessWorkerPath = path.resolve(
  import.meta.dirname,
  'subprocess-worker.js',
);

function spawnViteBuild(
  pluginConfig: Pick<VitePluginConfig, 'build' | 'renderer'>,
  kind: 'build' | 'renderer',
  index: number,
  projectDir: string,
) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [subprocessWorkerPath], {
      cwd: projectDir,
      env: {
        ...process.env,
        FORGE_VITE_PROJECT_DIR: projectDir,
        FORGE_VITE_KIND: kind,
        FORGE_VITE_INDEX: String(index),
        FORGE_VITE_CONFIG: JSON.stringify(pluginConfig),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });

    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) {
        // Pass on warnings, such as the config validator's, that a successful
        // build would otherwise swallow.
        if (stderr) process.stderr.write(stderr);
        resolve();
      } else {
        const output = [stdout, stderr].filter(Boolean).join('\n');
        const reason = signal
          ? `killed by signal ${signal}`
          : `exited with code ${code}`;
        reject(
          new Error(
            `Vite build subprocess ${reason}${output ? `:\n${output}` : ''}`,
          ),
        );
      }
    });
  });
}

function spawnViteBuildWatch(
  pluginConfig: Pick<VitePluginConfig, 'build' | 'renderer'>,
  index: number,
  projectDir: string,
  devServerUrls: Record<string, string>,
  onReloadRenderers: () => void,
): { child: ChildProcess; firstBuild: Promise<void> } {
  const child = spawn(process.execPath, [subprocessWorkerPath], {
    cwd: projectDir,
    env: {
      ...process.env,
      FORGE_VITE_PROJECT_DIR: projectDir,
      FORGE_VITE_KIND: 'build',
      FORGE_VITE_INDEX: String(index),
      FORGE_VITE_CONFIG: JSON.stringify(pluginConfig),
      FORGE_VITE_WATCH: '1',
      FORGE_VITE_DEV_SERVER_URLS: JSON.stringify(devServerUrls),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });

  let settled = false;
  let stderr = '';
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (chunk) => {
    if (!settled) stderr += chunk;
    process.stderr.write(chunk);
  });
  child.stdout!.setEncoding('utf8');
  child.stdout!.on('data', (chunk) => process.stdout.write(chunk));

  const firstBuild = new Promise<void>((resolve, reject) => {
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      stderr = '';
      fn();
    };

    child.on('message', (msg: { type: string; message?: string }) => {
      if (msg.type === 'first-build-done') {
        settle(resolve);
      } else if (msg.type === 'first-build-error') {
        settle(() => reject(new Error(msg.message)));
      } else if (msg.type === 'reload-renderers') {
        onReloadRenderers();
      }
    });
    child.on('error', (err) => settle(() => reject(err)));
    child.on('close', (code, signal) => {
      const reason = signal
        ? `killed by signal ${signal}`
        : `exited with code ${code}`;
      settle(() =>
        reject(
          new Error(
            `Vite watch subprocess ${reason} before first build completed${stderr ? `:\n${stderr}` : ''}`,
          ),
        ),
      );
    });
  });

  return { child, firstBuild };
}

function entryToDisplay(entry: VitePluginBuildConfig['entry']): string {
  if (typeof entry === 'string') return entry;
  if (Array.isArray(entry)) return entry.join(' ');
  return Object.keys(entry).join(' ');
}

export default class VitePlugin extends PluginBase<VitePluginConfig> {
  private static alreadyStarted = false;

  public name = 'vite';

  private isProd = false;

  /**
   * Path to the root of the Electron app
   */
  private projectDir!: string;

  /**
   * Path where Vite output is generated. Usually `${projectDir}/.vite`
   */
  private baseDir!: string;

  private configGeneratorCache!: ViteConfigGenerator;

  /**
   * Every long-lived dev resource (renderer dev servers, main/preload watch
   * subprocesses), each tagged with the generation of its target.
   */
  private devLifecycle = new DevLifecycle();

  init = (dir: string): void => {
    this.setDirectories(dir);

    d('hooking process events');
    process.on('exit', (_code) => {
      this.exitHandler({ cleanup: true });
    });
    process.on('SIGINT' as NodeJS.Signals, (_signal) => {
      this.exitHandler({ exit: true });
    });
  };

  public setDirectories(dir: string): void {
    this.projectDir = dir;
    this.baseDir = path.join(dir, '.vite');
  }

  private get configGenerator(): ViteConfigGenerator {
    return (this.configGeneratorCache ??= new ViteConfigGenerator(
      this.config,
      this.projectDir,
      this.isProd,
    ));
  }

  getHooks = (): ForgeMultiHookMap => {
    return {
      preStart: [
        namedHookWithTaskFn<'preStart'>(async (task) => {
          if (VitePlugin.alreadyStarted) return;
          VitePlugin.alreadyStarted = true;

          d(`preStart: removing old content from ${this.baseDir}`);
          await fs.rm(this.baseDir, { recursive: true, force: true });

          try {
            return this.createPreStartTasks(
              task,
              (subtask) => this.launchRendererDevServers(subtask),
              (subtask) => this.build(subtask),
            );
          } catch (err) {
            // createPreStartTasks only rejects before building its Listr (a
            // failure loading renderer configs, for instance). A failure inside
            // the nested tasks is handled by their own rollback instead. Either
            // way the launch did not happen, so release the one-shot guard.
            VitePlugin.alreadyStarted = false;
            throw err;
          }
        }, 'Preparing Vite bundles'),
        async () => {
          const pj = await readJson(
            path.resolve(this.projectDir, 'package.json'),
          );
          if (typeof pj.main === 'string') {
            await assertMainEntryExists(this.projectDir, pj.main);
          }
        },
      ],
      prePackage: [
        namedHookWithTaskFn<'prePackage'>(async (task) => {
          this.isProd = true;
          await fs.rm(this.baseDir, { recursive: true, force: true });

          return task?.newListr(
            [
              {
                title: 'Building main and preload targets...',
                task: async (_ctx, subtask) => {
                  const results = await this.build(subtask);
                  return results;
                },
              },
              {
                title: 'Building renderer targets...',
                task: async (_ctx, subtask) => {
                  const results = await this.buildRenderer(subtask);
                  return results;
                },
              },
            ],
            { concurrent: true },
          );
        }, 'Building production Vite bundles'),
      ],
      postStart: async (_config, child) => {
        d('hooking electron process exit');
        child.on('exit', () => {
          if (child.restarted) return;
          this.exitHandler({ cleanup: true, exit: true });
        });
      },
      resolveForgeConfig: this.resolveForgeConfig,
      packageAfterCopy: this.packageAfterCopy,
    };
  };

  resolveForgeConfig = async (
    forgeConfig: ResolvedForgeConfig,
  ): Promise<ResolvedForgeConfig> => {
    forgeConfig.packagerConfig ??= {};

    if (forgeConfig.packagerConfig.ignore) {
      if (typeof forgeConfig.packagerConfig.ignore !== 'function') {
        console.error(
          styleText(
            'yellow',
            `You have set packagerConfig.ignore, the Electron Forge Vite plugin normally sets this automatically.

Your packaged app may be larger than expected if you dont ignore everything other than the '.vite' folder`,
          ),
        );
      }
      return forgeConfig;
    }

    forgeConfig.packagerConfig.ignore = (file: string) => {
      if (!file) return false;

      // `file` always starts with `/`
      // @see - https://github.com/electron/packager/blob/v18.1.3/src/copy-filter.ts#L89-L93

      // Collect the files built by Vite
      return !file.startsWith('/.vite');
    };
    return forgeConfig;
  };

  packageAfterCopy = async (
    _forgeConfig: ResolvedForgeConfig,
    buildPath: string,
  ): Promise<void> => {
    const pj = await readJson(path.resolve(this.projectDir, 'package.json'));

    if (!pj.main?.includes('.vite/')) {
      throw new Error(`Electron Forge is configured to use the Vite plugin. The plugin expects the
"main" entry point in "package.json" to be ".vite/*" (where the plugin outputs
the generated files). Instead, it is ${JSON.stringify(pj.main)}.`);
    }

    await assertMainEntryExists(buildPath, pj.main);

    if (pj.config) {
      delete pj.config.forge;
    }

    await writeJson(path.resolve(buildPath, 'package.json'), pj, {
      spaces: 2,
    });
  };

  /**
   * Serializable snapshot of the plugin config to pass to subprocess workers.
   * We only include build[] and renderer[] — the worker needs the full renderer
   * list for defines even when building a single main target. `hotRestart` is
   * moot here: workers only run when packaging.
   */
  private get serializableConfig(): Pick<
    VitePluginConfig,
    'build' | 'renderer'
  > {
    return {
      build: this.config.build,
      renderer: this.config.renderer,
    };
  }

  // Main process, Preload scripts and Worker process, etc.
  build = async (task?: ForgeListrTask<any>): Promise<Listr | void> => {
    const targets = this.config.build
      .map((spec, index) => ({ spec, index }))
      .filter(({ spec }) => spec.config);

    if (this.isProd) {
      return task?.newListr(
        targets.map(({ spec, index }) => ({
          title: `Building ${styleText('green', entryToDisplay(spec.entry))}`,
          task: async (_ctx, subtask) => {
            await spawnViteBuild(
              this.serializableConfig,
              'build',
              index,
              this.projectDir,
            );
            subtask.title = `Built target ${styleText('dim', entryToDisplay(spec.entry))}`;
          },
        })),
        {
          concurrent: this.config.concurrent ?? true,
          exitOnError: true,
        },
      );
    }

    return task?.newListr(
      targets.map(({ spec, index }) => ({
        title: `Building ${styleText('green', entryToDisplay(spec.entry))} target`,
        task: async () => {
          // Bind the watcher to this target's generation before spawning it.
          // A later restart of the target bumps the generation, at which point
          // reload requests arriving from this subprocess become no-ops.
          const target = `build:${index}`;
          const generation = this.devLifecycle.nextGeneration(target);
          const { child, firstBuild } = spawnViteBuildWatch(
            this.serializableConfig,
            index,
            this.projectDir,
            viteDevServerUrls,
            () => {
              if (!this.devLifecycle.isCurrentGeneration(target, generation)) {
                d(
                  'ignoring reload-renderers from a superseded watch subprocess generation',
                );
                return;
              }
              this.devLifecycle.reloadCurrentServers({
                type: 'full-reload',
              });
            },
          );
          this.devLifecycle.addWatcher(target, generation, child);
          try {
            await firstBuild;
          } catch (err) {
            // A watcher whose first build failed will exit on its own, but it
            // may still be alive when listr2 reports the failure. Remove and
            // kill it explicitly so the outer preStart rollback cannot miss
            // it, and no watcher is ever orphaned by a validation error.
            await this.devLifecycle.removeWatcher(child);
            throw err;
          }
        },
      })),
      {
        concurrent: this.config.concurrent ?? true,
        // A failed first build must reject the listr run so preStart rolls the
        // whole launch back instead of starting the app against missing
        // bundles.
        exitOnError: true,
      },
    );
  };

  // Renderer process
  buildRenderer = async (task?: ForgeListrTask<any>) => {
    if (this.isProd) {
      const targets = this.config.renderer
        .map((spec, index) => ({ spec, index }))
        .filter(({ spec }) => spec.config);
      return task?.newListr(
        targets.map(({ spec, index }) => ({
          title: `Building ${styleText('green', spec.name)}`,
          task: async (_ctx, subtask) => {
            await spawnViteBuild(
              this.serializableConfig,
              'renderer',
              index,
              this.projectDir,
            );
            subtask.title = `Built target ${styleText('dim', spec.name)}`;
          },
        })),
        {
          concurrent: this.config.concurrent ?? true,
          exitOnError: true,
        },
      );
    }

    const rendererConfigs = await this.configGenerator.getRendererConfig();
    return task?.newListr(
      rendererConfigs.map((userConfig) => ({
        task: async (_ctx, subtask) => {
          await vite.build({
            configFile: false,
            logLevel: 'error',
            ...userConfig,
          });
          subtask.title = `Built target ${styleText('dim', path.basename(userConfig.build?.outDir ?? ''))}`;
        },
      })),
      {
        concurrent: this.config.concurrent ?? true,
      },
    );
  };

  /**
   * Builds the two-phase preStart task list. Kept as a typed helper so the
   * lifecycle wiring stays in one place.
   *
   * The task bodies return the nested Listr unchanged: listr2 only runs a
   * nested task list when its task resolves to the Listr instance, so merely
   * awaiting it would silently skip it. Every phase carries a rollback that
   * tears down every resource the launch started, which is how a
   * config-validation error or a failed first build leaves no listening port
   * or orphaned watcher behind. `stopAll` is idempotent, so both phases
   * rolling back is harmless.
   */
  private createPreStartTasks<Ctx = never>(
    task: ForgeListrTask<Ctx> | null,
    launchServers: (subtask: ForgeListrTask<Ctx>) => Promise<unknown>,
    buildBundles: (subtask: ForgeListrTask<Ctx>) => Promise<unknown>,
  ) {
    const rollback = async () => {
      // The launch failed before the app spawned, so release the one-shot
      // guard; otherwise a later `start()` in the same process would be a
      // silent no-op.
      VitePlugin.alreadyStarted = false;
      await this.devLifecycle.stopAll();
    };
    return task?.newListr(
      [
        {
          title: 'Launching Vite dev servers for renderer process code...',
          task: async (_ctx, subtask) => {
            const result = await launchServers(subtask);
            subtask.title =
              'Launched Vite dev servers for renderer process code';
            return result;
          },
          rollback,
          rendererOptions: {
            persistentOutput: true,
            timer: { ...PRESET_TIMER },
          },
        },
        // The main process depends on the `server.port` of the renderer process, so the renderer process is run first.
        {
          title: 'Building main process and preload bundles...',
          task: async (_ctx, subtask) => {
            const result = await buildBundles(subtask);
            subtask.title = 'Built main process and preload bundles';
            return result;
          },
          rollback,
          rendererOptions: {
            persistentOutput: true,
            timer: { ...PRESET_TIMER },
          },
        },
      ],
      // Fail the whole launch on the first failed phase so its rollback runs
      // and the error keeps propagating instead of starting the app.
      { concurrent: false, exitOnError: true },
    );
  }

  launchRendererDevServers = async (task?: ForgeListrTask<any>) => {
    const rendererConfigs = await this.configGenerator.getRendererConfig();
    return task?.newListr(
      rendererConfigs.map((userConfig, index) => ({
        title: `Target ${styleText('cyan', path.basename(userConfig.build?.outDir ?? ''))}`,
        task: async (_ctx, subtask) => {
          // Each renderer target owns a generation. A server created here is
          // only ever reached by callbacks matching its generation, so once a
          // target is restarted its old server can no longer fan out reloads.
          const target = `renderer:${index}`;
          const generation = this.devLifecycle.nextGeneration(target);

          let viteDevServer: vite.ViteDevServer | undefined;
          try {
            viteDevServer = await vite.createServer({
              configFile: false,
              ...userConfig,
            });
            await viteDevServer.listen();
          } catch (err) {
            // `listen()` can reject after `createServer` succeeded, leaving an
            // http server bound. Close whatever came up before the outer
            // rollback runs, so no port survives a failed launch. When
            // `createServer` itself rejects there is nothing to close.
            await closeQuietly(viteDevServer);
            throw err;
          }

          const urls = getServerURLs(viteDevServer.resolvedUrls!);
          subtask.output = urls;

          this.devLifecycle.addServer(target, generation, viteDevServer);

          if (viteDevServer.httpServer) {
            // Make sure that `getDefines` in VitePlugin.ts gets the correct `server.port`. (#3198)
            const addressInfo = viteDevServer.httpServer.address();
            const isAddressInfo = (
              x: AddressInfo | string | null,
            ): x is AddressInfo =>
              typeof x === 'object' ? typeof x?.address === 'string' : false;

            if (isAddressInfo(addressInfo)) {
              userConfig.server ??= {};
              userConfig.server.port = addressInfo.port;
            }
          }
        },
        rendererOptions: {
          persistentOutput: true,
        },
      })),
      // A server that fails to start must reject through every enclosing list
      // so preStart rolls back the servers that already came up.
      { exitOnError: true },
    );
  };

  exitHandler = (
    options: { cleanup?: boolean; exit?: boolean },
    err?: Error,
  ): void => {
    d('handling process exit with:', options);
    if (options.cleanup) {
      // The `process.on('exit')` path cannot await, so teardown is fired
      // without waiting here. `stopAll` empties the registries up front, so a
      // second call (SIGINT racing the app's exit) is a no-op and every
      // resource is torn down exactly once.
      this.devLifecycle.stopAll().catch((stopErr) => {
        if (stopErr) console.error(stopErr);
      });
    }
    if (err) console.error(err.stack);
    if (options.exit) process.exit(0);
  };
}

async function closeQuietly(
  server: vite.ViteDevServer | undefined,
): Promise<void> {
  if (!server) return;
  try {
    await server.close();
  } catch (err) {
    d('failed to close a partially started dev server:', err);
  }
}

/**
 * Get a string for Vite's printServerUrls function without actually printing it.
 * Allows us to set `task.output` to that value without having to pass a custom logger into Vite.
 * @see https://github.com/vitejs/vite/blob/42233d39674be808a6a1a79f1a6e44ed23ba0d61/packages/vite/src/node/logger.ts#L168-L188
 */
function getServerURLs(urls: vite.ResolvedServerUrls) {
  let output = '';
  const colorUrl = (url: string) =>
    styleText(
      'cyan',
      url.replace(/:(\d+)\//, (_, port) => `:${styleText('bold', port)}/`),
    );
  for (const url of urls.local) {
    output += `  ${styleText('green', '➜')}  ${styleText('bold', 'Local')}:   ${colorUrl(url)}`;
  }
  for (const url of urls.network) {
    output += `  \n${styleText('green', '➜')}  ${styleText('bold', 'Network')}: ${colorUrl(url)}`;
  }
  if (urls.network.length === 0) {
    output +=
      styleText(
        'dim',
        `  \n${styleText('green', '➜')}  ${styleText('bold', 'Network')}: use `,
      ) +
      styleText('bold', '--host') +
      styleText('dim', ' to expose');
  }

  return output;
}

export { VitePlugin, VitePluginConfig };
export type {
  VitePluginBuildConfig,
  VitePluginRendererConfig,
} from './Config.ts';
