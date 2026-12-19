// The allow-list proxy one agent run talks through in the "proxied" network mode. It lives in the runner's
// own process, listens on loopback on a port the operating system picks, and answers only
// `CONNECT host:port` for a pair the allow list names exactly. It never reads or keeps a header or a payload:
// what goes through an allowed tunnel is opaque bytes, counted and passed on. It resolves the name itself,
// refuses a name that resolves to this machine or a private network, and dials the very address it checked.
// One proxy per run: its log belongs to that run. It is registered for interrupt cleanup the moment it listens.
import { lookup } from 'node:dns/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { connect, isIP, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { trackCloser } from './interrupt.ts';
import { addressProblem, allowed, recordedHost, type AllowList, type ProxyLogEntry } from './network.ts';

export interface ProxyOptions {
  allow: Pick<AllowList, 'entries'>;
  /** Tunnels open at once; one more is refused with 503. */
  maxTunnels?: number;
  /** A tunnel or connection with no byte either way for this long is closed. Longer than Claude Code's 300 s stream watchdogs. */
  idleMs?: number;
  /** The most the proxy waits for the upstream connection. */
  connectTimeoutMs?: number;
  /** Test seams, never set by the CLI: how a name resolves, which addresses are refused, and how an address is dialled. */
  resolve?: (host: string) => Promise<string[]>;
  addressCheck?: (address: string) => string | null;
  dial?: (address: string, port: number) => Socket;
}

export interface RunProxy {
  /** The port, the same on 127.0.0.1 and (when the machine has it) ::1. */
  readonly port: number;
  /** `http://127.0.0.1:<port>`: an address, never `localhost`, so nothing has to be resolved to reach it. */
  readonly url: string;
  /** True when ::1 is bound too, so nothing else can take the same port there. */
  readonly ipv6: boolean;
  /** A copy of the log so far, in order. */
  log(): ProxyLogEntry[];
  /** Stops listening and destroys every connection and tunnel. Idempotent. */
  close(): Promise<void>;
}

const STATUS: Record<number, string> = { 400: 'Bad Request', 403: 'Forbidden', 405: 'Method Not Allowed', 502: 'Bad Gateway', 503: 'Service Unavailable', 504: 'Gateway Timeout' };

function refuse(sock: Duplex, code: number, reason: string): void {
  const body = `${reason}\n`;
  if (sock.writable) sock.end(`HTTP/1.1 ${code} ${STATUS[code]}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
  else sock.destroy();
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
  const check = o.addressCheck ?? addressProblem;
  const dial = o.dial ?? ((address: string, port: number) => connect({ host: address, port }));
  const entries: ProxyLogEntry[] = [];
  const sockets = new Set<Duplex>();
  let tunnels = 0;
  let closed = false;

  const note = (host: string, port: number | null, verdict: ProxyLogEntry['verdict'], reason: string): ProxyLogEntry => {
    const e: ProxyLogEntry = { host, port, verdict, reason, bytes_up: 0, bytes_down: 0 };
    entries.push(e);
    return e;
  };
  const own = (s: Duplex): void => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    // A reset or a write after the peer left: the socket is destroyed either way, and nothing is read from the error.
    s.on('error', () => s.destroy());
    if (closed) s.destroy();
  };

  const onConnect = (req: IncomingMessage, sock: Duplex, head: Buffer): void => {
    sock.pause();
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
    tunnels += 1;
    const entry = note(shown, port, 'allowed', 'tunnel');
    let released = false;
    const release = () => { if (!released) { released = true; tunnels -= 1; } };
    sock.once('close', release);
    const fail = (code: number, reason: string) => { entry.verdict = 'refused'; entry.reason = reason; release(); refuse(sock, code, `refused: ${reason}`); };
    void resolve(host).then((addresses) => {
      if (closed || sock.destroyed) { release(); return; }
      if (addresses.length === 0) { fail(502, 'name did not resolve'); return; }
      // Every address must be public: one that points at this machine or a private network refuses the name.
      for (const a of addresses) { const p = check(a); if (p !== null) { fail(403, `name resolves to a ${p} address`); return; } }
      const address = addresses[0]!;
      const up = dial(address, port);
      own(up);
      let connected = false;
      // One timeout handler: before the connection it is the connect limit, after it the idle limit.
      up.setTimeout(connectTimeoutMs);
      up.on('timeout', () => { if (!connected) fail(504, 'upstream did not answer in time'); else sock.destroy(); up.destroy(); });
      up.once('error', () => { if (!connected) fail(502, 'upstream connection failed'); else sock.destroy(); });
      up.once('connect', () => {
        connected = true;
        if (closed || sock.destroyed) { up.destroy(); return; }
        up.setTimeout(idleMs);
        (sock as Socket).setTimeout(idleMs);
        sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) { entry.bytes_up += head.length; up.write(head); }
        sock.on('data', (d: Buffer) => { entry.bytes_up += d.length; });
        up.on('data', (d: Buffer) => { entry.bytes_down += d.length; });
        sock.pipe(up);
        up.pipe(sock);
        sock.once('close', () => up.destroy());
        up.once('close', () => sock.destroy());
        sock.resume();
      });
    }, () => { if (!sock.destroyed) fail(502, 'name did not resolve'); else release(); });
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
    done = Promise.all(servers.map((sv) => new Promise<void>((ok) => sv.close(() => ok())))).then(() => undefined);
    for (const so of sockets) so.destroy();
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
    close: async () => {
      closeNow();
      untrack();
      await done;
    },
  };
}
