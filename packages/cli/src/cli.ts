#!/usr/bin/env node
// plum-dev — the `adb install` / Xcode Run of Plum Box apps.
//
//   keygen                       your key (+ recovery key, once): signs what you push and upload
//   pair <box> [--name] [--namespace] [--code]   trust this key on your own box
//   login --box <url> --token <pat>     use an existing developer token
//   init <name> [--template panel|server-go] [--id <app id>]
//   validate [dir|.plu]          the box's manifest/bundle rules, locally
//   package [dir] [-o out.plu]   deterministic, signed .plu
//   sign <in.plu> [-o out.plu] [--kms-key <arn|alias>]   re-sign an existing bundle with your key (or a KMS key)
//   inspect <.plu>               who signed it, what it covers, does it verify
//   build [dir]                  cross-build the service for the box (arm64)
//   push [dir|.plu] [--logs] [--watch]  sign + install on the paired box
//   logs <app-id> [-f]           service stdout/stderr (follow with -f)
//   status|restart|uninstall <app-id>
//   serve [dir] [--port 4040] [--service http://127.0.0.1:8080]
//   rotate --app-id <id> (--old <key> | --recovery <key> --old-pub <ed25519:…>) [-o rotation.json]
//   publish [dir|.plu] [--store URL] [--token plum_pub_…] [--channel beta] [--icon png]   upload to Plum Store
//                                (in GitHub Actions with id-token: write, no token needed — connect the workflow in the console)
//   handover <app-id> [--recovery <key>]   let Plum sign an app you published before (once)
//   testers <app-id> [list|add <serial>|rm <serial>]      who gets the beta channel
//   escrow (seal [-o file] | open <file>)                  passphrase-encrypted key backup for the console
//   whoami
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import * as api from './api.js';
import { build as buildApp, BUILD_KINDS, type BuildKind } from './build.js';
import { checkBundle, collectFiles, inspectPlu, resignPlu, signBundle, verifyPlu, type SignOptions } from './bundle.js';
import { fetchCertFingerprint, formatFingerprint, isLoopbackHost } from './pin.js';
import { checkBoxEnv, configDir, EMULATOR_BOX, keyPath, loadCredentials, plumEnv, requireCredentials, saveCredentials, storeCredentials, type Credentials } from './config.js';
import * as emu from './emulator.js';
import { iconProblem, isPlaceholderIcon } from './icon.js';
import { scaffold, type Template } from './init.js';
import { openEscrow, sealEscrow } from './escrow.js';
import { kmsSigner } from './kms.js';
import { formatPublicKey, generateKey, kid, loadKey, makeRotation, parsePublicKey, saveKey, type Rotation } from './keys.js';
import type { Manifest, Problem } from './manifest.js';
import { startServe } from './serve.js';
import { readZip, type ZipEntry } from './zip.js';

export const VERSION = '0.3.0';
const BOOLEAN_FLAGS = new Set([
  'force', 'follow', 'f', 'logs', 'watch', 'json', 'allow-host-arch', 'insecure', 'help', 'h', 'version', 'v',
  'print-recovery', 'recovery-key', 'native', 'docker', 'no-docker', 'build', 'no-build', 'pull', 'volumes',
]);

interface Args {
  cmd: string;
  pos: string[];
  flags: Record<string, string | true>;
}

function parseArgs(argv: string[]): Args {
  const a: Args = { cmd: '', pos: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i]!;
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      if (eq > 0) a.flags[t.slice(2, eq)] = t.slice(eq + 1);
      else if (BOOLEAN_FLAGS.has(t.slice(2)) || i + 1 >= argv.length || argv[i + 1]!.startsWith('-')) a.flags[t.slice(2)] = true;
      else a.flags[t.slice(2)] = argv[++i]!;
    } else if (t.startsWith('-') && t.length === 2) {
      const k = t.slice(1);
      if (BOOLEAN_FLAGS.has(k) || i + 1 >= argv.length) a.flags[k] = true;
      else a.flags[k] = argv[++i]!;
    } else if (!a.cmd) a.cmd = t;
    else a.pos.push(t);
  }
  return a;
}

function str(f: Record<string, string | true>, k: string, dflt?: string): string | undefined {
  const v = f[k];
  return typeof v === 'string' ? v : dflt;
}

class UsageError extends Error {}

function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((res) => rl.question(question, (ans) => { rl.close(); res(ans.trim()); }));
}

function printProblems(problems: Problem[]): number {
  let errors = 0;
  for (const p of problems) {
    if (p.level === 'error') errors++;
    console.log(`  ${p.level === 'error' ? '✗' : '!'} ${p.message}`);
  }
  return errors;
}

function normalizeBox(u: string): string {
  let s = u.trim();
  if (!/^https?:\/\//.test(s)) s = 'https://' + s;
  return s.replace(/\/+$/, '');
}

/**
 * Plain http only to this computer (the emulator, a tunnel): anywhere else the
 * pairing code and the developer token would cross the network in the clear.
 */
export function checkBoxTransport(box: string): void {
  const u = new URL(box);
  if (u.protocol === 'http:' && !isLoopbackHost(u.hostname)) {
    throw new UsageError(
      `${box}: plain http is only for 127.0.0.1 / localhost. Use the box's https address, e.g. https://pb-….plumbox.me ` +
        '(on the same Wi-Fi: https://pb-…-lan.plumbox.me:8443), or its LAN address with --insecure to pin its certificate.',
    );
  }
}

/** --insecure: read and pin the box's certificate instead of trusting any (pin.ts). */
async function pinFor(box: string, insecure: boolean): Promise<string | undefined> {
  if (!insecure) return undefined;
  if (!box.startsWith('https://')) throw new UsageError('--insecure pins an https certificate; it has no meaning for http://');
  const fp = await fetchCertFingerprint(box);
  console.log(`! --insecure: the box's certificate is not checked by a CA; pinning it instead.`);
  console.log(`  SHA-256 ${formatFingerprint(fp)}`);
  console.log('  Every later request to this box must present this certificate, or it is refused.');
  return fp;
}

// ---- namespaces ----
//
// One app id has to satisfy three parties: the box trusts a paired key only for
// ids under the namespace it was paired with, Plum Store accepts only ids under
// a namespace the publisher owns (dev.<handle>, or a verified domain), and
// `init` writes the id. They default to the same place — the store namespace,
// read once at `login --publisher-token` — and push/publish check the id
// against it before anything is uploaded.

/** "dev.jan" / "dev.jan." → "dev.jan." */
export function asPrefix(ns: string): string {
  const t = ns.trim().replace(/\.+$/, '');
  return t ? t + '.' : '';
}

export function underNamespace(appId: string, ns: string): boolean {
  const p = asPrefix(ns);
  return !!p && (appId === p.slice(0, -1) || appId.startsWith(p));
}

function guessedNamespace(): string {
  return `dev.${userInfo().username.toLowerCase().replace(/[^a-z0-9]/g, '')}.`;
}

/** The namespace this developer is known to own: Plum Store's, else the box pairing's. */
function knownNamespace(c: Credentials | null = loadCredentials()): { ns: string; source: 'store' | 'pairing' } | null {
  if (c?.store_namespaces?.length) return { ns: asPrefix(c.store_namespaces[0]!), source: 'store' };
  if (c?.namespace) return { ns: asPrefix(c.namespace), source: 'pairing' };
  return null;
}

/** The namespace part of the app id in <dir>/manifest.json ("dev.jan.notes" → "dev.jan."). */
function manifestNamespace(dir: string): string | undefined {
  try {
    const id = (JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as Manifest).id;
    const i = typeof id === 'string' ? id.lastIndexOf('.') : -1;
    return i > 0 ? id.slice(0, i + 1) : undefined;
  } catch {
    return undefined;
  }
}

const NAMESPACE_HELP =
  'Your namespace is on developer.plum.im/namespaces (dev.<your handle>); `plum-dev login --publisher-token <plum_pub_…>` saves it so init and pair use it.';

/** Reads the publisher's namespaces from the store and remembers them; null when that is not possible. */
async function refreshStoreNamespaces(store: string, token: string): Promise<string[] | null> {
  try {
    const ns = await api.storeNamespaces(store, token);
    const prev = loadCredentials() ?? { box: '', token: '' };
    saveCredentials({ ...prev, store_namespaces: ns });
    return ns;
  } catch {
    return null;
  }
}

function loadIgnore(dir: string): string[] {
  const p = join(dir, '.plumignore');
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
}

/** dir → entries (with ignore rules) or .plu → entries. */
function loadSource(target: string): { entries: ZipEntry[]; isPlu: boolean } {
  if (!existsSync(target)) throw new Error(`${target}: not found`);
  if (statSync(target).isFile()) return { entries: readZip(readFileSync(target)), isPlu: true };
  return { entries: collectFiles(target, loadIgnore(target)), isPlu: false };
}

function signOptions(flags: Record<string, string | true>): SignOptions {
  const kmsKey = str(flags, 'kms-key');
  const o: SignOptions = kmsKey ? { remote: kmsSigner(kmsKey) } : { key: loadKey(keyPath()) };
  const recPubPath = join(configDir(), 'recovery.pub');
  // A KMS key carries no recovery key: KMS does not lose keys.
  if (!kmsKey && !flags['no-recovery'] && existsSync(recPubPath)) o.recoveryPub = parsePublicKey(readFileSync(recPubPath, 'utf8'));
  const rot = str(flags, 'rotation');
  if (rot) o.rotation = JSON.parse(readFileSync(rot, 'utf8')) as Rotation;
  return o;
}

function buildSigned(target: string, flags: Record<string, string | true>): { plu: Buffer; manifest: Manifest } {
  const { entries, isPlu } = loadSource(target);
  const { manifest, problems } = checkBundle(entries, !!flags['allow-host-arch']);
  const errors = printProblems(problems);
  if (errors || !manifest) throw new Error(`${errors} error(s); fix them or run \`plum-dev validate ${target}\``);
  const opts = signOptions(flags);
  const plu = isPlu ? resignPlu(readFileSync(target), opts) : signBundle(entries, opts);
  return { plu, manifest };
}

async function cmdKeygen(a: Args) {
  const kp = keyPath();
  const recPath = kp + '.recovery';
  const recPubPath = join(configDir(), 'recovery.pub');
  if (existsSync(kp) && !a.flags.force) throw new Error(`${kp} exists; pass --force to replace it (apps signed with the old key will need a rotation record)`);
  const key = generateKey();
  const rec = generateKey();
  saveKey(kp, key);
  saveKey(recPath, rec);
  writeFileSync(recPubPath, formatPublicKey(rec.pub) + '\n', { mode: 0o644 });
  console.log(`publisher key   ${kp}`);
  console.log(`  public        ${formatPublicKey(key.pub)}`);
  console.log(`  kid           ${kid(key.pub)}`);
  console.log(`recovery key    ${recPath}`);
  console.log(`  public        ${formatPublicKey(rec.pub)}   (embedded in every bundle as META/recovery.pub)`);
  console.log(`  kid           ${kid(rec.pub)}`);
  console.log('');
  console.log('Move the recovery key somewhere offline (a password manager or printed copy) and delete it from this machine.');
  console.log('If the publisher key is ever lost, `plum-dev rotate --recovery <that file>` lets every box accept a new key without the store.');
  if (a.flags['print-recovery']) console.log('\n' + readFileSync(recPath, 'utf8'));
}

/**
 * The question asked for the pairing code. A box that says code_length (8)
 * shows letters and digits; an older box sends none and shows 6 digits.
 */
export function pairingCodePrompt(codeLength?: number): string {
  if (typeof codeLength === 'number' && codeLength > 0 && codeLength !== 6) {
    return `${codeLength}-character code shown on the box (letters and digits; spaces, dashes and case do not matter): `;
  }
  return '6-digit code shown on the box: ';
}

/** "abcd-2345", "ABCD 2345" → "ABCD2345". A 6-digit code is unchanged. */
export function normalizePairingCode(raw: string): string {
  return raw.replace(/[\s-]+/g, '').toUpperCase();
}

async function cmdPair(a: Args) {
  const boxArg = a.pos[0];
  const env = plumEnv(str(a.flags, 'env'));
  if (!boxArg) throw new UsageError(`pair <box-url>  e.g. plum-dev pair https://pb-1234.${env.boxDomain}  or  plum-dev pair 192.168.0.10:8443 --insecure`);
  const box = normalizeBox(boxArg);
  checkBoxEnv(box, env);
  checkBoxTransport(box);
  const pin = await pinFor(box, a.flags.insecure === true);
  const key = loadKey(keyPath());
  const name = str(a.flags, 'name', userInfo().username)!;
  // Pair for the namespace your apps live under: the store's, else the app in
  // this directory, else a guess from the user name (said out loud).
  const prev = loadCredentials();
  const store = prev?.store_namespaces?.length ? asPrefix(prev.store_namespaces[0]!) : undefined;
  const flagNs = str(a.flags, 'namespace');
  const namespace = asPrefix(flagNs ?? store ?? manifestNamespace(process.cwd()) ?? prev?.namespace ?? guessedNamespace());
  if (!flagNs && !store && !manifestNamespace(process.cwd()) && !prev?.namespace) {
    console.log(`! pairing for ${namespace}, a guess from your user name. ${NAMESPACE_HELP}`);
  }
  const begin = await api.pairBegin(box, formatPublicKey(key.pub), name, namespace, pin);
  console.log(`pairing request sent to ${box} (kid ${begin.kid}, namespace ${namespace}, expires in ${Math.round(begin.expires_in / 60)} min)`);
  console.log(begin.hint);
  console.log(`Check that the request on the box shows kid ${begin.kid} before you give its code.`);
  const code = normalizePairingCode(str(a.flags, 'code') ?? (await ask(pairingCodePrompt(begin.code_length))));
  const done = await api.pairConfirm(box, begin.pairing_id, code, pin);
  if (!done.token) throw new Error('the box confirmed the key but issued no developer token; upgrade the box or use `plum-dev login --token`');
  // Keep the publisher token, its namespaces and the emulator session: pairing replaces only the box.
  const { token_expires_at: _oldExpiry, box_cert_sha256: _oldPin, ...prevCreds } = loadCredentials() ?? ({} as Partial<Credentials>);
  saveCredentials({
    ...prevCreds, box, token: done.token, kid: done.kid, namespace: done.namespace_prefix, paired_at: new Date().toISOString(),
    ...(done.token_expires_at ? { token_expires_at: done.token_expires_at } : {}),
    ...(pin ? { box_cert_sha256: pin } : {}),
  } as Credentials);
  console.log(`paired: ${box} trusts ${done.kid} for apps under "${done.namespace_prefix}" (box trust level ${done.trust_level})`);
  if (done.token_expires_at) console.log(`the developer token works until ${done.token_expires_at}; after that, run plum-dev pair ${box} again`);
  console.log(`credentials saved to ${join(configDir(), 'credentials.json')}`);
}

async function cmdLogin(a: Args) {
  const pubTok = str(a.flags, 'publisher-token');
  if (pubTok) {
    if (!pubTok.startsWith('plum_pub_')) throw new UsageError('login --publisher-token <plum_pub_…>  (from developer.plum.im › CLI tokens)');
    const prev = loadCredentials() ?? { box: '', token: '' };
    saveCredentials({ ...prev, publisher_token: pubTok, store: (str(a.flags, 'store') || prev.store || '').replace(/\/+$/, '') || undefined });
    console.log(`publisher token saved to ${join(configDir(), 'credentials.json')}`);
    const { store } = storeCredentials({ store: str(a.flags, 'store'), token: pubTok });
    const ns = await refreshStoreNamespaces(store, pubTok);
    if (ns === null) console.log(`! could not read your namespace from ${store} (the token is saved; plum-dev whoami tries again)`);
    else if (!ns.length) console.log('! you have no namespace yet — open developer.plum.im once (it assigns dev.<your handle>), then run plum-dev whoami');
    else console.log(`namespace  ${ns.join(', ')}   — new apps get ids like ${asPrefix(ns[0]!)}my-app (plum-dev init uses it)`);
    return;
  }
  const box = str(a.flags, 'box');
  const token = str(a.flags, 'token');
  if (!box || !token) throw new UsageError('login --box <url> --token <plum_pat_…>   (token needs the apps:install and apps:dev scopes)\n       login --publisher-token <plum_pub_…> [--store <url>]');
  checkBoxEnv(normalizeBox(box), plumEnv(str(a.flags, 'env')));
  checkBoxTransport(normalizeBox(box));
  const pin = await pinFor(normalizeBox(box), a.flags.insecure === true);
  const { box_cert_sha256: _oldPin, token_expires_at: _oldExpiry, ...prev } = loadCredentials() ?? ({} as Partial<Credentials>);
  saveCredentials({ ...prev, box: normalizeBox(box), token, ...(pin ? { box_cert_sha256: pin } : {}) } as Credentials);
  console.log(`credentials saved for ${normalizeBox(box)}`);
}

async function cmdPublish(a: Args) {
  const target = a.pos[0] ?? '.';
  const channel = str(a.flags, 'channel', 'public')!;
  if (channel !== 'public' && channel !== 'beta') throw new UsageError('publish --channel public|beta');
  const { store, token } = await publishCredentials(a);
  const { plu, manifest } = buildSigned(target, a.flags);

  // The id has to be under a namespace you own; say so before uploading 50 MB.
  let owned = loadCredentials()?.store_namespaces;
  if (!owned?.some((ns) => underNamespace(manifest.id, ns))) owned = (await refreshStoreNamespaces(store, token)) ?? undefined;
  // An app you already have in the store is yours whatever its namespace (Plum's own im.plum.* apps
  // belong to an account that owns no namespace for them).
  if (owned && !owned.some((ns) => underNamespace(manifest.id, ns)) && (await api.myAppIds(store, token).catch(() => [] as string[])).includes(manifest.id)) owned = undefined;
  if (owned && !owned.some((ns) => underNamespace(manifest.id, ns))) {
    throw new Error(
      `"${manifest.id}" is not under a namespace you own in Plum Store (${owned.length ? owned.join(', ') : 'none yet'}).\n` +
        `  Change "id" in manifest.json to ${owned.length ? asPrefix(owned[0]!) : 'dev.<your handle>.'}<name>. ${owned.length ? '' : NAMESPACE_HELP}`,
    );
  }

  // The store needs an icon for an app's first upload: --icon, else manifest.icon in the bundle.
  let icon: Buffer | undefined;
  const iconFlag = str(a.flags, 'icon');
  if (iconFlag) {
    icon = readFileSync(iconFlag);
    const why = iconProblem(icon);
    if (why) throw new Error(`--icon ${iconFlag}: ${why}`);
  }
  const bundled = manifest.icon ? readZip(plu).find((e) => e.name === manifest.icon)?.data : undefined;
  if (channel === 'public' && ((icon && isPlaceholderIcon(icon)) || (!icon && bundled && isPlaceholderIcon(bundled)))) {
    console.log('! the icon is still the placeholder from plum-dev init — put your own icon.png in before review; reviewers turn the placeholder down');
  }

  const r = await api.publish(store, token, plu, `${manifest.id}-${manifest.version}.plu`, channel, icon);
  console.log(`uploaded ${r.app_id} ${r.version} to ${store} (${channel}): ${r.status}${r.created_app ? ' (new app)' : ''}${r.rotated ? ', key rotation accepted' : ''}`);
  const signedBy = r.signed_by_plum && r.upload_kid
    ? `uploaded with your key ${r.upload_kid}, signed by Plum with the app key ${r.publisher_kid ?? '?'}`
    : `signed by ${r.publisher_kid ?? '?'}`;
  if (channel === 'beta') console.log(`${signedBy}; live now for your beta boxes (plum-dev testers ${r.app_id})`);
  else console.log(`${signedBy}; store countersign ${r.countersign_kind ?? 'none'} — a reviewer publishes it, you get mail either way`);
}

/** A token from --token / PLUM_PUBLISHER_TOKEN / login, else — inside GitHub Actions — one traded for the job's OIDC token. */
async function publishCredentials(a: Args): Promise<{ store: string; token: string }> {
  try {
    return storeCredentials({ store: str(a.flags, 'store'), token: str(a.flags, 'token') });
  } catch (e) {
    const store = (str(a.flags, 'store') || process.env.PLUM_STORE_URL || loadCredentials()?.store || 'https://store.plum.im').replace(/\/+$/, '');
    const token = await api.githubPublisherToken(store);
    if (!token) throw e;
    console.log('using a short-lived token from this GitHub Actions run (trusted publishing)');
    return { store, token };
  }
}

async function cmdHandover(a: Args) {
  const appId = a.pos[0];
  if (!appId) throw new UsageError('handover <app-id> [--recovery <recovery.key>] [--key <your.key>]');
  const { store, token } = storeCredentials({ store: str(a.flags, 'store'), token: str(a.flags, 'token') });
  let st = await api.appSigning(store, token, appId);
  if (st.state === 'active') {
    console.log(`${appId} is already signed by Plum (app key ${st.app_key_kid}). Keep uploading with your key as before.`);
    return;
  }
  if (st.mode === null) st = await api.appSigning(store, token, appId, true);
  if (st.state === 'active') {
    console.log(`${appId} is now signed by Plum (app key ${st.app_key_kid}); no box had it yet, so nothing else is needed.`);
    return;
  }
  if (!st.app_key_pub || !st.current_kid) throw new Error('the store did not return the app key');
  // Boxes trust the key the app was last published with; that key (or its recovery key) signs the move once.
  const recovery = str(a.flags, 'recovery');
  const own = loadKey(str(a.flags, 'key') ?? keyPath());
  let rot: Rotation;
  if (recovery) {
    if (!st.current_pub) throw new Error('the store does not know the full current key; sign with --key <the key the app was published with>');
    rot = makeRotation(appId, parsePublicKey(st.current_pub), { pub: parsePublicKey(st.app_key_pub) }, loadKey(recovery), 'recovery');
  } else {
    if (kid(own.pub) !== st.current_kid) {
      throw new Error(
        `${appId} was last published with ${st.current_kid}, but this key is ${kid(own.pub)}.\n` +
          '  Run it where that key is (--key <file>), or sign with its recovery key: --recovery <recovery.key>.',
      );
    }
    rot = makeRotation(appId, own.pub, { pub: parsePublicKey(st.app_key_pub) }, own, 'old');
  }
  const done = await api.putAppSigningRotation(store, token, appId, rot);
  console.log(`${appId}: boxes move from ${st.current_kid} to Plum's app key ${done.app_key_kid} with the next version.`);
  console.log('Keep uploading with your own key (plum-dev publish). If you lose it, add a new one at developer.plum.im › Keys.');
}

async function cmdTesters(a: Args) {
  const appId = a.pos[0];
  const verb = a.pos[1] ?? 'list';
  if (!appId) throw new UsageError('testers <app-id> [list | add <box-serial> [--note …] | rm <box-serial>]');
  const { store, token } = storeCredentials({ store: str(a.flags, 'store'), token: str(a.flags, 'token') });
  if (verb === 'list') {
    const rows = await api.testers(store, token, appId);
    if (!rows.length) console.log(`no beta boxes for ${appId} yet — plum-dev testers ${appId} add <box-serial>`);
    for (const t of rows) console.log(`${t.box_serial}${t.note ? '  ' + t.note : ''}`);
    return;
  }
  const serial = a.pos[2];
  if (!serial) throw new UsageError(`testers ${appId} ${verb} <box-serial>`);
  if (verb === 'add') {
    const t = await api.addTester(store, token, appId, serial, str(a.flags, 'note'));
    console.log(`${t.box_serial} now receives the beta channel of ${appId}`);
  } else if (verb === 'rm' || verb === 'remove') {
    await api.removeTester(store, token, appId, serial);
    console.log(`${serial} removed from ${appId} beta`);
  } else throw new UsageError('testers <app-id> [list | add <serial> | rm <serial>]');
}

/** "plum_pub_…abcd": the kind and the last four, never the secret part. */
export function maskToken(t: string): string {
  const kind = /^plum_[a-z]+_/.exec(t)?.[0] ?? '';
  return `${kind}…${t.length > kind.length + 8 ? t.slice(-4) : ''}`;
}

async function cmdEscrow(a: Args) {
  const verb = a.pos[0];
  // A passphrase on the command line stays in the shell history and in `ps`.
  if (a.flags.passphrase !== undefined) {
    throw new UsageError('escrow: --passphrase was removed (it ends up in shell history). Type it at the prompt, or set PLUM_ESCROW_PASSPHRASE.');
  }
  const which = a.flags['recovery-key'] ? keyPath() + '.recovery' : keyPath();
  if (verb === 'seal') {
    if (!existsSync(which)) throw new Error(`${which} not found`);
    const pass = process.env.PLUM_ESCROW_PASSPHRASE ?? (await ask('escrow passphrase (min 8 chars, not stored anywhere): '));
    const blob = sealEscrow(readFileSync(which), pass);
    const out = str(a.flags, 'o') ?? str(a.flags, 'out');
    if (out) {
      writeFileSync(out, blob + '\n', { mode: 0o600 });
      chmodSync(out, 0o600);
      console.log(`${out}: escrow blob for ${basename(which)} — paste it into developer.plum.im › Signing keys › Escrow`);
    } else console.log(blob);
    return;
  }
  if (verb === 'open') {
    const file = a.pos[1];
    if (!file) throw new UsageError('escrow open <blob-file> [-o key-file]');
    const pass = process.env.PLUM_ESCROW_PASSPHRASE ?? (await ask('escrow passphrase: '));
    const key = openEscrow(readFileSync(file, 'utf8'), pass);
    const out = str(a.flags, 'o') ?? str(a.flags, 'out') ?? which;
    if (existsSync(out) && !a.flags.force) throw new Error(`${out} exists; pass --force to overwrite`);
    writeFileSync(out, key, { mode: 0o600 });
    chmodSync(out, 0o600);
    console.log(`restored ${out}`);
    return;
  }
  throw new UsageError('escrow seal [--recovery-key] [-o file] | escrow open <blob-file> [-o key-file]');
}

async function cmdInit(a: Args) {
  const name = a.pos[0];
  if (!name) throw new UsageError('init <name> [--template panel|server-go] [--namespace dev.you.] [--id <app id>] [--dir <path>]');
  const template = (str(a.flags, 'template', 'panel') as Template);
  if (template !== 'panel' && template !== 'server-go') throw new UsageError(`unknown template "${template}" (panel | server-go)`);
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const flagNs = str(a.flags, 'namespace');
  const known = knownNamespace();
  const ns = flagNs ? asPrefix(flagNs) : known?.ns ?? guessedNamespace();
  const id = str(a.flags, 'id', ns + slug)!;
  const dir = resolve(str(a.flags, 'dir', slug)!);
  const files = scaffold(dir, name, id, template);
  console.log(`created ${dir} (${id}, template ${template}):`);
  for (const f of files) console.log(`  ${f}`);
  if (!str(a.flags, 'id') && !flagNs && !known) {
    console.log(`\n! ${ns} is a guess from your computer's user name, and Plum Store will refuse it unless it is yours.`);
    console.log(`  ${NAMESPACE_HELP}`);
    console.log('  To fix this app, change "id" in manifest.json.');
  }
  console.log('\nicon.png is a placeholder — replace it (a square PNG, 256–2048 px) before you publish.');
  if (template === 'server-go') {
    console.log(`next: cd ${basename(dir)}/server && go run -tags dev .        (your service on http://127.0.0.1:8787)`);
    console.log(`      cd ${basename(dir)} && plum-dev serve --service http://127.0.0.1:8787`);
    console.log('      plum-dev push builds the arm64 service for the box itself');
  } else console.log(`next: cd ${basename(dir)} && plum-dev serve`);
}

async function cmdValidate(a: Args) {
  const target = a.pos[0] ?? '.';
  const { entries, isPlu } = loadSource(target);
  const { manifest, problems } = checkBundle(entries, !!a.flags['allow-host-arch']);
  if (manifest) console.log(`${manifest.id} ${manifest.version} (${entries.filter((e) => !e.name.startsWith('META/')).length} files${manifest.server ? ', server' : ''})`);
  const errors = printProblems(problems);
  if (isPlu) {
    const v = verifyPlu(readFileSync(target));
    console.log(v.ok ? `  ✓ signed by ${v.kid}` : `  ! ${v.reason}`);
  }
  if (errors) { console.log(`${errors} error(s)`); process.exitCode = 1; }
  else console.log(problems.length ? 'ok (with warnings)' : 'ok');
}

async function cmdPackage(a: Args) {
  const target = a.pos[0] ?? '.';
  const { plu, manifest } = buildSigned(target, a.flags);
  const out = str(a.flags, 'o') ?? str(a.flags, 'out') ?? `${manifest.id}-${manifest.version}.plu`;
  writeFileSync(out, plu);
  console.log(`${out}  ${plu.length} bytes  sha256 ${createHash('sha256').update(plu).digest('hex')}`);
}

async function cmdSign(a: Args) {
  const input = a.pos[0];
  if (!input) throw new UsageError('sign <in.plu> [-o out.plu]');
  const out = str(a.flags, 'o') ?? str(a.flags, 'out') ?? input;
  const plu = resignPlu(readFileSync(input), signOptions(a.flags));
  writeFileSync(out, plu);
  const v = verifyPlu(plu);
  console.log(`${out}  signed by ${v.ok ? v.kid : '?'}  sha256 ${createHash('sha256').update(plu).digest('hex')}`);
}

async function cmdInspect(a: Args) {
  const input = a.pos[0];
  if (!input) throw new UsageError('inspect <file.plu>');
  const buf = readFileSync(input);
  const info = inspectPlu(buf);
  const v = verifyPlu(buf);
  if (a.flags.json) { console.log(JSON.stringify({ ...info, verify: v }, null, 2)); return; }
  console.log(`publisher  ${info.publisher ?? '(unsigned)'}${info.publisher ? '  kid ' + kid(parsePublicKey(info.publisher)) : ''}`);
  if (info.recovery) console.log(`recovery   ${info.recovery}  kid ${kid(parsePublicKey(info.recovery))}`);
  console.log(`signature  ${v.ok ? (v.form === 'v2' ? 'verifies (signed by Plum with the app key)' : 'verifies') : v.reason}`);
  console.log(`files      ${info.files.length}`);
  for (const f of info.files) console.log(`  ${f}`);
}

function mib(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function cmdBuild(a: Args) {
  const dir = a.pos[0] ?? '.';
  const kind = str(a.flags, 'template') as BuildKind | undefined;
  if (kind && !BUILD_KINDS.includes(kind)) throw new UsageError(`build [dir] --template ${BUILD_KINDS.join('|')}`);
  const r = await buildApp({
    dir,
    kind,
    dockerfile: str(a.flags, 'dockerfile'),
    docker: a.flags['no-docker'] ? false : undefined,
    log: (l) => console.log(l),
  });
  console.log(`  ✓ ${relative(process.cwd(), r.out) || basename(r.out)}  ${mib(r.bytes)}  static arm64 ELF`);
  console.log('next: plum-dev push');
}

/**
 * A server app whose binary is not there was never built — building it is what
 * the developer meant. `--build` forces a rebuild, `--no-build` opts out.
 */
async function buildForPush(target: string, a: Args): Promise<void> {
  if (a.flags['no-build'] || !existsSync(target) || statSync(target).isFile()) return;
  const mp = join(target, 'manifest.json');
  if (!existsSync(mp)) return;
  let bin: string | undefined;
  try {
    bin = (JSON.parse(readFileSync(mp, 'utf8')) as Manifest).server?.bin;
  } catch {
    return; // validate will report it
  }
  if (!bin) return;
  const missing = !existsSync(join(target, bin));
  if (!missing && !a.flags.build) return;
  console.log(missing ? `${bin} is not built yet — building it first (--no-build to skip)` : `rebuilding ${bin}`);
  const r = await buildApp({ dir: target, log: (l) => console.log('  ' + l) });
  console.log(`  ✓ ${bin}  ${mib(r.bytes)}`);
}

async function pushOnce(target: string, a: Args) {
  const c = requireCredentials(str(a.flags, 'target'), str(a.flags, 'env'));
  await buildForPush(target, a);
  const { plu, manifest } = buildSigned(target, a.flags);
  const appId = str(a.flags, 'app-id') ?? manifest.id;
  if (c.namespace && !underNamespace(appId, c.namespace)) {
    throw new Error(
      `"${appId}" is outside ${asPrefix(c.namespace)}, the namespace ${c.box} trusts this key for — the box would refuse it.\n` +
        `  Change "id" in manifest.json to ${asPrefix(c.namespace)}<name>, or pair again: plum-dev pair ${c.box} --namespace <prefix>`,
    );
  }
  const r = await api.install(c, plu, appId);
  console.log(`installed ${r.app_id} ${r.version} on ${c.box}  →  ${c.box}${r.url}${r.countersign_kind ? '' : '   (developer build: signed by ' + r.publisher_kid + ', no store countersign)'}`);
  return { c, manifest };
}

function snapshot(dir: string): string {
  const h = createHash('sha256');
  for (const e of collectFiles(dir, loadIgnore(dir))) h.update(e.name).update('\0').update(e.data).update('\0');
  return h.digest('hex');
}

async function cmdPush(a: Args) {
  const target = a.pos[0] ?? '.';
  const { c, manifest } = await pushOnce(target, a);
  if (a.flags.watch) {
    if (statSync(target).isFile()) throw new Error('--watch needs a directory');
    console.log('watching for changes (Ctrl-C to stop)…');
    let last = snapshot(target);
    for (;;) {
      await new Promise((r) => setTimeout(r, 1000));
      const now = snapshot(target);
      if (now === last) continue;
      last = now;
      try {
        await pushOnce(target, a);
      } catch (e) {
        console.error(`push failed: ${(e as Error).message}`);
      }
    }
  }
  if (a.flags.logs) {
    if (!manifest.server) { console.log('(no server in manifest; nothing to follow)'); return; }
    await api.followLogs(c, manifest.id, (l) => console.log(l));
  }
}

async function cmdLogs(a: Args) {
  const id = a.pos[0];
  if (!id) throw new UsageError('logs <app-id> [-f]');
  const c = requireCredentials(str(a.flags, 'target'), str(a.flags, 'env'));
  if (a.flags.f || a.flags.follow) await api.followLogs(c, id, (l) => console.log(l));
  else for (const l of await api.logs(c, id)) console.log(l);
}

async function cmdStatus(a: Args) {
  const id = a.pos[0];
  if (!id) throw new UsageError('status <app-id>');
  console.log(JSON.stringify(await api.status(requireCredentials(str(a.flags, 'target'), str(a.flags, 'env')), id), null, 2));
}

async function cmdRestart(a: Args) {
  const id = a.pos[0];
  if (!id) throw new UsageError('restart <app-id>');
  await api.restart(requireCredentials(str(a.flags, 'target'), str(a.flags, 'env')), id);
  console.log(`restarted ${id}`);
}

async function cmdUninstall(a: Args) {
  const id = a.pos[0];
  if (!id) throw new UsageError('uninstall <app-id>');
  await api.uninstall(requireCredentials(str(a.flags, 'target'), str(a.flags, 'env')), id);
  console.log(`uninstalled ${id}`);
}

async function cmdServe(a: Args) {
  const dir = resolve(a.pos[0] ?? '.');
  const mp = join(dir, 'manifest.json');
  if (!existsSync(mp)) throw new Error(`${mp} not found`);
  const m = JSON.parse(readFileSync(mp, 'utf8')) as Manifest;
  const port = Number(str(a.flags, 'port', '4040'));
  const service = str(a.flags, 'service');
  const { url } = await startServe({ dir, appId: m.id, perms: m.permissions ?? [], port, service });
  console.log(`serving ${m.id} from ${dir}`);
  console.log(`  ${url}`);
  if (service) console.log(`  /apps/${m.id}/svc/* → ${service} (with dev X-Plum-* identity headers)`);
  else if (m.server) console.log(`  manifest has a server; pass --service http://127.0.0.1:<port> to proxy plum.service calls to it`);
  console.log('  mock SDK is served as /apps/runtime/plum-sdk.js (Ctrl-C to stop)');
  await new Promise(() => {});
}

async function cmdRotate(a: Args) {
  const appId = str(a.flags, 'app-id');
  if (!appId) throw new UsageError('rotate --app-id <id> (--old <old.key> | --recovery <recovery.key> --old-pub <ed25519:…>) [--new <key>] [-o rotation.json]');
  const newKey = loadKey(str(a.flags, 'new') ?? keyPath());
  let rot;
  if (str(a.flags, 'old')) {
    const oldKey = loadKey(str(a.flags, 'old')!);
    rot = makeRotation(appId, oldKey.pub, newKey, oldKey, 'old');
  } else if (str(a.flags, 'recovery')) {
    const oldPub = str(a.flags, 'old-pub');
    if (!oldPub) throw new UsageError('--recovery also needs --old-pub <the lost key\'s public key, from any previous bundle: plum-dev inspect old.plu>');
    rot = makeRotation(appId, parsePublicKey(oldPub), newKey, loadKey(str(a.flags, 'recovery')!), 'recovery');
  } else throw new UsageError('rotate needs --old <key> or --recovery <key>');
  const out = str(a.flags, 'o') ?? str(a.flags, 'out') ?? 'rotation.json';
  writeFileSync(out, JSON.stringify(rot, null, 2) + '\n');
  console.log(`${out}: ${appId} ${kid(parsePublicKey(rot.old_pub))} → ${kid(newKey.pub)} (signed by ${rot.signer} key)`);
  console.log(`include it in the next release: plum-dev package --rotation ${out}`);
}

// ---- emulator (plum-box-dev): a Plum Box on this machine ----
//
// Two modes, one command. Native (the default) downloads the prebuilt core for
// this platform and runs it as a child process on 127.0.0.1; Docker (--docker)
// runs the plum-box-dev image, which is not on a public registry yet. The other
// subcommands follow the mode `up` recorded, so nothing depends on the daemon
// coming back.

function emuMode(a: Args, forStart: boolean): emu.Mode {
  return emu.chooseMode({ docker: !!a.flags.docker, native: !!a.flags.native }, forStart);
}

async function emuUp(a: Args, container: string) {
  if (emuMode(a, true) === 'docker') {
    try {
      emu.dockerCli(['compose', '-f', emu.composeFile(), 'up', '-d', ...(a.flags.pull ? ['--pull', 'always'] : [])]);
    } catch (e) {
      throw new Error(`${(e as Error).message}\n  The plum-box-dev image is not on a public registry yet — run the emulator without Docker: plum-dev emulator up`);
    }
    emu.writeState({ mode: 'docker', version: 'image', port: emu.DEFAULT_PORT, box: EMULATOR_BOX, container });
    console.log(`plum-box-dev is starting — web UI ${EMULATOR_BOX} (dev / plumbox-dev). Next: plum-dev emulator login`);
    return;
  }
  const port = Number(str(a.flags, 'port', String(emu.DEFAULT_PORT)));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UsageError('emulator up --port <1..65535>');
  const core = await emu.ensureBinary({ version: str(a.flags, 'core-version'), log: (l) => console.log(l) });
  const { state, ready } = await emu.startNative({ binary: core.path, version: core.version, port });
  console.log(`plum-box-dev is ${ready ? 'up' : 'starting'} — web UI ${state.box} (dev / plumbox-dev). Next: plum-dev emulator login`);
  console.log(`  native mode (no Docker), core ${core.version}: ${core.path}`);
  console.log(`  data ${emu.dataRoot()}   log ${emu.logPath()}`);
  if (!ready) console.log('  it has not answered on the port yet — plum-dev emulator logs -f');
}

async function cmdEmulator(a: Args) {
  const sub = a.pos[0] ?? 'status';
  const name = str(a.flags, 'container', emu.CONTAINER_NAME)!;
  switch (sub) {
    case 'up':
      await emuUp(a, name);
      return;
    case 'down': {
      if (emuMode(a, false) === 'docker') {
        emu.dockerCli(['compose', '-f', emu.composeFile(), 'down', ...(a.flags.volumes ? ['-v'] : [])]);
        return;
      }
      const how = await emu.stopNative();
      console.log(how === 'not running' ? 'the emulator is not running' : `emulator ${how}`);
      if (a.flags.volumes) {
        emu.resetNative();
        console.log(`removed ${emu.dataRoot()}`);
      }
      return;
    }
    case 'logs': {
      const follow = !!(a.flags.f || a.flags.follow);
      if (emuMode(a, false) === 'docker') {
        emu.dockerCli(['logs', ...(follow ? ['-f'] : ['--tail', '200']), name]);
        return;
      }
      const file = emu.logPath();
      if (!existsSync(file)) throw new Error(`${file}: no log yet — plum-dev emulator up`);
      const t = emu.tail(file, 200);
      if (t) console.log(t);
      if (follow) await emu.followLog(file, (l) => console.log(l));
      return;
    }
    case 'token':
      console.log(emu.readToken(emuMode(a, false), name));
      return;
    case 'login': {
      const mode = emuMode(a, false);
      const st = emu.readState();
      const box = (str(a.flags, 'box') || st?.box || EMULATOR_BOX).replace(/\/+$/, '');
      let token = str(a.flags, 'token');
      if (!token) {
        for (let i = 0; i < 30 && !token; i++) {
          try { token = emu.readToken(mode, name) || undefined; } catch { /* not up yet */ }
          if (!token) await new Promise((r) => setTimeout(r, 1000));
        }
        if (!token) throw new Error('could not read the emulator token (is it up? plum-dev emulator up); or pass --token');
      }
      if (!token.startsWith('plum_pat_')) throw new UsageError('emulator login --token <plum_pat_…>');
      const prev = loadCredentials() ?? { box: '', token: '' };
      saveCredentials({ ...prev, emulator: { box, token, logged_in_at: new Date().toISOString() } });
      console.log(`emulator session saved (${box}). Use it with: plum-dev push --target emulator   (or PLUM_DEV_TARGET=emulator)`);
      return;
    }
    case 'status': {
      const c = loadCredentials();
      console.log(c?.emulator ? `emulator  ${c.emulator.box}  (logged in ${c.emulator.logged_in_at ?? ''})` : 'emulator  (not logged in; plum-dev emulator login)');
      const st = emu.readState();
      if (emuMode(a, false) === 'native') {
        const run = emu.nativeRunning();
        if (run) console.log(`${emu.CONTAINER_NAME}  native  core ${run.version}  pid ${run.pid}  ${run.box}  (up since ${run.started_at ?? '?'})`);
        else console.log(`${emu.CONTAINER_NAME}  native  not running${st?.version && st.mode === 'native' ? `  (last core ${st.version})` : ''}`);
        return;
      }
      try { console.log(emu.dockerCli(['ps', '--filter', `name=${name}`, '--format', '{{.Names}}  {{.Status}}  {{.Ports}}'], { capture: true }).trim() || `${name}: not running`); } catch (e) { console.log((e as Error).message); }
      return;
    }
    default:
      throw new UsageError('emulator up [--native|--docker] [--core-version x.y.z] [--port 8080] [--pull] | down [--volumes] | logs [-f] | token | login [--token <pat>] [--box <url>] | status');
  }
}

async function cmdWhoami() {
  const c = loadCredentials();
  console.log(`config     ${configDir()}`);
  if (existsSync(keyPath())) {
    const k = loadKey(keyPath());
    console.log(`publisher  ${formatPublicKey(k.pub)}  kid ${kid(k.pub)}`);
  } else console.log('publisher  (no key; run plum-dev keygen)');
  if (c) console.log(`box        ${c.box}${c.namespace ? '  namespace ' + c.namespace : ''}${c.paired_at ? '  paired ' + c.paired_at : ''}${c.token_expires_at ? '  token until ' + c.token_expires_at : ''}`);
  else console.log('box        (not paired; run plum-dev pair <box-url>)');
  if (c?.emulator) console.log(`emulator   ${c.emulator.box}  (plum-dev push --target emulator)`);
  if (c?.publisher_token) {
    console.log(`store      ${c.store || 'https://store.plum.im'}  token ${maskToken(c.publisher_token)}`);
    const { store, token } = storeCredentials({});
    const ns = (await refreshStoreNamespaces(store, token)) ?? c.store_namespaces;
    console.log(`namespace  ${ns?.length ? ns.join(', ') : ns ? '(none yet — open developer.plum.im once)' : '(unknown — the store did not answer)'}`);
  } else console.log('store      (no publisher token; plum-dev login --publisher-token <plum_pub_…>)');
}

const HELP = `plum-dev ${VERSION} — build, sign and install Plum Box apps on your own box

  keygen [--force]                       create publisher + recovery keys
  pair <box-url> [--name N] [--namespace dev.me.] [--code ABCD-2345] [--insecure]
                                         --insecure: a LAN address without a matching certificate; pins it
  login --box <url> --token <plum_pat_…> [--insecure]  |  login --publisher-token <plum_pub_…> [--store <url>]
  init <name> [--template panel|server-go] [--namespace dev.you.] [--id <app id>]
  validate [dir|.plu] [--allow-host-arch]
  package [dir] [-o out.plu] [--rotation rotation.json] [--no-recovery]
  sign <in.plu> [-o out.plu]
  inspect <.plu> [--json]
  build [dir] [--template go|rust|zig|dockerfile] [--dockerfile <path>]
  push [dir|.plu] [--app-id <id>] [--logs] [--watch] [--build|--no-build] [--target box|emulator]
  logs <app-id> [-f]
  status | restart | uninstall <app-id>        (all accept --target emulator)
  emulator up [--native|--docker] [--core-version x.y.z] [--port 8080] [--pull]
           | down [--volumes] | logs [-f] | token | login [--token …] | status
  serve [dir] [--port 4040] [--service http://127.0.0.1:8080]
  rotate --app-id <id> (--old <key> | --recovery <key> --old-pub <pub>) [-o rotation.json]
  publish [dir|.plu] [--store <url>] [--token <plum_pub_…>] [--channel public|beta] [--icon icon.png]
  testers <app-id> [list | add <box-serial> [--note …] | rm <box-serial>]
  escrow seal [--recovery-key] [-o blob.txt] | escrow open <blob.txt> [-o key-file]
  whoami

--env production|staging (default production; or PLUM_DEV_ENV): which Plum environment's boxes pair, login and the box commands accept

env: PLUM_DEV_HOME (config dir, default ~/.config/plum-dev), PLUM_DEV_KEY (publisher key path), PLUM_DEV_TARGET (box|emulator),
     PLUM_DEV_EMULATOR_MODE (docker|native), PLUM_DEV_CACHE (downloaded cores, default ~/.cache/plum-dev/emulator),
     PLUM_DEV_DATA (emulator data, default ~/.local/share/plum-dev/emulator)`;

export async function main(argv: string[]): Promise<void> {
  const a = parseArgs(argv);
  if (a.flags.version || a.flags.v) { console.log(VERSION); return; }
  if (!a.cmd || a.flags.help || a.flags.h || a.cmd === 'help') { console.log(HELP); return; }
  const commands: Record<string, (a: Args) => Promise<void>> = {
    keygen: cmdKeygen, pair: cmdPair, login: cmdLogin, init: cmdInit, validate: cmdValidate, package: cmdPackage, sign: cmdSign,
    inspect: cmdInspect, build: cmdBuild, push: cmdPush, logs: cmdLogs, status: cmdStatus, restart: cmdRestart, uninstall: cmdUninstall,
    serve: cmdServe, rotate: cmdRotate, whoami: cmdWhoami, publish: cmdPublish, testers: cmdTesters, escrow: cmdEscrow,
    emulator: cmdEmulator, handover: cmdHandover,
  };
  const fn = commands[a.cmd];
  if (!fn) throw new UsageError(`unknown command "${a.cmd}"\n\n${HELP}`);
  await fn(a);
}

/** What to do next for the errors a new developer actually meets. */
export function errorHint(e: api.BoxError): string | undefined {
  switch (e.code) {
    case 'icon_required':
    case 'bad_icon':
      return 'add a square PNG icon (256–2048 px, at most 1 MiB): "icon": "icon.png" in manifest.json, or plum-dev publish --icon <png>';
    case 'namespace_required':
      return `the app id must be under a namespace you own — plum-dev whoami shows yours (developer.plum.im/namespaces)`;
    case 'key_not_registered':
      return 'register this key in the console first (developer.plum.im/keys); plum-dev whoami prints its public line. A second key starts 48 hours after you add it';
    case 'not_connected':
      return 'connect this workflow to the app in the console (developer.plum.im › your app › GitHub): owner, repository, workflow file name';
    case 'token_app_scope':
      return 'this GitHub workflow is connected to other apps; connect it to this one too (developer.plum.im › your app › GitHub)';
    case 'signed_by_plum':
      return 'Plum signs this app; a lost key is replaced at developer.plum.im/keys (no rotation needed)';
    case 'publisher_untrusted':
      return 'the box trusts this key only for the namespace you paired with (plum-dev whoami) — change "id" in manifest.json, or pair again with --namespace';
    case 'version_exists':
    case 'version_not_increasing':
      return 'raise "version" in manifest.json';
    case 'pairing_closed':
      return 'the box owner opens Settings › Developer and presses "Accept pairing"; then run plum-dev pair again within 10 minutes';
    case 'pairing_locked':
      return `too many wrong codes, so the box stopped pairing for a while${e.retryAfter ? ` — try again in about ${Math.ceil(e.retryAfter / 60)} min` : ''}; the owner is told on the box`;
    case 'pairing_rate_limited':
      return `too many pairing requests from here — wait${e.retryAfter ? ` about ${Math.ceil(e.retryAfter / 60)} min` : ' a few minutes'} and run plum-dev pair again`;
    case 'pairing_failed':
    case 'pairing_code_invalid':
      if (e.status === 404) return 'the request expired or was withdrawn on the box — run plum-dev pair again for a new code';
      return 'the code did not match — use the code the box shows for this request (same kid), letters and digits as shown';
  }
  if (e.origin === 'box' && e.status === 401) {
    return 'the box no longer accepts this developer token (it expired, or was revoked) — run plum-dev pair <box-url> again (for the emulator: plum-dev emulator login)';
  }
  if (e.origin === 'store' && e.status === 401) return 'the publisher token was refused — make a new one at developer.plum.im/tokens, then plum-dev login --publisher-token <plum_pub_…>';
  return undefined;
}

const isEntry = process.argv[1] && /(^|\/)(cli\.js|plum-dev)$/.test(process.argv[1]);
if (isEntry) {
  main(process.argv.slice(2)).catch((e: unknown) => {
    if (e instanceof api.BoxError) {
      console.error(`plum-dev: ${e.origin === 'store' ? 'Plum Store' : 'the box'} said ${e.status} ${e.code}: ${e.message}`);
      const hint = errorHint(e);
      if (hint) console.error(`  → ${hint}`);
    }
    else if (e instanceof UsageError) console.error(`usage: plum-dev ${e.message}`);
    else console.error(`plum-dev: ${(e as Error).message}`);
    process.exit(1);
  });
}
