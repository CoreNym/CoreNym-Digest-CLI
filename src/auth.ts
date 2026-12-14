import { z } from 'zod';
import { clean } from './runtime.ts';
import type { Complete, Config, UI } from './types.ts';
import { authorized, refresh, registration, revoke, signIn, type Session } from './oauth.ts';
import { alternatives, infer, noPlan, resource, selectModel, SessionEnded, usage } from './oauth-http.ts';
import {
  exclusive, loadHost, readSecret, readSession, removeSecret, saveHost, sessionName, storeSecret, temporary,
} from './oauth-store.ts';

const apiName = 'api';
const apiRecord = z.object({ baseUrl: z.string(), access: z.string().regex(/^[\x21-\x7e]+$/) });

function endpoint(value: string) {
  const url = URL.parse(value);
  if (!url || !/^https?:\/\//i.test(value) || /[\s?#\\]/.test(value) || clean(value) !== value || url.username || url.password ||
      (url.protocol === 'http:' && !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) {
    throw new Error('Base URL 必须使用 HTTPS（本机可用 HTTP），不得包含凭证、查询参数或片段。');
  }
  return url.href.replace(/\/+$/, '');
}

async function apiLogin(c: Config, ui: UI): Promise<Config> {
  ui.log('接口费用由你的服务账户承担。请确认 Base URL 可信，不要在地址或模型名中填写密钥。');
  const baseUrl = endpoint((await ui.input('Base URL（含版本路径）', c.baseUrl)).trim() || resource);
  const model = (await ui.input('模型名称', c.provider === 'chatgpt' ? 'gpt-4.1-mini' : c.model)).trim();
  if (!model || /\s/.test(model) || clean(model) !== model) throw new Error('请填写有效模型名称。');
  const access = (await ui.password(`API Key（仅发送至 ${baseUrl}）`)).trim();
  const data = apiRecord.safeParse({ baseUrl, access });
  if (!data.success || model.includes(access) || baseUrl.includes(access)) {
    throw new Error('密钥无效或出现在公开配置中，请检查后重试。');
  }
  await exclusive(() => storeSecret(apiName, data.data, ui));
  return { ...c, provider: 'api', baseUrl, model };
}

const signInRequired = `请运行 auth login 登录 ChatGPT。${alternatives}`;

async function chatLogin(c: Config, ui: UI): Promise<Config> {
  ui.log('登录与套餐授权相互独立。符合条件的 AI 请求会使用 ChatGPT 套餐用量或获准的 credits，受账户、地区、工作区、套餐、应用及政策限制。');
  const host = (await exclusive(() => loadHost(true)))!;
  const labels = host.accounts.map(({ client }, index) =>
    `ChatGPT #${index + 1}${client === host.active ? '（当前）' : ''}`);
  const choice = labels.length ? await ui.choose('选择账户或工作区', [...labels, '添加其他账户或工作区'],
    Math.max(0, host.accounts.findIndex(a => a.client === host.active))) : 0;
  const account = host.accounts[choice];
  const previous = account ? await readSession(host, account).catch(() => undefined) : undefined;
  const consent = account ? await ui.confirm('明确请求重新授权 ChatGPT 套餐用量？（普通登录无需勾选）',
    !!previous && !authorized(previous)) : false;
  ui.log('请在系统浏览器中完成 ChatGPT 授权，三分钟内返回本机。');
  const session = await signIn({ host: host.host, account, previous, consent });
  const enabled = authorized(session);
  const saved = registration(session, account?.welcomed ?? false);
  // Register only verified identities. Keep the old active selection until
  // the new credential is usable and the account-specific model is chosen.
  await exclusive(async () => {
    const current = await loadHost();
    const existing = current?.accounts.find(a => a.client === session.client);
    if (!current || current.host !== host.host || (existing && (!account || existing.identity !== saved.identity))) {
      throw new Error('注册信息冲突，请重新选择已有账户。');
    }
    if (!existing) {
      current.accounts.push(saved);
      await saveHost(current);
    }
    await storeSecret(sessionName(current, session.client), session, ui);
  });
  let model = c.model;
  if (enabled) {
    if (!saved.welcomed) {
      await ui.choose(`你正在使用 ChatGPT 套餐。符合条件的请求将使用套餐用量或允许的 credits。${usage}`, ['知道了']);
    }
    model = await selectModel(session, ui, model);
  } else {
    ui.log(noPlan);
  }
  await exclusive(async () => {
    const current = await loadHost();
    const selected = current?.accounts.find(a => a.client === session.client);
    if (!current || !selected || (await readSession(current, selected))?.id !== session.id) {
      throw new Error('登录状态已变更，请重新登录。');
    }
    current.active = selected.client;
    selected.welcomed ||= enabled;
    await saveHost(current);
  });
  return { ...c, provider: 'chatgpt', model };
}

export async function login(c: Config, ui: UI): Promise<Config> {
  if (!ui.interactive) throw new Error('请在交互式终端运行 auth login，或使用 --provider local。');
  const choice = await ui.choose('AI 接口与账户', [
    'Continue with ChatGPT', '自定义 API Key（OpenAI 兼容）', '仅本地模式（不发送数据）',
  ], ['chatgpt', 'api', 'local'].indexOf(c.provider));
  if (choice === 0) return chatLogin(c, ui);
  if (choice === 1) return apiLogin(c, ui);
  return { ...c, provider: 'local' };
}

export async function status(c: Config): Promise<Record<string, unknown>> {
  const result: Record<string, unknown> = { provider: c.provider };
  if (c.provider === 'local') return result;
  try {
    if (c.provider === 'api') {
      const record = apiRecord.safeParse(await readSecret(apiName)).data;
      result.apiKeyAvailable = !!record && record.baseUrl === endpoint(c.baseUrl);
      result.sessionOnly = temporary(apiName);
    } else {
      const host = await loadHost();
      const account = host?.accounts.find(a => a.client === host.active);
      const session = host && account ? await readSession(host, account) : undefined;
      result.account = host && account ? `ChatGPT #${host.accounts.indexOf(account) + 1}` : null;
      result.signedIn = !!session;
      result.planAuthorized = !!session && authorized(session);
      result.expired = !!session && Date.now() >= session.expires;
      result.renewable = !!session?.refresh;
      result.sessionOnly = !!host && !!account && temporary(sessionName(host, account.client));
      result.manageUsage = usage;
    }
  } catch {
    result.error = '无法读取本地凭证，请检查安全存储或重新登录。';
  }
  return result;
}

async function apiCredential(baseUrl: string) {
  const result = apiRecord.safeParse(await readSecret(apiName));
  if (!result.success) throw new Error('未设置 API Key，请运行 auth login。');
  if (result.data.baseUrl !== baseUrl) throw new Error('此 API Key 未绑定当前 Base URL，请运行 auth login 重新配置。');
  return result.data;
}

async function planCredential(ui: UI, expected?: string) {
  return exclusive(async () => {
    const host = await loadHost();
    const account = host?.accounts.find(a => a.client === host.active);
    if (!host || !account || (expected && expected !== account.client)) throw new Error(signInRequired);
    const name = sessionName(host, account.client);
    let session = await readSession(host, account);
    if (!session) throw new Error(signInRequired);
    if (!authorized(session)) throw new Error(noPlan);
    const now = Date.now();
    if (session.refresh && now >= session.refreshAfter && now + 60_000 >= session.expires) {
      try { session = await refresh(session); }
      catch (error) {
        if (error instanceof SessionEnded) await removeSecret(name);
        throw error;
      }
      await storeSecret(name, session, ui);
    }
    if (!authorized(session)) throw new Error(noPlan);
    if (Date.now() >= session.expires) throw new Error('会话过期，请运行 auth login 重新登录。');
    return session;
  });
}

// The caller confirms the data scope before requesting a remote connection.
// Re-read on every chunk to honor logout and serialized token rotation.
export async function connect(c: Config, ui: UI): Promise<Complete> {
  const { model } = c;
  if (c.provider === 'api') {
    const baseUrl = endpoint(c.baseUrl);
    await apiCredential(baseUrl);
    return async (instructions, input) => infer(await apiCredential(baseUrl), model, instructions, input, baseUrl);
  }
  if (c.provider !== 'chatgpt') throw new Error('仅本地模式不连接远程服务。');
  const { client } = await planCredential(ui);
  ui.log(`Using ChatGPT plan · ${usage}`);
  return async (instructions, input) => {
    const session = await planCredential(ui, client);
    try { return await infer(session, model, instructions, input); }
    catch (error) {
      if (error instanceof SessionEnded) {
        await exclusive(async () => {
          const host = await loadHost();
          const account = host?.accounts.find(a => a.client === client);
          if (host && account && (await readSession(host, account))?.access === session.access) {
            await removeSecret(sessionName(host, client));
          }
        });
      }
      throw error;
    }
  };
}

export async function logout(): Promise<void> {
  await exclusive(async () => {
    let localFailure = false;
    let remoteFailure = false;
    try { await removeSecret(apiName); } catch { localFailure = true; }
    const host = await loadHost();
    if (host) {
      for (const account of host.accounts) {
        let session: Session | undefined;
        try { session = await readSession(host, account); } catch { remoteFailure = true; }
        if (session && !await revoke(session)) remoteFailure = true;
        try { await removeSecret(sessionName(host, account.client)); } catch { localFailure = true; }
      }
      delete host.active;
      await saveHost(host);
    }
    const problems = [];
    if (localFailure) problems.push('无法确认系统安全存储已清空，请解锁后重新运行 auth logout。');
    if (remoteFailure) problems.push('未确认远端撤销，请在 ChatGPT 设置中断开连接。');
    if (problems.length) throw new Error(problems.join(''));
  });
}
