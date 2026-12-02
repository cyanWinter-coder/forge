import { styleText } from 'node:util';

import { cancelActiveGeneration } from '@electron-forge/core-utils/cancellation';

import { exitCodeForSignal } from './exit-code.js';

function redConsoleError(msg: string) {
  console.error(styleText('red', msg));
}

process.on(
  'unhandledRejection',
  (reason: string, promise: Promise<unknown>) => {
    redConsoleError('\nAn unhandled rejection has occurred inside Forge:');
    redConsoleError(reason.toString().trim());
    promise.catch((err: Error) => {
      if ('stack' in err) {
        const usefulStack = err.stack;
        if (usefulStack?.startsWith(reason.toString().trim())) {
          redConsoleError(
            usefulStack.substring(reason.toString().trim().length + 1).trim(),
          );
        }
      }
      process.exit(1);
    });
  },
);

process.on('uncaughtException', (err) => {
  if (err && err.message && err.stack) {
    redConsoleError('\nAn unhandled exception has occurred inside Forge:');
    redConsoleError(err.message);
    redConsoleError(err.stack);
  } else {
    redConsoleError('\nElectron Forge was terminated:');
    redConsoleError(typeof err === 'string' ? err : JSON.stringify(err));
  }
  process.exit(1);
});

let terminating = false;

// Ctrl+C (or SIGTERM) tears down whatever the running command is bound to —
// the Electron app it spawned, the temporary directories packaging is
// writing — exactly once, and the exit code says *signal*, not success.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    // A second signal while cleanup is still running forces the exit.
    if (terminating) {
      process.exit(exitCodeForSignal(signal));
    }
    terminating = true;
    void cancelActiveGeneration({ signal }).finally(() => {
      process.exit(exitCodeForSignal(signal));
    });
  });
}
