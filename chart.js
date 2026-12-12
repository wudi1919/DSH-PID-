/**
 * 遥测解析 + 折线图渲染（纯 JS、零依赖）。
 *
 * 输入（自动识别，按顺序试）：
 *   1. 固件原始遥测：`t_s,YawT,YawNow,pid_out,rate_damp,wz,T1,A1,…,T4,A4`
 *      —— 没有表头的 13 列、VOFA+ FireWater 的 `名字:数值,…` 也认
 *   2. 通用调参记录：表头含 t / target / actual（也认 指令 / 实测 / 反馈）
 *   3. JSON：`{time:[],target:[],actual:[]}` 或 `{t:[],YawT:[],YawNow:[],…}`
 *
 * 输出：多面板 SVG 折线图（航向环 / 每个轮速环各一个面板）+ 阶跃指标。
 * 本文件只解析与绘图，不读写工程源码。
 */

/* ------------------------------------------------------------------ 解析 */

const NUM_RE = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/

const numOf = (v) => {
  const s = String(v).trim()
  return NUM_RE.test(s) ? Number(s) : NaN
}

/** 固件原始遥测的默认列序（navigation 等麦轮/差速固件通用） */
export const TELEMETRY_FIELDS = [
  'YawT', 'YawNow', 'pid_out', 'rate_damp', 'wz',
  'T1', 'A1', 'T2', 'A2', 'T3', 'A3', 'T4', 'A4',
]

const TIME_RE = /^(?:t|time|t_s|ts|time_s|秒|时间|时刻)$/i
const TIME_MS_RE = /^(?:ms|t_ms|time_ms|毫秒|时间_ms)$/i

const COLUMN_ALIASES = {
  target: ['target', 'cmd', 'setpoint', 'ref', '目标', '指令', '给定'],
  actual: ['actual', 'measured', 'measure', 'feedback', 'rpm', 'speed', '实测', '实际', '反馈', '转速'],
}

/** 从表头里认时间列；顺便统一成秒 */
function timeFromHeader(header, body) {
  const idx = header.findIndex((h) => TIME_RE.test(h) || TIME_MS_RE.test(h))
  if (idx < 0) return { t: null, tIdx: -1 }
  const t = body.map((r) => r[idx])
  if (TIME_MS_RE.test(header[idx])) for (let i = 0; i < t.length; i++) t[i] /= 1000
  return { t, tIdx: idx }
}

function fromHeader(header, body) {
  const { t, tIdx } = timeFromHeader(header, body)
  const channels = new Map()
  header.forEach((h, i) => {
    if (i !== tIdx) channels.set(h, body.map((r) => r[i]))
  })
  return { t, channels }
}

function fromPositional(body, width) {
  if (width === TELEMETRY_FIELDS.length + 1) {
    // 带时间列的固件遥测：t_s + 13 个通道
    const channels = new Map()
    TELEMETRY_FIELDS.forEach((name, i) => channels.set(name, body.map((r) => r[i + 1])))
    return { t: body.map((r) => r[0]), channels }
  }
  if (width === TELEMETRY_FIELDS.length) {
    const channels = new Map()
    TELEMETRY_FIELDS.forEach((name, i) => channels.set(name, body.map((r) => r[i])))
    return { t: null, channels }
  }
  if (width === 2) {
    return { t: body.map((r) => r[0]), channels: new Map([['actual', body.map((r) => r[1])]]) }
  }
  if (width === 3) {
    return {
      t: body.map((r) => r[0]),
      channels: new Map([
        ['target', body.map((r) => r[1])],
        ['actual', body.map((r) => r[2])],
      ]),
    }
  }
  const channels = new Map()
  for (let i = 0; i < width; i++) channels.set(`col${i}`, body.map((r) => r[i]))
  return { t: null, channels }
}

/** VOFA+ FireWater：`YawT:0.0,YawNow:0.1,…` */
function parseFireWater(lines) {
  const names = []
  const records = []
  for (const line of lines) {
    const rec = new Map()
    for (const pair of line.split(/[,;]/)) {
      const m = /^([^:]+):([^,;]*)$/.exec(pair.trim())
      if (!m) continue
      const name = m[1].trim()
      if (!name) continue
      if (!names.includes(name)) names.push(name)
      if (!rec.has(name)) rec.set(name, numOf(m[2]))
    }
    if (rec.size) records.push(rec)
  }
  const channels = new Map(names.map((n) => [n, []]))
  const last = new Map()
  for (const rec of records) {
    for (const n of names) {
      let v = rec.has(n) ? rec.get(n) : (last.get(n) ?? 0)
      if (Number.isNaN(v)) v = last.get(n) ?? 0
      last.set(n, v)
      channels.get(n).push(v)
    }
  }
  return { t: null, channels }
}

function parseJson(text) {
  const j = JSON.parse(text)
  if (Array.isArray(j)) {
    const rows = j.map((r) => (Array.isArray(r) ? r.map(numOf) : [numOf(r)]))
    const width = rows.reduce((w, r) => Math.max(w, r.length), 0)
    return fromPositional(rows, width)
  }
  if (!j || typeof j !== 'object') throw new Error('JSON 需要是对象或数组')
  const tKey = ['time', 't', 't_s', 'ts'].find((k) => Array.isArray(j[k]))
  const t = tKey ? j[tKey].map(numOf) : null
  const channels = new Map()
  for (const [k, v] of Object.entries(j)) {
    if (k === tKey || !Array.isArray(v)) continue
    channels.set(k, v.map(numOf))
  }
  if (!channels.size) {
    throw new Error('JSON 里没有数组形式的通道（示例：{"time":[…],"target":[…],"actual":[…] }）')
  }
  return { t, channels }
}

/** 各通道等长、至少 4 点 */
function align(out) {
  const lens = [...out.channels.values()].map((a) => a.length)
  const n = out.t ? Math.min(out.t.length, ...lens) : Math.min(...lens)
  if (!Number.isFinite(n) || n < 4) throw new Error(`有效采样点只有 ${n || 0} 个，至少需要 4 个`)
  if (out.t && out.t.length !== n) out.t = out.t.slice(0, n)
  for (const [k, a] of out.channels) if (a.length !== n) out.channels.set(k, a.slice(0, n))
  return out
}

/**
 * 文本 → { t, channels }
 * t：时间列（秒），没有就是 null；channels：Map<列名, number[]>
 */
export function parseTelemetry(text, ext = '') {
  const raw = String(text ?? '').replace(/^\uFEFF/, '')
  const lines = raw.split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !l.startsWith('//') && !l.startsWith(';'))
  if (!lines.length) throw new Error('数据文件是空的')

  if (ext === '.json' || /^[[{]/.test(lines[0])) return align(parseJson(lines.join('\n')))
  // 串口原始日志里常混着 `POS:...`、`YAW_LOOP:1` 这类回包：只有一半以上的行是
  // `名字:数值` 时才按 FireWater 解析，否则按表格解析、把非数据行跳过。
  const fwLines = lines.filter((l) => /^[^:,;\t]+\s*:\s*[-+.\d]/.test(l))
  if (fwLines.length >= Math.max(2, lines.length * 0.5)) return align(parseFireWater(fwLines))

  return align(parseDelimited(lines))
}

/** 逗号/制表符/分号分隔的表格；列宽取众数，非数字或列数不对的行直接跳过 */
function parseDelimited(lines) {
  const delim = [',', '\t', ';'].find((d) => lines[0].includes(d)) ?? ','
  const cells = lines.map((l) => l.split(delim).map((s) => s.trim()))
  const header = cells[0].some((c) => Number.isNaN(numOf(c))) ? cells[0] : null
  const raw = header ? cells.slice(1) : cells
  if (!raw.length) throw new Error('只有表头，没有数据行')

  const counts = new Map()
  for (const r of raw) counts.set(r.length, (counts.get(r.length) ?? 0) + 1)
  const width = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0][0]

  const rows = []
  let skipped = 0
  let sample = ''
  for (const r of raw) {
    const nums = r.length === width ? r.map(numOf) : null
    if (!nums || nums.some((v) => !Number.isFinite(v))) {
      skipped++
      if (!sample) sample = r.join(delim)
      continue
    }
    rows.push(nums)
  }
  if (rows.length < 4) {
    throw new Error(
      `只认出 ${rows.length} 行数据（跳过 ${skipped} 行非数据输出${sample ? `，例如：${sample}` : ''}），至少需要 4 行`,
    )
  }

  const useHeader = header && header.length === width ? header : null
  const out = useHeader ? fromHeader(useHeader, rows) : fromPositional(rows, width)
  out.skipped = skipped
  return out
}

/* -------------------------------------------------------------- 通道分组 */

/** 表头别名 → 实际列名（大小写不敏感） */
function pickAlias(channels, names) {
  for (const want of names) {
    for (const key of channels.keys()) {
      if (key.toLowerCase() === want.toLowerCase()) return key
    }
  }
  return null
}

/**
 * 把通道拆成"要调的环"：航向环 / 每个轮速环 / 通用 target-actual。
 * wheel：'all'（默认）或 1..6，只看某个轮子。
 */
export function buildGroups(t, channels, { wheel = 'all' } = {}) {
  const get = (name) => channels.get(name)
  const groups = []

  const onlyWheel = wheel != null && wheel !== 'all'

  if (get('YawT') && get('YawNow') && !onlyWheel) {
    groups.push({ id: 'heading', title: '航向环 YawT / YawNow', unit: '°', cmd: get('YawT'), act: get('YawNow') })
  }

  const wheels = []
  for (let i = 1; i <= 6; i++) if (get(`T${i}`) && get(`A${i}`)) wheels.push(i)
  const want = wheel == null || wheel === 'all'
    ? wheels
    : wheels.filter((i) => String(i) === String(wheel))
  for (const i of want.length ? want : wheels) {
    groups.push({
      id: `wheel${i}`,
      title: `M${i} 轮速 T${i} / A${i}`,
      unit: 'RPM',
      cmd: get(`T${i}`),
      act: get(`A${i}`),
    })
  }

  if (!groups.length) {
    const target = pickAlias(channels, COLUMN_ALIASES.target)
    const actual = pickAlias(channels, COLUMN_ALIASES.actual)
    if (actual) {
      groups.push({
        id: 'main',
        title: target ? `${target} / ${actual}` : actual,
        unit: 'RPM',
        cmd: target ? channels.get(target) : null,
        act: channels.get(actual),
      })
    }
  }

  if (!groups.length) {
    const wz = get('wz')
    if (wz) groups.push({ id: 'wz', title: '角速度 wz（rad/s）', unit: 'rad/s', cmd: null, act: wz })
  }

  if (!groups.length) {
    throw new Error(
      `认不出可画的通道（现有列：${[...channels.keys()].join('、') || '无'}）。`
      + '需要 target/actual，或固件遥测的 YawT/YawNow、T1..A4',
    )
  }
  return groups
}

/* -------------------------------------------------------------- 数据体检 */

/** 通道取值的跨度；空数组返回 0 */
function extentOf(arr) {
  if (!arr || !arr.length) return { lo: 0, hi: 0, span: 0 }
  let lo = Infinity
  let hi = -Infinity
  for (const v of arr) {
    if (!Number.isFinite(v)) continue
    if (v < lo) lo = v
    if (v > hi) hi = v
  }
  if (!Number.isFinite(lo)) return { lo: 0, hi: 0, span: 0 }
  return { lo, hi, span: hi - lo }
}

const medianOfNum = (arr) => {
  if (!arr.length) return 0
  const s = [...arr].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}

/**
 * 数据体检：调参现场三类「假数据」陷阱，指标看着完美但什么都没测到。
 *
 * 1) 目标列恒等于实际列 —— 速率环模式下固件常把「目标」直接写成「实际」
 *    （`yaw_target_deg = yaw_gyro_deg`），误差恒为 0，图表会报「完美跟踪」。
 *    这类数据只能证明固件在跑，不能用来验收。
 * 2) 调试通道全程恒定 —— 同一分支里 `wz` / `pid_out` 可能根本没被赋值，
 *    打印出来是上一次的遗留值或 0；不能据此判断「控制器没输出」。
 * 3) 采样间隔与标称节拍不符 —— 阻塞式 printf 会把 30 ms 帧拉长，
 *    而环路内部若按固定 dt 积分，量出来的角速度/位移会系统性偏小。
 *
 * @returns {{issues: Array, fakePass: boolean, rateHz: number|null, nominalHz: number, dtMs: number|null}}
 */
export function inspectQuality(parsed, { nominalDt = 0.03, tolRatio = 0.08 } = {}) {
  const issues = []
  const channels = parsed?.channels
  const get = (name) => (channels instanceof Map ? channels.get(name) : channels?.[name])
  const n = parsed?.t?.length ?? 0
  const nominalHz = nominalDt > 0 ? 1 / nominalDt : null

  // ---- 1) 目标 ≡ 实际（假达标 / 目标被从动）----
  let fakePass = false
  for (const [a, b] of [['YawT', 'YawNow'], ['target', 'actual']]) {
    const va = get(a)
    const vb = get(b)
    if (!va || !vb || va.length < 20) continue
    const m = Math.min(va.length, vb.length)
    let eq = 0
    for (let i = 0; i < m; i++) if (Math.abs(va[i] - vb[i]) <= 1e-9) eq++
    const ratio = eq / m
    const { span } = extentOf(va)
    if (span <= 0.5 || ratio < 0.6) continue
    const pct = (ratio * 100).toFixed(1)
    if (ratio >= 0.98) {
      fakePass = true
      issues.push({
        level: 'error',
        code: 'fake-pass',
        text: `\`${a}\` 有 ${pct}% 的样本与 \`${b}\` **完全相等**（指令跨度 ${span.toFixed(1)}）。`
          + '这是「环路把目标写成实际值」的典型特征，误差恒为 0 —— **这份数据不能用来验收**。'
          + '航向环请改成「用手扭车头 / 平移扰动」来激发。',
      })
    } else {
      issues.push({
        level: 'warn',
        code: 'target-slaved',
        text: `\`${a}\` 有 ${pct}% 的样本与 \`${b}\` 完全相等：这是**速率环模式**的固件行为`
          + '（ω≠0 时把航向目标直接写成当前航向），所以这段时间里「航向跟踪误差」恒为 0，是假象。'
          + '轮速面板仍然有效；要验收 ω，请对 `YawNow` 求导再与指令比，或用一个外部角度基准。',
      })
    }
  }

  // ---- 2) 调试通道全程恒定 ----
  const yawSpan = extentOf(get('YawNow')).span
  if (yawSpan > 1) {
    for (const name of ['wz', 'pid_out', 'rate_damp']) {
      const arr = get(name)
      if (!arr || arr.length < 20) continue
      if (extentOf(arr).span < 1e-9) {
        issues.push({
          level: 'warn',
          code: 'stale-channel',
          text: `\`${name}\` 全程恒定（航向却动了 ${yawSpan.toFixed(1)}°）——该调试量在当前模式下没被更新，`
            + '打印出来是遗留值。**不要**据此判断控制器有没有输出。',
        })
      }
    }
  }

  // ---- 3) 采样率 vs 标称节拍 ----
  let rateHz = null
  let dtMs = null
  const t = parsed?.t
  if (t && t.length > 8) {
    const d = []
    for (let i = 1; i < t.length; i++) {
      const dt = t[i] - t[i - 1]
      if (dt > 0 && Number.isFinite(dt)) d.push(dt)
    }
    const med = medianOfNum(d)
    if (med > 0) {
      dtMs = med * 1000
      rateHz = 1 / med
      const dev = (med - nominalDt) / nominalDt
      if (Math.abs(dev) > tolRatio) {
        issues.push({
          level: 'warn',
          code: 'tick-drift',
          text: `实测帧间隔 ${dtMs.toFixed(1)} ms（${rateHz.toFixed(1)} Hz），标称 ${(nominalDt * 1000).toFixed(0)} ms（${nominalHz.toFixed(1)} Hz），`
            + `偏差 ${(dev * 100).toFixed(1)}%。若固件按固定 dt 积分，航向/角速度会按同一比例失真，`
            + '验收前先用「转一整圈回到原角度」核对航向标度。',
        })
      }
    }
  }

  if (parsed?.skipped) {
    issues.push({ level: 'info', code: 'skipped', text: `另有 ${parsed.skipped} 行非数据输出（状态回包等）被忽略。` })
  }

  return { issues, fakePass, rateHz, nominalHz, dtMs, samples: n }
}

/* ------------------------------------------------------------------ 指标 */

/** 各量纲的验收门限（与 content.js 的 accept 对齐） */
const SPEC = {
  RPM: { ssErr: 2, overshoot: 15, settle: 0.5, ripple: 10, err: 10 },
  '°': { ssErr: 2, overshoot: 15, settle: 1.5, ripple: 2, err: 5 },
  'rad/s': { ssErr: 0.05, overshoot: 15, settle: 1.5, ripple: 0.1, err: 0.1 },
}

const specFor = (unit) => SPEC[unit] ?? { ssErr: 2, overshoot: 15, settle: 1.5, ripple: 2, err: 2 }

const digitsFor = (span) => (span >= 100 ? 0 : span >= 10 ? 1 : span >= 1 ? 2 : 3)
const xDigitsFor = (span) => (span >= 20 ? 0 : span >= 5 ? 1 : span >= 1 ? 2 : 3)

/** 消掉 "-0.00" 这种负零 */
const fmtNum = (v, d) => (Math.abs(v) < 0.5 * 10 ** -d ? 0 : v).toFixed(d)

/** 从尾部取平均，算稳态值 */
function tailAvg(arr, k) {
  let s = 0
  for (let i = arr.length - k; i < arr.length; i++) s += arr[i]
  return s / k
}

function spanOf(arr) {
  let lo = Infinity
  let hi = -Infinity
  for (const v of arr) {
    if (v < lo) lo = v
    if (v > hi) hi = v
  }
  return hi - lo
}

/**
 * 指令里"真正的阶跃"个数：0 = 恒定（保持），1 = 单阶跃，≥2 = 往复/多段（跟踪）。
 * 三次往复不是阶跃，用超调/调节时间去评它只会得出无意义的数。
 */
export function countEdges(cmd) {
  if (!cmd || cmd.length < 3) return 0
  const span = spanOf(cmd)
  if (!(span > 0)) return 0
  const th = Math.max(span * 0.02, 1e-9)
  let edges = 0
  let last = cmd[0]
  let stable = 0
  for (let i = 1; i < cmd.length; i++) {
    if (Math.abs(cmd[i] - last) > th) {
      if (stable >= 2) { edges++; stable = 0 }
      last = cmd[i]
    } else stable++
  }
  return edges
}

/** 该组数据该用哪种指标：step / hold / track */
export function modeOf(cmd) {
  const e = countEdges(cmd)
  if (e >= 2) return 'track'
  return e === 1 ? 'step' : 'hold'
}

/**
 * 阶跃响应指标：超调、调节时间(±2%)、稳态误差、纹波。
 * cmd 可以为 null；指令没有真正跳变时超调/调节时间返回 null。
 */
export function analyze(t, cmd, act) {
  const n = act?.length ?? 0
  if (n < 4) throw new Error('数据太少，至少需要 4 个采样点')

  const tail = Math.min(n, Math.max(3, Math.round(n * 0.15)))
  const finalAct = tailAvg(act, tail)
  const finalCmd = cmd && cmd.length === n ? tailAvg(cmd, tail) : null

  const cmdSpan = cmd && cmd.length === n ? spanOf(cmd) : 0
  const hasStep = finalCmd != null && cmdSpan > Math.max(1e-9, Math.abs(finalCmd) * 0.001)
  const step = hasStep ? finalCmd - cmd[0] : 0
  const absStep = Math.abs(step)
  const tol = Math.max(absStep * 0.02, 1e-9)

  let overshootPct = null
  if (hasStep) {
    let peak = act[0]
    for (const v of act) {
      if (step >= 0 ? v > peak : v < peak) peak = v
    }
    overshootPct = ((peak - finalCmd) / step) * 100
  }

  let settleTimeS = null
  if (hasStep) {
    let last = -1
    for (let i = n - 1; i >= 0; i--) {
      if (Math.abs(act[i] - finalCmd) > tol) { last = i; break }
    }
    // 调节时间从「指令开始动」那一刻算，不含阶跃前的等待段
    let first = 0
    for (let i = 0; i < n; i++) {
      if (Math.abs(cmd[i] - cmd[0]) > tol) { first = i; break }
    }
    settleTimeS = t && t.length === n ? t[Math.min(last + 1, n - 1)] - t[first] : last + 1 - first
  }

  let mn = Infinity
  let mx = -Infinity
  for (let i = n - tail; i < n; i++) {
    if (act[i] < mn) mn = act[i]
    if (act[i] > mx) mx = act[i]
  }

  return {
    hasStep,
    finalCmd,
    finalAct,
    ssErr: finalCmd == null ? null : finalAct - finalCmd,
    overshootPct,
    settleTimeS,
    ripple: mx - mn,
    samples: n,
  }
}

/**
 * 保持 / 跟踪指标：误差统计量。
 * 保持（指令恒定）= 抗扰动的偏差；跟踪（往复/多段）= 跟随误差。
 */
export function analyzeError(cmd, act) {
  const n = act?.length ?? 0
  if (n < 4) throw new Error('数据太少，至少需要 4 个采样点')
  const tail = Math.min(n, Math.max(3, Math.round(n * 0.15)))

  let sum = 0
  let absSum = 0
  let sq = 0
  let mx = 0
  for (let i = 0; i < n; i++) {
    const e = cmd && cmd.length === n ? act[i] - cmd[i] : act[i]
    sum += e
    absSum += Math.abs(e)
    sq += e * e
    if (Math.abs(e) > mx) mx = Math.abs(e)
  }

  let mn = Infinity
  let hx = -Infinity
  for (let i = n - tail; i < n; i++) {
    if (act[i] < mn) mn = act[i]
    if (act[i] > hx) hx = act[i]
  }

  return {
    meanErr: sum / n,
    mae: absSum / n,
    maxAbs: mx,
    rms: Math.sqrt(sq / n),
    ripple: hx - mn,
    samples: n,
  }
}

/* ------------------------------------------------------------------ 指标表 */

function metricCell(v, unit, limit, d) {
  if (v == null || !Number.isFinite(v)) return '—'
  const ok = Math.abs(v) <= limit
  return `${ok ? '✅' : '⚠️'} ${fmtNum(v, d)} ${unit}`
}

/**
 * 阶跃指标表。
 * rows: [{ label, unit, metrics }]，label 是环节名（单轮时）或数据名（多轮对比时）。
 */
export function renderMetricsTable(rows) {
  const head = ['环节 / 数据', '稳态误差', '超调', '调节时间 (±2%)', '纹波（峰峰）', '采样点']
  const body = rows.map(({ label, unit, metrics: m }) => {
    const s = specFor(unit)
    return [
      label,
      metricCell(m.ssErr, unit, s.ssErr, 2),
      metricCell(m.overshootPct, '%', s.overshoot, 1),
      metricCell(m.settleTimeS, 's', s.settle, 2),
      metricCell(m.ripple, unit, s.ripple, 1),
      String(m.samples),
    ]
  })
  return [
    `| ${head.join(' | ')} |`,
    `| ${head.map(() => '---').join(' | ')} |`,
    ...body.map((r) => `| ${r.join(' | ')} |`),
  ].join('\n')
}

/**
 * 保持 / 跟踪指标表。
 * rows: [{ label, unit, error }]
 */
export function renderErrorTable(rows, { rms = false } = {}) {
  const head = ['环节 / 数据', '平均|误差|', ...(rms ? ['RMS'] : []), '最大|误差|', '纹波（峰峰）', '采样点']
  const body = rows.map(({ label, unit, error: m }) => {
    const s = specFor(unit)
    return [
      label,
      metricCell(m.mae, unit, s.err, 2),
      ...(rms ? [metricCell(m.rms, unit, s.err, 2)] : []),
      metricCell(m.maxAbs, unit, s.err, 1),
      metricCell(m.ripple, unit, s.ripple, 1),
      String(m.samples),
    ]
  })
  return [
    `| ${head.join(' | ')} |`,
    `| ${head.map(() => '---').join(' | ')} |`,
    ...body.map((r) => `| ${r.join(' | ')} |`),
  ].join('\n')
}

/** 面板右上角的一句话摘要（阶跃） */
export function summaryNote(m, unit) {
  const parts = []
  if (m.overshootPct != null) parts.push(`超调 ${fmtNum(m.overshootPct, 1)}%`)
  if (m.settleTimeS != null) parts.push(`调节 ${fmtNum(m.settleTimeS, 2)}s`)
  if (m.ssErr != null) parts.push(`稳态误差 ${fmtNum(m.ssErr, 2)} ${unit}`)
  parts.push(`纹波 ${fmtNum(m.ripple, 1)} ${unit}`)
  return parts.join(' · ')
}

/** 面板右上角的一句话摘要（保持 / 跟踪） */
export function errorNote(m, unit) {
  return `平均误差 ${fmtNum(m.mae, 2)} ${unit} · 最大误差 ${fmtNum(m.maxAbs, 2)} ${unit} · 纹波 ${fmtNum(m.ripple, 1)} ${unit}`
}

/* ------------------------------------------------------------------ 绘图 */

export const PALETTE = ['#2563eb', '#dc2626', '#16a34a', '#f59e0b', '#7c3aed', '#0891b2']

const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))

const textWidth = (s) => [...String(s)].reduce((w, c) => w + (c.charCodeAt(0) > 255 ? 12 : 7), 0)

function extent(arr) {
  let mn = Infinity
  let mx = -Infinity
  for (const v of arr) {
    if (v < mn) mn = v
    if (v > mx) mx = v
  }
  return [mn, mx]
}

/**
 * 多面板折线图。
 * panels: [{ title, unit, notes, series: [{ name, color, dash, width, xs, values }] }]
 */
export function renderChart({ panels, title = 'PID 调参结果', subtitle = '', xLabel = 't (s)' }) {
  const clean = (panels ?? []).map((p) => ({
    ...p,
    series: (p.series ?? [])
      .filter((s) => s && Array.isArray(s.values) && s.values.length)
      .map((s) => ({
        ...s,
        xs: Array.isArray(s.xs) && s.xs.length === s.values.length
          ? s.xs
          : s.values.map((_, i) => i),
      })),
  })).filter((p) => p.series.length)
  if (!clean.length) throw new Error('没有可画的数据')

  const W = 1000
  const L = 84
  const R = 190
  const PW = W - L - R
  const narrow = clean.length > 3
  const PH = narrow ? 236 : 300
  const GAP = narrow ? 44 : 56
  const HEAD = subtitle ? 116 : 92
  const H = HEAD + clean.length * PH + (clean.length - 1) * GAP + 56

  const out = [`<rect width="${W}" height="${H}" fill="#ffffff"/>`]
  out.push(`<text x="${L}" y="40" font-size="20" font-weight="600" fill="#0f172a">${esc(title)}</text>`)
  if (subtitle) out.push(`<text x="${L}" y="66" font-size="13" fill="#475569">${esc(subtitle)}</text>`)

  clean.forEach((p, pi) => {
    const top = HEAD + pi * (PH + GAP)
    const plotTop = top + 56
    const plotH = PH - 60
    const plotBottom = plotTop + plotH
    const unit = p.unit ?? ''

    const xsAll = []
    const vsAll = []
    for (const s of p.series) {
      for (const v of s.xs) xsAll.push(v)
      for (const v of s.values) vsAll.push(v)
    }
    const [xMin, xMax] = extent(xsAll)
    let [yMin, yMax] = extent(vsAll)
    const yPad = (yMax - yMin) * 0.14 || Math.max(Math.abs(yMax), 1) * 0.15
    yMin -= yPad
    yMax += yPad
    const xSpan = xMax - xMin || 1
    const ySpan = yMax - yMin || 1
    const xd = xDigitsFor(xSpan)
    const yd = digitsFor(ySpan)

    const X = (v) => L + ((v - xMin) / xSpan) * PW
    const Y = (v) => plotTop + plotH - ((v - yMin) / ySpan) * plotH

    const g = []
    g.push(`<text x="${L}" y="${top + 24}" font-size="15" font-weight="600" fill="#0f172a">${esc(p.title ?? '')}</text>`)
    if (p.notes) {
      g.push(`<text x="${L + PW}" y="${top + 24}" text-anchor="end" font-size="12" fill="#64748b">${esc(p.notes)}</text>`)
    }

    // 图例
    let lx = L
    p.series.forEach((s, si) => {
      const color = s.color ?? PALETTE[si % PALETTE.length]
      const dash = s.dash ? ` stroke-dasharray="${s.dash}"` : ''
      g.push(`<line x1="${lx.toFixed(1)}" y1="${top + 45}" x2="${(lx + 22).toFixed(1)}" y2="${top + 45}" stroke="${color}" stroke-width="3"${dash}/>`)
      g.push(`<text x="${(lx + 28).toFixed(1)}" y="${top + 49}" font-size="12" fill="#334155">${esc(s.name ?? '')}</text>`)
      lx += 40 + textWidth(s.name ?? '')
    })

    // 横向网格 + y 刻度
    for (let i = 0; i <= 4; i++) {
      const v = yMin + (ySpan * i) / 4
      const y = Y(v)
      g.push(`<line x1="${L}" y1="${y.toFixed(1)}" x2="${L + PW}" y2="${y.toFixed(1)}" stroke="${i === 0 ? '#94a3b8' : '#e2e8f0'}" stroke-width="1"/>`)
      g.push(`<text x="${L - 12}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="12" fill="#64748b">${fmtNum(v, yd)}</text>`)
    }
    // 纵向网格 + x 刻度
    for (let i = 0; i <= 6; i++) {
      const v = xMin + (xSpan * i) / 6
      const x = X(v)
      g.push(`<line x1="${x.toFixed(1)}" y1="${plotTop}" x2="${x.toFixed(1)}" y2="${plotBottom}" stroke="${i === 0 ? '#94a3b8' : '#f1f5f9'}" stroke-width="1"/>`)
      g.push(`<text x="${x.toFixed(1)}" y="${plotBottom + 20}" text-anchor="middle" font-size="12" fill="#64748b">${fmtNum(v, xd)}</text>`)
    }
    g.push(`<line x1="${L}" y1="${plotBottom}" x2="${L + PW}" y2="${plotBottom}" stroke="#94a3b8" stroke-width="1.2"/>`)
    g.push(`<line x1="${L}" y1="${plotTop}" x2="${L}" y2="${plotBottom}" stroke="#94a3b8" stroke-width="1.2"/>`)

    // 曲线
    for (const [si, s] of p.series.entries()) {
      const color = s.color ?? PALETTE[si % PALETTE.length]
      const dash = s.dash ? ` stroke-dasharray="${s.dash}"` : ''
      const d = s.values
        .map((v, i) => `${i ? 'L' : 'M'}${X(s.xs[i]).toFixed(1)},${Y(v).toFixed(1)}`)
        .join(' ')
      g.push(`<path d="${d}" fill="none" stroke="${color}" stroke-width="${s.width ?? 2.2}"${dash}`
        + ' stroke-linejoin="round" stroke-linecap="round"/>')
    }

    if (unit) {
      g.push(`<text x="24" y="${(plotTop + plotH / 2).toFixed(1)}" text-anchor="middle" font-size="12" fill="#64748b"`
        + ` transform="rotate(-90 24 ${(plotTop + plotH / 2).toFixed(1)})">${esc(unit)}</text>`)
    }
    out.push(g.join('\n  '))
  })

  out.push(`<text x="${L + PW / 2}" y="${H - 14}" text-anchor="middle" font-size="13" fill="#64748b">${esc(xLabel)}</text>`)
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="Segoe UI, Microsoft YaHei, Helvetica, Arial, sans-serif">
  ${out.join('\n  ')}
</svg>`
}

/** 兼容旧调用：单面板 renderSvg({t, series, title, xLabel, yLabel}) */
export function renderSvg({ t, series, title = 'PID 调参结果', xLabel = 't (s)', yLabel = 'RPM' }) {
  const list = (series ?? []).filter((s) => s && Array.isArray(s.values) && s.values.length)
  const xs = Array.isArray(t) && t.length ? t : list[0]?.values.map((_, i) => i) ?? []
  return renderChart({
    title,
    xLabel,
    panels: [{ title: yLabel, unit: yLabel, series: list.map((s) => ({ ...s, xs })) }],
  })
}

/* ------------------------------------------------------------------ 分段 */

/**
 * 按指令方向把往复数据切成「腿」。
 *
 * 用**指令符号**切段（软启动/斜坡归到它要去的那个方向），比按平台切稳：
 * 每个正向段是一条前向腿，反向段是一条后退腿。用于正 / 反向对比——
 * 摩擦、前馈方向性都会让两个方向不对称。
 */
export function splitLegs(t, cmd, act, { minRatio = 0.2, minSamples = 6 } = {}) {
  if (!cmd || !act || cmd.length !== act.length) return []
  let peak = 0
  for (const v of cmd) peak = Math.max(peak, Math.abs(v))
  if (!(peak > 0)) return []
  const th = peak * minRatio

  const dir = cmd.map((v) => (Math.abs(v) < th ? 0 : Math.sign(v)))
  const runs = []
  let i = 0
  while (i < dir.length) {
    if (dir[i] === 0) { i++; continue }
    const s = i
    const d = dir[i]
    while (i < dir.length && (dir[i] === d || dir[i] === 0)) i++
    if (i - s >= minSamples) {
      const level = d * medianOf(cmd.slice(s, i).map(Math.abs))
      // 太低的段（停车/减速尾巴）不算腿
      if (Math.abs(level) >= peak * 0.5) runs.push({ a: s, b: i, level })
    }
  }

  return runs.map((r) => legMetrics(t, cmd, act, r.a, r.b, r.level)).filter(Boolean)
}

function medianOf(arr) {
  const s = [...arr].sort((x, y) => x - y)
  return s[Math.floor(s.length / 2)]
}

function legMetrics(t, cmd, act, a, b, target) {
  // 平台段：指令达到目标幅值 90% 以上的部分；斜坡与减速段不算稳态
  const plateauTh = Math.abs(target) * 0.9
  let pStart = -1
  let pEnd = -1
  for (let i = a; i < b; i++) {
    if (Math.abs(cmd[i]) >= plateauTh) {
      if (pStart < 0) pStart = i
      pEnd = i
    }
  }
  if (pStart < 0 || pEnd - pStart < 3) return null

  const dir = Math.sign(target)
  const ssFrom = pStart + Math.round((pEnd - pStart) * 0.5)
  const ss = act.slice(ssFrom, pEnd + 1).reduce((s, v) => s + v, 0) / Math.max(1, pEnd + 1 - ssFrom)
  const ssErr = ss - target

  const seg = act.slice(a, pEnd + 1)
  const peak = dir > 0 ? Math.max(...seg) : Math.min(...seg)
  // 正向腿：超过目标为正；反向腿也统一成「超出量」，负数表示没到目标
  const peakPct = ((peak - target) * dir) / Math.abs(target) * 100

  // 到 ±5% 的时间：从段起点算到平台内最后一次离开容差带
  const tol = Math.abs(target) * 0.05
  let lastOut = -1
  for (let i = pEnd; i >= a; i--) {
    if (Math.abs(act[i] - target) > tol) { lastOut = i; break }
  }
  const settle = t && t.length === act.length
    ? t[Math.min(lastOut + 1, pEnd)] - t[a]
    : lastOut + 1

  // 只有从静止起步时，10–90% 上升时间才有意义
  let rise = null
  if (Math.abs(act[a]) < Math.abs(target) * 0.2) {
    let lo = -1
    let hi = -1
    for (let i = a; i <= pEnd; i++) {
      if (lo < 0 && Math.abs(act[i]) >= 0.1 * Math.abs(target)) lo = i
      if (hi < 0 && Math.abs(act[i]) >= 0.9 * Math.abs(target)) hi = i
    }
    if (lo >= 0 && hi >= 0) rise = t ? t[hi] - t[lo] : hi - lo
  }

  return {
    dir,
    target,
    ss,
    ssErr,
    peakPct,
    settle,
    rise,
    fromRest: Math.abs(act[a]) < Math.abs(target) * 0.2,
    samples: b - a,
  }
}

/** 正 / 反向汇总与不对称度 */
export function summarizeLegs(legs) {
  const avg = (arr) => (arr.length ? arr.reduce((s, v) => s + v, 0) / arr.length : null)
  const pack = (arr) => ({
    count: arr.length,
    ss: avg(arr.map((l) => Math.abs(l.ss))),
    err: avg(arr.map((l) => l.ssErr)),
    peak: avg(arr.map((l) => l.peakPct)),
    settle: avg(arr.map((l) => l.settle)),
    rise: avg(arr.filter((l) => l.rise != null).map((l) => l.rise)),
  })
  const plus = pack(legs.filter((l) => l.dir > 0))
  const minus = pack(legs.filter((l) => l.dir < 0))
  const asym = plus.count && minus.count
    ? { ss: plus.ss - minus.ss, peak: plus.peak - minus.peak, settle: plus.settle - minus.settle }
    : null
  return { plus, minus, asym }
}

/** 逐腿表格 */
export function renderLegTable(legs, unit = '') {
  const f = (v, d = 2) => (v == null || !Number.isFinite(v) ? '—' : fmtNum(v, d))
  const rows = legs.map((l, i) => [
    `L${i + 1}`,
    l.dir > 0 ? '正向' : '反向',
    `${f(l.target, 1)} ${unit}`.trim(),
    `${f(l.ss, 1)} ${unit}`.trim(),
    `${f(l.ssErr, 2)} ${unit}`.trim(),
    l.rise == null ? '—' : `${f(l.rise, 2)} s`,
    `${f(l.settle, 2)} s`,
    `${f(l.peakPct, 1)} %`,
  ])
  return [
    '| 段 | 方向 | 目标 | 稳态 | 稳态误差 | 上升 (10–90%) | 到 ±5% | 过冲 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map((r) => `| ${r.join(' | ')} |`),
  ].join('\n')
}

/** 正 / 反向一句话汇总 */
export function legSummaryLines(s) {
  const f = (v, d = 1) => (v == null ? '—' : fmtNum(v, d))
  const out = [
    `- 正向 ${s.plus.count} 段：|稳态| ${f(s.plus.ss)}，到 ±5% ${f(s.plus.settle, 2)} s，过冲 ${f(s.plus.peak)}%`,
    `- 反向 ${s.minus.count} 段：|稳态| ${f(s.minus.ss)}，到 ±5% ${f(s.minus.settle, 2)} s，过冲 ${f(s.minus.peak)}%`,
  ]
  if (s.asym) {
    out.push(`- 不对称：|稳态| ${f(s.asym.ss)}，到 ±5% ${f(s.asym.settle, 2)} s，过冲 ${f(s.asym.peak)}%`)
  }
  return out
}

/** 不对称判定：返回提示数组，空表示正常 */
export function legVerdict(s) {
  if (!s.asym) return []
  const bad = []
  if (Math.abs(s.asym.ss) > 5) bad.push(`稳态幅值差 ${fmtNum(Math.abs(s.asym.ss), 1)}`)
  if (Math.abs(s.asym.settle) > 0.05) bad.push(`稳定时间差 ${fmtNum(Math.abs(s.asym.settle), 2)} s`)
  if (Math.abs(s.asym.peak) > 10) bad.push(`过冲差 ${fmtNum(Math.abs(s.asym.peak), 1)}%`)
  return bad
}

/* ------------------------------------------------------------------ 频谱 */

/** 基 2 迭代 FFT（原地） */
function fft(re, im) {
  const n = re.length
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr
      const ti = im[i]; im[i] = im[j]; im[j] = ti
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < len / 2; k++) {
        const a = ang * k
        const wr = Math.cos(a)
        const wi = Math.sin(a)
        const ur = re[i + k]
        const ui = im[i + k]
        const vr = re[i + k + len / 2] * wr - im[i + k + len / 2] * wi
        const vi = re[i + k + len / 2] * wi + im[i + k + len / 2] * wr
        re[i + k] = ur + vr
        im[i + k] = ui + vi
        re[i + k + len / 2] = ur - vr
        im[i + k + len / 2] = ui - vi
      }
    }
  }
}

/**
 * Welch 功率谱：分段（Hann 窗、50% 重叠）+ 平均周期图。
 * 比直接 FFT 稳，适合看噪声与共振。
 * @param {number[]} x 采样序列
 * @param {number} fs 采样率 Hz
 * @param {{nperseg?: number}} options nperseg 取 2 的幂（64 / 128）
 */
export function welch(x, fs, { nperseg = 64 } = {}) {
  const n = x.length
  if (n < 16) throw new Error('数据太短：至少 16 点才能做频谱')
  let seg = 1
  while (seg * 2 <= nperseg) seg *= 2
  seg = Math.min(seg, 1 << Math.floor(Math.log2(n)))
  if (seg < 8) throw new Error('数据太短：分段至少 8 点')
  const step = Math.max(1, Math.floor(seg / 2))
  const win = new Array(seg).fill(0).map((_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (seg - 1)))
  const winPower = win.reduce((s, w) => s + w * w, 0)
  const bins = Math.floor(seg / 2) + 1
  const acc = new Array(bins).fill(0)
  let count = 0

  for (let start = 0; start + seg <= n; start += step) {
    let mean = 0
    for (let i = 0; i < seg; i++) mean += x[start + i]
    mean /= seg
    const re = new Array(seg).fill(0)
    const im = new Array(seg).fill(0)
    for (let i = 0; i < seg; i++) re[i] = (x[start + i] - mean) * win[i]
    fft(re, im)
    for (let k = 0; k < bins; k++) {
      let p = (re[k] * re[k] + im[k] * im[k]) / (fs * winPower)
      if (k !== 0 && k !== seg / 2) p *= 2
      acc[k] += p
    }
    count++
  }

  const freq = new Array(bins).fill(0).map((_, k) => (k * fs) / seg)
  return { freq, psd: acc.map((p) => p / count), resolution: fs / seg, segments: count, nperseg: seg }
}

/** 谱峰：按幅值取前 top 个（局部极大） */
export function spectrumPeaks(freq, psd, { top = 3 } = {}) {
  const peaks = []
  for (let k = 1; k < psd.length - 1; k++) {
    if (psd[k] > psd[k - 1] && psd[k] >= psd[k + 1] && freq[k] > 0) {
      peaks.push({ freq: freq[k], psd: psd[k] })
    }
  }
  peaks.sort((a, b) => b.psd - a.psd)
  return peaks.slice(0, top)
}

/** 谱平坦度：几何均值 / 算术均值，接近 1 = 白噪声（量化/随机），接近 0 = 有窄带峰 */
export function spectralFlatness(psd) {
  const v = psd.filter((p) => p > 0)
  if (v.length < 4) return 1
  const arith = v.reduce((s, p) => s + p, 0) / v.length
  const geo = Math.exp(v.reduce((s, p) => s + Math.log(p), 0) / v.length)
  return arith > 0 ? Math.min(1, geo / arith) : 1
}

/** 频谱图：x = 频率(Hz)，y = 功率谱密度(dB) */
export function renderSpectrumSvg({ freq, psd, peaks = [], marks = [], title = '误差频谱', subtitle = '', unit = '' }) {
  const W = 1000
  const H = 520
  const L = 88
  const R = 210
  const T = subtitle ? 110 : 88
  const B = 66
  const PW = W - L - R
  const PH = H - T - B

  const fMax = freq[freq.length - 1]
  const db = psd.map((p) => (p > 0 ? 10 * Math.log10(p) : -120))
  const lo = Math.min(...db) - 3
  const hi = Math.max(...db) + 3
  const X = (f) => L + (f / fMax) * PW
  const Y = (v) => T + PH - ((v - lo) / (hi - lo || 1)) * PH

  const out = [
    `<rect width="${W}" height="${H}" fill="#ffffff"/>`,
    `<text x="${L}" y="40" font-size="20" font-weight="600" fill="#0f172a">${esc(title)}</text>`,
  ]
  if (subtitle) out.push(`<text x="${L}" y="66" font-size="13" fill="#475569">${esc(subtitle)}</text>`)

  for (let i = 0; i <= 4; i++) {
    const v = lo + ((hi - lo) * i) / 4
    const y = Y(v)
    out.push(`<line x1="${L}" y1="${y.toFixed(1)}" x2="${L + PW}" y2="${y.toFixed(1)}" stroke="#e2e8f0" stroke-width="1"/>`)
    out.push(`<text x="${L - 12}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="12" fill="#64748b">${v.toFixed(0)}</text>`)
  }
  for (let i = 0; i <= 6; i++) {
    const f = (fMax * i) / 6
    const x = X(f)
    out.push(`<line x1="${x.toFixed(1)}" y1="${T}" x2="${x.toFixed(1)}" y2="${T + PH}" stroke="#f1f5f9" stroke-width="1"/>`)
    out.push(`<text x="${x.toFixed(1)}" y="${T + PH + 22}" text-anchor="middle" font-size="12" fill="#64748b">${f.toFixed(fMax >= 20 ? 0 : 1)}</text>`)
  }

  for (const m of marks) {
    if (m.freq > fMax) continue
    const x = X(m.freq)
    out.push(`<line x1="${x.toFixed(1)}" y1="${T}" x2="${x.toFixed(1)}" y2="${T + PH}" stroke="#f59e0b" stroke-width="1.2" stroke-dasharray="5 4"/>`)
    out.push(`<text x="${(x + 6).toFixed(1)}" y="${T + 16}" font-size="11" fill="#b45309">${esc(m.label)}</text>`)
  }

  const path = db.map((v, i) => `${i ? 'L' : 'M'}${X(freq[i]).toFixed(1)},${Y(v).toFixed(1)}`).join(' ')
  out.push(`<path d="${path}" fill="none" stroke="#2563eb" stroke-width="2" stroke-linejoin="round"/>`)

  for (const p of peaks) {
    const x = X(p.freq)
    const y = Y(10 * Math.log10(p.psd))
    out.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.5" fill="#dc2626"/>`)
    out.push(`<text x="${(x + 7).toFixed(1)}" y="${(y - 7).toFixed(1)}" font-size="11" fill="#b91c1c">${p.freq.toFixed(2)} Hz</text>`)
  }

  out.push(`<line x1="${L}" y1="${T + PH}" x2="${L + PW}" y2="${T + PH}" stroke="#94a3b8" stroke-width="1.2"/>`)
  out.push(`<line x1="${L}" y1="${T}" x2="${L}" y2="${T + PH}" stroke="#94a3b8" stroke-width="1.2"/>`)
  out.push(`<text x="24" y="${(T + PH / 2).toFixed(1)}" text-anchor="middle" font-size="12" fill="#64748b"`
    + ` transform="rotate(-90 24 ${(T + PH / 2).toFixed(1)})">PSD (dB${unit ? `, ${unit}` : ''})</text>`)
  out.push(`<text x="${L + PW / 2}" y="${H - 16}" text-anchor="middle" font-size="13" fill="#64748b">f (Hz)</text>`)

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="Segoe UI, Microsoft YaHei, Helvetica, Arial, sans-serif">
  ${out.join('\n  ')}
</svg>`
}
