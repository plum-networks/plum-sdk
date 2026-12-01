import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { githubPublisherToken, GITHUB_OIDC_AUDIENCE } from '../src/api.js';
import { signBundle, verifyPlu } from '../src/bundle.js';
import { b64url, formatPublicKey, generateKey, makeRotation, PURPOSE_PUBLISHER, PURPOSE_PUBLISHER_DIGEST, PURPOSE_ROTATION, signPayload, verifyPayload } from '../src/keys.js';
import { readZip, writeZip } from '../src/zip.js';

const manifest = { id: 'dev.alice.hello', name: 'Hello', version: '1.0.0', permissions: [] };

function bundle() {
  return signBundle(
    [
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) },
      { name: 'index.html', data: Buffer.from('<html></html>') },
    ],
    { key: generateKey() },
  );
}

/** What Plum Store does with an upload: same files, Plum's app key, the digest-form signature. */
function signedByPlum(plu: Buffer, purpose = PURPOSE_PUBLISHER_DIGEST) {
  const app = generateKey();
  const entries = readZip(plu);
  const man = entries.find((e) => e.name === 'META/MANIFEST.sha256')!.data;
  const digest = Buffer.from(createHash('sha256').update(man).digest('hex'));
  const sig = signPayload(app, purpose, digest);
  const out = entries
    .filter((e) => e.name !== 'META/publisher.pub' && e.name !== 'META/publisher.sig' && e.name !== 'META/recovery.pub')
    .concat([
      { name: 'META/publisher.pub', data: Buffer.from(formatPublicKey(app.pub) + '\n') },
      { name: 'META/publisher.sig', data: Buffer.from(b64url.encode(sig) + '\n') },
    ]);
  return { plu: writeZip(out), app };
}

describe('bundles Plum signed with an app key', () => {
  it('verifies the digest form and says so', () => {
    const own = verifyPlu(bundle());
    expect(own.ok && own.form).toBe('v1');
    const { plu, app } = signedByPlum(bundle());
    const v = verifyPlu(plu);
    expect(v.ok).toBe(true);
    if (v.ok) {
      expect(v.form).toBe('v2');
      expect(v.publisher).toBe(formatPublicKey(app.pub));
    }
  });

  it('does not take a digest signed for another purpose', () => {
    const { plu } = signedByPlum(bundle(), PURPOSE_PUBLISHER);
    expect(verifyPlu(plu).ok).toBe(false);
  });
});

describe('handover rotation', () => {
  it('moves to a key known only by its public half', () => {
    const old = generateKey();
    const plum = generateKey();
    const rot = makeRotation('dev.alice.hello', old.pub, { pub: plum.pub }, old, 'old');
    expect(rot.new_pub).toBe(formatPublicKey(plum.pub));
    const payload = Buffer.from([rot.app_id, rot.old_pub, rot.new_pub, String(rot.issued_at), 'old', '', ''].join('\n'));
    expect(verifyPayload(old.pub, PURPOSE_ROTATION, payload, b64url.decode(rot.sig))).toBe(true);
  });
});

describe('GitHub trusted publishing', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('is off outside a GitHub Actions job with id-token', async () => {
    expect(await githubPublisherToken('https://store.example', {})).toBeNull();
  });

  it('trades the job OIDC token for a store token', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    vi.stubGlobal('fetch', async (url: URL | string, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      if (String(url).startsWith('https://gh.example/')) return new Response(JSON.stringify({ value: 'gh.jwt.token' }), { status: 200 });
      return new Response(JSON.stringify({ token: 'plum_pub_short', app_ids: ['dev.alice.hello'] }), { status: 200 });
    });
    const tok = await githubPublisherToken('https://store.example', {
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://gh.example/token?api-version=2.0',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'runner-bearer',
    });
    expect(tok).toBe('plum_pub_short');
    expect(new URL(calls[0]!.url).searchParams.get('audience')).toBe(GITHUB_OIDC_AUDIENCE);
    expect((calls[0]!.init?.headers as Record<string, string>).Authorization).toBe('Bearer runner-bearer');
    expect(calls[1]!.url).toBe('https://store.example/v1/oidc/github');
    expect(JSON.parse(String(calls[1]!.init?.body))).toEqual({ token: 'gh.jwt.token' });
  });
});
