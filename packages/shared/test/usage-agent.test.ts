import { describe, expect, it } from 'vitest';
import { AGY_WINDOW_PREFIX, limitAgent } from '../src/model.js';

describe('limitAgent', () => {
  it('janela com prefixo agy: é do Antigravity; o resto é do Claude', () => {
    const base = { label: '5h', usedPct: 1, seenAt: 1 };
    expect(AGY_WINDOW_PREFIX).toBe('agy:');
    expect(limitAgent({ ...base, window: 'agy:pro:5h' })).toBe('antigravity');
    expect(limitAgent({ ...base, window: 'five_hour' })).toBe('claude');
  });
});
