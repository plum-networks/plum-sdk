import { describe, expect, it } from 'vitest';
import { errorFromBody } from '../src/api.js';
import { errorHint, maskToken } from '../src/cli.js';

describe('errors from the box and the store', () => {
  it('reads the box shape', () => {
    expect(errorFromBody(403, 'Forbidden', { error: 'publisher_untrusted', message: 'publisher pub-x is not in this box\'s trust list' })).toMatchObject({
      code: 'publisher_untrusted', message: 'publisher pub-x is not in this box\'s trust list', origin: 'box',
    });
  });
  it('reads the store shape {"detail": {"error", "detail"}}', () => {
    const e = errorFromBody(403, 'Forbidden', { detail: { error: 'namespace_required', detail: 'dev.x.app is not under a namespace you own' } }, 'store');
    expect(e).toMatchObject({ status: 403, code: 'namespace_required', message: 'dev.x.app is not under a namespace you own', origin: 'store' });
    expect(errorHint(e)).toContain('plum-dev whoami');
  });
  it('reads FastAPI\'s own {"detail": "text"} and validation lists', () => {
    expect(errorFromBody(401, 'Unauthorized', { detail: 'publisher token unknown or revoked' }, 'store')).toMatchObject({ code: 'http_401', message: 'publisher token unknown or revoked' });
    expect(errorFromBody(422, 'Unprocessable Entity', { detail: [{ loc: ['body', 'channel'], msg: 'field required' }] }, 'store')).toMatchObject({
      code: 'invalid_request', message: 'channel: field required',
    });
  });
  it('keeps the status line when the body is not JSON', () => {
    expect(errorFromBody(502, 'Bad Gateway', undefined)).toMatchObject({ code: 'http_502', message: 'Bad Gateway' });
  });
  it('gives the next step for the errors a first app meets', () => {
    expect(errorHint(errorFromBody(400, '', { detail: { error: 'icon_required' } }, 'store'))).toContain('--icon');
    expect(errorHint(errorFromBody(409, '', { detail: { error: 'version_not_increasing' } }, 'store'))).toContain('"version"');
    expect(errorHint(errorFromBody(401, '', { detail: 'nope' }, 'store'))).toContain('developer.plum.im/tokens');
    expect(errorHint(errorFromBody(500, '', {}))).toBeUndefined();
    expect(errorHint(errorFromBody(401, '', { error: 'unauthorized' }))).toContain('plum-dev pair');
    expect(errorHint(errorFromBody(404, '', { error: 'pairing_failed' }))).toContain('again');
  });
});

describe('secrets on screen and on disk', () => {
  it('whoami shows the kind of token and its last four only', () => {
    expect(maskToken('plum_pub_ab12cd34_0123456789abcdefWXYZ')).toBe('plum_pub_…WXYZ');
    expect(maskToken('short')).toBe('…');
  });
});

import { chmodSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKey, saveKey } from '../src/keys.js';

describe('key files', () => {
  it('a key written over an existing 0644 file ends up 0600', () => {
    const p = join(mkdtempSync(join(tmpdir(), 'plumdev-keys-')), 'publisher.key');
    writeFileSync(p, 'old');
    chmodSync(p, 0o644);
    saveKey(p, generateKey());
    expect(statSync(p).mode & 0o777).toBe(0o600);
  });
});
