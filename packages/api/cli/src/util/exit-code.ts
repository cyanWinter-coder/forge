import { constants } from 'node:os';

/**
 * The exit code a command terminated by `signal` should report: the shell
 * convention of 128 + the signal number (130 for SIGINT, 143 for SIGTERM),
 * so a terminated command is distinguishable from both success (0) and a
 * regular failure (1).
 */
export function exitCodeForSignal(signal: NodeJS.Signals): number {
  return 128 + constants.signals[signal];
}
