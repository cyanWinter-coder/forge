import { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';

import debug from 'debug';

const d = debug('electron-forge:cancellation');

/**
 * Why a cancellation generation is being terminated.
 *
 * @internal
 */
export interface CancellationReason {
  /**
   * The signal that cancelled the command. Forwarded to the tracked child
   * processes so they shut down as if the terminal had signalled them
   * directly. Defaults to `SIGTERM`.
   */
  signal?: NodeJS.Signals;
}

/**
 * How long {@link CancellationGeneration.terminate} waits for a tracked child
 * process to close after being signalled. A child that ignores the signal
 * must not keep the CLI alive forever.
 */
const CHILD_CLOSE_TIMEOUT_MS = 5_000;

/**
 * The resources one command invocation (`start`, `package`, …) has to tear
 * down when it is cancelled: the child processes it spawned and the
 * temporary output directories it created. Binding them to a single
 * generation means one Ctrl+C removes all of them, the teardown runs exactly
 * once however many signals arrive, and a later command never inherits — or
 * re-triggers — a previous command's cancellation.
 *
 * @internal
 */
export class CancellationGeneration {
  private readonly children = new Set<ChildProcess>();

  private readonly directories = new Set<string>();

  private termination: Promise<void> | null = null;

  /**
   * Whether {@link terminate} has been called. Resources tracked after this
   * point are torn down immediately, so nothing new can slip past an
   * in-flight cancellation.
   */
  get terminated(): boolean {
    return this.termination !== null;
  }

  /**
   * Adds a child process to the generation: it is signalled when the
   * generation terminates, and forgotten again once it closes. Returns the
   * child for call-site convenience.
   */
  trackProcess<T extends ChildProcess>(child: T): T {
    if (this.terminated) {
      d('generation is already terminating, killing the new child now');
      child.kill('SIGTERM');
      return child;
    }
    this.children.add(child);
    child.once('close', () => {
      this.children.delete(child);
    });
    return child;
  }

  /**
   * Adds a temporary output directory to the generation: it is removed when
   * the generation terminates. Call {@link untrackDirectory} once the
   * directory has been consumed — moved into its final location, say — so a
   * late cancellation cannot delete output the command has already produced.
   */
  trackDirectory(dir: string): void {
    if (this.terminated) {
      void removeDirectory(dir);
      return;
    }
    this.directories.add(dir);
  }

  /**
   * Removes a directory previously passed to {@link trackDirectory}.
   */
  untrackDirectory(dir: string): void {
    this.directories.delete(dir);
  }

  /**
   * Tears the generation down: signals every tracked child process and
   * removes every tracked temporary directory. Runs only once — repeat
   * calls, whether from a second Ctrl+C or SIGINT followed by SIGTERM,
   * return the same promise.
   */
  terminate(reason: CancellationReason = {}): Promise<void> {
    if (this.termination) {
      d('generation is already terminating, ignoring the extra request');
      return this.termination;
    }
    const signal = reason.signal ?? 'SIGTERM';
    d('terminating generation (signal: %s)', signal);
    this.termination = this.runTermination(signal);
    return this.termination;
  }

  private async runTermination(signal: NodeJS.Signals): Promise<void> {
    const closes: Promise<unknown>[] = [];
    for (const child of this.children) {
      if (child.exitCode != null || child.signalCode != null) continue;
      // `events.once` rejects if the child errors while we wait; a child
      // that failed to spawn still closes, and either way teardown continues.
      closes.push(once(child, 'close').catch(() => undefined));
      child.kill(signal);
    }
    this.children.clear();

    if (closes.length > 0) {
      let timeout: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.all(closes),
        new Promise<void>((resolve) => {
          timeout = setTimeout(resolve, CHILD_CLOSE_TIMEOUT_MS);
        }),
      ]);
      clearTimeout(timeout);
    }

    await Promise.all([...this.directories].map(removeDirectory));
    this.directories.clear();
  }
}

async function removeDirectory(dir: string): Promise<void> {
  try {
    await fs.rm(dir, { recursive: true, force: true });
    d('removed tracked directory %s', dir);
  } catch (err) {
    // Cleanup must never mask the reason the command is exiting.
    d('failed to remove tracked directory %s', dir, err);
  }
}

// A single slot rather than a stack: commands do not nest, and a command
// that starts while another is still winding down supersedes the previous
// generation rather than tearing it down twice.
let activeGeneration: CancellationGeneration | null = null;

/**
 * Starts a new cancellation generation and makes it the active one,
 * superseding any previous generation. Called by each command (`start`,
 * `package`, …) as it begins.
 *
 * @internal
 */
export function beginCancellationGeneration(): CancellationGeneration {
  const generation = new CancellationGeneration();
  if (activeGeneration) {
    d('superseding the previous cancellation generation');
  }
  activeGeneration = generation;
  return generation;
}

/**
 * The generation the currently running command is bound to, if any.
 *
 * @internal
 */
export function getActiveCancellationGeneration(): CancellationGeneration | null {
  return activeGeneration;
}

/**
 * Terminates the active generation, if there is one, and clears the slot so
 * a later cancellation has nothing to tear down a second time. Resolves once
 * the teardown — children signalled and reaped, temporary directories
 * removed — has finished. Returns whether there was anything to cancel.
 *
 * @internal
 */
export async function cancelActiveGeneration(
  reason: CancellationReason = {},
): Promise<boolean> {
  const generation = activeGeneration;
  if (!generation) {
    d('no active cancellation generation');
    return false;
  }
  activeGeneration = null;
  await generation.terminate(reason);
  return true;
}
