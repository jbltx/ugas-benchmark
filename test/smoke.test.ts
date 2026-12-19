import { describe, expect, it } from 'vitest';
import { VERSION, bundle, checkReferences } from '@ugas/spec';

describe('@ugas/spec', () => {
  it('is pinned to 1.0.0-draft.25', () => {
    expect(VERSION).toBe('1.0.0-draft.25');
  });

  it('exports bundle and checkReferences', () => {
    expect(bundle).toBeDefined();
    expect(typeof checkReferences).toBe('function');
  });
});
