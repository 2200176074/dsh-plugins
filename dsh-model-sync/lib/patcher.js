// 改写 dsh-codebuddy-cli 运行时代码里的「能力解析」逻辑。
//
// 为什么需要这一步：静态名册只决定「冷启动时兜底给什么」，而真正把上游
// 响应投影成 pi-ai 选型描述的，是 host-heartbeat 里那段 resolveUpstreamReasoning
// 和 prepareChatBody。名册写对了、这段没对，实际用起来还是错的能力面。
//
// 三处补丁，全部是「幂等 + 可重复执行」的整函数替换，不是字符串打洞：
//
//   1. 常量表：REFUSES_OFF_MODEL_IDS + SINGULAR_EFFORT_LADDER
//   2. resolveUpstreamReasoning：单数 effort 折叠成完整档位、裁掉被线上拒绝的 off
//   3. dropRefusedReasoning：老会话带着 off 出网时丢弃该字段（避免 11133）
//
// 每个补丁都靠「目标函数被整体替换成已知形状」来判断是否已应用，所以重复
// 执行不会叠加，也不会因为上游插件升版把相邻代码挪了位置而失效 —— 只要函数
// 名还在，就能重新套上。

import { readFileSync, writeFileSync, copyFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { dshHome } from './upstream.js'

/** 补丁身份标记，写进文件头，便于人工确认这份文件被本插件改过。 */
const MARKER = '/* patched-by: local-model-sync (capability alignment) */'

/**
 * 线上拒绝 `off` 档位的型号。
 *
 * 这些型号声明了 canDisableThinking: true，但真正发 reasoning_effort: "off"
 * 时上游回 11133。声明能力 ≠ 可用能力 —— 把它们当可关思考，只会给用户一个
 * 点了就报错的档位。表与 dsh-connect-workbuddy 的同名表保持一致。
 */
const REFUSES_OFF = [
  'deepseek-v4.1-flash',
  'deepseek-v4.1-flash-sg',
  'deepseek-v4-pro',
  'primary-model',
  'gpt-6-astra',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
  'gemini-3.5-flash'
]

/** 上游单数 effort 写法（effort + summary，无 supportedEfforts）代表的完整档位。 */
const SINGULAR_LADDER = ['low', 'medium', 'high', 'xhigh', 'max']

const CONSTS_BLOCK = `/** Ids the upstream lists in the roster that are ROUTERS, not models. */
const ROUTER_MODEL_IDS = /* @__PURE__ */ new Set(["auto", "default-model"]);
${MARKER}
/**
 * Models that DECLARE \`canDisableThinking: true\` but refuse the \`off\` level on
 * the wire. Declared capability is not usable capability: offering \`off\` also
 * makes it the IMPLICIT default for every request that carries no effort, so a
 * refused level turns into a hard failure across unrelated features.
 *
 * Kept identical to dsh-connect-workbuddy's table so both providers offer the
 * same thinking ladder for the same model id.
 */
const REFUSES_OFF_MODEL_IDS = /* @__PURE__ */ new Set([
${REFUSES_OFF.map((id) => `\t${JSON.stringify(id)}`).join(',\n')}
]);
/**
 * What the upstream's singular \`effort\` spelling stands for.
 *
 * The singular form is NOT a statement that only one level is accepted: live
 * probes answer distinctly across the whole ladder for these ids, and think not
 * at all when no \`reasoning_effort\` is sent.
 */
const SINGULAR_EFFORT_LADDER = [
${SINGULAR_LADDER.map((e) => `\t${JSON.stringify(e)}`).join(',\n')}
];`

const RESOLVE_FN = `function resolveUpstreamReasoning(wrapped) {
	const supports = wrapped["supportsReasoning"] === true;
	const onlyReasoning = wrapped["onlyReasoning"] === true;
	const rawReasoning = wrapped["reasoning"];
	let supportedEfforts;
	let defaultEffort;
	let canDisableThinking = true;
	if (typeof rawReasoning === "object" && rawReasoning !== null && !Array.isArray(rawReasoning)) {
		const reasoning = rawReasoning;
		const rawEfforts = reasoning["supportedEfforts"];
		if (Array.isArray(rawEfforts)) {
			const efforts = rawEfforts.filter((value) => typeof value === "string" && EFFORT_VALUES.includes(value));
			if (efforts.length > 0) supportedEfforts = efforts;
		} else if (typeof reasoning["effort"] === "string") {
			${MARKER}
			supportedEfforts = SINGULAR_EFFORT_LADDER.includes(reasoning["effort"]) ? [...SINGULAR_EFFORT_LADDER] : [reasoning["effort"]];
		}
		if (typeof reasoning["defaultEffort"] === "string" && EFFORT_VALUES.includes(reasoning["defaultEffort"])) defaultEffort = reasoning["defaultEffort"];
		else if (typeof reasoning["effort"] === "string" && EFFORT_VALUES.includes(reasoning["effort"])) defaultEffort = reasoning["effort"];
		const singular = typeof reasoning["effort"] === "string" && !Array.isArray(reasoning["supportedEfforts"]) && typeof reasoning["defaultEffort"] !== "string" && typeof reasoning["canDisableThinking"] !== "boolean";
		canDisableThinking = typeof reasoning["canDisableThinking"] === "boolean" ? reasoning["canDisableThinking"] : singular;
	}
	const modelId = typeof wrapped["id"] === "string" ? wrapped["id"] : "";
	if (REFUSES_OFF_MODEL_IDS.has(modelId)) canDisableThinking = false;
	return { reasoning: {
		supports,
		onlyReasoning,
		...supportedEfforts === void 0 ? {} : { supportedEfforts },
		...defaultEffort === void 0 ? {} : { defaultEffort },
		canDisableThinking
	} };
}`

const DROP_FN = `${MARKER}
/**
 * Drop a \`reasoning_effort: "off"\` the upstream is known to refuse.
 *
 * Belt-and-braces beside the catalog fix: the picker no longer offers \`off\` for
 * these ids, but a session saved while it still did carries the value in its own
 * state, and a request must not fail because of a level that was offered
 * yesterday. Removing the field is what "off" means on this wire — the upstream
 * thinks not at all when no effort is sent.
 */
function dropRefusedReasoning(obj) {
	const effort = obj["reasoning_effort"];
	if (typeof effort !== "string" || effort.trim().toLowerCase() !== "off") return;
	const model = obj["model"];
	if (typeof model !== "string" || !REFUSES_OFF_MODEL_IDS.has(model)) return;
	delete obj["reasoning_effort"];
}`

/**
 * 截取一个顶层函数/常量的源码块（按大括号配平）。
 * @returns { start, end } 或 undefined
 */
function blockOf(src, signature) {
  const start = src.indexOf(signature)
  if (start < 0) return undefined
  let depth = 0
  let seen = false
  for (let i = src.indexOf('{', start); i < src.length; i++) {
    if (src[i] === '{') {
      depth++
      seen = true
    } else if (src[i] === '}') {
      depth--
      if (seen && depth === 0) return { start, end: i + 1 }
    }
  }
  return undefined
}

/** 把一个顶层块整体替换掉；找不到就返回 undefined。 */
function replaceBlock(src, signature, replacement) {
  const block = blockOf(src, signature)
  if (block === undefined) return undefined
  return src.slice(0, block.start) + replacement + src.slice(block.end)
}

/**
 * 在运行时代码里套上三处能力补丁。
 *
 * @param source 当前文件内容
 * @returns { source, applied: string[], alreadyPatched: boolean }
 *   `applied` 是这次真正做了改动的补丁名；三项都已在位时返回空数组。
 */
export function patchSource(source) {
  let src = source
  const applied = []

  // 1) 常量表。已经有 REFUSES_OFF_MODEL_IDS 就认为常量补丁在位，
  //    但仍会把整块替换成当前定义 —— 这份表是插件说了算，插件升级才该改它。
  if (!src.includes('const REFUSES_OFF_MODEL_IDS')) {
    const anchor = '/** Ids the upstream lists in the roster that are ROUTERS, not models. */\nconst ROUTER_MODEL_IDS = /* @__PURE__ */ new Set(["auto", "default-model"]);'
    if (src.includes(anchor)) {
      src = src.replace(anchor, CONSTS_BLOCK)
      applied.push('consts')
    }
  }

  // 2) 能力解析：整函数替换，重复执行结果一致。
  const beforeResolve = src
  const replaced = replaceBlock(src, 'function resolveUpstreamReasoning(', RESOLVE_FN)
  if (replaced !== undefined) {
    src = replaced
    if (src !== beforeResolve) applied.push('resolveUpstreamReasoning')
  }

  // 3) 出网兜底：函数 + 调用点。
  if (!src.includes('function dropRefusedReasoning(')) {
    const idx = src.indexOf('/** Rewrite `role: "developer"` messages to `role: "system"` (upstream rejects developer). */')
    if (idx >= 0) {
      src = src.slice(0, idx) + DROP_FN + '\n' + src.slice(idx)
      applied.push('dropRefusedReasoning')
    }
  }
  if (
    src.includes('function dropRefusedReasoning(') &&
    !/normalizeToolChoice\(obj\);\s*\n\s*dropRefusedReasoning\(obj\);/.test(src)
  ) {
    const hook = 'normalizeToolChoice(obj);\n\treturn JSON.stringify(obj);'
    if (src.includes(hook)) {
      src = src.replace(hook, 'normalizeToolChoice(obj);\n\tdropRefusedReasoning(obj);\n\treturn JSON.stringify(obj);')
      applied.push('prepareChatBody')
    }
  }

  return { source: src, applied, alreadyPatched: applied.length === 0 }
}

/**
 * 把补丁写进目标文件，写之前留一份带时间戳的备份。
 *
 * @returns { changed, applied, backup }
 */
export function patchFile(file) {
  const original = readFileSync(file, 'utf8')
  const { source, applied } = patchSource(original)
  if (applied.length === 0) return { changed: false, applied, backup: undefined }
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const backup = `${file}.pre-capalign-${stamp}`
  copyFileSync(file, backup)
  writeFileSync(file, source)
  return { changed: true, applied, backup }
}

/** 报告三处补丁各自是否在位 —— 面板用它回答「能力对齐了吗」。 */
export function patchState(file) {
  const src = readFileSync(file, 'utf8')
  return {
    consts: src.includes('const REFUSES_OFF_MODEL_IDS') && src.includes('const SINGULAR_EFFORT_LADDER'),
    resolve: src.includes('SINGULAR_EFFORT_LADDER.includes(reasoning["effort"])'),
    drop: src.includes('function dropRefusedReasoning(') && /dropRefusedReasoning\(obj\);/.test(src)
  }
}

/**
 * 补丁是否已经进了正在跑的那个进程。
 *
 * 磁盘上改对了不等于生效：插件代码是引擎启动时载入内存的，之后对 .js 的写入
 * 只影响下一次启动。只看文件内容会让面板在「刚打完补丁、还没重启」时谎报
 * 「已就位」，而那时用户点开选型面板看到的仍是旧能力面。
 *
 * 判据是插件自己写的心跳文件：它记录注册时刻与 pid。文件 mtime 晚于注册时刻，
 * 说明这份代码是在当前进程载入之后才写的。
 *
 * @returns { registeredAtMs, fileMtimeMs, stale, pid }；心跳不存在时 stale 为 undefined（无法判断）
 */
export function patchFreshness(file) {
  const heartbeat = join(dshHome(), '.codebuddy-host-heartbeat.json')
  let doc
  try {
    doc = JSON.parse(readFileSync(heartbeat, 'utf8'))
  } catch {
    return { stale: undefined }
  }
  const registeredAtMs = typeof doc?.registeredAt === 'number' ? doc.registeredAt : undefined
  if (registeredAtMs === undefined) return { stale: undefined }
  let fileMtimeMs
  try {
    fileMtimeMs = statSync(file).mtimeMs
  } catch {
    return { stale: undefined }
  }
  return {
    registeredAtMs,
    fileMtimeMs,
    // 留 1 秒余量：写入与注册可能落在同一秒，误报比漏报更烦人。
    stale: fileMtimeMs > registeredAtMs + 1000,
    pid: typeof doc?.pid === 'number' ? doc.pid : undefined
  }
}
