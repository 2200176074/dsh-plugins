// dsh-go 原生插件：在手机 App 里检查 CodeBuddy 插件与 WorkBuddy 的模型能力差异。
//
// 界面：输入框上方的胶囊「模型更新」打开面板；面板里点「检查更新」比对上游能力面，
// 有差异时点「对齐能力」改写名册并打运行时补丁，重启引擎后生效。
import { fetchRoster, diffRosters, activeCredential } from './upstream.js'
import { readInstalled, writeInstalled, pluginFile } from './installed.js'
import { patchFile, patchState, patchFreshness } from './patcher.js'

export const name = 'local-model-sync'

/** 面板共享状态：最近一次检查结果。每个 session 各存一份。 */
const state = new Map()

function keyOf(scope) {
  return scope?.sessionId ?? 'shared'
}

function entryOf(id) {
  const map = state.get(id) ?? { phase: 'idle' }
  return map
}

function summarize(diff) {
  return {
    added: diff.added.length,
    removed: diff.removed.length,
    changed: diff.changed.length,
    total: diff.added.length + diff.removed.length + diff.changed.length
  }
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    // 胶囊：打开面板
    ctx.dshGo.on('open', () => ({ open: 'panel:roster' }))

    ctx.dshGo.panel('roster', {
      view: (scope, caps) => {
        const en = String(caps.locale).startsWith('en')
        const current = entryOf(keyOf(scope))
        const children = []

        if (current.phase === 'idle') {
          children.push({
            type: 'callout',
            tone: 'info',
            text: en
              ? 'Compare the roster this plugin offers with what WorkBuddy serves right now, capability by capability. Checking only reads; aligning rewrites the plugin file — name, context, thinking ladder and image support — and needs an engine restart.'
              : '把插件提供的模型和 WorkBuddy 当前提供的逐项比对，比的是能力不只是名字。只检查不会改动任何东西；对齐会改写插件文件（名称、上下文、思考档位、识图），需要重启引擎才生效。'
          })
        }

        // 运行时补丁状态：静态名册对了，能力解析那段没对，用起来仍然是错的能力面。
        if (current.patch !== undefined) {
          const p = current.patch
          const missing = Object.entries(p).filter(([, ok]) => !ok).map(([k]) => k)
          // 文件在位 ≠ 进程在用。插件代码是引擎启动时读进内存的，之后写入的
          // 只影响下次启动；这时说「已就位」等于让用户去点一个还没生效的选型面板。
          const stale = current.fresh?.stale === true
          children.push({
            type: 'callout',
            tone: missing.length > 0 ? 'warn' : stale ? 'warn' : 'good',
            text: missing.length > 0
              ? (en ? `Runtime capability patch missing: ${missing.join(', ')}` : `运行时能力补丁缺项：${missing.join('、')}`)
              : stale
                ? (en
                    ? 'Runtime capability patch: written to disk, but the running engine loaded this file before it was patched. Restart (Settings › Engine › Restart) to make it live.'
                    : '运行时能力补丁：已写入文件，但当前引擎进程是在打补丁之前载入这份代码的。到「设置 › 本机引擎 › 重启」重启后才真正生效。')
                : (en ? 'Runtime capability patch: in place and live in the running engine.' : '运行时能力补丁：已就位，且已在当前运行的引擎里生效。')
          })
        }

        if (current.phase === 'error') {
          children.push({ type: 'callout', tone: 'bad', text: current.message })
        }

        if (current.phase === 'clear') {
          children.push({ type: 'callout', tone: 'good', text: en ? `Up to date — ${current.count} models match WorkBuddy.` : `已是最新——${current.count} 个型号与 WorkBuddy 一致。` })
        }

        if ((current.phase === 'drift' || current.phase === 'applied') && current.total > 0) {
          const diff = current.diff
          children.push({
            type: 'keyValue',
            items: [
              [en ? 'New' : '上游新增', String(diff.added.length)],
              [en ? 'Withdrawn' : '上游下架', String(diff.removed.length)],
              [en ? 'Updated' : '参数变化', String(diff.changed.length)]
            ]
          })
          const rows = [
            ...diff.added.map((id) => ({ title: `＋ ${id}`, trailing: en ? 'new' : '新增', tone: 'good' })),
            ...diff.removed.map((id) => ({ title: `－ ${id}`, trailing: en ? 'withdrawn' : '下架', tone: 'warn' })),
            ...diff.changed.map((entry) => ({ title: `～ ${entry.id}`, subtitle: entry.fields.join('；') }))
          ]
          if (rows.length > 0) children.push({ type: 'list', items: rows.slice(0, 50) })
        }

        if (current.phase === 'applied') {
          const done = Array.isArray(current.patched) && current.patched.length > 0
            ? (en ? ` Runtime patch applied: ${current.patched.join(', ')}.` : ` 运行时补丁：${current.patched.join('、')}。`)
            : (en ? ' Runtime patch was already in place.' : ' 运行时补丁本来就在位。')
          children.push({ type: 'callout', tone: 'good', text: (en ? 'Plugin file rewritten.' : '插件文件已改写。') + done + (en ? ' Restart the engine (Settings › Engine › Restart) to load it.' : ' 到「设置 › 本机引擎 › 重启」重启后生效。') })
          if (current.backup) children.push({ type: 'text', tone: 'muted', text: en ? `Backup: ${current.backup}` : `备份：${current.backup}` })
        }

        const actions = [{ label: en ? 'Check for updates' : '检查更新', action: 'check', icon: 'refresh', style: 'primary' }]
        // 名册没差异但运行时补丁缺项时同样要能点：那是「名字对齐了、能力没对齐」的典型状态。
        const patchMissing = current.patch !== undefined && Object.values(current.patch).some((ok) => !ok)
        if (current.phase === 'drift' && (current.total > 0 || patchMissing)) {
          actions.push({ label: en ? 'Align capabilities' : '对齐能力', action: 'apply', icon: 'save' })
        }
        children.push({ type: 'actions', items: actions })

        return {
          type: 'stack',
          title: en ? 'Model sync' : '模型更新',
          children
        }
      },

      data: (scope, emit) => {
        // 面板没有额外的数据绑定，视图直接读服务端状态；这里只把当前状态推一次。
        const current = entryOf(keyOf(scope))
        emit({ phase: current.phase, patch: current.patch, fresh: current.fresh })
        return () => {}
      },

      actions: {
        check: async (scope, event) => {
          const en = String(event.locale).startsWith('en')
          const id = keyOf(scope)
          try {
            const installed = readInstalled()
            if (installed === undefined) throw new Error(en ? 'CodeBuddy plugin file not found.' : '找不到 CodeBuddy 插件文件。')
            const { models, via } = await fetchRoster(activeCredential())
            const diff = diffRosters(models, installed.models)
            const total = diff.added.length + diff.removed.length + diff.changed.length
            // 名册一致不代表能力一致：运行时那段解析代码是另一处。
            const patch = installed.file === undefined ? { consts: false, resolve: false, drop: false } : patchState(installed.file)
            const fresh = installed.file === undefined ? { stale: undefined } : patchFreshness(installed.file)
            const patchOk = Object.values(patch).every(Boolean)
            state.set(id, total === 0 && patchOk
              ? { phase: 'clear', count: installed.models.length, via, patch, fresh }
              : { phase: 'drift', diff, total, via, patch, fresh })
            return { refresh: true, toast: total === 0
              ? (patchOk ? (en ? 'Up to date' : '已是最新') : (en ? 'Roster matches; runtime patch missing' : '名册一致，运行时补丁缺项'))
              : (en ? `${total} differences found` : `发现 ${total} 处差异`) }
          } catch (error) {
            state.set(id, { phase: 'error', message: error instanceof Error ? error.message : String(error) })
            return { refresh: true }
          }
        },

        apply: async (scope, event) => {
          const en = String(event.locale).startsWith('en')
          const id = keyOf(scope)
          try {
            const { models } = await fetchRoster(activeCredential())
            const backup = writeInstalled(models)
            // 名册只是冷启动兜底；能力解析那段不在名册里，必须一起打，
            // 否则「对齐」只对齐了名字和参数，选型能力仍是旧行为。
            const file = pluginFile()
            const patched = file === undefined
              ? { changed: false, applied: [], backup: undefined }
              : patchFile(file)
            const patch = file === undefined ? { consts: false, resolve: false, drop: false } : patchState(file)
            const fresh = file === undefined ? { stale: undefined } : patchFreshness(file)
            const diff = { added: [], removed: [], changed: [] }
            state.set(id, {
              phase: 'applied',
              diff,
              total: 0,
              count: models.length,
              backup: patched.backup ?? backup,
              patch,
              fresh,
              patched: patched.applied
            })
            const patchedNote = patched.changed
              ? (en ? `; runtime patch applied (${patched.applied.join(', ')})` : `；运行时补丁已打（${patched.applied.join('、')}）`)
              : ''
            return { refresh: true, toast: (en ? 'Roster rewritten' : '名册已改写') + patchedNote }
          } catch (error) {
            state.set(id, { phase: 'error', message: error instanceof Error ? error.message : String(error) })
            return { refresh: true }
          }
        }
      }
    })
  })
}
