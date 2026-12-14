import { createParser } from 'eventsource-parser';
import { z } from 'zod';
import { clean, signal } from './runtime.ts';
import type { UI } from './types.ts';

export const resource = 'https://api.openai.com/v1';
export const usage = 'Manage usage · https://chatgpt.com/settings/usage';
export const alternatives = '可运行 auth login 切换到自有 API Key 或仅本地模式。';
export const noPlan = `已登录，但未授权 ChatGPT 套餐用量。请通过 auth login 重新授权。${alternatives}`;

// Only our own messages cross this boundary. Even a fetch/JSON/parser exception
// may contain the request URL, a credential, or part of a private document.
export class ServiceError extends Error {}
export class InvalidGrant extends ServiceError {}
export class SessionEnded extends ServiceError {}

export async function guarded<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ServiceError) throw error;
    throw new ServiceError(`网络、超时或服务响应异常，请检查连接及接口后稍后重试。${alternatives}`);
  }
}

export function request(url: string, init: RequestInit, timeout = 20_000) {
  return fetch(url, { ...init, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]) });
}

export interface Credentials { access: string; refresh?: string; id?: string; code?: string }

function safeText(value: string, credentials: Credentials) {
  const result = clean(value);
  if ([credentials.access, credentials.refresh, credentials.id, credentials.code].some(secret => secret &&
    (value.includes(secret) || result.includes(secret)))) {
    throw new ServiceError('服务返回了凭证，已拦截。请立即撤销凭证并检查服务地址。');
  }
  return result;
}

const terminal: Record<string, true> = {
  invalid_refresh_token: true, token_expired: true, refresh_token_expired: true,
  refresh_token_invalidated: true, refresh_token_reused: true, token_revoked: true,
};
const errors = z.object({
  error: z.union([z.string(), z.object({ code: z.string().nullish(), param: z.string().nullish() })]).optional(),
  code: z.string().optional(), detail: z.unknown().optional(),
});

type Route = 'exchange' | 'refresh' | 'chatgpt' | 'api';

// Do not surface free-form detail/message, statusText, or arbitrary header values.
function failure(response: Response, body: unknown, route: Route, credentials: Credentials): never {
  const parsed = errors.safeParse(body).data;
  const error = parsed?.error;
  const code = (typeof error === 'string' ? error : error?.code) ?? parsed?.code ?? '';
  const param = typeof error === 'object' ? error.param : null;
  const shape = error ? 'error' : parsed?.detail !== undefined ? 'detail' : 'response';
  const status = response.status;
  const diagnostic = [`HTTP ${status}`, shape];
  if (/^[a-z][a-z0-9_]{0,79}$/.test(code)) diagnostic.push(code);
  if (param && /^[\w.\[\]-]{1,80}$/.test(param)) diagnostic.push(`param=${param}`);
  const id = response.headers.get('x-request-id');
  if (id && /^[\w-]{1,100}$/.test(id)) diagnostic.push(`request_id=${id}`);
  const info = safeText(diagnostic.join(' · '), credentials);
  if (route === 'exchange' && code === 'invalid_grant') throw new InvalidGrant('授权码失效，请重新登录。');
  if ((route === 'refresh' && (code === 'invalid_grant' || Object.hasOwn(terminal, code))) ||
      (route === 'chatgpt' && code === 'token_revoked')) {
    throw new SessionEnded(`ChatGPT 授权已失效，请运行 auth login 重新登录。${info}`);
  }
  let action: string;
  if (code === 'subscription_sharing_usage_limit_exceeded' || (route === 'chatgpt' && status === 429)) {
    action = `ChatGPT 套餐或应用可能达到用量或速率限制。${usage}，请检查限制并稍后重试。`;
  } else if (code === 'subscription_sharing_user_not_eligible') {
    action = '当前账户、工作区或政策不支持 ChatGPT 套餐用量，请更换账户或联系管理员。';
  } else if (code === 'subscription_sharing_unsupported_capability') {
    action = '当前套餐不支持此模型或请求参数，请更换模型或调整参数。';
  } else if (code === 'subscription_sharing_route_not_supported') {
    action = 'ChatGPT 套餐不支持此路由，请检查 POST /v1/responses。';
  } else if (code === 'invalid_client') {
    action = '客户端注册无效，请检查应用注册或添加新账户。';
  } else if (code.startsWith('chatpass_v2_') || status === 403) {
    action = '权限、地区或策略限制，请检查账户、应用授权与工作区设置。';
  } else if (status === 401 || code === 'subscription_sharing_invalid_user' || code === 'token_expired') {
    action = '凭证或授权未被接受，请确认账户和权限，必要时通过 auth login 重新授权。';
  } else if ([402, 429].includes(status) || code === 'insufficient_quota') {
    action = '额度不足或请求过于频繁，请检查账户用量并稍后重试。';
  } else if (status >= 500 || code.endsWith('_unavailable')) {
    action = '服务暂时不可用，凭证未删除，请稍后重试。';
  } else {
    action = '服务未完成请求，请检查接口地址、账户授权、模型和输入长度。';
  }
  throw new ServiceError(`${action}${alternatives} (${info})`);
}

export async function check(response: Response, route: Route, credentials: Credentials) {
  if (!response.ok) failure(response, await response.json().catch(() => null), route, credentials);
}

const catalog = z.object({ models: z.array(z.object({
  visibility: z.string().optional(), slug: z.string(), display_name: z.string().nullish(),
})) });

export async function selectModel(credentials: Credentials, ui: UI, previous: string) {
  const models = await guarded(async () => {
    const response = await request(`${resource}/models`, { headers: { Authorization: `Bearer ${credentials.access}` } });
    await check(response, 'chatgpt', credentials);
    return catalog.parse(await response.json()).models.filter(m => m.visibility === 'list' &&
      /^[\w.:-]{1,128}$/.test(m.slug) && safeText(m.slug, credentials) === m.slug);
  });
  if (!models.length) throw new ServiceError(`此 ChatGPT 账户没有可选模型，请检查工作区权限。${alternatives}`);
  const labels = models.map(m => safeText(m.display_name || m.slug, credentials).replace(/[\r\n\t]/g, ' '));
  const choice = await ui.choose(`Using ChatGPT plan · 选择模型 · ${usage}`, labels,
    Math.max(0, models.findIndex(m => m.slug === previous)));
  return models[choice].slug;
}

const incomplete = '服务未完整返回结果，已丢弃部分内容。请缩小范围或稍后重试。';

async function stream(response: Response, route: 'chatgpt' | 'api', credentials: Credentials) {
  if (!response.body) throw new ServiceError(incomplete);
  let text = '';
  let completed = false;
  const parser = createParser({
    maxBufferSize: 8 * 1024 * 1024,
    onError() { throw new ServiceError(incomplete); },
    onEvent({ data, event }) {
      if (data === '[DONE]') return;
      const body = JSON.parse(data);
      const type = body.type ?? event;
      if (body.error || ['error', 'response.incomplete', 'response.failed'].includes(type)) {
        failure(response, body.response ?? body, route, credentials);
      }
      if (route === 'api') {
        const choice = body.choices?.[0];
        if (choice?.finish_reason && choice.finish_reason !== 'stop') throw new ServiceError(incomplete);
        if (choice?.finish_reason === 'stop') completed = true;
        if (typeof choice?.delta?.content === 'string') text += choice.delta.content;
      } else if (type === 'response.output_text.delta') {
        if (typeof body.delta !== 'string') throw new ServiceError(incomplete);
        text += body.delta;
      } else if (type === 'response.completed') {
        completed = true;
      }
    },
  });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for await (const chunk of response.body) {
    parser.feed(decoder.decode(chunk, { stream: true }));
    if (completed) break;
  }
  if (!completed) throw new ServiceError(incomplete);
  return text;
}

export function infer(credentials: Credentials, model: string, instructions: string, input: string, apiBase?: string) {
  return guarded(async () => {
    const route = apiBase ? 'api' : 'chatgpt';
    const user = { role: 'user', content: input };
    const response = await request(apiBase ? `${apiBase}/chat/completions` : `${resource}/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${credentials.access}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(apiBase ? {
        model, messages: [{ role: 'system', content: instructions }, user], stream: false,
      } : { model, instructions, input: [user], store: false, stream: true }),
    }, 180_000);
    await check(response, route, credentials);
    let text: string;
    if (!apiBase || response.headers.get('content-type')?.includes('text/event-stream')) {
      text = await stream(response, route, credentials);
    } else {
      const body = await response.json();
      if (body.error) failure(response, body, route, credentials);
      const choice = body.choices?.[0];
      if (choice?.finish_reason && choice.finish_reason !== 'stop') throw new ServiceError(incomplete);
      text = choice?.message?.content;
    }
    if (typeof text !== 'string' || !text.trim()) throw new ServiceError(incomplete);
    return safeText(text, credentials);
  });
}
