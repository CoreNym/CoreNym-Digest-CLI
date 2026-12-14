import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { z } from 'zod';
import { configDir, writeJson } from './config.ts';
import { issued, registration, sessionSchema, type Registration } from './oauth.ts';
import { signal } from './runtime.ts';
import type { UI } from './types.ts';

// Only this non-credential index goes on disk. The subject fingerprint keeps
// returning sign-ins bound to the original identity even after local logout.
const hostSchema = z.object({
  host: z.string().regex(/^urn:uuid:[0-9a-f-]{36}$/),
  active: issued.optional(),
  accounts: z.array(z.object({ client: issued, identity: z.string().regex(/^[\w-]{43}$/), welcomed: z.boolean() })),
});
type Host = z.infer<typeof hostSchema>;

interface CredentialEntry {
  getPassword(): Promise<string | null>;
  setPassword(value: string): Promise<void>;
  deleteCredential(): Promise<boolean>;
}

export const storage = {
  directory: configDir,
  async entry(name: string): Promise<CredentialEntry> {
    // Native binaries may not exist on this platform. Local and session-only
    // use must still work when even importing the binding would fail.
    const { AsyncEntry } = await import('@napi-rs/keyring');
    return new AsyncEntry('corenym-digest', name, { linux: { store: 'secret-service' } });
  },
};

// Include the host identifier in the credential namespace. Profiles in distinct
// config roots cannot accidentally rotate the same renewable session.
export function sessionName(host: Host, client: string) {
  return `${host.host}:${client}`;
}

export async function loadHost(create = false): Promise<Host | undefined> {
  try {
    return hostSchema.parse(JSON.parse(await readFile(join(storage.directory, 'oauth-host.json'), 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('无法读取 ChatGPT 账户索引，请检查 oauth-host.json。');
    if (!create) return;
    const host: Host = { host: `urn:uuid:${randomUUID()}`, accounts: [] };
    await saveHost(host);
    return host;
  }
}

export async function saveHost(host: Host) {
  await writeJson(join(storage.directory, 'oauth-host.json'), hostSchema.parse(host));
}

// Serialize read/refresh/write across CLI processes. Never steal a lock from a
// live process: replaying a rotating refresh token can invalidate the session.
export async function exclusive<T>(action: () => Promise<T>): Promise<T> {
  const lock = join(storage.directory, 'oauth.lock');
  await mkdir(storage.directory, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 30_000;
  for (;;) {
    signal.throwIfAborted();
    try {
      await mkdir(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (Date.now() >= deadline) throw new Error(`认证操作进行中。请稍后再试；仅在确认所有进程已退出后移除空目录 ${lock}。`);
      await pause(100, undefined, { signal });
    }
  }
  try { return await action(); }
  finally { await rmdir(lock); }
}

const memory = new Map<string, string>();
const storageError = '系统安全存储不可用，请解锁钥匙串、凭据管理器或 Secret Service 后重试。';

export function temporary(name: string) {
  return memory.has(name);
}

export async function readSecret(name: string) {
  try {
    const value = memory.get(name) ?? await (await storage.entry(name)).getPassword();
    return value === null ? undefined : JSON.parse(value) as unknown;
  } catch { throw new Error(storageError); }
}

export async function readSession(host: Host, account: Registration) {
  const data = await readSecret(sessionName(host, account.client));
  if (data === undefined) return;
  const session = sessionSchema.safeParse(data).data;
  if (!session || session.client !== account.client || registration(session, false).identity !== account.identity) {
    throw new Error('保存的 ChatGPT 会话与所选注册不匹配，请退出后重新登录。');
  }
  return session;
}

export async function storeSecret(name: string, data: unknown, ui: UI) {
  const encoded = JSON.stringify(data);
  if (!memory.has(name)) {
    try {
      await (await storage.entry(name)).setPassword(encoded);
      return;
    } catch {
      if (!ui.interactive || !await ui.confirm(`${storageError}是否仅在当前进程使用新凭证？此前保存的凭证可能仍存在。`, false)) {
        throw new Error(storageError);
      }
    }
  }
  memory.set(name, encoded);
}

export async function removeSecret(name: string) {
  memory.delete(name);
  try { await (await storage.entry(name)).deleteCredential(); }
  catch { throw new Error(storageError); }
}
