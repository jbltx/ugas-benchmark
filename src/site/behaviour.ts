// What one played scenario looked like over time, read from a record's stored scenario result for the
// run page's chart. Pure, and bounded: every list here has a limit, and what a limit leaves out is a
// note. The fields read (`states`, `events`, `replay.scenario`) are the runtime's provisional ones and
// hold names the agent chose (attributes, effects, tags), so every shape is checked and nothing is
// trusted: a scenario this cannot read gives a view with no lanes and a note, never an error.
import { compareStrings } from '../grader/util.ts';
import type { ScenarioResult } from '../result.ts';

/** Most controllers charted in one scenario. */
export const MAX_CHART_CONTROLLERS = 6;
/** Most attribute lanes for one controller. */
export const MAX_CHART_ATTRIBUTES = 6;
/** Most effect, ability and tag lanes for one controller. */
export const MAX_CHART_SPANS = 10;
/** Most points of one attribute's line; a longer one stops there. */
export const MAX_CHART_POINTS = 400;
/** Most marks (spans, executions, rejections) in one lane. */
export const MAX_LANE_MARKS = 300;
/** Most scenario steps and checks placed on the chart. */
export const MAX_CHART_STEPS = 60;
/** Most state frames read for one scenario; later ones are not charted. */
export const MAX_CHART_FRAMES = 20_000;
/** Most rows of the values table under a chart. */
export const MAX_FRAME_ROWS = 80;
/** Most names looked at in one state frame, and the longest name shown. */
const MAX_NAMES = 200;
export const MAX_NAME_CHARS = 60;

export interface Point { t: number; v: number }
/** A check's expected value for one attribute, at the time the check is made. */
export interface Expected { t: number; v: number; pass: boolean; index: number }
export interface AttributeLane { name: string; points: Point[]; min: number; max: number; first: number; last: number; expected: Expected[] }
/** A stretch of time something was held: `n` is how many (stacks of an effect, count of a tag). */
export interface Span { from: number; to: number; n: number }
export interface SpanLane { kind: 'effect' | 'ability' | 'tag'; name: string; spans: Span[]; executed: number[]; rejected: number[] }
export interface ControllerView { id: string; attributes: AttributeLane[]; spans: SpanLane[] }
/** One thing the scenario did (apply an effect, activate an ability) at a time. */
export interface StepMark { t: number; label: string }
/** One check: when it was made (null when the scenario gives it no time) and whether it passed. */
export interface CheckMark { index: number; t: number | null; pass: boolean; kind: string }
/** A controller's starting place, for scenarios that place them. */
export interface Placed { id: string; x: number; y: number; team: string | null }
export interface FrameRow { t: number; cells: string[] }
export interface ScenarioView {
  duration: number;
  controllers: ControllerView[];
  steps: StepMark[];
  checks: CheckMark[];
  placed: Placed[];
  /** The values table: one column per charted attribute, then what was active. */
  columns: string[];
  rows: FrameRow[];
  notes: string[];
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const time = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1e9 ? v : null);
const value = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1e15 ? v : null);
/** A name as shown: cut to MAX_NAME_CHARS code points. Still untrusted text: the page escapes it. */
export function shortName(s: string): string {
  const cps = Array.from(s);
  return cps.length <= MAX_NAME_CHARS ? s : `${cps.slice(0, MAX_NAME_CHARS).join('')}…`;
}
/** Numbers as a chart label: at most four significant digits, no exponent for ordinary values. */
export function fmtValue(v: number): string {
  if (Number.isInteger(v) && Math.abs(v) < 1e9) return String(v);
  const a = Math.abs(v);
  if (a >= 1e9 || (a > 0 && a < 1e-3)) return v.toExponential(2);
  return String(Number(v.toPrecision(4)));
}

interface Frame { t: number; controllers: Record<string, unknown> }

/** A lane's key: its kind and name as JSON, so no name can be taken for another kind's. */
const laneKey = (kind: SpanLane['kind'], name: string): string => JSON.stringify([kind, name]);

/** The names of an object's own keys, at most MAX_NAMES, sorted. */
const names = (o: unknown): string[] => (isObject(o) ? Object.keys(o).slice(0, MAX_NAMES).sort(compareStrings) : []);

/**
 * The view of one scenario result. `duration` is the scenario's own when it gives one, otherwise the
 * last time seen. Lanes are chosen in a fixed order: what a check names first, then what changes, by name.
 */
export function scenarioView(s: ScenarioResult): ScenarioView {
  const notes: string[] = [];
  const raw = s as Record<string, unknown>;
  const scenario = isObject(raw.replay) && isObject(raw.replay.scenario) ? raw.replay.scenario : {};
  const allFrames = Array.isArray(raw.states) ? raw.states : [];
  const frames: Frame[] = [];
  for (const f of allFrames.slice(0, MAX_CHART_FRAMES)) {
    if (!isObject(f) || !isObject(f.controllers)) continue;
    const t = time(f.at);
    if (t !== null && (frames.length === 0 || t >= frames[frames.length - 1].t)) frames.push({ t, controllers: f.controllers });
  }
  if (allFrames.length > MAX_CHART_FRAMES) notes.push(`the chart reads the first ${MAX_CHART_FRAMES} of ${allFrames.length} state frames (limit MAX_CHART_FRAMES)`);
  const events = Array.isArray(raw.events) ? raw.events.filter(isObject) : [];
  const lastSeen = Math.max(0, ...frames.slice(-1).map((f) => f.t), ...events.slice(-1).map((e) => time(e.at) ?? 0));
  const duration = Math.max(time(scenario.duration) ?? 0, lastSeen);

  // When each check is made: its own `at`, or the time of the scenario step it names (`after`, `id`).
  const timeline = Array.isArray(scenario.timeline) ? scenario.timeline.filter(isObject) : [];
  const stepTime = new Map<string, number>();
  for (const st of timeline) { const t = time(st.at); if (typeof st.id === 'string' && t !== null && !stepTime.has(st.id)) stepTime.set(st.id, t); }
  const expect = Array.isArray(scenario.expect) ? scenario.expect : [];
  const checks: CheckMark[] = [];
  /** By controller id, then attribute name: the expected values the checks give. */
  const expected = new Map<string, Map<string, Expected[]>>();
  const checkedTags = new Map<string, Set<string>>();
  s.checks.forEach((c, i) => {
    const e = isObject(expect[i]) ? (expect[i] as Record<string, unknown>) : {};
    const ref = typeof e.after === 'string' ? e.after : typeof e.id === 'string' ? e.id : null;
    const t = time(e.at) ?? (ref === null ? null : stepTime.get(ref) ?? null);
    const pass = c.pass === true;
    if (checks.length < MAX_CHART_STEPS) checks.push({ index: i, t, pass, kind: shortName(String(c.check)) });
    const ctl = typeof e.controller === 'string' ? e.controller : '';
    if (t !== null && isObject(e.current)) {
      for (const name of names(e.current)) {
        const v = value(e.current[name]);
        if (v === null) continue;
        const byName = expected.get(ctl) ?? new Map<string, Expected[]>();
        expected.set(ctl, byName);
        const list = byName.get(name) ?? [];
        byName.set(name, list);
        if (list.length < MAX_CHART_STEPS) list.push({ t, v, pass, index: i });
      }
    }
    if (isObject(e.tags)) { const set = checkedTags.get(ctl) ?? new Set<string>(); checkedTags.set(ctl, set); for (const n of names(e.tags)) set.add(n); }
  });
  if (s.checks.length > MAX_CHART_STEPS) notes.push(`the chart places the first ${MAX_CHART_STEPS} of ${s.checks.length} checks (limit MAX_CHART_STEPS); the table below lists them`);

  const steps: StepMark[] = [];
  for (const st of timeline) {
    const t = time(st.at);
    if (t === null) continue;
    if (steps.length >= MAX_CHART_STEPS) { notes.push(`the chart places the first ${MAX_CHART_STEPS} of ${timeline.length} scenario steps (limit MAX_CHART_STEPS)`); break; }
    const verb = ['apply', 'activate', 'remove', 'cancel', 'grant', 'set'].find((k) => typeof st[k] === 'string');
    const who = typeof st.controller === 'string' && st.controller !== '' ? `${shortName(st.controller)}: ` : '';
    const target = typeof st.target === 'string' ? ` on ${shortName(st.target)}` : '';
    steps.push({ t, label: verb === undefined ? `${who}step` : `${who}${verb} ${shortName(st[verb] as string)}${target}` });
  }

  // Controllers in the scenario's own order when it lists them, otherwise by id.
  const pack = isObject(scenario.pack) ? scenario.pack : {};
  const listed = Array.isArray(pack.controllers) ? pack.controllers.filter(isObject) : [];
  const seen = new Set<string>();
  for (const f of frames.slice(0, 1)) for (const id of names(f.controllers)) seen.add(id);
  const order = [...listed.flatMap((c) => (typeof c.id === 'string' && seen.has(c.id) ? [c.id] : [])), ...[...seen].sort(compareStrings)].filter((id, i, a) => a.indexOf(id) === i);
  if (order.length > MAX_CHART_CONTROLLERS) notes.push(`the chart shows ${MAX_CHART_CONTROLLERS} of ${order.length} controllers (limit MAX_CHART_CONTROLLERS)`);

  const controllers: ControllerView[] = order.slice(0, MAX_CHART_CONTROLLERS).map((id) => {
    const mine = frames.flatMap((f) => (isObject(f.controllers[id]) ? [{ t: f.t, c: f.controllers[id] as Record<string, unknown> }] : []));
    const want = expected.get(id) ?? new Map<string, Expected[]>();
    // Attributes: the step line of `current`, kept only where the value changes.
    const attrs: AttributeLane[] = [];
    for (const name of names(mine[0]?.c.current)) {
      const points: Point[] = [];
      let cutAt: number | null = null;
      for (const f of mine) {
        const v = isObject(f.c.current) ? value(f.c.current[name]) : null;
        if (v === null || (points.length > 0 && points[points.length - 1].v === v)) continue;
        if (points.length >= MAX_CHART_POINTS) { cutAt = f.t; break; }
        points.push({ t: f.t, v });
      }
      const exp = want.get(name) ?? [];
      if (points.length === 0 || (points.length < 2 && exp.length === 0)) continue;
      if (cutAt !== null) notes.push(`${shortName(name)}: the line stops at ${fmtValue(cutAt)} s, after ${MAX_CHART_POINTS} changes (limit MAX_CHART_POINTS)`);
      const all = [...points.map((p) => p.v), ...exp.map((e) => e.v)];
      attrs.push({ name, points, min: Math.min(...all), max: Math.max(...all), first: points[0].v, last: points[points.length - 1].v, expected: exp });
    }
    // Checked attributes first, then the others, each by name.
    attrs.sort((a, b) => Number(b.expected.length > 0) - Number(a.expected.length > 0) || compareStrings(a.name, b.name));
    if (attrs.length > MAX_CHART_ATTRIBUTES) notes.push(`${id === '' ? '' : `${shortName(id)}: `}${attrs.length - MAX_CHART_ATTRIBUTES} more attributes change and are not charted (limit MAX_CHART_ATTRIBUTES)`);

    // Effects and abilities held, and tags counted, as stretches of time between frames.
    const lanes = new Map<string, SpanLane>();
    const counts = (f: Record<string, unknown>): Map<string, number> => {
      const m = new Map<string, number>();
      const add = (k: string, n: number) => { if (n > 0 && m.size < MAX_NAMES * 3) m.set(k, (m.get(k) ?? 0) + n); };
      if (Array.isArray(f.effects)) for (const e of f.effects.slice(0, MAX_NAMES)) if (typeof e === 'string') add(laneKey('effect', e), 1);
      if (Array.isArray(f.abilities)) for (const a of f.abilities.slice(0, MAX_NAMES)) if (isObject(a) && typeof a.ability === 'string' && a.active === true) add(laneKey('ability', a.ability), 1);
      for (const tag of names(f.tags)) add(laneKey('tag', tag), value((f.tags as Record<string, unknown>)[tag]) ?? 0);
      return m;
    };
    const openSpans = new Map<string, Span>();
    const close = (key: string, to: number) => {
      const sp = openSpans.get(key);
      if (sp === undefined) return;
      openSpans.delete(key);
      const [kind, name] = JSON.parse(key) as [SpanLane['kind'], string];
      const lane = lanes.get(key) ?? { kind, name, spans: [], executed: [], rejected: [] };
      lanes.set(key, lane);
      if (lane.spans.length < MAX_LANE_MARKS) lane.spans.push({ ...sp, to });
    };
    for (const f of mine) {
      const now = counts(f.c);
      for (const [key, sp] of [...openSpans]) if ((now.get(key) ?? 0) !== sp.n) close(key, f.t);
      for (const [key, n] of now) if (!openSpans.has(key)) openSpans.set(key, { from: f.t, to: f.t, n });
    }
    for (const key of [...openSpans.keys()]) close(key, duration);
    let dropped = 0;
    for (const e of events) {
      const t = time(e.at);
      if (t === null || (typeof e.controller === 'string' ? e.controller : '') !== id || typeof e.effect !== 'string') continue;
      if (e.event !== 'executed' && e.event !== 'rejected') continue;
      const key = laneKey('effect', e.effect);
      const lane = lanes.get(key) ?? { kind: 'effect' as const, name: e.effect, spans: [], executed: [], rejected: [] };
      lanes.set(key, lane);
      const list = e.event === 'executed' ? lane.executed : lane.rejected;
      if (list.length < MAX_LANE_MARKS) list.push(t); else dropped += 1;
    }
    if (dropped > 0) notes.push(`${dropped} effect executions are not drawn (limit MAX_LANE_MARKS a lane)`);
    const tagsWanted = checkedTags.get(id) ?? new Set<string>();
    const rank = (l: SpanLane) => (l.kind === 'effect' ? 0 : l.kind === 'ability' ? 1 : tagsWanted.has(l.name) ? 2 : 3);
    const spans = [...lanes.values()].sort((a, b) => rank(a) - rank(b) || compareStrings(a.name, b.name));
    if (spans.length > MAX_CHART_SPANS) notes.push(`${id === '' ? '' : `${shortName(id)}: `}${spans.length - MAX_CHART_SPANS} more effects, abilities or tags are not charted (limit MAX_CHART_SPANS)`);
    return { id, attributes: attrs.slice(0, MAX_CHART_ATTRIBUTES), spans: spans.slice(0, MAX_CHART_SPANS) };
  });

  const placed: Placed[] = [];
  for (const c of listed.slice(0, MAX_CHART_CONTROLLERS)) {
    const p = Array.isArray(c.position) ? c.position : [];
    const [x, y] = [value(p[0]), value(p[1])];
    if (typeof c.id === 'string' && x !== null && y !== null) placed.push({ id: c.id, x, y, team: typeof c.team === 'string' ? c.team : null });
  }

  // The values table: each frame where a charted value differs from the frame before.
  const columns = controllers.flatMap((c) => c.attributes.map((a) => (c.id === '' ? a.name : `${c.id}: ${a.name}`)));
  const rows: FrameRow[] = [];
  let changes = 0;
  let before = '';
  for (const f of frames) {
    const cells = controllers.flatMap((c) => {
      const st = isObject(f.controllers[c.id]) ? (f.controllers[c.id] as Record<string, unknown>) : {};
      return c.attributes.map((a) => { const v = isObject(st.current) ? value(st.current[a.name]) : null; return v === null ? '' : fmtValue(v); });
    });
    const active = controllers.flatMap((c) => {
      const held = c.spans.filter((l) => l.spans.some((sp) => sp.from <= f.t && (f.t < sp.to || (sp.to === duration && f.t <= sp.to)))).map((l) => shortName(l.name));
      return held.length === 0 ? [] : [`${c.id === '' ? '' : `${shortName(c.id)}: `}${held.join(', ')}`];
    }).join('; ');
    const key = JSON.stringify([cells, active]);
    if (key === before) continue;
    before = key;
    changes += 1;
    if (rows.length < MAX_FRAME_ROWS) rows.push({ t: f.t, cells: [...cells, active] });
  }
  if (changes > MAX_FRAME_ROWS) notes.push(`the values table shows the first ${MAX_FRAME_ROWS} of ${changes} changes (limit MAX_FRAME_ROWS)`);
  if (frames.length === 0) notes.push('this record holds no state frames for the scenario, so there is nothing to chart');
  return { duration, controllers, steps, checks, placed, columns: [...columns, 'Held (effects, abilities, tags)'], rows, notes };
}
