// 读取 / 改写 dsh-codebuddy-cli 插件自带的静态模型名册。
//
// 运行时目录是插件启动时从上游拉来的，内存里的东西这里碰不到；能持久化的
// 只有插件文件里的 FALLBACK_CODEBUDDY_MODELS。所以「对齐」= 改写这段数组，
// 重启引擎后插件才会用新名册。
import { readFileSync, writeFileSync, existsSync, copyFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { dshHome } from './upstream.js'

const START = 'const FALLBACK_CODEBUDDY_MODELS = ['
const END = '\n];'

/**
 * 定位 codebuddy 插件里带名册的那个文件。
 *
 * 文件名带构建哈希（曾写死成 host-heartbeat-BC3PUS-R.js），插件一升版哈希就变，
 * 写死等于每次升级都静默失效。这里按内容找：lib 下第一个含有
 * FALLBACK_CODEBUDDY_MODELS 的 .js 文件。
 */
export function pluginFile() {
  const lib = join(dshHome(), 'profiles', 'web', 'node_modules', 'dsh-codebuddy-cli', 'lib')
  if (!existsSync(lib)) return undefined
  const candidates = readdirSync(lib)
    .filter((name) => name.endsWith('.js') && !name.includes('.pre-') && !name.endsWith('.bak'))
    .sort()
  for (const name of candidates) {
    const file = join(lib, name)
    try {
      if (readFileSync(file, 'utf8').includes(START)) return file
    } catch {}
  }
  return undefined
}

/** 插件当前自带的名册；读不到返回 undefined。 */
export function readInstalled() {
  const file = pluginFile()
  if (file === undefined || !existsSync(file)) return undefined
  const src = readFileSync(file, 'utf8')
  const start = src.indexOf(START)
  const end = src.indexOf(END, start)
  if (start < 0 || end < 0) return undefined
  const body = src.slice(start + START.length, end)
  const models = []
  for (const chunk of body.split(/\n\t\},?\n\t\{/)) {
    const id = chunk.match(/id: "([^"]+)"/)?.[1]
    if (id === undefined) continue
    models.push({
      id,
      name: chunk.match(/name: "([^"]*)"/)?.[1] ?? id,
      contextWindow: Number(chunk.match(/contextWindow: ([\d.e]+)/)?.[1] ?? 0),
      maxTokens: Number(chunk.match(/maxTokens: ([\d.e]+)/)?.[1] ?? 0),
      credits: chunk.match(/credits: "([^"]*)"/)?.[1] ?? '',
      efforts: (chunk.match(/supportedEfforts: \[([^\]]*)\]/)?.[1] ?? '').match(/"([^"]+)"/g)?.map((s) => s.slice(1, -1)) ?? [],
      supportsImages: /supportsImages: true/.test(chunk),
      supportsReasoning: /supports: true/.test(chunk),
      onlyReasoning: /onlyReasoning: true/.test(chunk),
      defaultEffort: chunk.match(/defaultEffort: "([^"]*)"/)?.[1] ?? '',
      canDisableThinking: !/canDisableThinking: false/.test(chunk),
      badges: (chunk.match(/badges: \[([^\]]*)\]/)?.[1] ?? '').match(/"([^"]+)"/g)?.map((s) => s.slice(1, -1)) ?? [],
      free: /free: true/.test(chunk)
    })
  }
  return models.length > 0 ? { file, models } : undefined
}

function render(models) {
  const entries = models.map((model) => {
    const lines = [
      '\t{',
      `\t\tid: ${JSON.stringify(model.id)},`,
      `\t\tname: ${JSON.stringify(model.name)},`,
      `\t\tcontextWindow: ${model.contextWindow},`,
      `\t\tmaxTokens: ${model.maxTokens},`,
      `\t\tsupportsImages: ${model.supportsImages === true},`
    ]
    // 推理能力按上游实际值写。这里曾经硬编码 supports/onlyReasoning 为 true，
    // 结果把一个 onlyReasoning:false 的型号写成了只会推理的型号 —— 名称对得上，
    // 能力对不上。非推理型号整块省略，与上游条目形状一致。
    if (model.supportsReasoning !== false) {
      lines.push('\t\treasoning: {', '\t\t\tsupports: true,', `\t\t\tonlyReasoning: ${model.onlyReasoning === true},`)
      if (model.efforts.length > 0) lines.push(`\t\t\tsupportedEfforts: [${model.efforts.map((e) => `"${e}"`).join(', ')}],`)
      if (model.defaultEffort) lines.push(`\t\t\tdefaultEffort: ${JSON.stringify(model.defaultEffort)},`)
      lines.push(`\t\t\tcanDisableThinking: ${model.canDisableThinking === true}`, '\t\t},')
    }
    lines.push('\t\tbilling: {')
    if (model.credits !== '') lines.push(`\t\t\tcredits: ${JSON.stringify(model.credits)},`)
    if (model.badges.length > 0) lines.push(`\t\t\tbadges: [${model.badges.map((b) => `"${b}"`).join(', ')}],`)
    lines.push(`\t\t\tfree: ${model.credits !== '' && /^x?0\.0+$/.test(model.credits)}`, '\t\t}', '\t}')
    return lines.join('\n')
  })
  return `${START}\n${entries.join(',\n')}\n];`
}

/**
 * 用新名册改写插件文件，写之前留一份备份。
 *
 * 备份分两种，用途不同，都要留：
 * - `<file>.orig`  第一次改写之前的原件，只写一次。这是唯一能回到「上游插件
 *   自带的东西」的副本；每次对齐都覆盖它，等于没有原件了。
 * - `<file>.bak`   本次改写之前的内容，每次覆盖。用于撤销「刚刚这一次」。
 *
 * @returns 备份文件路径（本次 .bak；首次运行时原件另存为 .orig）
 */
export function writeInstalled(models) {
  const file = pluginFile()
  if (file === undefined) throw new Error('找不到带名册的 codebuddy 插件文件')
  const src = readFileSync(file, 'utf8')
  const start = src.indexOf(START)
  const end = src.indexOf(END, start)
  if (start < 0 || end < 0) throw new Error('插件文件结构和预期不一样，先别自动改')
  const pristine = `${file}.orig`
  if (!existsSync(pristine)) copyFileSync(file, pristine)
  const backup = `${file}.bak`
  copyFileSync(file, backup)
  writeFileSync(file, src.slice(0, start) + render(models) + src.slice(end + END.length))
  return backup
}
