// Signing with a key that stays in AWS KMS (key spec ECC_NIST_EDWARDS25519),
// through the AWS CLI — the way Plum's own release workflows sign. Used by
// `plum-dev sign|package|publish --kms-key <arn|alias>`: Plum's own apps are
// signed this way in CI, and you may keep your upload key in KMS too.
//
// KMS signs pure Ed25519 messages of at most 4096 bytes, so a bundle signed
// here carries the digest form of the publisher signature ("plum-publisher-v2",
// an 82-byte message), which Plum Store and boxes from core 1.12 accept.
//
// PLUM_DEV_AWS names the aws executable (default "aws"). Credentials come from
// the usual AWS environment (in GitHub Actions: aws-actions/configure-aws-credentials).
import { execFileSync } from 'node:child_process';
import { createPublicKey } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { b64url } from './keys.js';

export interface RemoteSigner {
  /** Raw 32-byte Ed25519 public key. */
  pub: Buffer;
  /** Signs the message exactly as given; returns the 64-byte signature. */
  sign(message: Buffer): Buffer;
}

const KMS_MAX_MESSAGE = 4096;

function aws(args: string[]): string {
  try {
    return execFileSync(process.env.PLUM_DEV_AWS || 'aws', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    throw new Error(`aws ${args.slice(0, 2).join(' ')} failed: ${(err.stderr || err.message).trim()}`);
  }
}

export function kmsSigner(keyId: string): RemoteSigner {
  const info = JSON.parse(aws(['kms', 'get-public-key', '--key-id', keyId, '--output', 'json'])) as {
    PublicKey?: string;
    KeySpec?: string;
    KeyUsage?: string;
  };
  if (info.KeySpec !== 'ECC_NIST_EDWARDS25519' || info.KeyUsage !== 'SIGN_VERIFY') {
    throw new Error(`KMS key ${keyId} is ${info.KeySpec}/${info.KeyUsage}; it must be an ECC_NIST_EDWARDS25519 SIGN_VERIFY key`);
  }
  const jwk = createPublicKey({ key: Buffer.from(info.PublicKey ?? '', 'base64'), format: 'der', type: 'spki' }).export({ format: 'jwk' }) as {
    crv?: string;
    x?: string;
  };
  if (jwk.crv !== 'Ed25519' || !jwk.x) throw new Error(`KMS key ${keyId} is not an Ed25519 key`);
  const pub = b64url.decode(jwk.x);
  return {
    pub,
    sign(message: Buffer): Buffer {
      if (message.length > KMS_MAX_MESSAGE) throw new Error(`KMS signs at most ${KMS_MAX_MESSAGE} bytes`);
      const dir = mkdtempSync(join(tmpdir(), 'plum-dev-kms-'));
      try {
        const file = join(dir, 'msg');
        writeFileSync(file, message, { mode: 0o600 });
        const out = JSON.parse(
          aws(['kms', 'sign', '--key-id', keyId, '--message', `fileb://${file}`, '--message-type', 'RAW', '--signing-algorithm', 'ED25519_SHA_512', '--output', 'json']),
        ) as { Signature?: string };
        const sig = Buffer.from(out.Signature ?? '', 'base64');
        if (sig.length !== 64) throw new Error('aws kms sign returned something that is not an Ed25519 signature');
        return sig;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}
