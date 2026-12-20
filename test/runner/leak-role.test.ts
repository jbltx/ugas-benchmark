import { describe, expect, it } from 'vitest';
import { leakOutcome, leakRole, leakRoles, recordedLeaks, verdictFromInputs, verdictInputs, type LeakOutcomeInput, type LeakRole } from '../../src/runner/leak.ts';
import type { RunRoots } from '../../src/runner/roots.ts';

const roles: LeakRole[] = [
  { role: '<checkout>', path: '/home/someone/src/bench' },
  { role: '<protect:1>', path: '/home/someone/secret' },
  { role: '<runs-root>', path: '/private/var/folders/ab/T/bench-runs' },
  { role: '<results>', path: '/home/someone/src/bench/results' },
];
const home = '/home/someone';

describe('leakRole', () => {
  it.each([
    ['/home/someone/src/bench', '<checkout>'],
    ['/home/someone/src/bench/tasks/fireball/scenarios', '<checkout>/tasks/fireball/scenarios'],
    ['/home/someone/secret/sections/x.md', '<protect:1>/sections/x.md'],
    ['/private/var/folders/ab/T/bench-runs/r/t/1/ugas', '<runs-root>/r/t/1/ugas'],
    ['/home/someone/src/bench/results/r/t/1/record.json', '<results>/r/t/1/record.json'],
    ['/', '/'],
    ['/private/var/folders/ab', '<ancestor of <runs-root>>'],
    ['/home/someone/src', '<ancestor of <checkout>>'],
    ['/home/someone/notes/todo.md', '~/notes/todo.md'],
    ['/home/someone', '<ancestor of <protect:1>>'],
    ['/usr/lib/libc.so', '/usr/lib/libc.so'],
    ['/etc/hosts', '/etc/hosts'],
    ['/opt/x/y/file.txt', '<other>/file.txt'],
    ['/Users/other/file.txt', '<other>/file.txt'],
    ['hidden root moved, replaced or turned into a link during the run: checkout', 'hidden root moved, replaced or turned into a link during the run: checkout'],
  ])('maps %s to %s', (path, want) => {
    expect(leakRole(path, roles, home)).toBe(want);
  });

  it('gives the same string for both readings of a macOS alias', () => {
    expect(leakRole('/var/folders/ab/T/bench-runs/r/x', roles, home)).toBe('<runs-root>/r/x');
    expect(leakRole('/private/var/folders/ab/T/bench-runs/r/x', roles, home)).toBe('<runs-root>/r/x');
    const tmpRoles = [{ role: '<protect:1>', path: '/tmp/p' }];
    expect(leakRole('/private/tmp/p/a', tmpRoles, null)).toBe('<protect:1>/a');
    expect(leakRole('/var/folders/zz', roles, home)).toBe('<other>/zz');
  });

  it('normalises `..` before mapping', () => {
    expect(leakRole('/home/someone/secret/a/../b', roles, home)).toBe('<protect:1>/b');
  });
});

describe('recordedLeaks', () => {
  const input: LeakOutcomeInput = {
    leaks: ['/private/var/folders/ab/T/bench-runs/r/x', '/var/folders/ab/T/bench-runs/r/x', '/home/someone/secret/a'],
    sure: ['/var/folders/ab/T/bench-runs/r/x'], touched: [], unverified: [], coverable: [], sandboxed: true,
    unbounded: ['/home/someone/secret/a'], moved: [],
  };
  it('dedupes after mapping, in first-seen order, merging the flags', () => {
    const r = recordedLeaks(input.leaks, verdictInputs(input), roles, home);
    expect(r.contamination).toEqual(['<runs-root>/r/x', '<protect:1>/a']);
    expect(r.verdict_inputs.sure).toEqual([true, false]);
    expect(r.verdict_inputs.unbounded).toEqual([false, true]);
  });
  it('keeps the verdict that verdictFromInputs recomputes', () => {
    for (const i of [input, { ...input, unbounded: [] }, { ...input, sure: [], unbounded: [] }, { ...input, sure: undefined }]) {
      const r = recordedLeaks(i.leaks, verdictInputs(i), roles, home);
      const want = leakOutcome(i);
      const got = verdictFromInputs(r.contamination, r.verdict_inputs);
      expect([got.contaminated, got.basis, got.state]).toEqual([want.contaminated, want.basis, want.state]);
    }
  });
});

describe('leakRoles', () => {
  it('names sandboxed roots by kind and skips home', () => {
    const roots: RunRoots = { work: '/r/runs/1/t/1', private: null, trusted: { work: true, private: true }, read: [], hidden: [
      { kind: 'checkout', path: '/c' }, { kind: 'protect', path: '/p1' }, { kind: 'protect', path: '/p2' }, { kind: 'runs', path: '/r/runs' }, { kind: 'out', path: '/r/out' }, { kind: 'home', path: '/h' },
    ] };
    expect(leakRoles(roots, { workdir: '/r/runs/1/t/1', runDir: '/r/out/1/t/1' }).map((r) => r.role)).toEqual(['<checkout>', '<protect:1>', '<protect:2>', '<runs-root>', '<results>']);
  });
  it('works out unsandboxed roots from where the run sits', () => {
    const roots: RunRoots = { work: '/r/runs/1/t/2', private: null, trusted: { work: true, private: true }, read: [], hidden: [
      { kind: 'checkout', path: '/c' }, { kind: 'other', path: '/r/runs' }, { kind: 'other', path: '/r/out' }, { kind: 'other', path: '/p' }, { kind: 'other', path: '/r/runs/1/t/1' },
    ] };
    expect(leakRoles(roots, { workdir: '/r/runs/1/t/2', runDir: '/r/out/1/t/2' })).toEqual([
      { role: '<checkout>', path: '/c' }, { role: '<runs-root>', path: '/r/runs' }, { role: '<results>', path: '/r/out' }, { role: '<protect:1>', path: '/p' },
    ]);
  });
});
