// The allow-list proxy one agent run talks through in the "proxied" network mode. It lives in the runner's
// own process, listens on loopback on a port the operating system picks, and answers only
// `CONNECT host:port` for a pair the allow list names exactly. It never reads or keeps a header or a payload:
// what goes through an allowed tunnel is opaque bytes, counted and passed on. It resolves the name itself,
// refuses a name when any answer is special-purpose or this machine's own, and dials only the addresses it checked.
// One proxy per run: its log belongs to that run. It is registered for interrupt cleanup the moment it listens.
import { lookup } from 'node:dns/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { connect, isIP, type Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import type { Duplex } from 'node:stream';
import { trackCloser } from './interrupt.ts';
import { addressProblem, allowed, recordedHost, type AllowList, type ProxyLogEntry } from './network.ts';

export interface ProxyOptions {
  allow: Pick<AllowList, 'entries'>;
  /** Tunnels open at once; one more is refused with 503. */
  maxTunnels?: number;
  /** A tunnel or connection with no byte either way for this long is closed. Longer than Claude Code's 300 s stream watchdogs. */
  idleMs?: number;
  /** The most the proxy waits for an upstream connection, every address tried included. */
  connectTimeoutMs?: number;
  /**
   * Test seams, never set by the CLI: how a name resolves, which addresses are refused, this machine's own
   * addresses (read again for every CONNECT), and how an address is dialled.
   */
  resolve?: (host: string) => Promise<string[]>;
  addressCheck?: (address: string) => string | null;
  localAddresses?: () => string[];
  dial?: (address: string, port: number) => Socket;
}

/** What the proxy still holds open: sockets (client and upstream), tunnel slots, upstream sockets, timers. */
export interface ProxyHandles { sockets: number; tunnels: number; upstreams: number; timers: number }

export interface RunProxy {
  /** The port, the same on 127.0.0.1 and (when the machine has it) ::1. */
  readonly port: number;
  /** `http://127.0.0.1:<port>`: an address, never `localhost`, so nothing has to be resolved to reach it. */
  readonly url: string;
  /** True when ::1 is bound too, so nothing else can take the same port there. */
  readonly ipv6: boolean;
  /** A copy of the log so far, in order. */
  log(): ProxyLogEntry[];
  /** What is still open, from the proxy's own bookkeeping. */
  handles(): ProxyHandles;
  /** Stops listening, destroys every socket it created (pending connections included) and resolves once none is left. Idempotent. */
  close(): Promise<void>;
}

const STATUS: Record<number, string> = { 400: 'Bad Request', 403: 'Forbidden', 405: 'Method Not Allowed', 502: 'Bad Gateway', 503: 'Service Unavailable', 504: 'Gateway Timeout' };

function refuse(sock: Duplex, code: number, reason: string): void {
  const body = `${reason}\n`;
  if (sock.writable) sock.end(`HTTP/1.1 ${code} ${STATUS[code]}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
  else sock.destroy();
}

const defaultLocal = (): string[] => Object.values(networkInterfaces()).flatMap((l) => (l ?? []).map((i) => i.address));

/** The checked answers in dialling order: the first answer's family first, then the two families alternating. */
function interleave(addresses: string[]): string[] {
  const v6 = addresses.filter((a) => isIP(a) === 6);
  const v4 = addresses.filter((a) => isIP(a) !== 6);
  const [x, y] = isIP(addresses[0]!) === 6 ? [v6, v4] : [v4, v6];
  const out: string[] = [];
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) { if (i < x.length) out.push(x[i]!); if (i < y.length) out.push(y[i]!); }
  return out;
}

const defaultResolve = async (host: string): Promise<string[]> => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/** The CONNECT target: `name:port`, nothing else (no brackets, no user info, no path). */
const TARGET = /^([A-Za-z0-9.-]{1,253}):([0-9]{1,5})$/;

function listenOn(server: Server, host: string, port: number): Promise<void> {
  return new Promise((done, fail) => {
    const onError = (e: Error) => { server.off('listening', onListening); fail(e); };
    const onListening = () => { server.off('error', onError); done(); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen({ host, port, exclusive: true });
  });
}

const closeServer = (s: Server): Promise<void> => new Promise((done) => { if (!s.listening) { done(); return; } s.close(() => done()); });

/** Starts one run's proxy. Rejects, leaving nothing open, when it cannot listen. */
export async function startProxy(o: ProxyOptions): Promise<RunProxy> {
  const maxTunnels = o.maxTunnels ?? 32;
  const idleMs = o.idleMs ?? 600_000;
  const connectTimeoutMs = o.connectTimeoutMs ?? 15_000;
  const resolve = o.resolve ?? defaultResolve;
  const localAddresses = o.localAddresses ?? defaultLocal;
  const check = o.addressCheck ?? ((a: string) => addressProblem(a, localAddresses()));
  const dial = o.dial ?? ((address: string, port: number) => connect({ host: address, port }));
  const entries: ProxyLogEntry[] = [];
  // Everything the proxy creates is entered here in the step that creates it, and leaves only when it is gone.
  const sockets = new Set<Duplex>();
  const upstreams = new Set<Duplex>();
  const timers = new Set<NodeJS.Timeout>();
  let tunnels = 0;
  let closed = false;
  let drained: (() => void) | null = null;
  const checkDrained = (): void => { if (closed && sockets.size === 0 && drained !== null) { const d = drained; drained = null; d(); } };

  const note = (host: string, port: number | null, verdict: ProxyLogEntry['verdict'], reason: string): ProxyLogEntry => {
    const e: ProxyLogEntry = { host, port, verdict, reason, bytes_up: 0, bytes_down: 0 };
    entries.push(e);
    return e;
  };
  const own = <T extends Duplex>(s: T): T => {
    sockets.add(s);
    s.on('close', () => { sockets.delete(s); checkDrained(); });
    // A reset or a write after the peer left: the socket is destroyed either way, and nothing is read from the error.
    s.on('error', () => s.destroy());
    if (closed) s.destroy();
    return s;
  };
  const timer = (fn: () => void, ms: number): NodeJS.Timeout => {
    const t = setTimeout(() => { timers.delete(t); fn(); }, ms);
    timers.add(t);
    return t;
  };
  const clear = (t: NodeJS.Timeout | null): void => { if (t !== null) { clearTimeout(t); timers.delete(t); } };

  const onConnect = (req: IncomingMessage, sock: Duplex, head: Buffer): void => {
    const m = TARGET.exec(req.url ?? '');
    if (m === null) {
      const raw = (req.url ?? '').replace(/:[0-9]*$/, '');
      note(raw === '' ? '<invalid>' : recordedHost(raw), null, 'refused', 'malformed CONNECT target');
      refuse(sock, 400, 'malformed CONNECT target: host:port expected');
      return;
    }
    const host = m[1]!.toLowerCase();
    const port = Number(m[2]);
    const shown = recordedHost(host);
    const recPort = port <= 65535 ? port : null;
    if (isIP(host) !== 0 || shown === '<ip literal>') { note(shown, recPort, 'refused', 'IP literal'); refuse(sock, 403, 'refused: IP literals are not allowed, only listed host names'); return; }
    if (!allowed(o.allow, host, port)) { note(shown, recPort, 'refused', 'not on the allow list'); refuse(sock, 403, `refused: ${host}:${port} is not on the allow list`); return; }
    if (tunnels >= maxTunnels) { note(shown, port, 'refused', 'too many tunnels'); refuse(sock, 503, 'refused: too many tunnels open'); return; }
    // The slot is held from here until the client is closed (or answered with a refusal) and no upstream socket is left.
    tunnels += 1;
    const entry = note(shown, port, 'allowed', 'tunnel');
    let up: Socket | null = null;
    let upOpen = false;
    let clientGone = false;
    let settled = false;
    let released = false;
    let deadline: NodeJS.Timeout | null = null;
    const maybeRelease = (): void => {
      if (released || upOpen || !(clientGone || (settled && entry.verdict === 'refused'))) return;
      released = true;
      tunnels -= 1;
      clear(deadline);
    };
    const fail = (code: number, reason: string): void => {
      if (settled) return;
      settled = true;
      clear(deadline);
      entry.verdict = 'refused';
      entry.reason = reason;
      up?.destroy();
      refuse(sock, code, `refused: ${reason}`);
      maybeRelease();
    };
    // The client is read from the start, so a client that leaves while the upstream is pending is seen at once;
    // what it sends before the tunnel is up waits in `early` and goes first.
    const early: Buffer[] = head.length > 0 ? [head] : [];
    let pipeUp: ((d: Buffer) => void) | null = null;
    sock.on('data', (d: Buffer) => { if (pipeUp !== null) pipeUp(d); else early.push(d); });
    sock.on('end', () => { if (pipeUp === null) sock.destroy(); else up?.end(); });
    sock.once('close', () => { clientGone = true; settled = true; clear(deadline); up?.destroy(); maybeRelease(); });
    // One deadline for the whole connection, every address tried included.
    deadline = timer(() => fail(504, 'upstream did not answer in time'), connectTimeoutMs);

    const attempt = (list: string[], i: number): void => {
      if (settled || closed) { maybeRelease(); return; }
      if (i >= list.length) { fail(502, 'upstream connection failed'); return; }
      const u = dial(list[i]!, port);
      up = u;
      upOpen = true;
      upstreams.add(u);
      own(u);
      let connected = false;
      u.once('close', () => {
        upstreams.delete(u);
        upOpen = false;
        if (!connected) attempt(list, i + 1);
        else sock.destroy();
        maybeRelease();
      });
      u.once('connect', () => {
        connected = true;
        if (settled || closed) { u.destroy(); return; }
        settled = true;
        clear(deadline);
        u.setTimeout(idleMs);
        u.on('timeout', () => u.destroy());
        sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        pipeUp = (d: Buffer) => { entry.bytes_up += d.length; if (!u.write(d)) { sock.pause(); u.once('drain', () => sock.resume()); } };
        for (const d of early.splice(0)) pipeUp(d);
        u.on('data', (d: Buffer) => { entry.bytes_down += d.length; });
        u.pipe(sock);
      });
    };

    void resolve(host).then((addresses) => {
      if (settled || closed) { maybeRelease(); return; }
      if (addresses.length === 0) { fail(502, 'name did not resolve'); return; }
      // Every answer must pass: a name with one special-purpose or local answer is refused whole, public answers included.
      for (const a of addresses) { const p = check(a); if (p !== null) { fail(403, `name resolves to a ${p} address`); return; } }
      attempt(interleave(addresses), 0);
    }, () => fail(502, 'name did not resolve'));
  };

  const make = (): Server => {
    const s = createServer();
    s.on('connection', (c: Socket) => { own(c); c.setTimeout(idleMs); c.on('timeout', () => c.destroy()); });
    s.on('connect', onConnect);
    // A plain request or an upgrade: refused before anything of it is read; neither its target nor a header is kept.
    s.on('request', (_req, res) => { note('<not CONNECT>', null, 'refused', 'not a CONNECT request'); res.writeHead(405, { 'Content-Type': 'text/plain', Connection: 'close' }).end('refused: only CONNECT to a listed host is allowed\n'); });
    s.on('upgrade', (_req: IncomingMessage, sock: Duplex) => { note('<not CONNECT>', null, 'refused', 'upgrade request'); refuse(sock, 405, 'refused: only CONNECT to a listed host is allowed'); });
    s.on('clientError', (e: NodeJS.ErrnoException, sock: Duplex) => {
      if (e.code !== 'ECONNRESET') note('<invalid>', null, 'refused', 'malformed request');
      refuse(sock, 400, 'malformed request');
    });
    return s;
  };

  // 127.0.0.1 on a port the system picks, then ::1 on the same port so nothing else can sit there (the
  // profile allows that port on both). Another port is tried when ::1 is taken; a machine without IPv6 keeps 127.0.0.1 only.
  let v4: Server | null = null;
  let v6: Server | null = null;
  let port = 0;
  // Every server made from here on is closed by this one closer, registered before the first one listens.
  const servers: Server[] = [];
  let done: Promise<void> | null = null;
  const closeNow = (): void => {
    if (closed) return;
    closed = true;
    for (const t of timers) clearTimeout(t);
    timers.clear();
    const gone = new Promise<void>((ok) => { drained = ok; });
    done = Promise.all([...servers.map((sv) => new Promise<void>((ok) => sv.close(() => ok()))), gone]).then(() => undefined);
    for (const so of sockets) so.destroy();
    checkDrained();
  };
  const untrack = trackCloser(closeNow);
  const fresh = (): Server => { const sv = make(); servers.push(sv); return sv; };
  const drop = async (sv: Server): Promise<void> => { await closeServer(sv); servers.splice(servers.indexOf(sv), 1); };
  try {
    for (let attempt = 0; attempt < 8 && v4 === null; attempt += 1) {
      const a = fresh();
      await listenOn(a, '127.0.0.1', 0);
      const p = (a.address() as { port: number }).port;
      const b = fresh();
      try { await listenOn(b, '::1', p); v4 = a; v6 = b; port = p; } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        await drop(b);
        if (code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT') { v4 = a; port = p; break; }
        await drop(a);
        if (code !== 'EADDRINUSE') throw e;
      }
    }
    if (v4 === null) throw new Error('the proxy found no port free on both 127.0.0.1 and ::1');
  } catch (e) {
    closeNow();
    untrack();
    await done;
    throw e;
  }
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    ipv6: v6 !== null,
    log: () => entries.map((e) => ({ ...e })),
    handles: () => ({ sockets: sockets.size, tunnels, upstreams: upstreams.size, timers: timers.size }),
    close: async () => {
      closeNow();
      untrack();
      await done;
    },
  };
}
