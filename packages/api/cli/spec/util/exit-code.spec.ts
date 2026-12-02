import { describe, expect, it } from 'vitest';

import { exitCodeForSignal } from '../../src/util/exit-code';

describe('exitCodeForSignal', () => {
  it('maps signals to 128 + signal number', () => {
    expect(exitCodeForSignal('SIGINT')).toBe(130);
    expect(exitCodeForSignal('SIGTERM')).toBe(143);
  });
});
