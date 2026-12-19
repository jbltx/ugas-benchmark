// Seeded adversarial YAML texts for the parser stack bound: block maps and sequences, compact forms on
// one line, empty keys, flow collections, document markers, and scalars that look like markers or
// indicators, often repeated far past the nesting limit. The same seed gives the same texts.

/** A small seeded generator (mulberry32), so the corpus is the same on every machine. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PIECES = [
  'a: ', 'k: ', ': ', '- ', '? ', '-\t', '?\t', ':\t', '[', ']', '{', '}', ', ', '---', '...', '--- ', '... ',
  'x', 'a: ---', 'a: ...', '"[" ', "'- ' ", '"]]" ', "'? '", '"a":', '&a ', '*a ', '!t ', '|', '>', '# c', '-', '?', ':',
];

/** One line: an indentation, then a few pieces. */
function line(r: () => number, indent: number): string {
  let s = ' '.repeat(indent);
  const n = 1 + Math.floor(r() * 6);
  for (let i = 0; i < n; i++) s += PIECES[Math.floor(r() * PIECES.length)];
  return s;
}

/** `count` texts from `seed`. */
export function corpus(seed: number, count: number): string[] {
  const r = rng(seed);
  const out: string[] = [];
  for (let c = 0; c < count; c++) {
    const lines: string[] = [];
    const kind = Math.floor(r() * 4);
    if (kind === 0) {
      // Random lines at random indents.
      const n = 1 + Math.floor(r() * 80);
      for (let i = 0; i < n; i++) lines.push(line(r, Math.floor(r() * 12)));
    } else if (kind === 1) {
      // One template repeated, each copy indented a step more, a step less, or at the same column.
      const tpl = line(r, 0);
      const step = Math.floor(r() * 3) - (r() < 0.2 ? 1 : 0);
      const n = 20 + Math.floor(r() * 200);
      for (let i = 0; i < n; i++) lines.push(' '.repeat(Math.max(0, i * step)) + tpl);
    } else if (kind === 2) {
      // One line holding many pieces: compact forms, empty keys, open brackets.
      const n = 20 + Math.floor(r() * 300);
      let s = '';
      for (let i = 0; i < n; i++) s += PIECES[Math.floor(r() * PIECES.length)];
      lines.push(s);
    } else {
      // A deep part, then a sibling or a document marker that closes it all at once.
      const tpl = line(r, 0);
      const n = 40 + Math.floor(r() * 200);
      for (let i = 0; i < n; i++) lines.push(' '.repeat(i) + tpl);
    }
    if (r() < 0.6) lines.push(['z: 1', '---', '...', '- y', ']', 'x'][Math.floor(r() * 6)]!);
    out.push(lines.join(r() < 0.1 ? '\r\n' : '\n') + '\n');
  }
  return out;
}
