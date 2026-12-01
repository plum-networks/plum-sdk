// PS-09: --insecure pins the box's certificate instead of turning TLS
// checking off, and plain http goes only to this computer.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkBoxTransport } from '../src/cli.js';
import { fetchCertFingerprint, formatFingerprint, isLoopbackHost, normalizeFingerprint, pinnedFetch } from '../src/pin.js';

const HAVE_OPENSSL = !spawnSync('openssl', ['version'], { stdio: 'ignore' }).error;

describe('plain http', () => {
  it('only to loopback', () => {
    expect(() => checkBoxTransport('http://192.168.0.10:8080')).toThrow(/only for 127\.0\.0\.1/);
    expect(() => checkBoxTransport('http://pb-x.plumbox.me')).toThrow();
    expect(() => checkBoxTransport('http://127.0.0.1:8080')).not.toThrow();
    expect(() => checkBoxTransport('http://localhost:8080')).not.toThrow();
    expect(() => checkBoxTransport('http://[::1]:8080')).not.toThrow();
    expect(() => checkBoxTransport('https://192.168.0.10:8443')).not.toThrow();
    expect(isLoopbackHost('127.0.0.2')).toBe(true);
    expect(isLoopbackHost('127.0.0.1.evil.example')).toBe(false);
  });
  it('fingerprints compare whatever the spelling', () => {
    expect(normalizeFingerprint('ab:cd:EF')).toBe('ABCDEF');
    expect(formatFingerprint('abcdef')).toBe('AB:CD:EF');
  });
});

describe.skipIf(!HAVE_OPENSSL)('a pinned box', () => {
  let url = '';
  let hits = 0;
  let server: ReturnType<typeof createServer>;
  let other = '';
  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'plumdev-pin-'));
    const mk = (name: string) => {
      const r = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=box', '-days', '1',
        '-keyout', join(dir, `${name}.key`), '-out', join(dir, `${name}.crt`)], { stdio: 'ignore' });
      if (r.status !== 0) throw new Error('openssl failed');
      return { key: readFileSync(join(dir, `${name}.key`)), cert: readFileSync(join(dir, `${name}.crt`)) };
    };
    const a = mk('a');
    const b = mk('b');
    server = createServer(a, (req, res) => {
      hits++;
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ method: req.method, auth: req.headers.authorization ?? null, body }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `https://127.0.0.1:${(server.address() as { port: number }).port}`;
    // The fingerprint of a certificate the box does NOT present.
    const o = spawnSync('openssl', ['x509', '-noout', '-fingerprint', '-sha256', '-in', join(dir, 'b.crt')], { encoding: 'utf8' });
    other = normalizeFingerprint(o.stdout.split('=')[1] ?? '');
    void b;
  });
  afterAll(() => { server.close(); });

  it('talks to the certificate it pinned', async () => {
    const fp = await fetchCertFingerprint(url);
    const r = await pinnedFetch(fp)(new URL('/api/x', url), { method: 'POST', headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' }, body: '{"a":1}' });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ method: 'POST', auth: 'Bearer t', body: '{"a":1}' });
  });

  it('refuses another certificate before sending anything', async () => {
    const before = hits;
    await expect(pinnedFetch(other)(new URL('/api/x', url), { headers: { Authorization: 'Bearer secret' } })).rejects.toThrow(/not the one pinned/);
    expect(hits).toBe(before);
  });

  it('refuses http for a pinned box', async () => {
    await expect(pinnedFetch(other)('http://127.0.0.1:1/')).rejects.toThrow(/https only/);
  });
});
