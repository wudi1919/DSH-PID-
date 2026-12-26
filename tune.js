/**
 * 迭代调参：每轮「改参数 → 采数据 → 判定」记一笔，达标就停，
 * 连续 5 轮仍不达标就停下来出报告。
 *
 * 这里只做判定与建议，不碰硬件：改参数、采集、下一条指令仍由调用方完成。
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export const MAX_ROUNDS = 5

/** 每个环的验收门限（与 content.js 的 accept 对齐） */
const LIMITS = {
  heading: {
    hold: [
      { key: 'maxAbs', label: '最大偏差', limit: 5, unit: '°' },
      { key: 'mae', label: '平均偏差', limit: 2, unit: '°' },
    ],
    track: [
      { key: 'maxAbs', label: '最大偏差', limit: 5, unit: '°' },
      { key: 'rms', label: 'RMS 偏差', limit: 2, unit: '°' },
    ],
  },
  'motor-speed': {
    step: [
      { key: 'ssErr', label: '稳态误差', limit: 2, unit: 'RPM', abs: true },
      { key: 'overshootPct', label: '超调', limit: 15, unit: '%', abs: true },
      { key: 'settleTimeS', label: '调节时间', limit: 0.5, unit: 's' },
      { key: 'ripple', label: '纹波', limit: 10, unit: 'RPM' },
    ],
    hold: [
      { key: 'mae', label: '平均误差', limit: 2, unit: 'RPM' },
      { key: 'maxAbs', label: '最大误差', limit: 10, unit: 'RPM' },
      { key: 'ripple', label: '纹波', limit: 10, unit: 'RPM' },
    ],
    track: [
      { key: 'rms', label: 'RMS 跟踪误差', limit: 15, unit: 'RPM' },
      { key: 'ripple', label: '纹波', limit: 25, unit: 'RPM' },
    ],
  },
  'motor-position': { hold: [{ key: 'maxAbs', label: '最大误差', limit: 2, unit: '°' }] },
  position: { hold: [{ key: 'maxAbs', label: '最大误差', limit: 0.01, unit: 'm' }] },
}

const DEFAULT_LIMITS = { hold: [{ key: 'mae', label: '平均误差', limit: 2, unit: '' }] }

export function limitsFor(loop, mode, overrides = null) {
  const base = LIMITS[loop]?.[mode] ?? LIMITS[loop]?.hold ?? DEFAULT_LIMITS.hold
  if (!overrides || typeof overrides !== 'object') return base
  // limits="maxAbs=5,mae=2" → 按指标 key 覆盖门限（换底盘/换量程/换编码器分辨率时用）
  return base.map((s) => {
    const v = Number(overrides[s.key])
    return overrides[s.key] != null && Number.isFinite(v) && v > 0 ? { ...s, limit: v } : s
  })
}

/** 'Kp=0.15, Ki=0.02, Kd=0' → { Kp: 0.15, Ki: 0.02, Kd: 0 } */
export function parseGains(text) {
  const out = {}
  for (const part of String(text ?? '').split(/[,;]/)) {
    const m = /([A-Za-z_]+)\s*=\s*(-?[\d.]+)/.exec(part)
    if (m) out[m[1]] = Number(m[2])
  }
  return out
}

export function formatGains(g) {
  return Object.entries(g).map(([k, v]) => `${k}=${Number(v.toFixed(3))}`).join(', ')
}

const round3 = (v) => Math.round(v * 1000) / 1000

/**
 * 判定一轮：返回逐项检查与是否通过。
 * metrics 用 analyze 或 analyzeError 的结果。
 */
export function evaluate(loop, mode, metrics, overrides = null) {
  const checks = limitsFor(loop, mode, overrides).map((spec) => {
    const raw = metrics[spec.key]
    const value = raw == null || !Number.isFinite(raw) ? null : raw
    const mag = value == null ? null : spec.abs ? Math.abs(value) : value
    return {
      ...spec,
      value,
      ok: mag != null && mag <= spec.limit,
      missing: value == null,
    }
  })
  // 缺指标的项不算失败（比如没目标就没有超调）
  const measured = checks.filter((c) => !c.missing)
  return { checks, pass: measured.length > 0 && measured.every((c) => c.ok), measured }
}

/**
 * 下一轮参数建议。
 * history 是 ledger.rounds（已记录的轮次），用于判断「调了没效果」。
 */
export function advise({ loop, mode, metrics, gains, history = [], flatness = null, overrides = null }) {
  const g = parseGains(gains)
  const has = (k) => Number.isFinite(g[k])
  // 不设硬上限：Kp 上限（航向 0.255、轮速 2.5）是默认 BB 帧单字节缩放的限制，
  // 别的协议/别的底盘不受这个数约束；原来写死会把本就大于上限的好参数「调低」。
  const bump = (k, factor, cap = Infinity) => {
    const cur = has(k) ? g[k] : 0
    const next = Math.min(cap, Math.max(0, round3(cur * factor)))
    return { key: k, from: cur, to: next }
  }

  const improved = (() => {
    if (history.length < 2) return null
    const last = history[history.length - 1]
    const prev = history[history.length - 2]
    const key = loop === 'heading' ? 'maxAbs' : mode === 'step' ? 'overshootPct' : 'rms'
    const a = prev.metrics?.[key]
    const b = last.metrics?.[key]
    if (a == null || b == null) return null
    return { key, prev: a, last: b, better: Math.abs(b) < Math.abs(a) * 0.95 }
  })()

  const noisy = flatness != null && flatness > 0.5
  const out = { next: null, reason: '', escalate: false, note: '' }

  const fail = (key) => {
    const c = evaluate(loop, mode, metrics, overrides).checks.find((x) => x.key === key)
    return c ? !c.ok && !c.missing : false
  }

  if (loop === 'heading') {
    if (noisy) {
      out.reason = '误差谱接近白噪声：瓶颈是测量分辨率/噪声，不是增益'
      out.escalate = true
      return out
    }
    if (fail('maxAbs')) {
      if (metrics.ripple != null && metrics.ripple > 1.5) {
        out.next = bump('Kp', 0.85)
        out.reason = `最大偏差 ${metrics.maxAbs.toFixed(2)}° 且纹波 ${metrics.ripple.toFixed(2)}° 偏大 → 已在振荡，先降 Kp`
      } else if (improved && !improved.better) {
        out.next = bump('Kp', 0.85)
        out.reason = '上一轮提 Kp 后最大偏差没有改善（已过拐点）→ 回退一档，别再往上加'
      } else {
        out.next = bump('Kp', 1.25)
        out.reason = `最大偏差 ${metrics.maxAbs.toFixed(2)}°，纹波正常 → 先提 Kp`
      }
      return out
    }
    if (fail('mae')) {
      out.next = { key: 'Ki', from: has('Ki') ? g.Ki : 0, to: round3((has('Ki') ? g.Ki : 0) + 0.01) }
      out.reason = '峰值已达标但平均偏差偏大 → 提 Ki 消静差'
      return out
    }
    return out
  }

  if (loop === 'motor-speed') {
    if (noisy) {
      out.reason = '误差谱接近白噪声：多半是测速量化/噪声，加增益只会放大噪声'
      out.escalate = true
      return out
    }
    if (mode === 'step') {
      if (fail('overshootPct')) {
        out.next = bump('Kp', 0.85)
        out.reason = `超调 ${metrics.overshootPct.toFixed(1)}% 超过 15% → 降 Kp`
      } else if (fail('settleTimeS')) {
        out.next = bump('Kp', 1.2)
        out.reason = `调节时间 ${metrics.settleTimeS.toFixed(2)}s 偏长 → 提 Kp`
      } else if (fail('ssErr')) {
        out.next = { key: 'Ki', from: has('Ki') ? g.Ki : 0, to: round3((has('Ki') ? g.Ki : 0) + 0.02) }
        out.reason = `稳态误差 ${metrics.ssErr.toFixed(2)} RPM → 提 Ki`
      } else if (fail('ripple')) {
        out.next = bump('Kp', 0.9)
        out.reason = `纹波 ${metrics.ripple.toFixed(1)} RPM 偏大 → 略降 Kp`
      }
      return out
    }
    out.reason = mode === 'track'
      ? '往复/多段指令下误差主要来自换向打滑与前馈不足，调 PID 增益收益有限 → 先查速度前馈'
      : '保持工况误差偏大 → 查前馈与静摩擦补偿'
    out.escalate = true
    return out
  }

  if (loop === 'motor-position') {
    out.reason = '定角度环误差偏大：先核对编码器/减速比、机械零位与位置死区（常见瓶颈），再考虑加位置 Kp；本规则不自动给角度环增益'
    out.escalate = true
    return out
  }

  if (loop === 'position') {
    out.reason = '位置误差多来自里程计标定（R、K=(L+W)/2、ODOM_SCALE）与打滑，先核对这些，再考虑加位置 Kp；本规则不自动给位置环增益'
    out.escalate = true
    return out
  }

  out.reason = '该环节暂无自动建议，按指南继续'
  return out
}

/* ------------------------------------------------------------------ 记录 */

/**
 * 调参产物统一落点：<工程根>/pid-tuning/
 *   charts/  折线图 / 频谱图（SVG、PNG）
 *   logs/    tune-log.csv、tune-loop-*.json（会话与轮次记录）
 *   data/    原始遥测数据（可按 yaw/ motion/ 等再分）
 */
export const TUNE_ROOT = 'pid-tuning'
export function tuneDirs(projectDir) {
  const root = join(projectDir, TUNE_ROOT)
  return { root, charts: join(root, 'charts'), logs: join(root, 'logs'), data: join(root, 'data') }
}

export function ledgerPath(projectDir, loop, session = 'default') {
  const safe = String(session).replace(/[^\w.-]+/g, '-').slice(0, 60) || 'default'
  return join(tuneDirs(projectDir).logs, `tune-loop-${loop}-${safe}.json`)
}

export async function loadLedger(projectDir, loop, session) {
  try {
    const t = await readFile(ledgerPath(projectDir, loop, session), 'utf8')
    const j = JSON.parse(t)
    if (!Array.isArray(j.rounds)) j.rounds = []
    return j
  } catch {
    return { loop, session, started: new Date().toISOString(), rounds: [] }
  }
}

export async function saveLedger(projectDir, ledger) {
  const p = ledgerPath(projectDir, ledger.loop, ledger.session)
  await mkdir(dirname(p), { recursive: true })
  await writeFile(p, JSON.stringify(ledger, null, 2), 'utf8')
  return p
}

export function appendRound(ledger, round) {
  ledger.rounds.push(round)
  return ledger
}

/* ------------------------------------------------------------------ 渲染 */

const fmtV = (v, d = 2) => (v == null || !Number.isFinite(v) ? '—' : (Math.abs(v) < 0.5 * 10 ** -d ? 0 : v).toFixed(d))

export function renderChecks(checks) {
  const rows = checks.map((c) => [
    c.label,
    c.missing ? '—' : `${fmtV(c.value, c.unit === 'm' ? 3 : 2)} ${c.unit}`.trim(),
    `≤ ${c.limit} ${c.unit}`.trim(),
    c.missing ? '—' : c.ok ? '✅' : '⚠️',
  ])
  return [
    '| 检查项 | 实测 | 门限 | 结果 |',
    '| --- | --- | --- | --- |',
    ...rows.map((r) => `| ${r.join(' | ')} |`),
  ].join('\n')
}

/** 5 轮汇总表 */
export function renderRounds(rounds, loop = rounds?.[0]?.loop) {
  const rows = rounds.map((r) => {
    const m = r.metrics ?? {}
    const kind = r.loop ?? loop
    const main = kind === 'heading' ? m.maxAbs : r.mode === 'step' ? m.overshootPct : m.rms
    const mainLabel = kind === 'heading' ? '最大偏差' : r.mode === 'step' ? '超调%' : 'RMS'
    return [
      String(r.n),
      r.gains || '—',
      `${fmtV(main, 2)}`,
      `${fmtV(m.ripple, 2)}`,
      r.verdict === 'pass' ? '✅ 达标' : '⚠️ 未达标',
      mainLabel,
    ]
  })
  return [
    `| 轮次 | 参数 | ${(rounds[0]?.loop ?? loop) === 'heading' ? '最大偏差' : '主指标'} | 纹波 | 判定 | 主指标口径 |`,
    '| --- | --- | --- | --- | --- | --- |',
    ...rows.map((r) => `| ${r.join(' | ')} |`),
  ].join('\n')
}

/** 5 轮未过的收尾报告（含修改建议报告骨架） */
export function renderStopReport({ loop, rounds, spectrumHint = null }) {
  const trend = rounds
    .map((r) => {
      const m = r.metrics ?? {}
      const v = loop === 'heading' ? m.maxAbs : r.mode === 'step' ? m.overshootPct : m.rms
      return `${r.gains || '默认'} → ${fmtV(v, 2)}`
    })
    .join('\n- ')

  const out = [
    `## 连续 ${rounds.length} 轮仍未达标 — 停止测试`,
    '',
    '按约定：同一环最多迭代 5 轮，到点停下并报告，不再盲目改参数。',
    '',
    renderRounds(rounds),
    '',
    '**趋势**',
    '',
    `- ${trend}`,
    '',
  ]

  if (spectrumHint) out.push(`**频谱线索**：${spectrumHint}`, '')

  out.push(
    '### 修改建议报告（候选，代码未改动）',
    '',
    '| 项 | 内容 |',
    '| --- | --- |',
    '| 1 现象与证据 | 见上表：参数在多轮里已覆盖升/降两个方向，主指标没有持续改善 |',
    '| 2 改动位置 | 待定（需先确认瓶颈：测量分辨率 / 前馈 / 机械） |',
    '| 3 改法 | 优先只增不改：提高测速分辨率（M/T 或更短窗口高频累加）、补前馈/观测器 |',
    '| 4 风险 | 改测量会改变噪声特性，需要重新标定门限；要重烧 |',
    '| 5 确认 | 等你明确同意后再动代码 |',
    '',
    '> 结论：**增益已不是瓶颈**，继续在 PID 上试只会浪费时间；先解决上面第 3 项再回来调。',
  )
  return out.join('\n')
}
