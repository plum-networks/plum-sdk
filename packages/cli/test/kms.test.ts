import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { signBundle, verifyPlu } from '../src/bundle.js';
import { generateKey } from '../src/keys.js';
import { kmsSigner } from '../src/kms.js';

// A stand-in for the AWS CLI that answers like KMS for one Ed25519 key:
// get-public-key returns DER SPKI, sign refuses messages over 4096 bytes.
function fakeAws(): { dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'plum-dev-fake-aws-'));
  const key = generateKey();
  const pkcs8 = key.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
  const script = `#!/usr/bin/env node
const { createPrivateKey, createPublicKey, sign } = require('node:crypto');
const { readFileSync } = require('node:fs');
const priv = createPrivateKey({ key: Buffer.from(${JSON.stringify(pkcs8)}, 'base64'), format: 'der', type: 'pkcs8' });
const args = process.argv.slice(2);
const flag = (n) => args[args.indexOf(n) + 1];
if (args[0] !== 'kms') { console.error('unsupported'); process.exit(252); }
if (args[1] === 'get-public-key') {
  const der = createPublicKey(priv).export({ format: 'der', type: 'spki' });
  console.log(JSON.stringify({ KeyId: flag('--key-id'), PublicKey: der.toString('base64'), KeySpec: 'ECC_NIST_EDWARDS25519', KeyUsage: 'SIGN_VERIFY' }));
} else if (args[1] === 'sign') {
  if (flag('--message-type') !== 'RAW' || flag('--signing-algorithm') !== 'ED25519_SHA_512') { console.error('ValidationException'); process.exit(254); }
  const msg = readFileSync(flag('--message').replace('fileb://', ''));
  if (msg.length > 4096) { console.error('ValidationException: Message is longer than 4096 bytes'); process.exit(254); }
  console.log(JSON.stringify({ Signature: sign(null, msg, priv).toString('base64'), SigningAlgorithm: 'ED25519_SHA_512' }));
} else { console.error('unsupported'); process.exit(252); }
`;
  const bin = join(dir, 'aws');
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);
  process.env.PLUM_DEV_AWS = bin;
  return { dir };
}

describe('signing with a KMS key', () => {
  afterEach(() => {
    delete process.env.PLUM_DEV_AWS;
  });

  it('signs a bundle whose MANIFEST is over the 4096-byte limit', () => {
    fakeAws();
    const signer = kmsSigner('alias/plum-app-im-plum-docs');
    const entries = [{ name: 'manifest.json', data: Buffer.from(JSON.stringify({ id: 'im.plum.docs', name: 'Docs', version: '1.0.0' })) }];
    for (let i = 0; i < 80; i++) entries.push({ name: `assets/fonts/part-${String(i).padStart(3, '0')}.woff2`, data: Buffer.alloc(i + 1, 120) });
    const plu = signBundle(entries, { remote: signer });
    const v = verifyPlu(plu);
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.form).toBe('v2');
  });
});
