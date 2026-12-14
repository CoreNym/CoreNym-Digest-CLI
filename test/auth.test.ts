import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { connect, login, logout, status } from '../src/auth.ts';
import { defaults } from '../src/config.ts';
import { infer, selectModel } from '../src/oauth-http.ts';
import { loadHost, saveHost, sessionName, storage } from '../src/oauth-store.ts';
import { authorized, registration, signIn, type Session } from '../src/oauth.ts';
import type { UI } from '../src/types.ts';

const permission = 'chatgpt.tokens.use.direct';
const synthetic = 'opaque-api-secret';
const ui: UI = {
  interactive: true, log() {}, async confirm() { return false; }, async choose() { return 1; },
  async input(_, initial) { return initial!; }, async password() { return synthetic; },
};

async function isolate(t: TestContext) {
  const original = { ...storage };
  const dir = await mkdtemp(join(tmpdir(), 'digest-auth-'));
  const secrets = new Map<string, string>();
  storage.directory = dir;
  storage.entry = async name => ({
    async setPassword(value: string) { secrets.set(name, value); },
    async getPassword() { return secrets.get(name) ?? null; },
    async deleteCredential() { return secrets.delete(name); },
  });
  t.after(async () => {
    Object.assign(storage, original);
    await rm(dir, { recursive: true, force: true });
  });
  return secrets;
}

const session: Session = {
  client: 'oaiapp_test', subject: 'local-subject', id: 'opaque-identity', access: 'opaque-access',
  refresh: 'opaque-renewal', scopes: [permission], expires: 0, refreshAfter: 0,
};
const chat = { ...defaults(), provider: 'chatgpt' as const };

async function signedIn(t: TestContext, data = session) {
  const secrets = await isolate(t);
  const host = (await loadHost(true))!;
  host.accounts.push(registration(data, true));
  host.active = data.client;
  await saveHost(host);
  const name = sessionName(host, data.client);
  secrets.set(name, JSON.stringify(data));
  return { secrets, host, name };
}

test('API Key stays bound to the full normalized base, with no redirect, echo or use after logout', async t => {
  await isolate(t);
  const c = await login({ ...defaults(), baseUrl: 'https://example.org/custom/v1/' }, ui);
  assert.equal(c.baseUrl, 'https://example.org/custom/v1');
  assert.equal(JSON.stringify([c, await status(c)]).includes(synthetic), false);
  let count = 0;
  const replies = ['正常结果', synthetic];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    count++;
    assert.equal(url, 'https://example.org/custom/v1/chat/completions');
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${synthetic}`);
    return Response.json({ choices: [{ message: { content: replies.shift() } }] });
  });
  for (const baseUrl of ['https://example.org/other', 'https://attacker.invalid/custom/v1']) {
    await assert.rejects(connect({ ...c, baseUrl }, ui), /Base URL/);
  }
  assert.equal(count, 0);
  const complete = await connect(c, ui);
  assert.equal(await complete('总结', '输入'), '正常结果');
  await assert.rejects(complete('总结', '输入'), /已拦截/);
  await logout();
  await assert.rejects(complete('总结', '输入'), /auth login/);
  assert.equal(count, 2);
});

test('reject unsafe base URLs before asking for a key, and require explicit opt-in for process-only storage', async t => {
  const secrets = await isolate(t);
  for (const baseUrl of ['http://remote.invalid', 'https://user:pass@example.org', 'https://example.org?key=x']) {
    await assert.rejects(login({ ...defaults(), baseUrl }, { ...ui, password: async () => assert.fail() }), /Base URL/);
  }
  const entry = storage.entry;
  storage.entry = async () => { throw new Error(synthetic); };
  await assert.rejects(login(defaults(), ui), /安全存储/);
  const c = await login(defaults(), { ...ui, confirm: async () => true });
  assert.equal((await status(c)).sessionOnly, true);
  assert.equal(secrets.size, 0);
  storage.entry = entry;
  await logout();
  assert.equal((await status(c)).apiKeyAvailable, false);
});

test('browser loopback, dynamic registration, PKCE and validated identity; callback scopes never grant inference', async t => {
  const issuer = 'https://auth.openai.com';
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = await exportJWK(publicKey);
  const host = 'urn:uuid:70c53d61-19cc-48c1-94bb-afb00e505b19';
  const loopback = globalThis.fetch;
  let params: URLSearchParams;
  let mode = 'identity';
  let exchanges = 0;
  const launch = async (url: string) => {
    const page = await loopback(url, { redirect: 'manual' });
    const target = new URL(page.headers.get('location')!);
    assert.equal(target.origin + target.pathname, `${issuer}/api/accounts/authorize`);
    params = target.searchParams;
    const callback = new URL(params.get('redirect_uri')!);
    assert.equal(callback.hostname, '127.0.0.1');
    callback.searchParams.set('state', 'wrong');
    assert.equal((await loopback(callback)).status, 400);
    callback.searchParams.set('state', params.get('state')!);
    callback.searchParams.set('code', 'one-use-code');
    callback.searchParams.set('scope', permission);
    if (mode !== 'missing') callback.searchParams.set('client_id', mode === 'different' ? 'oaiapp_wrong' : session.client);
    if (mode === 'deny') callback.searchParams.set('error', 'access_denied');
    await loopback(callback);
  };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === `${issuer}/.well-known/jwks.json`) return Response.json({ keys: [{ ...jwk, kid: 'one' }] });
    assert.equal(url, `${issuer}/api/accounts/oauth/token`);
    exchanges++;
    const fields = init.body as URLSearchParams;
    assert.equal(fields.get('redirect_uri'), params.get('redirect_uri'));
    assert.equal(fields.get('client_id'), session.client);
    const challenge = createHash('sha256').update(fields.get('code_verifier')!).digest('base64url');
    assert.equal(challenge, params.get('code_challenge'));
    const id = await new SignJWT({ nonce: mode === 'nonce' ? 'wrong' : params.get('nonce') })
      .setProtectedHeader({ alg: 'RS256', kid: 'one' }).setIssuer(issuer)
      .setAudience(mode === 'aud' ? 'wrong' : session.client).setSubject(mode === 'subject' ? 'new' : session.subject)
      .setExpirationTime(mode === 'expired' ? 1 : '5min').sign(privateKey);
    return Response.json({ id_token: mode === 'signature' ? `${id.slice(0, -8)}AAAAAAAA` : id, scope: 'openid email' });
  });
  const identity = await signIn({ host, consent: false }, launch);
  assert.equal(params!.get('client_id'), 'dynamic_agent_client');
  assert.equal(params!.get('ext_agent_host_id'), host);
  assert.ok(params!.get('scope')?.includes(permission));
  assert.equal(authorized(identity), false);
  const returning = { host, account: registration(identity, false), previous: identity, consent: true };
  for (mode of ['missing', 'deny', 'different']) {
    await assert.rejects(signIn(mode === 'different' ? returning : { host, consent: false }, launch), /注册|授权/);
  }
  assert.equal(exchanges, 1);
  for (mode of ['nonce', 'aud', 'signature', 'expired', 'subject']) {
    await assert.rejects(signIn(returning, launch), /身份验证失败/);
  }
  assert.equal(params!.get('client_id'), session.client);
  assert.equal(params!.get('prompt'), 'consent');
  assert.equal(params!.has('agent_name_hint'), false);
  assert.equal(params!.get('id_token_hint'), identity.id);
});

test('offline status and identity-only accounts cannot trigger refresh or inference', async t => {
  await signedIn(t, { ...session, scopes: ['openid', `${permission}.other`] });
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail());
  const info = await status(chat);
  assert.equal(info.signedIn, true);
  assert.equal(info.planAuthorized, false);
  assert.doesNotMatch(JSON.stringify(info), /opaque-|local-subject/);
  await assert.rejects(connect(chat, ui), /未授权/);
  assert.equal(network.mock.callCount(), 0);
});

test('concurrent clients rotate once, use public Responses SSE and revoke latest token on logout', async t => {
  const { secrets, name, host } = await signedIn(t);
  await login(defaults(), ui);
  let renewals = 0;
  let revoked = '';
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/oauth/token')) {
      renewals++;
      const body = init.body as URLSearchParams;
      assert.equal(body.has('scope'), false);
      assert.equal(body.get('refresh_token'), session.refresh);
      assert.equal(body.get('client_id'), session.client);
      return Response.json({ scope: permission, token_type: 'Bearer', access_token: 'rotated-access', refresh_token: 'rotated-refresh', expires_in: 3600 });
    }
    if (url.endsWith('/oauth/revoke')) {
      revoked = (init.body as URLSearchParams).get('token')!;
      return new Response(null, { status: 200 });
    }
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer rotated-access');
    assert.deepEqual(JSON.parse(String(init.body)), {
      instructions: '总结', input: [{ role: 'user', content: '笔记' }], model: chat.model, store: false, stream: true,
    });
    const bytes = Buffer.from('data: {"type":"response.output_text.delta","delta":"笔记摘要"}\r\n\r\ndata: {"type":"response.completed"}\n\n');
    return new Response(new ReadableStream({ start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    } }));
  });
  const [complete] = await Promise.all([connect(chat, ui), connect(chat, ui)]);
  assert.equal(renewals, 1);
  assert.equal(await complete('总结', '笔记'), '笔记摘要');
  assert.equal(JSON.parse(secrets.get(name)!).refresh, 'rotated-refresh');
  await logout();
  assert.equal(revoked, 'rotated-refresh');
  assert.equal(secrets.size, 0);
  assert.equal((await loadHost())?.host, host.host);
  assert.doesNotMatch(await readFile(join(storage.directory, 'oauth-host.json'), 'utf8'), /opaque-|rotated-|local-subject/);
  await assert.rejects(complete('总结', '笔记'), /auth login/);
});

test('transient errors preserve renewable sessions, terminal refresh errors remove them', async t => {
  const { secrets, name } = await signedIn(t);
  let transient = true;
  t.mock.method(globalThis, 'fetch', async () => transient
    ? Response.json({ detail: session.refresh }, { status: 503 })
    : Response.json({ error: 'invalid_grant' }, { status: 400 }));
  await assert.rejects(connect(chat, ui), error => /503/.test(String(error)) && !String(error).includes(session.refresh!));
  assert.ok(secrets.has(name));
  transient = false;
  await assert.rejects(connect(chat, ui), /auth login/);
  assert.equal(secrets.has(name), false);
});

test('refresh losing plan permission retains the rotated identity but stops before inference', async t => {
  const { name, secrets } = await signedIn(t);
  const network = t.mock.method(globalThis, 'fetch', async () => Response.json({
    scope: 'openid email', token_type: 'Bearer', access_token: 'identity-only', refresh_token: 'next-refresh', expires_in: 3600,
  }));
  await assert.rejects(connect(chat, ui), /未授权/);
  assert.equal(JSON.parse(secrets.get(name)!).refresh, 'next-refresh');
  const summary = await status(chat);
  assert.equal(summary.signedIn, true);
  assert.equal(summary.planAuthorized, false);
  assert.equal(network.mock.callCount(), 1);
});

test('logout clears all providers and registrations’ tokens even when revocation is unconfirmed', async t => {
  const { secrets, host } = await signedIn(t);
  const second = { ...session, client: 'oaiapp_other', refresh: 'other-refresh' };
  host.accounts.push(registration(second, true));
  await saveHost(host);
  secrets.set(sessionName(host, second.client), JSON.stringify(second));
  await login(defaults(), ui);
  const attempts: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_: string, init: RequestInit) => {
    const fields = init.body as URLSearchParams;
    attempts.push(fields.get('token')!);
    return new Response(null, { status: 403 });
  });
  await assert.rejects(logout(), /未确认远端撤销/);
  assert.deepEqual(attempts, [session.refresh, second.refresh]);
  assert.equal(secrets.size, 0);
  assert.equal((await status(chat)).signedIn, false);
});

test('truncated and failed streams discard partial text, quota errors stop and token echoes are blocked', async t => {
  const credentials = { ...session, access: session.access! };
  const delta = (text: string) => `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: text })}\n\n`;
  const done = 'data: {"type":"response.completed"}\n\n';
  const responses = [
    new Response(delta('partial') + 'data: [DONE]\n\n'),
    new Response(delta('partial') + 'data: {"type":"response.failed","response":{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}}\n\n'),
    new Response(delta('opaque-') + delta('access') + done),
    Response.json({ error: { code: 'unauthorized', message: session.access } }, { status: 401, headers: { 'x-request-id': session.access! } }),
    Response.json({ models: [{ slug: session.access, display_name: session.refresh, visibility: 'list' }] }),
  ];
  t.mock.method(globalThis, 'fetch', async () => responses.shift());
  for (const expected of [/未完整/, /settings\/usage/, /已拦截/, /已拦截/]) {
    await assert.rejects(infer(credentials, 'test-model', 'instructions', 'input'), error =>
      expected.test(String(error)) && !/partial|opaque-/.test(String(error)));
  }
  await assert.rejects(selectModel(credentials, ui, ''), /已拦截/);
});
