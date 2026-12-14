/// <reference lib="es2024.promise" />
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as pause } from 'node:timers/promises';
import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';
import open from 'open';
import { z } from 'zod';
import { signal } from './runtime.ts';
import { alternatives, check, guarded, InvalidGrant, request, resource, ServiceError } from './oauth-http.ts';

// Production endpoints pinned to https://auth.openai.com/.well-known/openid-configuration.
const issuer = 'https://auth.openai.com';
const accounts = `${issuer}/api/accounts`;
const dynamic = 'dynamic_agent_client';
const permission = 'chatgpt.tokens.use.direct';
const scope = `openid profile email offline_access resource.invoke ${permission}`;
const keys = createRemoteJWKSet(new URL('/.well-known/jwks.json', issuer), {
  [customFetch]: (url, options) => fetch(url, { ...options, signal: AbortSignal.any([options.signal, signal]) }),
});
const random = () => randomBytes(32).toString('base64url');
const digest = (s: string) => createHash('sha256').update(s).digest('base64url');
const token = z.string().regex(/^[\x21-\x7e]+$/);
export const issued = z.string().regex(/^[A-Za-z0-9._-]{1,256}$/).refine(id => id !== dynamic);
export const sessionSchema = z.object({
  client: issued, subject: z.string().min(1), id: token, access: token.optional(), refresh: token.optional(),
  scopes: z.array(z.string()), expires: z.number(), refreshAfter: z.number(),
});
export type Session = z.infer<typeof sessionSchema>;
export interface Registration { client: string; identity: string; welcomed: boolean }
export function registration(session: Session, welcomed: boolean): Registration {
  return { client: session.client, identity: digest(session.subject), welcomed };
}
export function authorized(session: Session): session is Session & { access: string } {
  return !!session.access && session.scopes.includes(permission);
}

export interface SignIn {
  host: string;
  account?: Registration;
  previous?: Session;
  consent: boolean;
}

// Launch a one-use local redirect, not the authorization URL. A retained ID
// token hint must not appear in process arguments, launcher errors or logs.
function callback(pending: SignIn, launch: (url: string) => Promise<unknown>) {
  const state = random();
  const nonce = random();
  const verifier = random();
  const start = `/start/${random()}`;
  const client = pending.account?.client;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
  const { promise, resolve, reject } = Promise.withResolvers<{
    code: string; client: string; redirect: string; verifier: string; nonce: string;
  }>();
  {
    let origin: string;
    let redirect: string;
    let started = false;
    let done = false;
    const server = createServer({ requestTimeout: 10_000, headersTimeout: 10_000 }, (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Connection', 'close');
      if (done || req.method !== 'GET' || `http://${req.headers.host}` !== origin) {
        res.writeHead(400).end();
        return;
      }
      if (!started && req.url === start) {
        started = true;
        const params = new URLSearchParams({
          client_id: client ?? dynamic, ext_agent_host_id: pending.host, response_type: 'code',
          redirect_uri: redirect, scope, resource, state, nonce,
          code_challenge_method: 'S256', code_challenge: digest(verifier),
        });
        if (!client) params.set('agent_name_hint', 'CoreNym Digest CLI');
        if (client && pending.previous?.client === client) params.set('id_token_hint', pending.previous.id);
        if (pending.consent) params.set('prompt', 'consent');
        res.writeHead(302, { Location: `${accounts}/authorize?${params}` }).end();
        return;
      }
      if (!started || !req.url?.startsWith('/auth/callback?')) {
        res.writeHead(404).end();
        return;
      }
      const query = new URLSearchParams(req.url.slice(req.url.indexOf('?')));
      if (query.getAll('state').length !== 1 || query.get('state') !== state) {
        res.writeHead(400).end('无效登录请求。');
        return;
      }
      const id = query.get('client_id') ?? client;
      const code = query.get('code');
      const invalid = query.has('error') || !id || !issued.safeParse(id).success || (client && client !== id) ||
        query.getAll('client_id').length > 1 || query.getAll('code').length !== 1;
      if (invalid || !id || !code) {
        res.writeHead(400).end('授权未完成，请返回终端。');
        finish(query.get('error') === 'access_denied' ? `已拒绝授权。${alternatives}` : '注册或授权回调无效，请重新登录。');
        return;
      }
      res.end('已收到授权，请关闭此页并返回终端查看验证结果。');
      resolve({ client: id, code, redirect, verifier, nonce });
      finish();
    });
    function cancel() { finish('登录已取消或超时，请重新登录。'); }
    function finish(message?: string) {
      if (done) return;
      done = true;
      deadline.removeEventListener('abort', cancel);
      server.close();
      // Abandon any speculative browser connections after flushing the callback.
      setTimeout(() => server.closeAllConnections(), 250).unref();
      if (message) reject(new ServiceError(message));
    }
    deadline.throwIfAborted();
    deadline.addEventListener('abort', cancel, { once: true });
    server.once('error', () => finish('无法监听本地回调，请允许 127.0.0.1 访问并重试。'));
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (done || !address || typeof address === 'string') return;
      origin = `http://127.0.0.1:${address.port}`;
      redirect = `${origin}/auth/callback`;
      launch(origin + start).catch(() => finish(`无法打开系统浏览器，请检查默认浏览器。${alternatives}`));
    });
  }
  return promise;
}

const grant = z.object({
  id_token: token.optional(), access_token: token.optional(), refresh_token: token.optional(),
  token_type: z.string().regex(/^Bearer$/i).optional(), scope: z.string().optional(),
  expires_in: z.number().int().positive().optional(), earliest_refresh_at: z.number().nullish(),
});

async function exchange(client: string, params: Record<string, string>, previous?: Session, nonce?: string): Promise<Session> {
  const renewing = params.grant_type === 'refresh_token';
  const response = await request(`${accounts}/oauth/token`, {
    method: 'POST', body: new URLSearchParams({ ...params, client_id: client, resource }),
  });
  await check(response, renewing ? 'refresh' : 'exchange', {
    access: previous?.access ?? '', refresh: previous?.refresh, id: previous?.id, code: params.code,
  });
  const data = grant.parse(await response.json());
  const id = data.id_token ?? (renewing ? previous?.id : undefined);
  if (!id) throw new ServiceError('未收到身份令牌，请重新登录。');
  let subject = previous?.subject;
  if (data.id_token) {
    try {
      const { payload } = await jwtVerify(id, keys, {
        issuer, audience: client, algorithms: ['RS256'], requiredClaims: ['sub', 'exp'],
      });
      if (!payload.sub || typeof payload.sub !== 'string' || (!renewing && payload.nonce !== nonce) ||
          (payload.azp !== undefined && payload.azp !== client) ||
          (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== client) ||
          (subject && subject !== payload.sub)) throw new Error();
      subject = payload.sub;
    } catch {
      throw new ServiceError('ChatGPT 身份验证失败，请检查网络、系统时间及所选账户后重新登录。');
    }
  }
  // Never infer a grant from the requested scopes or the callback scope.
  const scopes = data.scope?.split(/\s+/).filter(Boolean) ?? [];
  if (scopes.includes(permission) && (!data.access_token || !data.expires_in || !data.token_type)) {
    throw new ServiceError('ChatGPT 授权信息不完整，请重新登录。');
  }
  return sessionSchema.parse({
    client, subject, id, access: data.access_token, refresh: data.refresh_token, scopes,
    expires: Date.now() + (data.expires_in ?? 0) * 1000, refreshAfter: (data.earliest_refresh_at ?? 0) * 1000,
  });
}

export async function signIn(pending: SignIn, launch: (url: string) => Promise<unknown> = open): Promise<Session> {
  for (let attempt = 0; ; attempt++) {
    const result = await callback(pending, launch);
    try {
      const session = await guarded(() => exchange(result.client, {
        grant_type: 'authorization_code', code: result.code, redirect_uri: result.redirect, code_verifier: result.verifier,
      }, pending.previous, result.nonce));
      if (pending.account?.identity && pending.account.identity !== digest(session.subject)) {
        throw new ServiceError('返回的身份与所选账户不同，原凭证未更改。');
      }
      return session;
    } catch (error) {
      if (!(error instanceof InvalidGrant) || attempt > 0) throw error;
      pending = { ...pending, account: pending.account ?? { client: result.client, identity: '', welcomed: false } };
    }
  }
}

export function refresh(session: Session) {
  if (!session.refresh) throw new ServiceError('登录已过期，请运行 auth login 重新授权。');
  const refresh_token = session.refresh;
  return guarded(() => exchange(session.client, { grant_type: 'refresh_token', refresh_token }, session));
}

export async function revoke(session: Session) {
  if (!session.refresh) return true;
  for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
    try {
      const response = await request(`${accounts}/oauth/revoke`, {
        method: 'POST', body: new URLSearchParams({ client_id: session.client, token: session.refresh, token_type_hint: 'refresh_token' }),
      }, 5_000);
      if (response.status < 500) return response.status === 200;
    } catch { /* Retry transport errors without retaining their diagnostics. */ }
    if (!attempt) await pause(400);
  }
  return false;
}
