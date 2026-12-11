// manifest.json validation, mirroring the box (plum-box-core
// internal/apps/manifest.go) so a bundle that passes here installs there.

export interface ServerLimits {
  memory?: string;
  cpu?: number;
  pids?: number;
}

export interface Manifest {
  id: string;
  name: string;
  version: string;
  entry?: string;
  icon?: string;
  mimeTypes?: string[];
  permissions?: string[];
  description?: string;
  mobile?: boolean;
  server?: { bin: string; args?: string[]; healthPath?: string; limits?: ServerLimits };
  clients?: ClientSpec[];
  protocols?: ProtocolSpec[];
  mcp?: MCPSpec;
}

/** One registered OAuth client of the app (a companion app). */
export interface ClientSpec {
  client_id: string;
  display_name: string;
  platform: string;
  redirect_uris: string[];
  scopes_allowed: string[];
}

/** One standard-protocol mount the app's service answers (core proxies it verbatim). */
export interface ProtocolSpec {
  type: string;
  mount: string;
}

/** manifest.mcp: AI tools the app's service answers (core publishes them on /mcp). */
export interface MCPSpec {
  tools: MCPTool[];
}

/** One AI tool. Published as "<manifest.id>.<name>"; a call is POST path with the arguments as JSON. */
export interface MCPTool {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  path: string;
}

/** Limits mirroring plum-box-core internal/apps/mcp.go (validateMCP). */
export const MAX_MCP_TOOLS = 32;
export const MAX_MCP_TITLE = 80;
export const MAX_MCP_DESCRIPTION = 1024;
export const MAX_MCP_SCHEMA_BYTES = 8 * 1024;
export const MAX_MCP_PUBLISHED_NAME = 128;
export const MCP_TOOL_NAME_RE = /^[a-z0-9_][a-z0-9_-]{0,63}$/;
export const MCP_TOOL_PATH_RE = /^\/[A-Za-z0-9._~/-]{0,255}$/;
export const MCP_ANNOTATIONS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const;

export const PROTOCOL_TYPES = ['webdav', 'caldav', 'carddav'] as const;
export const MAX_PROTOCOLS = 4;
/** The optional one-segment suffix of a mount, mirroring core's protocolSegmentRe. */
export const PROTOCOL_SEGMENT_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** Ids core serves itself; an app may not take them (apps.ReservedAppIDs). */
export const RESERVED_APP_IDS = ['files', 'runtime'] as const;

export const CLIENT_PLATFORMS = ['ios', 'android', 'macos', 'windows', 'linux', 'web', 'cli'] as const;
export const CLIENT_LABEL_RE = /^[a-z0-9-]{1,32}$/;
export const MAX_CLIENTS = 10;
export const MAX_CLIENT_REDIRECTS = 8;
/**
 * Scopes a client may be registered for; read/write are aliases of files:read / files:read+files:write.
 * files:app is the app's own folder only (the box makes /Apps/<name> and the token reaches nothing else).
 * Not a `permissions` entry: an in-box app has no app folder of its own.
 */
export const OAUTH_SCOPES = ['files:app', 'files:read', 'files:write', 'user:profile', 'read', 'write'] as const;

/** RFC 8252 native redirect target: custom scheme with a host/opaque part, or http loopback (any port). */
export function isNativeRedirect(uri: string): boolean {
  if (!uri || uri.length > 512) return false;
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  const scheme = u.protocol.replace(/:$/, '').toLowerCase();
  if (scheme === 'http') return ['127.0.0.1', '[::1]', 'localhost'].includes(u.hostname.toLowerCase());
  if (['https', 'ftp', 'ws', 'wss', ''].includes(scheme)) return false;
  // A custom scheme must deep-link somewhere: "myapp://cb" or "com.example.app:/oauth".
  return uri.length > scheme.length + 1;
}

export const ALLOWED_PERMISSIONS = ['files:read', 'files:write', 'photos:write', 'user:profile', 'service:call'] as const;
export const ID_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/;
/**
 * KEEP IN SYNC with plum-store app/manifest.py (VERSION_RE) and plum-box-core
 * internal/apps/manifest.go: the version names store paths and file names and
 * goes into CI scripts, so it is digits and dots with an optional -suffix.
 */
export const VERSION_RE = /^[0-9]{1,9}(\.[0-9]{1,9}){0,3}(-[0-9A-Za-z.]{1,32})?$/;
export const MAX_NAME_CHARS = 80;
/** Control characters (U+0000–U+001F, U+007F) are refused in name. */
export const NAME_CONTROL_RE = /[\u0000-\u001f\u007f]/;
export const MAX_MANIFEST_BYTES = 32 * 1024;
export const MAX_PLU_BYTES = 50 * 1024 * 1024;
export const MAX_ENTRY_BYTES = 32 * 1024 * 1024;
export const MAX_BUNDLE_FILES = 2000;
export const RESERVED_PREFIXES = ['im.plum', 'plum'];

export interface Problem {
  level: 'error' | 'warning';
  message: string;
}

export function parseByteSize(s: string): number {
  let t = s.trim().toUpperCase();
  t = t.replace(/I?B$/, '');
  let mult = 1;
  if (t.endsWith('K')) { mult = 1 << 10; t = t.slice(0, -1); }
  else if (t.endsWith('M')) { mult = 1 << 20; t = t.slice(0, -1); }
  else if (t.endsWith('G')) { mult = 1 << 30; t = t.slice(0, -1); }
  const n = Number(t.trim());
  if (!Number.isInteger(n) || n <= 0) throw new Error(`size "${s}": expected e.g. 256M or 1G`);
  return n * mult;
}

function safeRelative(p: string): boolean {
  if (!p || p.startsWith('/') || p.includes('\0')) return false;
  const parts = p.split('/');
  return parts.every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

/**
 * Validates a manifest against the box's rules. `exists` says whether a
 * bundle-relative path is in the bundle (pass undefined to skip).
 */
export function validateManifest(raw: Buffer, exists?: (rel: string) => boolean): { manifest: Manifest | null; problems: Problem[] } {
  const problems: Problem[] = [];
  const err = (message: string) => problems.push({ level: 'error', message });
  const warn = (message: string) => problems.push({ level: 'warning', message });
  if (raw.length === 0) { err('manifest.json is empty'); return { manifest: null, problems }; }
  if (raw.length > MAX_MANIFEST_BYTES) err(`manifest.json is ${raw.length} bytes; max ${MAX_MANIFEST_BYTES}`);
  let m: Manifest;
  try {
    m = JSON.parse(raw.toString('utf8')) as Manifest;
  } catch (e) {
    err(`manifest.json does not parse: ${(e as Error).message}`);
    return { manifest: null, problems };
  }
  if (typeof m !== 'object' || m === null) { err('manifest.json must be an object'); return { manifest: null, problems }; }
  if (!m.id) err('id is required');
  else if (typeof m.id !== 'string') err('id must be a string');
  else if (!ID_RE.test(m.id)) err(`id "${m.id}" must match ${ID_RE}`);
  else if (RESERVED_PREFIXES.some((r) => m.id === r || m.id.startsWith(r + '.'))) warn(`id "${m.id}" is in a namespace reserved for Plum; the store will refuse it`);
  if (m.id && (RESERVED_APP_IDS as readonly string[]).includes(m.id)) err(`id "${m.id}" is reserved by the box (it already serves that path)`);
  if (!m.name) err('name is required');
  else if (typeof m.name !== 'string') err('name must be a string');
  else if ([...m.name].length > MAX_NAME_CHARS) err(`name is longer than ${MAX_NAME_CHARS} characters`);
  else if (NAME_CONTROL_RE.test(m.name)) err('name must not contain control characters');
  if (!m.version) err('version is required');
  else if (typeof m.version !== 'string') err('version must be a string, e.g. "1.2.3"');
  else if (!VERSION_RE.test(m.version)) err(`version ${JSON.stringify(m.version)} must look like 1.2.3 (up to four numbers, optional -suffix of letters, digits and dots)`);
  const entry = m.entry || 'index.html';
  if (!safeRelative(entry)) err(`entry "${entry}" is not a safe relative path`);
  else if (exists && !exists(entry)) err(`entry "${entry}" is not in the bundle`);
  if (m.icon) {
    if (!safeRelative(m.icon)) err(`icon "${m.icon}" is not a safe relative path`);
    else if (exists && !exists(m.icon)) err(`icon "${m.icon}" is not in the bundle`);
  }
  if (m.permissions !== undefined) {
    if (!Array.isArray(m.permissions)) err('permissions must be an array');
    else for (const p of m.permissions) if (!(ALLOWED_PERMISSIONS as readonly string[]).includes(p)) err(`unknown permission "${p}" (allowed: ${ALLOWED_PERMISSIONS.join(', ')})`);
  }
  if (m.server !== undefined) {
    if (typeof m.server !== 'object' || m.server === null) err('server must be an object');
    else {
      if (!m.server.bin) err('server.bin is required when server is set');
      else if (!safeRelative(m.server.bin)) err(`server.bin "${m.server.bin}" is not a safe relative path`);
      else if (exists && !exists(m.server.bin)) err(`server.bin "${m.server.bin}" is not in the bundle`);
      if (!(m.permissions ?? []).includes('service:call')) warn('server is set but permissions lacks service:call; the web UI will not be able to reach it');
      const l = m.server.limits;
      if (l) {
        if (l.memory !== undefined) { try { parseByteSize(l.memory); } catch (e) { err(`server.limits.memory: ${(e as Error).message}`); } }
        if (l.cpu !== undefined && (l.cpu < 0 || l.cpu > 400)) err(`server.limits.cpu ${l.cpu} out of range (0..400)`);
        if (l.pids !== undefined && (l.pids < 0 || l.pids > 1024)) err(`server.limits.pids ${l.pids} out of range (0..1024)`);
      }
    }
  }
  if (m.clients !== undefined) {
    if (!Array.isArray(m.clients)) err('clients must be an array');
    else {
      if (m.clients.length > MAX_CLIENTS) err(`clients: at most ${MAX_CLIENTS} entries`);
      const seen = new Set<string>();
      m.clients.forEach((c, i) => {
        const at = `clients[${i}]`;
        if (typeof c !== 'object' || c === null) { err(`${at} must be an object`); return; }
        const prefix = `${m.id}:`;
        if (typeof c.client_id !== 'string' || !c.client_id.startsWith(prefix) || !CLIENT_LABEL_RE.test(c.client_id.slice(prefix.length))) {
          err(`${at}.client_id must be "${prefix}<label>" with label [a-z0-9-]{1,32}`);
        } else if (seen.has(c.client_id)) err(`${at}.client_id "${c.client_id}" repeated`);
        else seen.add(c.client_id);
        if (typeof c.display_name !== 'string' || !c.display_name.trim() || c.display_name.length > 80) err(`${at}.display_name: 1..80 characters`);
        if (!(CLIENT_PLATFORMS as readonly string[]).includes(c.platform)) err(`${at}.platform must be one of ${CLIENT_PLATFORMS.join(', ')}`);
        if (!Array.isArray(c.redirect_uris) || c.redirect_uris.length === 0 || c.redirect_uris.length > MAX_CLIENT_REDIRECTS) err(`${at}.redirect_uris: 1..${MAX_CLIENT_REDIRECTS} entries`);
        else for (const u of c.redirect_uris) if (!isNativeRedirect(String(u))) err(`${at}.redirect_uris: "${u}" is not a native redirect target (custom scheme or http loopback; https is never allowed)`);
        if (!Array.isArray(c.scopes_allowed) || c.scopes_allowed.length === 0 || c.scopes_allowed.length > 8) err(`${at}.scopes_allowed: 1..8 entries`);
        else for (const sc of c.scopes_allowed) {
          const s = String(sc).trim().toLowerCase();
          if ((OAUTH_SCOPES as readonly string[]).includes(s)) continue;
          if (s === `service:call:${m.id}`) continue;
          if (s.startsWith('service:call:')) err(`${at}.scopes_allowed: "${s}" names another app's service (only service:call:${m.id})`);
          else err(`${at}.scopes_allowed: unknown scope "${s}" (files:app, files:read, files:write, user:profile, service:call:${m.id})`);
        }
      });
    }
  }
  if (m.protocols !== undefined) {
    if (!Array.isArray(m.protocols)) err('protocols must be an array');
    else if (m.protocols.length > 0) {
      if (m.protocols.length > MAX_PROTOCOLS) err(`protocols: at most ${MAX_PROTOCOLS} mounts`);
      if (!m.server) err('protocols requires server');
      if (!(m.permissions ?? []).includes('service:call')) err('protocols requires the "service:call" permission');
      const base = `/dav/${m.id}/`;
      const mounted = new Set<string>();
      m.protocols.forEach((pr, i) => {
        const at = `protocols[${i}]`;
        if (typeof pr !== 'object' || pr === null) { err(`${at} must be an object`); return; }
        if (!(PROTOCOL_TYPES as readonly string[]).includes(pr.type)) err(`${at}.type must be one of ${PROTOCOL_TYPES.join(', ')}`);
        const mount = typeof pr.mount === 'string' ? pr.mount.trim() : '';
        if (mount !== base) {
          const rest = mount.startsWith(base) ? mount.slice(base.length) : null;
          if (rest === null || !rest.endsWith('/') || !PROTOCOL_SEGMENT_RE.test(rest.slice(0, -1))) {
            err(`${at}.mount "${pr.mount}" must be "${base}" or "${base}" plus one [a-z0-9._-] segment`);
          }
        }
        if (mounted.has(mount)) err(`${at}.mount "${mount}" repeated`);
        else mounted.add(mount);
      });
    }
  }
  if (m.mcp !== undefined) validateMCP(m, err);
  return { manifest: m, problems };
}

function mcpText(s: unknown, min: number, max: number): string | null {
  if (s === undefined && min === 0) return null;
  if (typeof s !== 'string') return 'must be a string';
  const n = [...s.trim()].length;
  if (n < min || n > max) return `${min}..${max} characters`;
  if (/[\u0000-\u0009\u000b-\u001f\u007f]/.test(s)) return 'has a control character';
  return null;
}

function mcpSchema(v: unknown, input: boolean): string | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return 'must be a JSON object';
  if (Buffer.byteLength(JSON.stringify(v)) > MAX_MCP_SCHEMA_BYTES) return `larger than ${MAX_MCP_SCHEMA_BYTES} bytes`;
  if (input && (v as Record<string, unknown>).type !== 'object') return 'must have "type": "object"';
  return null;
}

/** Mirrors plum-box-core apps.validateMCP. */
function validateMCP(m: Manifest, err: (msg: string) => void): void {
  const spec = m.mcp as unknown;
  if (typeof spec !== 'object' || spec === null) { err('mcp must be an object'); return; }
  const tools = (spec as MCPSpec).tools as unknown;
  if (!Array.isArray(tools) || tools.length === 0) { err('mcp.tools: at least one tool (or leave mcp out)'); return; }
  if (tools.length > MAX_MCP_TOOLS) err(`mcp.tools: at most ${MAX_MCP_TOOLS} tools`);
  if (!m.server) err('mcp requires server');
  if (!(m.permissions ?? []).includes('service:call')) err('mcp requires the "service:call" permission');
  const seen = new Set<string>();
  tools.forEach((t, i) => {
    const at = `mcp.tools[${i}]`;
    if (typeof t !== 'object' || t === null) { err(`${at} must be an object`); return; }
    const tool = t as MCPTool;
    if (typeof tool.name !== 'string' || !MCP_TOOL_NAME_RE.test(tool.name)) err(`${at}.name must match ${MCP_TOOL_NAME_RE.source}`);
    else if (`${m.id}.${tool.name}`.length > MAX_MCP_PUBLISHED_NAME) err(`${at}.name "${tool.name}": id + "." + name is longer than ${MAX_MCP_PUBLISHED_NAME} characters`);
    else if (seen.has(tool.name)) err(`${at}.name "${tool.name}" repeated`);
    else seen.add(tool.name);
    const title = mcpText(tool.title, 0, MAX_MCP_TITLE);
    if (title) err(`${at}.title: ${title}`);
    const desc = mcpText(tool.description, 1, MAX_MCP_DESCRIPTION);
    if (desc) err(`${at}.description: ${desc}`);
    const input = mcpSchema(tool.inputSchema, true);
    if (input) err(`${at}.inputSchema: ${input}`);
    if (tool.outputSchema !== undefined) {
      const output = mcpSchema(tool.outputSchema, false);
      if (output) err(`${at}.outputSchema: ${output}`);
    }
    if (tool.annotations !== undefined) {
      const a = tool.annotations as Record<string, unknown>;
      if (typeof a !== 'object' || a === null) err(`${at}.annotations must be an object`);
      else for (const [k, v] of Object.entries(a)) {
        if (!(MCP_ANNOTATIONS as readonly string[]).includes(k)) err(`${at}.annotations: unknown hint "${k}"`);
        else if (typeof v !== 'boolean') err(`${at}.annotations.${k} must be true or false`);
      }
    }
    const path = tool.path;
    if (typeof path !== 'string' || !MCP_TOOL_PATH_RE.test(path) || path.includes('/../') || path.endsWith('/..') || path.includes('//')) {
      err(`${at}.path must be an absolute path on the app's service ([A-Za-z0-9._~/-], no "..")`);
    }
  });
}

/** Checks that a server binary is a 64-bit little-endian ELF for arm64. */
export function checkElf(bin: Buffer, allowHost = false): Problem | null {
  if (bin.length < 64 || bin[0] !== 0x7f || bin[1] !== 0x45 || bin[2] !== 0x4c || bin[3] !== 0x46) {
    return { level: 'error', message: 'server.bin is not an ELF executable' };
  }
  if (bin[4] !== 2) return { level: 'error', message: 'server.bin must be a 64-bit ELF' };
  const machine = bin.readUInt16LE(18);
  if (machine !== 0xb7) {
    const msg = `server.bin is built for ELF machine 0x${machine.toString(16)}; the box runs arm64 (GOOS=linux GOARCH=arm64)`;
    return allowHost ? { level: 'warning', message: msg + ' — only the emulator can run it' } : { level: 'error', message: msg };
  }
  return null;
}
