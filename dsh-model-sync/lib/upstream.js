// 读取 CodeBuddy / WorkBuddy 当前上游模型名册，并和插件提供的目录比对。
//
// 这里复用 dsh-codebuddy-cli 已经解析好的契约：上游 /v3/config 用 WorkBuddy
// 产品身份返回 App 渠道名册（含 hy3-x、不含 auto 路由器），与 workbuddy 插件
// 提供的一致。凭据从 DSH_HOME 下已有的登录态里读，不落盘、不打印。
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const CN_CHAT = 'https://copilot.tencent.com'
const CN_ORIGIN = 'https://www.codebuddy.cn'
const WB_UA = 'WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0'
const ROUTERS = new Set(['auto', 'default-model'])

/** 上游单数 effort 写法展开成的完整档位梯形，与两个 provider 的实现一致。 */
const SINGULAR_EFFORT_LADDER = ['low', 'medium', 'high', 'xhigh', 'max']

/**
 * 声明了 canDisableThinking: true 但线上拒绝 off 的型号。
 * 与 dsh-connect-workbuddy 的 REFUSES_OFF_MODEL_IDS 保持同一份，
 * 否则「对齐」会把一个实际不可用的档位写进名册。
 */
const REFUSES_OFF_MODEL_IDS = new Set([
  'deepseek-v4.1-flash',
  'deepseek-v4.1-flash-sg',
  'deepseek-v4-pro',
  'primary-model',
  'gpt-6-astra',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
  'gemini-3.5-flash'
])
const TIMEOUT_MS = 20000

export function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

/** 活跃的 CodeBuddy 凭据，取不到返回 undefined。 */
export function activeCredential() {
  const file = join(dshHome(), '.codebuddy-cli-accounts.json')
  if (!existsSync(file)) return undefined
  try {
    const doc = JSON.parse(readFileSync(file, 'utf8'))
    const account = doc?.accounts?.[doc?.activeId]
    if (typeof account?.accessToken !== 'string') return undefined
    return {
      accessToken: account.accessToken,
      refreshToken: account.refreshToken,
      domain: account.domain,
      expiresAtMs: account.expiresAtMs
    }
  } catch {
    return undefined
  }
}

/** WorkBuddy 插件的凭据（对齐基准），取不到返回 undefined。 */
function workbuddyCredential() {
  const vault = join(dshHome(), 'workbuddy-vault')
  if (!existsSync(vault)) return undefined
  for (const region of ['cn', 'global']) {
    const dir = join(vault, region)
    if (!existsSync(dir)) continue
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      try {
        const doc = JSON.parse(readFileSync(join(dir, name), 'utf8'))
        if (typeof doc?.auth?.accessToken === 'string') return doc.auth
      } catch {}
    }
  }
  return undefined
}

async function readEnvelope(path, headers) {
  const res = await fetch(`${CN_CHAT}${path}`, {
    headers: {
      Accept: 'application/json',
      Origin: CN_ORIGIN,
      Referer: `${CN_ORIGIN}/`,
      'X-Requested-With': 'XMLHttpRequest',
      ...headers
    },
    signal: AbortSignal.timeout(TIMEOUT_MS)
  })
  const text = await res.text()
  if (res.status === 401) return { reauth: true }
  let doc
  try {
    doc = JSON.parse(text)
  } catch {
    throw new Error(`上游返回了无法解析的内容（HTTP ${res.status}）`)
  }
  if (!res.ok || doc.code !== 0) throw new Error(`上游拒绝请求（HTTP ${res.status}）`)
  return { data: doc.data ?? {} }
}

async function refresh(cred) {
  if (!cred.refreshToken) return undefined
  const res = await fetch(`${CN_CHAT}/v2/plugin/auth/token/refresh`, {
    method: 'POST',
    headers: {
      Accept: 'application/json, text/plain, */*',
      'X-Requested-With': 'XMLHttpRequest',
      Origin: CN_ORIGIN,
      Referer: `${CN_ORIGIN}/`,
      'X-Refresh-Token': cred.refreshToken,
      'X-Auth-Refresh-Source': 'workbuddy'
    },
    signal: AbortSignal.timeout(TIMEOUT_MS)
  })
  if (!res.ok) return undefined
  const doc = await res.json().catch(() => undefined)
  if (doc?.code !== 0 || typeof doc?.data?.accessToken !== 'string') return undefined
  return doc.data.accessToken
}

/** 把上游文档投影成插件目录同形状的条目。 */
function project(data) {
  const raw = Array.isArray(data.models) ? data.models : []
  const agents = Array.isArray(data.agents) ? data.agents : []
  const cli = agents.find((agent) => agent?.name === 'cli')
  const roster = Array.isArray(cli?.models) && cli.models.length > 0
    ? cli.models.filter((id) => typeof id === 'string')
    : raw.map((model) => model?.id).filter(Boolean)
  const byId = new Map()
  for (const model of raw) {
    if (typeof model?.id !== 'string' || model.disabled === true) continue
    const input = typeof model.maxInputTokens === 'number' ? model.maxInputTokens : 0
    const output = typeof model.maxOutputTokens === 'number' ? model.maxOutputTokens : 0
    if (input <= 0 || output <= 0) continue
    const credits = typeof model.credits === 'string' && model.credits.trim() !== '' ? model.credits.trim() : ''
    // 单数形态（effort + summary，无 supportedEfforts）不是「只有这一档」，
    // 而是整条梯形都能调 —— 折叠成完整档位，别把它压成空数组。
    const reasoning = model.reasoning ?? {}
    const efforts = Array.isArray(reasoning.supportedEfforts)
      ? reasoning.supportedEfforts.filter((effort) => typeof effort === 'string')
      : typeof reasoning.effort === 'string'
        ? (SINGULAR_EFFORT_LADDER.includes(reasoning.effort) ? [...SINGULAR_EFFORT_LADDER] : [reasoning.effort])
        : []
    const singularForm = typeof reasoning.effort === 'string'
      && !Array.isArray(reasoning.supportedEfforts)
      && typeof reasoning.defaultEffort !== 'string'
      && typeof reasoning.canDisableThinking !== 'boolean'
    const declaredOff = typeof reasoning.canDisableThinking === 'boolean' ? reasoning.canDisableThinking : singularForm
    const canDisableThinking = declaredOff && !REFUSES_OFF_MODEL_IDS.has(model.id)
    const badges = (Array.isArray(model.tags) ? model.tags : [])
      .filter((tag) => typeof tag === 'string' && tag.toLowerCase().startsWith('badge:'))
      .map((tag) => tag.slice(6).split(':')[0])
      .filter(Boolean)
    byId.set(model.id, {
      id: model.id,
      name: typeof model.name === 'string' && model.name !== '' ? model.name : model.id,
      contextWindow: input,
      maxTokens: output,
      supportsImages: model.supportsImages === true && model.disabledMultimodal !== true,
      supportsReasoning: model.supportsReasoning === true || efforts.length > 0,
      onlyReasoning: model.onlyReasoning === true,
      efforts,
      defaultEffort: reasoning.defaultEffort ?? reasoning.effort ?? '',
      canDisableThinking,
      credits,
      badges,
      free: credits !== '' && /^x?0\.0+$/.test(credits)
    })
  }
  return roster.filter((id) => !ROUTERS.has(id) && byId.has(id)).map((id) => byId.get(id))
}

/**
 * 拉一次上游名册。
 * @param credential 优先用 WorkBuddy 的凭据，退回插件的
 * @returns { models, via }
 */
export async function fetchRoster(credential) {
  const cred = workbuddyCredential() ?? credential
  if (cred === undefined) throw new Error('还没登录，先在设置里登录 CodeBuddy')
  const headers = { 'User-Agent': WB_UA, 'X-IDE-Type': 'cli', 'X-IDE-Name': 'cli' }
  let out = await readEnvelope('/v3/config', { ...headers, Authorization: `Bearer ${cred.accessToken}` })
  if (out.reauth) {
    const token = await refresh(cred)
    if (token === undefined) throw new Error('登录状态已失效，重新登录后再试')
    out = await readEnvelope('/v3/config', { ...headers, Authorization: `Bearer ${token}` })
    if (out.reauth) throw new Error('登录状态已失效，重新登录后再试')
  }
  const models = project(out.data)
  if (models.length === 0) throw new Error('上游没有返回任何模型')
  return { models, via: workbuddyCredential() !== undefined ? 'workbuddy' : 'codebuddy' }
}

/** 逐条比对两侧名册，返回新增 / 下架 / 字段变化。 */
export function diffRosters(upstream, current) {
  const up = new Map(upstream.map((model) => [model.id, model]))
  const cur = new Map(current.map((model) => [model.id, model]))
  const added = upstream.filter((model) => !cur.has(model.id)).map((model) => model.id)
  const removed = current.filter((model) => !up.has(model.id)).map((model) => model.id)
  const changed = []
  for (const [id, before] of cur) {
    const after = up.get(id)
    if (after === undefined) continue
    const fields = []
    if (after.name !== before.name) fields.push(`名称 ${before.name} → ${after.name}`)
    if (after.contextWindow !== before.contextWindow) fields.push(`上下文 ${before.contextWindow} → ${after.contextWindow}`)
    if (after.maxTokens !== before.maxTokens) fields.push(`输出 ${before.maxTokens} → ${after.maxTokens}`)
    if (after.credits !== before.credits) fields.push(`倍率 ${before.credits || '—'} → ${after.credits || '—'}`)
    if (after.supportsImages !== before.supportsImages) fields.push(`图片 ${before.supportsImages ? '支持' : '不支持'} → ${after.supportsImages ? '支持' : '不支持'}`)
    if (JSON.stringify(after.efforts) !== JSON.stringify(before.efforts)) fields.push(`推理档 [${before.efforts.join(',')}] → [${after.efforts.join(',')}]`)
    // 能力级字段：名称、上下文、倍率都一样也可能能力不同，这几项必须比。
    // supportsReasoning 决定这个型号在思考强度里有没有选项：上游把它从 true 改
    // false 时档位数组通常一起消失，但那不是必然，只比档位会漏掉这类降级。
    if (after.supportsReasoning !== before.supportsReasoning) fields.push(`推理 ${before.supportsReasoning ? '支持' : '不支持'} → ${after.supportsReasoning ? '支持' : '不支持'}`)
    // 徽章是限时免费 / 夜间折扣这类促销标记，只在界面显示，但漏掉等于面板撒谎。
    if (JSON.stringify(after.badges) !== JSON.stringify(before.badges)) fields.push(`徽章 [${before.badges.join(',')}] → [${after.badges.join(',')}]`)
    if (after.onlyReasoning !== before.onlyReasoning) fields.push(`仅推理 ${before.onlyReasoning ? '是' : '否'} → ${after.onlyReasoning ? '是' : '否'}`)
    if (after.canDisableThinking !== before.canDisableThinking) fields.push(`可关思考 ${before.canDisableThinking ? '是' : '否'} → ${after.canDisableThinking ? '是' : '否'}`)
    if (after.defaultEffort !== before.defaultEffort) fields.push(`默认档 ${before.defaultEffort || '—'} → ${after.defaultEffort || '—'}`)
    if (fields.length > 0) changed.push({ id, fields })
  }
  return { added, removed, changed }
}
