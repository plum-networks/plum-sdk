// Talking to a box whose certificate does not match the address you typed
// (https://192.168.0.10:8443 on the LAN) without turning TLS checking off.
//
// `pair --insecure` used to set NODE_TLS_REJECT_UNAUTHORIZED=0 for the whole
// process, so anyone on the same network could stand in the middle, swap in
// their own publisher key and receive the developer token (PS-09). Now
// `--insecure` means "pin": the CLI reads the box's certificate once, prints
// its SHA-256 fingerprint, saves it as `box_cert_sha256`, and every later
// request to that box goes through `pinnedFetch`, which refuses any other
// certificate before a byte of the request (headers, token) is sent.
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';

/** "AB:CD:…" / "abcd…" → "ABCD…" so two spellings compare equal. */
export function normalizeFingerprint(fp: string): string {
  return fp.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
}

/** "ABCD…" → "AB:CD:…" for people to compare. */
export function formatFingerprint(fp: string): string {
  return (normalizeFingerprint(fp).match(/../g) ?? []).join(':');
}

/** The SHA-256 fingerprint of the certificate `box` (https) presents, not checked against anything. */
export function fetchCertFingerprint(box: string, timeoutMs = 10_000): Promise<string> {
  const u = new URL(box);
  if (u.protocol !== 'https:') return Promise.reject(new Error(`${box} is not https`));
  return new Promise((resolve, reject) => {
    const sock = tlsConnect({
      host: u.hostname.replace(/^\[|\]$/g, ''),
      port: Number(u.port || 443),
      rejectUnauthorized: false,
      // SNI only for names; an IP address may not be sent as servername.
      ...(/^[\d.]+$|:/.test(u.hostname) ? {} : { servername: u.hostname }),
    });
    const t = setTimeout(() => sock.destroy(new Error(`no TLS answer from ${box}`)), timeoutMs);
    sock.once('secureConnect', () => {
      clearTimeout(t);
      const fp = sock.getPeerCertificate().fingerprint256;
      sock.end();
      if (!fp) reject(new Error(`${box} presented no certificate`));
      else resolve(normalizeFingerprint(fp));
    });
    sock.once('error', (e) => {
      clearTimeout(t);
      reject(e);
    });
  });
}

export type FetchLike = (input: URL | string, init?: RequestInit) => Promise<Response>;

/**
 * fetch() for one pinned box: TLS without CA or name checks, but only to a
 * peer whose certificate's SHA-256 is `pin`. The request is written only after
 * the handshake has been checked. Bodies: string, Uint8Array/Buffer or none
 * (all the box calls use).
 */
export function pinnedFetch(pin: string): FetchLike {
  const want = normalizeFingerprint(pin);
  return (input, init = {}) =>
    new Promise<Response>((resolve, reject) => {
      const u = new URL(String(input));
      if (u.protocol !== 'https:') {
        reject(new Error(`refusing ${u.origin}: a pinned box is reached over https only`));
        return;
      }
      const headers: Record<string, string> = {};
      new Headers(init.headers ?? {}).forEach((v, k) => {
        headers[k] = v;
      });
      let body: Buffer | undefined;
      if (typeof init.body === 'string') body = Buffer.from(init.body);
      else if (init.body instanceof Uint8Array) body = Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength);
      else if (init.body != null) {
        reject(new Error('pinnedFetch: unsupported body type'));
        return;
      }
      if (body) headers['content-length'] = String(body.length);
      const req = httpsRequest(u, {
        method: init.method ?? 'GET',
        headers,
        agent: false, // a fresh socket per request, so every one is checked
        rejectUnauthorized: false,
        signal: init.signal ?? undefined,
      });
      req.once('socket', (s) => {
        const sock = s as TLSSocket;
        const check = () => {
          const fp = normalizeFingerprint(sock.getPeerCertificate().fingerprint256 ?? '');
          if (fp !== want) {
            req.destroy(
              new Error(
                `the box's certificate is not the one pinned when you paired (got ${formatFingerprint(fp) || 'none'}). ` +
                  'Someone may be in the middle; if the box really got a new certificate, pair again.',
              ),
            );
            return;
          }
          req.end(body);
        };
        sock.once('secureConnect', check);
      });
      req.once('response', (res) => {
        const h = new Headers();
        for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) h.set(k, Array.isArray(v) ? v.join(', ') : v);
        const status = res.statusCode ?? 0;
        const noBody = [101, 204, 205, 304].includes(status) || init.method === 'HEAD';
        if (noBody) res.resume();
        resolve(new Response(noBody ? null : (Readable.toWeb(res) as ReadableStream), { status, statusText: res.statusMessage, headers: h }));
      });
      req.once('error', reject);
    });
}

/** The loopback names a box may be reached on over plain http (the emulator, a tunnel). */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h);
}
