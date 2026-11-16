// WB 积分：读本机已登录的 CodeBuddy / WorkBuddy 账号，把剩余积分画在 dsh-go 原生界面。
export const name = 'local-wb-credits';

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh');
const UA = 'CLI/2.63.2 CodeBuddy/2.63.2';
const TTL_MS = 3 * 60_000;
const TIMEOUT_MS = 20_000;

const BILLING = {
  cn: 'https://www.codebuddy.cn',
  global: 'https://www.workbuddy.ai',
};

let cache = { at: 0, doc: null };

/**
 * 所有正在显示的入口（原生 strip、网页胶囊）都注册到这里。
 * 签到/刷新改的是上游余额，但别的入口还握着自己的旧 doc，
 * 所以写操作完成后统一广播一次，避免「面板 2,733、输入行还是 2,633」。
 */
const listeners = new Set();
function broadcast() {
  for (const fn of listeners) {
    try { fn(); } catch {}
  }
}

function regionOf(domain) {
  const d = String(domain || '').trim().toLowerCase();
  if (d.endsWith('workbuddy.ai') || d.endsWith('codebuddy.ai')) return 'global';
  return 'cn';
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

/** 本机登录凭据：先看 CodeBuddy CLI 的账号库，再看 workbuddy-vault。 */
async function loadCredential() {
  const cli = await readJson(join(DSH_HOME, '.codebuddy-cli-accounts.json'));
  if (cli && cli.accounts) {
    const account = cli.accounts[cli.activeId] ?? Object.values(cli.accounts)[0];
    if (account && account.accessToken) {
      return {
        accessToken: account.accessToken,
        refreshToken: account.refreshToken ?? '',
        uid: account.uid ?? '',
        domain: account.domain ?? 'www.codebuddy.cn',
        expiresAtMs: account.expiresAtMs ?? 0,
        nickname: account.nickname ?? '',
        source: 'cli',
      };
    }
  }
  for (const region of ['cn', 'global']) {
    const dir = join(DSH_HOME, 'workbuddy-vault', region);
    let names = [];
    try {
      names = (await import('node:fs')).readdirSync(dir);
    } catch {
      continue;
    }
    for (const file of names) {
      if (!file.endsWith('.json')) continue;
      const vault = await readJson(join(dir, file));
      const auth = vault?.auth;
      if (!auth?.accessToken) continue;
      return {
        accessToken: auth.accessToken,
        refreshToken: auth.refreshToken ?? '',
        uid: vault?.account?.uid ?? '',
        domain: auth.domain ?? 'www.codebuddy.cn',
        expiresAtMs: (auth.expiresAt ?? 0) * 1000,
        nickname: vault?.account?.nickname ?? '',
        source: 'vault',
      };
    }
  }
  return null;
}

function headersOf(credential) {
  const headers = {
    Authorization: `Bearer ${credential.accessToken}`,
    Accept: 'application/json, text/plain, */*',
    'Content-Type': 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
    'User-Agent': UA,
  };
  const base = BILLING[regionOf(credential.domain)];
  headers.Origin = base;
  headers.Referer = `${base}/`;
  if (credential.uid) headers['X-User-Id'] = credential.uid;
  if (credential.domain) headers['X-Domain'] = credential.domain;
  return headers;
}

async function refresh(credential) {
  if (!credential.refreshToken) return credential;
  const base = regionOf(credential.domain) === 'global' ? BILLING.global : 'https://copilot.tencent.com';
  const response = await fetch(`${base}/v2/plugin/auth/token/refresh`, {
    method: 'POST',
    headers: { ...headersOf(credential), 'X-Refresh-Token': credential.refreshToken, 'X-Auth-Refresh-Source': 'workbuddy' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const doc = await response.json().catch(() => null);
  const accessToken = doc?.data?.accessToken;
  if (typeof accessToken !== 'string' || accessToken === '') return credential;
  const next = { ...credential, accessToken };
  if (typeof doc.data.refreshToken === 'string' && doc.data.refreshToken) next.refreshToken = doc.data.refreshToken;
  if (typeof doc.data.expiresIn === 'number') next.expiresAtMs = Date.now() + doc.data.expiresIn * 1000;
  await saveRefreshed(next).catch(() => {});
  return next;
}

/** 刷新后的令牌写回 CLI 账号库；vault 不动（那是插件自己的副本）。 */
async function saveRefreshed(credential) {
  if (credential.source !== 'cli') return;
  const path = join(DSH_HOME, '.codebuddy-cli-accounts.json');
  const doc = await readJson(path);
  if (!doc?.accounts) return;
  for (const account of Object.values(doc.accounts)) {
    if (account.uid === credential.uid) {
      account.accessToken = credential.accessToken;
      if (credential.refreshToken) account.refreshToken = credential.refreshToken;
      account.expiresAtMs = credential.expiresAtMs;
    }
  }
  await writeFile(path, JSON.stringify(doc, null, 2));
}

const BILLING_PATH = '/v2/billing/meter';

/** 查今天的签到状态（只读，不花积分、不改账号状态）。 */
async function fetchCheckin(credential) {
  const response = await fetch(`${BILLING[regionOf(credential.domain)]}${BILLING_PATH}/checkin-activity-status`, {
    method: 'POST',
    headers: headersOf(credential),
    body: '{}',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const doc = await response.json().catch(() => null);
  if (!response.ok || !doc || doc.code !== 0) return { status: 'error', reason: doc?.msg ?? `HTTP ${response.status}` };
  const data = doc.data ?? {};
  return {
    status: 'ok',
    active: data.active === true,
    today: data.today_checked_in === true,
    streak: typeof data.streak_days === 'number' ? data.streak_days : 0,
    daily: typeof data.daily_credit === 'number' ? data.daily_credit : 0,
    todayCredit: typeof data.today_credit === 'number' ? data.today_credit : 0,
  };
}

/** 领今天的签到奖励。写操作，只在确认今天没签过之后调。 */
async function claimCheckin(credential) {
  const response = await fetch(`${BILLING[regionOf(credential.domain)]}${BILLING_PATH}/daily-checkin`, {
    method: 'POST',
    headers: headersOf(credential),
    body: '{}',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const doc = await response.json().catch(() => null);
  if (!response.ok || !doc || doc.code !== 0) {
    const message = doc?.msg ?? `HTTP ${response.status}`;
    return { status: 'error', already: /已签到/.test(message), reason: message };
  }
  const data = doc.data ?? {};
  return {
    status: 'ok',
    credit: typeof data.credit === 'number' ? data.credit : 0,
    streak: typeof data.streak_days === 'number' ? data.streak_days : 0,
  };
}

/**
 * 今天还没签就签。返回的 reason 直接进界面，所以每个分支都说人话。
 * 只在「确认今天没签」之后才发写请求——重复调 daily-checkin 会被上游拒（10001）。
 */
async function autoCheckin() {
  let credential = await loadCredential();
  if (!credential) return { status: 'signed-out' };
  if (credential.expiresAtMs && credential.expiresAtMs - Date.now() < 5 * 60_000) {
    credential = await refresh(credential).catch(() => credential);
  }
  const state = await fetchCheckin(credential);
  if (state.status !== 'ok') return state;
  if (!state.active) return { status: 'inactive' };
  if (state.today) return { status: 'already', streak: state.streak, credit: state.todayCredit };
  const claimed = await claimCheckin(credential);
  if (claimed.status !== 'ok') return claimed.already ? { status: 'already', streak: state.streak } : claimed;
  cache = { at: 0, doc: null };
  return { status: 'claimed', credit: claimed.credit, streak: claimed.streak };
}

const pad = (n) => String(n).padStart(2, '0');
const stamp = (date) =>
  `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
  `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;

function num(object, key) {
  const precise = object[`${key}Precise`];
  if (typeof precise === 'string' && precise !== '' && Number.isFinite(Number.parseFloat(precise))) {
    return Number.parseFloat(precise);
  }
  return typeof object[key] === 'number' ? object[key] : 0;
}

/** 与 CodeBuddy CLI 插件同一套字段取舍，保证两处数字一致。 */
function summarize(payload) {
  const inner = payload?.data?.Response?.Data ?? payload?.data?.Data ?? {};
  const rows = Array.isArray(inner.Accounts) ? inner.Accounts : [];
  const pick = (object, keys) => {
    for (const key of keys) {
      const value = object[key];
      const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
      if (Number.isFinite(parsed)) return parsed;
    }
    return 0;
  };
  // 上游 4.4.5 起余额带 `*Precise` 字段（字符串，可到小数）。卡片读的就是它，
  // 所以这里也优先 precise，读数才能和卡片一位不差；整数字段只作回落。
  const precise = (object, key) => pick(object, [`${key}Precise`, key]);
  const packages = [];
  let total = 0;
  let soon = 0;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const cycleSize = precise(row, 'CycleCapacitySize');
    const cycleRemain = precise(row, 'CycleCapacityRemain');
    const cycleUsed = precise(row, 'CycleCapacityUsed');
    const capacitySize = precise(row, 'CapacitySize');
    const capacityRemain = precise(row, 'CapacityRemain');
    const useCycle = cycleSize > 0 || cycleRemain > 0 || cycleUsed > 0;
    const remain = Math.max(0, useCycle ? cycleRemain : capacityRemain);
    const size = useCycle ? cycleSize : capacitySize;
    const rawExpire = row.DeductionEndTime ?? row.ExpiredTime ?? row.CycleEndTime;
    // 上游两种形状都给：毫秒数字（DeductionEndTime）和 "YYYY-MM-DD HH:mm:ss" 字符串。
    // 把数字丢给 Date.parse 会得到 NaN，于是每个包都显示成「无到期」。
    const expiresAt = typeof rawExpire === 'number' && rawExpire > 0
      ? (rawExpire < 1e12 ? rawExpire * 1000 : rawExpire)
      : typeof rawExpire === 'string' && rawExpire !== ''
        ? Date.parse(rawExpire.replace(' ', 'T'))
        : Number.NaN;
    const daysLeft = Number.isNaN(expiresAt) ? undefined : Math.ceil((expiresAt - Date.now()) / 86_400_000);
    const monthly = row.CapacityType === 4;
    if (remain > 0 && daysLeft !== undefined && daysLeft > 0 && daysLeft <= 3) soon += remain;
    total += remain;
    if (remain <= 0) continue;
    packages.push({
      name: typeof row.PackageName === 'string' && row.PackageName ? row.PackageName : '积分包',
      remain,
      size,
      monthly,
      daysLeft,
    });
  }
  packages.sort((a, b) => (a.daysLeft ?? 99999) - (b.daysLeft ?? 99999));
  return { total, soon, packages, count: rows.length };
}

async function fetchCredits() {
  let credential = await loadCredential();
  if (!credential) return { status: 'signed-out' };
  if (credential.expiresAtMs && credential.expiresAtMs - Date.now() < 5 * 60_000) {
    credential = await refresh(credential).catch(() => credential);
  }
  const now = new Date();
  const body = {
    PageNumber: 1,
    PageSize: 100,
    ProductCode: 'p_tcaca',
    Status: [0, 3],
    PackageEndTimeRangeBegin: stamp(now),
    PackageEndTimeRangeEnd: stamp(new Date(now.getTime() + 3_185_136e6)),
    // 100 年窗口来自官方 CLI 的请求体，不是估的：缩短到 426 天会漏掉 DeductionEndTime
    // 在 2048 年的「体验版」包（实测少 500 积分）。
  };
  const response = await fetch(`${BILLING[regionOf(credential.domain)]}/v2/billing/meter/get-user-resource`, {
    method: 'POST',
    headers: headersOf(credential),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const doc = await response.json().catch(() => null);
  if (!response.ok || !doc || doc.code !== 0) {
    const reason = doc?.msg ? String(doc.msg).slice(0, 40) : `HTTP ${response.status}`;
    return { status: 'error', reason };
  }
  return { status: 'ok', ...summarize(doc), nickname: credential.nickname, at: Date.now() };
}

async function current(force = false) {
  if (!force && cache.doc && Date.now() - cache.at < TTL_MS) return cache.doc;
  let doc;
  try {
    doc = await fetchCredits();
  } catch (error) {
    doc = { status: 'error', reason: error?.name === 'TimeoutError' ? '请求超时' : '网络不通' };
  }
  // 一次网络抖动不该把已经读到的余额换掉：手上的好数据继续用，短 TTL 再重试。
  if (doc.status !== 'ok' && cache.doc?.status === 'ok') {
    cache = { at: Date.now() - TTL_MS + 20_000, doc: cache.doc };
    return { ...cache.doc, staleReason: doc.reason };
  }
  cache = { at: Date.now(), doc };
  return doc;
}

/**
 * 强制重新读一次上游，然后让所有在显入口自己重画。
 * 签到这类写操作之后必须走这里：只清 cache 不够，
 * 已经渲染出去的卡片不会因为 cache 变了自动重取。
 */
async function fresh() {
  // 保留上一次的好读数：重读失败时 current() 会拿它兜底，界面不会突然空白。
  const held = cache.doc?.status === 'ok' ? cache.doc : null;
  cache = { at: 0, doc: held };
  const doc = await current(true);
  broadcast();
  return doc;
}

const STATE_DIR = join(DSH_HOME, 'cache', 'local-wb-credits');
const STATE_FILE = join(STATE_DIR, 'checkin.json');

/** 本地日（Asia/Shanghai 由引擎的 TZ 决定），用于「一天只签一次」的判定。 */
const localDay = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
};

async function readState() {
  try {
    return JSON.parse(await readFile(STATE_FILE, 'utf8'));
  } catch {
    return {};
  }
}

async function writeState(next) {
  try {
    await mkdir(STATE_DIR, { recursive: true });
    await writeFile(STATE_FILE, JSON.stringify(next, null, 2));
  } catch {}
}

/**
 * 签到一次。只在用户点「立即签到」时被调用（force = true），没有任何自动触发。
 * 结果仍写进状态文件，所以面板能显示「今天已签过」而不用每次都打上游。
 * 网络类失败不落盘，留着下次重试，避免把一次超时记成「今天处理过了」。
 */
async function dailyCheckinOnce(force = false) {
  const today = localDay();
  const state = await readState();
  if (!force && state.day === today) return { status: state.status, credit: state.credit, streak: state.streak, cached: true };
  const result = await autoCheckin().catch((error) => ({ status: 'error', reason: error?.message ?? '签到失败' }));
  const transient = result.status === 'error' && /网络|超时|fetch|ECONN|ETIMEDOUT/i.test(String(result.reason ?? ''));
  if (!transient) {
    await writeState({
      day: today,
      at: Date.now(),
      status: result.status,
      credit: result.credit ?? 0,
      streak: result.streak ?? 0,
      reason: result.reason,
    });
  }
  return result;
}

/** 面板顶部那行签到状态。读的是本地记录，不额外打上游。 */
async function checkinLine(zh) {
  const state = await readState();
  const today = localDay();
  if (state.day !== today) return zh ? '今日签到：今天还没签到，点下面「立即签到」' : 'Check-in: not checked in today';
  if (state.status === 'claimed') return zh ? `今日签到：已领 ${state.credit || 100} 积分 · 连续 ${state.streak || 0} 天` : `Checked in: +${state.credit || 100} · ${state.streak || 0}-day streak`;
  if (state.status === 'already') return zh ? `今日签到：今天已签过 · 连续 ${state.streak || 0} 天` : `Checked in already · ${state.streak || 0}-day streak`;
  if (state.status === 'inactive') return zh ? '今日签到：这个账号没有签到活动' : 'Check-in: not offered for this account';
  if (state.status === 'signed-out') return zh ? '今日签到：本机没有登录的账号' : 'Check-in: no account';
  return zh ? `今日签到：失败（${state.reason ?? '未知'}）` : `Check-in failed (${state.reason ?? 'unknown'})`;
}

const grouped = (value) => String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/**
 * 一份 doc 变成面板数据。data() 首次渲染和 actions 的 patch 用同一套映射，
 * 否则两边会各写一份格式化逻辑，迟早又不一致。
 */
function patchOf(doc, zh, checkinText) {
  const ok = doc.status === 'ok';
  const name = doc.nickname || '';
  return {
    checkin: checkinText,
    total: ok ? grouped(doc.total) : doc.status === 'signed-out' ? (zh ? '未登录' : 'signed out') : '—',
    caption: ok ? `${name}${name ? ' · ' : ''}${doc.count} ${zh ? '个积分包' : 'packages'}` : (doc.reason ?? ''),
    note: ok && doc.soon > 0 ? (zh ? `3 天内到期 ${grouped(doc.soon)} 积分` : `${grouped(doc.soon)} credits expire in 3 days`) : '',
    rows: ok
      ? doc.packages.slice(0, 20).map((pack) => [
          pack.name,
          grouped(pack.remain),
          pack.monthly ? (zh ? '月度包' : 'monthly') : pack.daysLeft === undefined ? (zh ? '无到期' : 'no expiry') : (zh ? `${pack.daysLeft} 天` : `${pack.daysLeft}d`),
        ])
      : [],
  };
}

function stripText(doc, zh) {
  if (doc.status === 'ok') return `${zh ? '积分' : 'Credits'} ${grouped(doc.total)}`;
  if (doc.status === 'signed-out') return zh ? '积分 未登录' : 'Credits signed out';
  return zh ? '积分 读取失败' : 'Credits unavailable';
}

function detailView(doc, zh) {
  if (doc.status === 'signed-out') {
    return { v: 2, type: 'stack', title: zh ? 'WB 积分' : 'WB credits', children: [
      { type: 'emptyState', title: zh ? '本机没有已登录的账号' : 'No account on this host' },
      { type: 'text', text: zh ? '在设置 → 模型里扫码登录一次即可。' : 'Sign in once from Settings → Models.', tone: 'muted' },
    ] };
  }
  if (doc.status === 'error') {
    return { v: 2, type: 'stack', title: zh ? 'WB 积分' : 'WB credits', children: [
      { type: 'callout', text: doc.reason ?? (zh ? '读取失败' : 'Read failed'), tone: 'warn' },
      { type: 'text', text: zh ? '点下面的按钮重试。' : 'Tap to retry.', tone: 'muted' },
      { type: 'actions', items: [{ label: zh ? '重试' : 'Retry', action: 'refresh', style: 'primary' }] },
    ] };
  }
  const rows = doc.packages.slice(0, 12).map((pack) => {
    const expire = pack.monthly
      ? (zh ? '月度包' : 'monthly')
      : pack.daysLeft === undefined
        ? (zh ? '无到期' : 'no expiry')
        : (zh ? `${pack.daysLeft} 天` : `${pack.daysLeft}d`);
    return [pack.name, `${grouped(pack.remain)}`, expire];
  });
  const children = [
    { type: 'metric', label: zh ? '剩余积分' : 'Remaining', value: grouped(doc.total), tone: 'good',
      caption: doc.nickname ? `${doc.nickname} · ${doc.count} ${zh ? '个积分包' : 'packages'}` : `${doc.count} ${zh ? '个积分包' : 'packages'}` },
  ];
  if (doc.soon > 0) {
    children.push({ type: 'callout', tone: 'warn', text: zh ? `3 天内到期 ${grouped(doc.soon)} 积分` : `${grouped(doc.soon)} credits expire within 3 days` });
  }
  if (rows.length > 0) {
    children.push({ type: 'table', columns: [zh ? '积分包' : 'Package', zh ? '剩余' : 'Left', zh ? '到期' : 'Expiry'], rows });
  }
  children.push({ type: 'actions', items: [{ label: zh ? '刷新' : 'Refresh', action: 'refresh', style: 'primary' }] });
  return { v: 2, type: 'stack', title: zh ? 'WB 积分' : 'WB credits', children };
}

/**
 * 给网页胶囊用的只读路由。桥接的 route guard 会先校验同源凭据，
 * 所以这里只做「别把令牌漏出去」这一件事：响应里只有余额与包名。
 */
function mountRoute(ctx) {
  const path = '/plugins/local-wb-credits/credits';
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path,
      handler: async (req, res) => {
        const send = (status, body) => {
          res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          res.end(req.method === 'HEAD' ? undefined : JSON.stringify(body));
        };
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          send(405, { status: 'error', reason: 'method not allowed' });
          return;
        }
        const doc = await current();
        send(200, {
          status: doc.status,
          total: doc.status === 'ok' ? doc.total : undefined,
          soon: doc.status === 'ok' ? doc.soon : undefined,
          count: doc.count,
          nickname: doc.nickname,
          reason: doc.reason,
          // 客户端拿它判断「这读数是不是比我手上的新」，签到后不用等本地 5 分钟 TTL。
          at: doc.at ?? 0,
          packages: doc.status === 'ok' ? doc.packages : [],
        });
      },
    }), 'local-wb-credits: credits route');
  });
}

export function apply(ctx) {
  mountRoute(ctx);

  // 签到只在你点按的时候发生：没有启动触发、没有定时器、没有后台轮询。

  ctx.inject(['dshGo'], (ctx) => {
    // 原生兜底：输入行座位被 App 拒绝时，至少还有这条胶囊能打开面板。
    ctx.dshGo.strip('credits', (scope, emit, caps) => {
      const zh = !String(caps.locale).startsWith('en');
      let alive = true;
      // 只读：状态条只显示余额，从不发写请求。签到要你点面板里的按钮。
      const push = async () => {
        try {
          const doc = await current();
          if (alive) emit({ text: stripText(doc, zh), icon: 'coin', tone: doc.status === 'ok' ? undefined : 'muted' });
        } catch {}
      };
      push();
      // 面板里签到 / 刷新之后广播一次，这里立刻跟着变，不再等 3 分钟轮询。
      const onChange = () => { push(); };
      listeners.add(onChange);
      const timer = setInterval(push, 3 * 60_000);
      return () => { alive = false; listeners.delete(onChange); clearInterval(timer); };
    });


    ctx.dshGo.panel('detail', {
      // 视图只描述结构，数值全部走 { $: 'data.xxx' } 绑定；不绑定就会永远停在占位文字上。
      view: (scope, caps) => {
        const zh = !String(caps.locale).startsWith('en');
        return { v: 2, type: 'stack', title: zh ? 'WB 积分' : 'WB credits', children: [
          { type: 'metric', label: zh ? '剩余积分' : 'Remaining', value: { $: 'data.total' }, tone: 'good', caption: { $: 'data.caption' } },
          { type: 'callout', tone: 'info', text: { $: 'data.checkin' } },
          { type: 'callout', tone: 'warn', text: { $: 'data.note' } },
          { type: 'table',
            columns: [zh ? '积分包' : 'Package', zh ? '剩余' : 'Left', zh ? '到期' : 'Expiry'],
            rows: { $: 'data.rows' } },
          { type: 'actions', items: [
            { label: zh ? '刷新' : 'Refresh', action: 'refresh' },
            { label: zh ? '立即签到' : 'Check in', action: 'checkin' },
          ] },
        ] };
      },
      data: async (scope, emit, caps) => {
        const zh = !String(caps.locale).startsWith('en');
        const emitDoc = async (doc) => {
          emit(patchOf(doc, zh, await checkinLine(zh)));
        };
        await emitDoc(await current());
        // 面板还开着的时候，别处（输入行、网页胶囊）触发刷新或签到，这里也重建一次。
        const onChange = () => { current().then(emitDoc).catch(() => {}); };
        listeners.add(onChange);
        return () => { listeners.delete(onChange); };
      },
      actions: {
        checkin: async (scope, event) => {
          const zh = !String(event.locale).startsWith('en');
          const result = await dailyCheckinOnce(true).catch((error) => ({ status: 'error', reason: error?.message ?? '签到失败' }));
          const line = await checkinLine(zh);
          const toast = result.status === 'claimed'
            ? (zh ? `已领 ${result.credit || 100} 积分` : `+${result.credit || 100} credits`)
            : result.status === 'already'
              ? (zh ? '今天已经签过了' : 'Already checked in today')
              : (zh ? `签到失败：${result.reason ?? '未知原因'}` : 'Check-in failed');
          // fresh() 会重读上游并广播给输入行 / 网页胶囊。
          // 只 patch total 会让面板上的「个积分包」「3 天到期」停在旧值。
          const after = await fresh();
          // 重读失败时不要把已经显示的余额抹成「—」，只更新签到那行，其余留给下次刷新。
          const patch = after.status === 'ok' ? patchOf(after, zh, line) : { checkin: line };
          return { patch, toast };
        },
        refresh: async (scope, event) => {
          const zh = !String(event.locale).startsWith('en');
          const doc = await fresh();
          const ok = doc.status === 'ok';
          // 刷新失败不清空已有读数：把失败原因放进 caption，数字留着，避免面板突然变空。
          const patch = ok
            ? patchOf(doc, zh, await checkinLine(zh))
            : { caption: doc.reason ?? (zh ? '刷新失败' : 'Refresh failed') };
          return {
            patch,
            toast: ok ? (zh ? `已刷新 · ${grouped(doc.total)}` : `Refreshed · ${grouped(doc.total)}`) : (zh ? '刷新失败' : 'Refresh failed'),
          };
        },
      },
    });
  });
}
