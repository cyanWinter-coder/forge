import { cancelActiveGeneration } from '@electron-forge/core-utils/cancellation';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock(import('@electron-forge/core-utils/cancellation'), () => ({
  cancelActiveGeneration: vi.fn().mockResolvedValue(true),
}));

// Importing terminate.ts registers process-level handlers, so each test
// re-imports a fresh copy and every listener it adds is removed afterwards.
describe('terminate', () => {
  const watchedEvents = [
    'SIGINT',
    'SIGTERM',
    'unhandledRejection',
    'uncaughtException',
  ] as const;
  let listenersBefore: Map<string, Function[]>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetModules();
    listenersBefore = new Map(
      watchedEvents.map((event) => [event, process.listeners(event)]),
    );
    exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    for (const event of watchedEvents) {
      const before = listenersBefore.get(event)!;
      for (const listener of process.listeners(event)) {
        if (!before.includes(listener)) process.removeListener(event, listener);
      }
    }
  });

  const importAndGetHandler = async (signal: 'SIGINT' | 'SIGTERM') => {
    const before = process.listeners(signal);
    await import('../../src/util/terminate');
    const added = process
      .listeners(signal)
      .filter((listener) => !before.includes(listener));
    expect(added).toHaveLength(1);
    return added[0];
  };

  it('cancels the active generation and exits 130 on SIGINT', async () => {
    const handler = await importAndGetHandler('SIGINT');

    handler();

    expect(cancelActiveGeneration).toHaveBeenCalledWith({ signal: 'SIGINT' });
    await vi.waitFor(() => {
      expect(exitSpy).toHaveBeenCalledWith(130);
    });
  });

  it('cancels the active generation and exits 143 on SIGTERM', async () => {
    const handler = await importAndGetHandler('SIGTERM');

    handler();

    expect(cancelActiveGeneration).toHaveBeenCalledWith({ signal: 'SIGTERM' });
    await vi.waitFor(() => {
      expect(exitSpy).toHaveBeenCalledWith(143);
    });
  });

  it('forces the exit when a second signal arrives during cleanup', async () => {
    // Cleanup that never settles, as it would while a stubborn child process
    // is still being waited on.
    vi.mocked(cancelActiveGeneration).mockReturnValueOnce(
      new Promise(() => undefined),
    );
    const handler = await importAndGetHandler('SIGINT');

    handler();
    handler();

    expect(exitSpy).toHaveBeenCalledWith(130);
  });
});
