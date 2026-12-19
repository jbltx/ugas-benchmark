// The run's allow-list proxy, offline: stand-in servers on loopback, an allow list made for each test, and
// the resolver seam pointing a listed name at the stand-in. Works on Linux and macOS alike.
import { connect, createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { startProxy, type RunProxy } from '../../src/runner/proxy.ts';
import { trackedClosers } from '../../src/runner/interrupt.ts';

const open: Array<{ close(): unknown }> = [];
afterEach(async () => { for (const o of open.splice(0)) await o.close(); });

/** An echo server on 127.0.0.1, port chosen by the system. */
async function echo(): Promise<{ port: number; close(): Promise<void>; hits: () => number }> {
  let hits = 0;
  const conns = new Set<Socket>();
  const s: Server = createServer((c) => { hits += 1; conns.add(c); c.on('error', () => c.destroy()); c.pipe(c); });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as { port: number }).port;
  const h = { port, hits: () => hits, close: () => new Promise<void>((r) => { s.close(() => r()); for (const c of conns) c.destroy(); }) };
  open.push(h);
  return h;
}

/** Sends `request` to the proxy and resolves with the first response line, and the socket still open. */
function ask(p: RunProxy, request: string): Promise<{ line: string; sock: Socket; rest: string }> {
  return new Promise((done, fail) => {
    const sock = connect(p.port, '127.0.0.1');
    let buf = '';
    sock.on('error', fail);
    sock.on('data', function onData(d) {
      buf += d.toString('latin1');
      const end = buf.indexOf('\r\n\r\n');
      if (end === -1) return;
      sock.off('data', onData);
      done({ line: buf.split('\r\n')[0]!, sock, rest: buf.slice(end + 4) });
    });
    sock.on('end', () => { if (!buf.includes('\r\n\r\n')) fail(new Error(`closed after ${JSON.stringify(buf)}`)); });
    sock.write(request);
  });
}

async function proxyFor(port: number, extra: Partial<Parameters<typeof startProxy>[0]> = {}): Promise<RunProxy> {
  const p = await startProxy({
    allow: { entries: [{ host: 'listed.test', port, reason: 'test' }] },
    resolve: async (h) => (h === 'listed.test' ? ['127.0.0.1'] : []),
    addressCheck: () => null,
    ...extra,
  });
  open.push(p);
  return p;
}

const roundTrip = (sock: Socket, text: string): Promise<string> => new Promise((done) => {
  let got = '';
  sock.on('data', (d) => { got += d.toString(); if (got.length >= text.length) done(got); });
  sock.write(text);
});

describe('allow-list proxy', () => {
  it('listens on loopback on a system-chosen port and opens a tunnel to a listed host, counting bytes only', async () => {
    const up = await echo();
    const p = await proxyFor(up.port);
    expect(p.url).toBe(`http://127.0.0.1:${p.port}`);
    const r = await ask(p, `CONNECT listed.test:${up.port} HTTP/1.1\r\nHost: listed.test:${up.port}\r\nX-Secret: never-kept\r\n\r\n`);
    expect(r.line).toBe('HTTP/1.1 200 Connection Established');
    expect(await roundTrip(r.sock, 'hello')).toBe('hello');
    r.sock.destroy();
    const log = p.log();
    expect(log).toEqual([{ host: 'listed.test', port: up.port, verdict: 'allowed', reason: 'tunnel', bytes_up: 5, bytes_down: 5 }]);
    expect(JSON.stringify(log)).not.toContain('never-kept');
  });

  it('refuses an unlisted host, another port of a listed host and an IP literal, before any connection', async () => {
    const up = await echo();
    const p = await proxyFor(up.port);
    expect((await ask(p, 'CONNECT example.com:443 HTTP/1.1\r\n\r\n')).line).toBe('HTTP/1.1 403 Forbidden');
    expect((await ask(p, `CONNECT listed.test:${up.port + 1 > 65535 ? 1 : up.port + 1} HTTP/1.1\r\n\r\n`)).line).toBe('HTTP/1.1 403 Forbidden');
    expect((await ask(p, `CONNECT 127.0.0.1:${up.port} HTTP/1.1\r\n\r\n`)).line).toBe('HTTP/1.1 403 Forbidden');
    expect((await ask(p, `CONNECT [::1]:${up.port} HTTP/1.1\r\n\r\n`)).line).toMatch(/^HTTP\/1\.1 (400|403) /);
    expect((await ask(p, 'CONNECT 2130706433:443 HTTP/1.1\r\n\r\n')).line).toBe('HTTP/1.1 403 Forbidden');
    expect(up.hits()).toBe(0);
    const hosts = p.log().map((e) => [e.host, e.verdict]);
    expect(hosts).toEqual([['example.com', 'refused'], ['listed.test', 'refused'], ['<ip literal>', 'refused'], ['<ip literal>', 'refused'], ['<ip literal>', 'refused']]);
    expect(JSON.stringify(p.log())).not.toContain('127.0.0.1');
  });

  it('refuses a plain HTTP request without keeping its target', async () => {
    const up = await echo();
    const p = await proxyFor(up.port);
    const r = await ask(p, 'GET http://listed.test/secret-path HTTP/1.1\r\nHost: listed.test\r\n\r\n');
    expect(r.line).toBe('HTTP/1.1 405 Method Not Allowed');
    expect(p.log()).toEqual([{ host: '<not CONNECT>', port: null, verdict: 'refused', reason: 'not a CONNECT request', bytes_up: 0, bytes_down: 0 }]);
    expect(up.hits()).toBe(0);
  });

  it('refuses a listed name that resolves to this machine or a private network, with the real address check', async () => {
    const up = await echo();
    const p = await startProxy({ allow: { entries: [{ host: 'listed.test', port: up.port, reason: 't' }] }, resolve: async () => ['8.8.8.8', '127.0.0.1'] });
    open.push(p);
    const r = await ask(p, `CONNECT listed.test:${up.port} HTTP/1.1\r\n\r\n`);
    expect(r.line).toBe('HTTP/1.1 403 Forbidden');
    expect(r.rest).toContain('loopback');
    expect(p.log()[0]).toMatchObject({ host: 'listed.test', verdict: 'refused', reason: 'name resolves to a loopback address' });
    expect(up.hits()).toBe(0);
  });

  it('dials the address it checked, not the name again', async () => {
    const up = await echo();
    const dialled: string[] = [];
    const p = await proxyFor(up.port, { dial: (a, port) => { dialled.push(`${a}:${port}`); return connect(port, a); } });
    const r = await ask(p, `CONNECT LISTED.test:${up.port} HTTP/1.1\r\n\r\n`);
    expect(r.line).toBe('HTTP/1.1 200 Connection Established');
    r.sock.destroy();
    expect(dialled).toEqual([`127.0.0.1:${up.port}`]);
  });

  it('answers 502 when the name does not resolve and when the upstream refuses', async () => {
    const up = await echo();
    const p = await proxyFor(up.port, { resolve: async () => { throw new Error('ENOTFOUND'); } });
    expect((await ask(p, `CONNECT listed.test:${up.port} HTTP/1.1\r\n\r\n`)).line).toBe('HTTP/1.1 502 Bad Gateway');
    const gone = await echo();
    const port = gone.port;
    await gone.close();
    const q = await proxyFor(port);
    expect((await ask(q, `CONNECT listed.test:${port} HTTP/1.1\r\n\r\n`)).line).toBe('HTTP/1.1 502 Bad Gateway');
    expect(q.log()[0]).toMatchObject({ verdict: 'refused', reason: 'upstream connection failed' });
  });

  it('refuses a tunnel over the limit with 503', async () => {
    const up = await echo();
    const p = await proxyFor(up.port, { maxTunnels: 1 });
    const first = await ask(p, `CONNECT listed.test:${up.port} HTTP/1.1\r\n\r\n`);
    expect(first.line).toBe('HTTP/1.1 200 Connection Established');
    expect((await ask(p, `CONNECT listed.test:${up.port} HTTP/1.1\r\n\r\n`)).line).toBe('HTTP/1.1 503 Service Unavailable');
    first.sock.destroy();
  });

  it('closes an idle tunnel', async () => {
    const up = await echo();
    const p = await proxyFor(up.port, { idleMs: 50 });
    const r = await ask(p, `CONNECT listed.test:${up.port} HTTP/1.1\r\n\r\n`);
    await new Promise<void>((done) => r.sock.on('close', () => done()));
    expect(r.sock.destroyed).toBe(true);
  });

  it('is registered for interrupt cleanup while it listens, and close ends every tunnel', async () => {
    const before = trackedClosers();
    const up = await echo();
    const p = await proxyFor(up.port);
    expect(trackedClosers()).toBe(before + 1);
    const r = await ask(p, `CONNECT listed.test:${up.port} HTTP/1.1\r\n\r\n`);
    const ended = new Promise<void>((done) => r.sock.on('close', () => done()));
    await p.close();
    await ended;
    expect(trackedClosers()).toBe(before);
    await expect(new Promise((done, fail) => { const s = connect(p.port, '127.0.0.1'); s.on('connect', () => { s.destroy(); done('connected'); }); s.on('error', fail); })).rejects.toThrow();
  });
});
