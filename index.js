/**
 * dsh-plugin-chassis-tune
 *
 * 一个「闭环自动调试」入口 + 一套底盘 PID 调参知识库。
 *
 * 用户说「启动闭环自动调试」时，用 stage=auto 探测工程：
 * 认出每个电机的功能、检查自动调参需要的接口是否齐备、给出从哪一步开始的选择菜单。
 *
 * 两条硬约束（写进工具描述与每份输出）：
 *   1. 只改参数、不改程序；确需改程序先出「修改建议报告」，等用户同意。
 *   2. 每轮调完 PID 必须用 stage=chart 出折线图，作为这一轮的验收证据。
 */

import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join, basename, extname } from 'node:path'
import {
  CHASSIS,
  STAGES,
  guide,
  motionPlan,
  motionSummary,
  renderPrinciples,
  renderTelemetryTraps,
  roadmap,
} from './content.js'
import { probeProject, renderChannels, renderProbe, renderParams, clearProbeCache } from './detect.js'
import { renderProtocol } from './protocol.js'
import {
  PALETTE,
  analyze,
  analyzeError,
  buildGroups,
  errorNote,
  inspectQuality,
  legSummaryLines,
  legVerdict,
  modeOf,
  parseTelemetry,
  renderChart,
  renderErrorTable,
  renderLegTable,
  renderMetricsTable,
  renderSpectrumSvg,
  spectralFlatness,
  spectrumPeaks,
  splitLegs,
  summarizeLegs,
  summaryNote,
  welch,
} from './chart.js'
import {
  MAX_ROUNDS,
  advise,
  appendRound,
  evaluate,
  formatGains,
  ledgerPath,
  limitsFor,
  loadLedger,
  parseGains,
  renderChecks,
  renderRounds,
  renderStopReport,
  saveLedger,
  tuneDirs,
  TUNE_ROOT,
} from './tune.js'

export const inject = ['tools']

const CHASSIS_IDS = CHASSIS.map((c) => c.id)
const STAGE_IDS = [
  ...STAGES.map((s) => s.id),
  'roadmap', 'auto', 'protocol', 'chart', 'motion', 'spectrum', 'trial', 'channel', 'facts', 'session',
]

const LOG_HEADER = '时间,数据文件,环节,参数,稳态误差/平均误差,超调,调节时间,纹波,折线图,模式'

/** 本轮只改参数的提醒，贴在所有 stage=chart 输出的末尾 */
const CONSTRAINT = '> 约束：本轮只改参数、不改程序。确实要改程序（缺接口/量纲错/逻辑缺陷）时，先给用户「修改建议报告」——现象证据、文件:函数、改法、风险——等确认后再动手。'

const pad2 = (n) => String(n).padStart(2, '0')

function nowStamp() {
  const d = new Date()
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} `
    + `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

const csvCell = (v) => String(v ?? '').replace(/[\r\n]+/g, ' ').replace(/,/g, ' ')
const numCell = (v, d) => (v == null || !Number.isFinite(v) ? '' : v.toFixed(d))

/** 工程根标记：从数据文件往上找最近的工程文件夹 */
const PROJECT_MARKERS = ['CMakeLists.txt', 'Makefile', 'package.json', 'platformio.ini', '.git']

async function findProjectRoot(startDir) {
  let dir = startDir
  for (let i = 0; i < 6; i++) {
    const entries = await readdir(dir).catch(() => [])
    if (entries.some((e) => PROJECT_MARKERS.includes(e) || e.toLowerCase().endsWith('.ioc'))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return startDir
}

/** 读一份遥测 → { t, groups }（频谱与 trial 复用） */
async function readSeries(file, wheel) {
  const text = await readFile(file, 'utf8')
  const parsed = parseTelemetry(text, extname(file).toLowerCase())
  const groups = buildGroups(parsed.t, parsed.channels, { wheel })
  const xsOf = (vals) => (parsed.t && parsed.t.length === vals.length ? parsed.t : vals.map((_, i) => i))
  return {
    file,
    t: parsed.t,
    skipped: parsed.skipped ?? 0,
    groups: groups.map((g) => ({ ...g, xs: xsOf(g.act) })),
  }
}

/** 采样间隔中位数；没有时间列返回 null */
function medianDt(t) {
  if (!t || t.length < 3) return null
  const d = []
  for (let i = 1; i < t.length; i++) d.push(t[i] - t[i - 1])
  d.sort((a, b) => a - b)
  return d[Math.floor(d.length / 2)]
}

/**
 * 选一个通道来做分析：优先「真的被驱动」的那条（指令幅值大），再看换向次数。
 * 斜走/组合工况里会有目标≈0 的轮子（两轴相消），不能因为它的噪声换向最多就选它。
 */
function pickGroup(groups) {
  const scored = groups.map((x) => {
    let span = 0
    if (x.cmd) for (const v of x.cmd) span = Math.max(span, Math.abs(v))
    return { x, legs: splitLegs(x.xs, x.cmd, x.act).length, span }
  })
  const active = scored.filter((s) => s.span > 0)
  active.sort((a, b) => (b.span - a.span) || (b.legs - a.legs))
  return (active.find((s) => s.legs >= 2) ?? active[0])?.x
    ?? groups.find((x) => x.id === 'heading')
    ?? groups[0]
}

const LOOP_NAMES = {
  heading: '底盘航向环',
  'motor-speed': '电机定速',
  'motor-position': '电机定角度',
  position: '位置闭环',
  odometry: '里程计',
  ins: '惯性制导',
}
const loopName = (loop) => LOOP_NAMES[loop] ?? loop

function mdTable(headers, rows) {
  return [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((r) => `| ${r.join(' | ')} |`),
  ].join('\n')
}

const hex2 = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).toUpperCase().padStart(2, '0')

/** 默认协议下的增益帧：航向环 ×1000，轮速环 ×100 */
function gainFrame(loop, gains) {
  const kp = Number(gains.Kp)
  const ki = Number(gains.Ki)
  const kd = Number(gains.Kd)
  if (![kp, ki, kd].every(Number.isFinite)) return null
  if (loop === 'heading') {
    return `BB 66 00 ${hex2(kp * 1000)} ${hex2(ki * 1000)} ${hex2(kd * 1000)}`
  }
  if (loop === 'motor-speed') {
    return `BB 66 05 ${hex2(kp * 100)} ${hex2(ki * 100)} ${hex2(kd * 100)}`
  }
  return null
}

/**
 * 追加一轮调参记录，返回最近 8 条（含表头的第 0 行不返回）。
 */
async function appendTuneLog(logFile, rows) {
  let lines = []
  try {
    lines = (await readFile(logFile, 'utf8')).split(/\r?\n/).filter(Boolean)
  } catch {
    lines = []
  }
  if (!lines.length || !lines[0].startsWith('时间')) lines.unshift(LOG_HEADER)
  lines.push(...rows)
  const kept = lines.slice(0, 1).concat(lines.slice(1).slice(-200))
  await writeFile(logFile, kept.join('\n') + '\n', 'utf8')
  return kept.slice(1).slice(-8)
}

/**
 * 工具定义直接写成普通对象：第三方 bundle 无法从 dsh 安装目录解析
 * `@deepseek-ai/dsh-tools`（只有随 dsh 发布的包才在它的解析路径里），
 * 而注册表接受的就是这个结构，defineTool 只负责类型标注。
 */
const tool = {
  name: 'chassis_tune',
  description:
    '底盘闭环调试入口与 PID 调参顾问。'
    + '用户说「启动闭环自动调试」「开始调底盘」「调一下 PID」时，先用 stage=auto 并传 projectDir：'
    + '它会扫描工程、识别每个电机的功能、检查自动调参所需的接口、给出从哪一步开始的选择菜单。'
    + '之后按用户选择用具体 stage 取该环节的调参方案（calibrate 几何与量纲标定 / motor-speed 电机定速 / '
    + 'motor-position 电机定角度 / heading 底盘航向 / odometry 里程计 / ins 惯性制导 / position 位置闭环 / roadmap 完整路线）。'
    + 'stage=calibrate 是第 0 步：先确认「指令多少 = 实际多少」——编码器一圈计数、轮半径 R、K=(L+W)/2 的开环标定，'
    + '以及撤掉 RATE_CMD_SCALE 这类补偿系数；K 错一半会让 ω 指令只兑现一半、航向环等效增益也只有一半。'
    + '铁律：只改参数、不改程序；确需改程序时先给「修改建议报告」并等用户确认。'
    + '每轮调完 PID 必须用 stage=chart 出折线图：传 dataFile（CSV/JSON；多个文件用逗号分隔做「调前/调后」对比），'
    + '可选 wheel 只看某个轮子、gains 记录本轮参数；它会生成 SVG 折线图、算出超调/调节时间/稳态误差/纹波，'
    + '图与记录集中放在工程根的 pid-tuning/ 目录（自动创建，再分 charts/ 图、logs/ 记录、data/ 原始数据），并把这一轮追加到 logs/tune-log.csv。'
    + '出图前先做「数据体检」：目标列≡实际列（速率环把目标写成实际值）、调试通道恒定为遗留值、帧率与标称节拍不符，'
    + '这些都会点名警告——避免拿「假达标」的数据当验收证据。'
    + 'stage=protocol 输出串口协议规格（默认 AA/BB 帧，可在 protocol.js 换成自己的协议）；'
    + 'stage=motion 按底盘自动列出可测的运动功能（麦轮 Vx/Vy/ω、差速 Vx/ω、阿克曼 Vx+δ、舵轮三轴），'
    + '能组合的先组合测，且全部按往复式跑（正反向帧自动配对、每腿 1.5 s × 2 个来回）；chassis 省略时按 projectDir 源码推断。'
    + 'stage=chart 对往复数据还会按指令跳变自动切腿，输出逐腿指标与正/反向不对称判定（稳态差 >5、稳定时间差 >0.05 s、过冲差 >10% 会提示查前馈方向性与机械摩擦）。'
    + 'stage=spectrum 对一段遥测做 Welch 频谱：给谱峰、谱平坦度与判读（白噪声=测量分辨率瓶颈 / 窄带峰=共振或周期扰动），并标注可用带宽。'
    + 'stage=trial 做最多 5 轮迭代：每轮判定达标与否，未达标给出下一轮参数与下发帧；连续 5 轮不过就停止并出报告。'
    + 'stage=auto 时 chassis 可省略。',
  /**
   * 参数必须是**标准 JSON Schema**（object 根）。
   * 注册表不会帮忙编译：它把 parameters 原样送给模型 API，
   * 传成「参数名 → 定义」的扁平对象会让每次请求都被判 400，
   * 表现就是"连不上 API"。第一方工具用 defineTool 编译，第三方 bundle 只能自己写全。
   */
  parameters: {
    type: 'object',
    properties: {
      chassis: {
        type: 'string',
        description: `底盘类型，取值之一：${CHASSIS_IDS.join(' / ')}。stage=auto 可省略；stage=motion 配合 projectDir 也可省略（按源码推断）`,
      },
      stage: {
        type: 'string',
        description: `调试阶段，取值之一：${STAGE_IDS.join(' / ')}；roadmap 是完整路线，auto 是「探测工程并给出起调菜单」，`
          + 'protocol 是「输出串口协议规格」，chart 是「调完出折线图 + 指标」，motion 是「按底盘列出运动功能测试项」',
      },
      projectDir: {
        type: 'string',
        description: '工程根目录绝对路径。stage=auto 必填；其他 stage 填了会附带当前参数体检',
      },
      dataFile: {
        type: 'string',
        description: 'stage=chart 必填。调参记录文件：CSV/JSON；多个文件用逗号分隔（如调前.csv,调后.csv）可叠在一张图里对比',
      },
      wheel: {
        type: 'string',
        description: 'stage=chart 可选。只画某个轮子：1~6；默认 all（航向环 + 全部轮速环）',
      },
      gains: {
        type: 'string',
        description: 'stage=chart 可选。本轮参数，如 "Kp=0.30, Ki=0.03, Kd=0"；会写进图副标题和调参记录',
      },
      outDir: {
        type: 'string',
        description: 'stage=chart 可选。图表集中存放的目录，默认取工程根的 pid-tuning/charts/（不存在会自动创建）',
      },
      outFile: {
        type: 'string',
        description: 'stage=chart 可选。折线图完整路径，默认 <outDir>/<数据文件名>-pid[-M2].svg',
      },
      logFile: {
        type: 'string',
        description: 'stage=chart 可选。调参记录文件，默认 <outDir>/tune-log.csv（每轮追加一行）',
      },
      title: {
        type: 'string',
        description: 'stage=chart 可选。图标题，默认「PID 调参结果」',
      },
      loop: {
        type: 'string',
        description: 'stage=trial 可选。要迭代的环：heading / motor-speed / motor-position / position；省略时按数据里的面板自动判断',
      },
      reset: {
        type: 'boolean',
        description: 'stage=trial 可选。true = 清空该环该会话的迭代记录，从第 1 轮重新开始',
      },
      session: {
        type: 'string',
        description: 'stage=trial 可选。迭代会话名（通常填运动项，如 c1-all）：每个会话独立计数、各自最多 5 轮；默认取数据文件名',
      },
      speeds: {
        type: 'string',
        description: 'stage=motion 可选。速度区间：默认 100 / 200 / 300 mm/s；可写 "80-250"（低/中/高三档）或 "80,150,250"',
      },
      omega: {
        type: 'string',
        description: 'stage=motion 可选。ω 区间：默认 16 / 48 / 96 RPM；可写 "12-72" 或 "12,36,72"',
      },
      nperseg: {
        type: 'string',
        description: 'stage=spectrum 可选。Welch 分段点数（2 的幂，默认 64）：越大频率分辨率越高、方差越大',
      },
      filterHz: {
        type: 'string',
        description: 'stage=spectrum 可选。已知的低通/陷波拐点(Hz)，会在谱图与峰值表里标出来对照',
      },
      limits: {
        type: 'string',
        description: 'stage=trial 可选。覆盖本环的验收门限（默认门限是按小车量级写的）："maxAbs=5,mae=2" 或 JSON {"maxAbs":5}',
      },
      facts: {
        type: 'string',
        description: 'stage=facts 必填。要存进工程档案 chassis-tune.json 的 JSON（人工确认的事实，优先于自动推断）：例如 {"chassis":"mecanum","motors":["drive","drive","drive","drive"]}；也可放 limits / protocol / notes。多次调用按顶层字段合并。',
      },
    },
    required: ['stage'],
  },
  output: {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: value }],
  },
  async execute(args, exec) {
    const stage = String(args.stage || '').trim().toLowerCase()
    if (!STAGE_IDS.includes(stage)) {
      throw new Error(`未知调试阶段 "${args.stage}"，可用：${STAGE_IDS.join(', ')}`)
    }
    exec.signal?.throwIfAborted?.()

    // ---- 调参会话进度（可选的第 5 项；启动时问用户要不要看）----
    if (stage === 'session') {
      if (!args.projectDir) throw new Error('stage=session 需要 projectDir')
      const dir = tuneDirs(String(args.projectDir)).logs
      const names = (await readdir(dir).catch(() => [])).filter((n) => /^tune-loop-.*\.json$/.test(n))
      if (!names.length) {
        return ['## 调参会话进度', '', `\`${dir}\` 里还没有 \`tune-loop-*.json\` 记录（\`stage=trial\` 每轮会写一份）。`].join('\n')
      }
      const rows = []
      for (const n of names.sort()) {
        try {
          const j = JSON.parse(await readFile(join(dir, n), 'utf8'))
          const rounds = Array.isArray(j.rounds) ? j.rounds : []
          const last = rounds[rounds.length - 1]
          rows.push([
            j.loop ?? '?', j.session ?? '?', `${rounds.length}/${MAX_ROUNDS}`,
            last?.verdict === 'pass' ? '✅ 达标' : last ? '⚠️ 未达标' : '—',
            last?.gains ?? '—',
            last?.verdict === 'pass' ? '写回固件定版 + 复验' : rounds.length >= MAX_ROUNDS ? '5 轮用完 → 看停止报告' : '继续下一轮 trial',
          ])
        } catch { /* 坏文件跳过 */ }
      }
      return [
        '## 调参会话进度（可选）',
        '',
        mdTable(['环', '会话', '轮次', '上次判定', '上次参数', '下一步'], rows),
        '',
        '> 来自 `pid-tuning/logs/tune-loop-*.json`。想看某一环的详细轮次，用 `stage=trial` 的同一 session 继续即可。',
      ].join('\n')
    }

    // ---- 工程档案：把「人确认过的事实」写进 <projectDir>/chassis-tune.json ----
    // 之后 probeProject 优先读它（chassis / motors / protocol / limits / notes），
    // 换电脑、换会话、换人都不用再靠聊天上下文。
    if (stage === 'facts') {
      if (!args.projectDir) throw new Error('stage=facts 需要 projectDir')
      if (!args.facts) {
        throw new Error('stage=facts 需要 facts（JSON 字符串，如 {"chassis":"mecanum","motors":["drive","drive","drive","drive"]}）')
      }
      let obj
      try {
        obj = JSON.parse(String(args.facts))
      } catch (e) {
        throw new Error(`facts 不是合法 JSON：${e.message}`)
      }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('facts 必须是一个 JSON 对象')
      if (obj.chassis != null && !CHASSIS_IDS.includes(String(obj.chassis))) {
        throw new Error(`未知底盘类型 "${obj.chassis}"，可用：${CHASSIS_IDS.join(', ')}`)
      }
      if (obj.motors != null) {
        const ok = Array.isArray(obj.motors) && obj.motors.every((r) => ['drive', 'steer', 'unknown'].includes(typeof r === 'string' ? r : r?.role))
        if (!ok) throw new Error('motors 必须是角色数组：元素为 "drive" / "steer" / "unknown"（也认 {"role":"drive"}）')
      }
      const dir = String(args.projectDir)
      const file = join(dir, 'chassis-tune.json')
      let old = {}
      try { old = JSON.parse(await readFile(file, 'utf8')) } catch { /* 首次创建 */ }
      const next = { ...old, ...obj, version: 1, updatedAt: new Date().toISOString() }
      await writeFile(file, JSON.stringify(next, null, 2) + '\n', 'utf8')
      clearProbeCache(dir)
      return [
        `已写入工程档案：\`${file}\``,
        '',
        '```json',
        JSON.stringify(next, null, 2),
        '```',
        '',
        '> 以后 `probeProject` 会优先读这份档案（人工确认 > 自动推断）；档案一改，扫描缓存自动失效并重扫。',
      ].join('\n')
    }

    // ---- 调参结果绘图 + 记录 ----
    if (stage === 'chart') {
      if (!args.dataFile) {
        throw new Error('stage=chart 需要 dataFile（CSV 或 JSON 路径；多个文件用逗号分隔做「调前/调后」对比）')
      }
      const files = String(args.dataFile).split(/[,;]/).map((s) => s.trim()).filter(Boolean)
      const wheel = args.wheel == null || String(args.wheel).trim() === '' ? 'all' : String(args.wheel).trim()
      const gains = args.gains ? String(args.gains).trim().replace(/,/g, ' ') : ''

      const runs = []
      for (const file of files) {
        const text = await readFile(file, 'utf8')
        const parsed = parseTelemetry(text, extname(file).toLowerCase())
        const groups = buildGroups(parsed.t, parsed.channels, { wheel })
        const xsOf = (vals) => (parsed.t && parsed.t.length === vals.length ? parsed.t : vals.map((_, i) => i))
        runs.push({
          file,
          name: basename(file, extname(file)),
          t: parsed.t,
          skipped: parsed.skipped ?? 0,
          quality: inspectQuality(parsed),
          groups: groups.map((g) => ({ ...g, xs: xsOf(g.act) })),
        })
      }

      const base = runs[0]
      const xLabel = base.t ? 't (s)' : '采样序号'
      const single = runs.length === 1

      const panels = base.groups.map((g, gi) => {
        const series = []
        if (g.cmd) {
          series.push({ name: '目标', color: '#94a3b8', dash: '6 4', width: 1.8, xs: g.xs, values: g.cmd })
        }
        runs.forEach((r, ri) => {
          const rg = r.groups[gi] ?? r.groups.find((x) => x.id === g.id)
          if (!rg) return
          series.push({
            name: single ? '实测' : r.name,
            color: PALETTE[ri % PALETTE.length],
            width: 2.2,
            xs: rg.xs,
            values: rg.act,
          })
        })
        const mode = modeOf(g.cmd)
        const m = mode === 'step' ? analyze(g.xs, g.cmd, g.act) : analyzeError(g.cmd, g.act)
        return {
          title: g.title,
          unit: g.unit,
          notes: mode === 'step' ? summaryNote(m, g.unit) : errorNote(m, g.unit),
          series,
        }
      })

      const title = args.title ? String(args.title) : 'PID 调参结果'
      const subtitle = gains ? `参数：${gains}` : ''
      const svg = renderChart({ panels, title, subtitle, xLabel })

      // 图表集中放到工程根的 pid-tuning/charts/（每次自动建），不再散落在数据文件旁边
      const chartRoot = args.projectDir ? String(args.projectDir) : await findProjectRoot(dirname(base.file))
      const chartDir = args.outDir ? String(args.outDir) : tuneDirs(chartRoot).charts
      await mkdir(chartDir, { recursive: true })

      const out = args.outFile
        ? String(args.outFile)
        : join(
          chartDir,
          `${basename(base.file, extname(base.file))}-pid${wheel && wheel !== 'all' ? `-M${wheel}` : ''}.svg`,
        )
      await mkdir(dirname(out), { recursive: true })
      await writeFile(out, svg, 'utf8')

      // ---- 指标：按指令形态选模型（阶跃 / 保持 / 跟踪）----
      const entries = single
        ? base.groups.map((g) => ({ label: g.title, unit: g.unit, group: g }))
        : runs.map((r) => ({ label: r.name, unit: r.groups[0].unit, group: r.groups[0] }))

      const byMode = { step: [], hold: [], track: [] }
      for (const e of entries) {
        const mode = modeOf(e.group.cmd)
        if (mode === 'step') byMode.step.push({ ...e, metrics: analyze(e.group.xs, e.group.cmd, e.group.act) })
        else byMode[mode].push({ ...e, error: analyzeError(e.group.cmd, e.group.act) })
      }

      // ---- 记录：每轮一行，便于看「调前 / 调后」的收敛过程 ----
      // 默认落点 <工程根>/pid-tuning/logs/tune-log.csv（与图表 charts/ 分开）
      const stamp = nowStamp()
      const logFile = args.logFile
        ? String(args.logFile)
        : join(tuneDirs(chartRoot).logs, 'tune-log.csv')
      await mkdir(dirname(logFile), { recursive: true })
      const logRows = runs.map((r) => {
        const g = r.groups[0]
        const mode = modeOf(g.cmd)
        const m = mode === 'step' ? analyze(g.xs, g.cmd, g.act) : analyzeError(g.cmd, g.act)
        const primary = mode === 'step' ? m.ssErr : m.mae
        const ripple = m.ripple
        return [
          stamp,
          csvCell(r.name),
          csvCell(g.title),
          csvCell(gains),
          numCell(primary, 2),
          numCell(m.overshootPct, 1),
          numCell(m.settleTimeS, 2),
          numCell(ripple, 1),
          csvCell(out),
          mode,
        ].join(',')
      })
      const recent = await appendTuneLog(logFile, logRows).catch(() => [])

      const lines = [`## ${title}`, '']
      if (subtitle) lines.push(`> ${subtitle}`, '')

      const allIssues = runs.flatMap((r) => r.quality.issues.map((it) => ({ ...it, file: r.name })))
      const fakePass = runs.some((r) => r.quality.fakePass)
      if (fakePass) {
        lines.push(
          '> ⛔ **这份数据不能用于验收**：目标列与实际列几乎完全相同，误差恒为 0（闭环保把目标写成了实际值）。',
          '> 下面的指标全部不可信，请按末尾「数据体检」的提示换一种激发方式重新采。',
          '',
        )
      }
      lines.push(`- 数据：${files.map((f) => `\`${f}\``).join('、')}`)
      lines.push(`- 折线图：\`${out}\`（SVG，可直接打开或作为交付物展示）`)
      lines.push(`- 调参记录：\`${logFile}\``, '')
      const skipped = runs.reduce((n, r) => n + (r.skipped ?? 0), 0)
      if (skipped) lines.push(`> 已忽略 ${skipped} 行非数据输出（POS / 状态回包等）。`, '')
      if (!single) lines.push(`> 指标针对每个文件的第一张面板（${base.groups[0].title}）。`, '')

      const sections = []
      // ---- 数据体检：先证明「这份数据是可信的」，再看指标 ----
      {
        const q = ['### 数据体检', '']
        q.push(mdTable(['数据', '采样点', '实测帧率', '判定'], runs.map((r) => [
          r.name,
          r.quality.samples,
          r.quality.rateHz == null ? '无时间列' : `${r.quality.rateHz.toFixed(1)} Hz / ${r.quality.dtMs.toFixed(1)} ms`,
          r.quality.fakePass ? '⛔ 目标≡实际' : '✅',
        ])))
        if (allIssues.length) {
          q.push('')
          for (const it of allIssues) {
            const icon = { error: '⛔', warn: '⚠️', info: 'ℹ️' }[it.level] ?? '•'
            q.push(`- ${icon} [${it.file}] ${it.text}`)
          }
        }
        sections.unshift(q.join('\n'))
      }
      if (byMode.step.length) sections.push(['### 阶跃指标', '', renderMetricsTable(byMode.step)].join('\n'))
      if (byMode.hold.length) {
        sections.push(['### 保持指标（指令恒定：看偏差与漂移）', '', renderErrorTable(byMode.hold)].join('\n'))
      }
      if (byMode.track.length) {
        sections.push(['### 跟踪指标（往复/多段指令：看跟随误差）', '', renderErrorTable(byMode.track, { rms: true })].join('\n'))
      }
      lines.push(sections.join('\n\n'))

      // ---- 往复的逐腿对比（正 / 反）----
      const legGroup = base.groups
        .map((g) => ({ g, legs: splitLegs(g.xs, g.cmd, g.act) }))
        .sort((a, b) => b.legs.length - a.legs.length)[0]
      if (legGroup && legGroup.legs.length >= 2) {
        const sum = summarizeLegs(legGroup.legs)
        const bad = legVerdict(sum)
        lines.push(
          '',
          '### 阶梯分段对比（正 / 反）',
          '',
          `> 按指令跳变自动切段，共 ${legGroup.legs.length} 腿（${legGroup.g.title}）。`,
          '',
          renderLegTable(legGroup.legs, legGroup.g.unit),
          '',
          ...legSummaryLines(sum),
        )
        if (bad.length) {
          lines.push('', `> ⚠️ 方向不对称明显（${bad.join('、')}）：先查前馈方向性与机械摩擦，不要用航向环硬补。`)
        }
      }

      if (recent.length) {
        lines.push('', '### 最近几次调参', '')
        lines.push('| 时间 | 数据 | 环节 | 参数 | 主指标 | 超调 | 调节时间 | 纹波 | 模式 |')
        lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |')
        for (const row of recent) {
          const c = row.split(',')
          if (c.length < 9) continue
          const mode = { step: '阶跃', hold: '保持', track: '跟踪' }[c[9]] ?? '—'
          lines.push(`| ${c[0]} | ${c[1]} | ${c[2]} | ${c[3] || '—'} | ${c[4] || '—'} | ${c[5] || '—'} | ${c[6] || '—'} | ${c[7] || '—'} | ${mode} |`)
        }
      }

      lines.push('', CONSTRAINT)
      return lines.join('\n')
    }

    // ---- 频谱诊断 ----
    if (stage === 'spectrum') {
      if (!args.dataFile) throw new Error('stage=spectrum 需要 dataFile（遥测 CSV/JSON）')
      const file = String(args.dataFile).split(/[,;]/)[0].trim()
      const wheel = args.wheel == null || String(args.wheel).trim() === '' ? 'all' : String(args.wheel).trim()
      const series = await readSeries(file, wheel)
      const g = pickGroup(series.groups)
      const dt = medianDt(series.t)
      if (!dt) throw new Error('频谱需要时间列（t_s）：采样间隔不均匀时 FFT 没有意义')
      const fs = 1 / dt
      const err = g.act.map((v, i) => (g.cmd ? v - g.cmd[i] : v))
      const nperseg = Math.max(16, Math.min(512, Number(args.nperseg) || 64))
      const sp = welch(err, fs, { nperseg })
      const peaks = spectrumPeaks(sp.freq, sp.psd, { top: 3 })
      const flatness = spectralFlatness(sp.psd)
      const filterHz = Number(args.filterHz) || 0
      const marks = filterHz > 0 ? [{ freq: filterHz, label: `低通 ${filterHz} Hz` }] : []

      const chartDir = tuneDirs(
        args.projectDir ? String(args.projectDir) : await findProjectRoot(dirname(file)),
      ).charts
      await mkdir(chartDir, { recursive: true })
      const out = join(
        chartDir,
        `${basename(file, extname(file))}-spectrum${wheel !== 'all' ? `-M${wheel}` : ''}.svg`,
      )
      const title = args.title ? String(args.title) : `${g.title} · 误差频谱`
      const svg = renderSpectrumSvg({
        freq: sp.freq,
        psd: sp.psd,
        peaks,
        marks,
        title,
        subtitle: `fs=${fs.toFixed(1)} Hz · Welch ${sp.nperseg} 点 ${sp.segments} 段 · 分辨率 ${sp.resolution.toFixed(2)} Hz · Nyquist ${(fs / 2).toFixed(1)} Hz`,
        unit: g.unit,
      })
      await writeFile(out, svg, 'utf8')

      const diag = []
      const nyq = fs / 2
      const p0 = peaks[0]
      const lowBin = p0 != null && p0.freq <= sp.resolution * 1.5
      if (nyq < 20) {
        diag.push(`- 可用带宽只有 **${nyq.toFixed(1)} Hz**：齿频/电机频率（100 RPM 时编码器脉冲约 400 Hz）看不到，会混叠；要看就得提高遥测频率（改程序，先出建议报告）。`)
      }
      if (lowBin) {
        diag.push(`- 主峰落在最低频箱（${p0.freq.toFixed(2)} Hz ≈ 分辨率 ${sp.resolution.toFixed(2)} Hz）：这是**慢漂移/趋势**，不是周期性共振 → 先查积分、前馈与机械偏置，别急着降增益。`)
      } else if (flatness > 0.5) {
        diag.push('- 谱接近**白噪声** → 误差底由测量分辨率/噪声决定：继续加增益只会放大噪声，应先加长测速窗口或换测速估计（M/T）。')
      } else if (p0 && flatness < 0.25) {
        diag.push('- 存在明显**窄带峰** → 周期性扰动或机械共振：先核对频率对应什么（换向周期 / 齿频 / 结构共振），再决定陷波还是改机构。')
      }
      if (p0 && !lowBin) {
        const near = filterHz > 0 && Math.abs(p0.freq - filterHz) / filterHz < 0.3
        diag.push(near
          ? '- 主峰紧贴低通拐点 → 这是**滤波器塑形**，不是机构共振；要改的是带宽/滤波，不是降增益。'
          : `- 主峰 ${p0.freq.toFixed(2)} Hz（周期 ${(1 / p0.freq).toFixed(2)} s）：先对照换向周期、齿频与轴频。`)
      }
      diag.push(`- 分辨率 ${sp.resolution.toFixed(2)} Hz：比它更慢的变化都挤在第一个频箱里，判读时要扣除。`)

      const peakRows = peaks.map((p) => [
        p.freq.toFixed(2),
        (p.psd / (peaks[0]?.psd || 1)).toFixed(2),
        (1 / p.freq).toFixed(2),
        (10 * Math.log10(p.psd)).toFixed(1),
      ])

      return [
        `## ${title}`,
        '',
        `- 数据：\`${file}\``,
        `- 通道：${g.title}（误差 = ${g.cmd ? '实测 − 目标' : '实测'}）`,
        `- 频谱图：\`${out}\``,
        `- 采样：fs = ${fs.toFixed(1)} Hz（dt ≈ ${(dt * 1000).toFixed(1)} ms），可用 0–${nyq.toFixed(1)} Hz，分辨率 ${sp.resolution.toFixed(2)} Hz`,
        filterHz > 0 ? `- 已知低通拐点：${filterHz} Hz（图上虚线标出）` : null,
        `- 谱平坦度：**${flatness.toFixed(2)}**（1 = 白噪声，0 = 窄带峰）`,
        '',
        '### 谱峰',
        '',
        peaks.length
          ? mdTable(['频率 Hz', '相对幅值', '周期 s', 'PSD dB'], peakRows)
          : '_未识别到明显谱峰（多半是白噪声）_',
        '',
        '### 判读',
        '',
        ...diag,
        '',
        '> 频谱只判断「瓶颈是哪一类」，不直接给增益；看完按结论改参数，或用 `stage=trial` 走 5 轮迭代。',
      ].join('\n')
    }

    // ---- 迭代调参：最多 5 轮，不达标就重测，5 轮未过停止并报告 ----
    if (stage === 'trial') {
      if (!args.dataFile) throw new Error('stage=trial 需要 dataFile（本轮采集的 CSV/JSON）')
      const file = String(args.dataFile).split(/[,;]/)[0].trim()
      const wheel = args.wheel == null || String(args.wheel).trim() === '' ? 'all' : String(args.wheel).trim()
      const series = await readSeries(file, wheel)
      const wantedLoop = String(args.loop || '').trim().toLowerCase()
      // 指定了环节就必须用它对应的通道：heading 拿航向组，motor-speed 拿轮速组
      const groupFor = (lp) => {
        if (lp === 'heading') return series.groups.find((x) => x.id === 'heading')
        if (lp === 'motor-speed') return series.groups.find((x) => x.id.startsWith('wheel'))
        return null
      }
      const g = (wantedLoop && groupFor(wantedLoop)) || pickGroup(series.groups)
      const loop = wantedLoop
        || (g.id === 'heading' ? 'heading' : g.id.startsWith('wheel') ? 'motor-speed' : 'position')
      if (wantedLoop === 'heading' && g.id !== 'heading') {
        throw new Error('这份数据里没有航向通道（YawT / YawNow），换一份带航向的遥测或改用 loop=motor-speed')
      }
      const projectDir = args.projectDir ? String(args.projectDir) : await findProjectRoot(dirname(file))
      const gains = args.gains ? String(args.gains).trim() : ''
      // 可选：limits="maxAbs=5,mae=2" 或 JSON {"maxAbs":5} → 覆盖本轮门限（换底盘/换量程/换编码器分辨率时用）
      let overrides = null
      if (args.limits) {
        const raw = String(args.limits).trim()
        let obj = null
        try { obj = JSON.parse(raw) } catch { /* 也可能是 key=value 形式 */ }
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
          obj = {}
          for (const part of raw.split(/[,;]/)) {
            const m = /([A-Za-z_]+)\s*=\s*(-?[\d.]+)/.exec(part)
            if (m) obj[m[1]] = Number(m[2])
          }
        }
        if (obj && Object.keys(obj).length) overrides = obj
      }
      // 每个运动项 / 每次试验一个独立会话，各自最多 5 轮，不会互相占轮次
      const session = String(args.session || basename(file, extname(file))).trim() || 'default'

      const ledger = args.reset
        ? { loop, session, started: new Date().toISOString(), rounds: [] }
        : await loadLedger(projectDir, loop, session)
      const saved = ledgerPath(projectDir, loop, session)

      if (ledger.rounds.length >= MAX_ROUNDS) {
        return [
          renderStopReport({ loop, rounds: ledger.rounds }),
          '',
          `> 记录：\`${saved}\`；想重新开始就传 \`reset: true\`。`,
        ].join('\n')
      }

      const mode = modeOf(g.cmd)
      const useError = loop === 'heading' || loop === 'position' || loop === 'motor-position'
      const metrics = useError || mode !== 'step'
        ? analyzeError(g.cmd, g.act)
        : analyze(g.xs, g.cmd, g.act)

      // ω 工况：航向目标在跑（固件走速率环），偏差是跟踪滞后，不是航向保持误差。
      // 这时候调 yaw_kp 无效（甚至会更差），不该记轮次。
      if (loop === 'heading' && g.cmd) {
        let span = 0
        let lo = Infinity
        let hi = -Infinity
        for (const v of g.cmd) {
          if (v < lo) lo = v
          if (v > hi) hi = v
        }
        span = hi - lo
        if (span > 30) {
          return [
            `## ${loopName(loop)} · 本项不按航向保持判`,
            '',
            `- 数据：\`${file}\``,
            `- 目标 YawT 在 ${span.toFixed(0)}° 范围内变化 → 这是**转向跟踪**场景（目标在动），不是航向保持；很多固件在 ω≠0 时会切到对陀螺角速度闭环的速率环 → 先确认这个模式下闭环的是哪个量，别拿航向 Kp 去追变化的 target`,
            `- 实测偏差：最大 ${metrics.maxAbs != null ? metrics.maxAbs.toFixed(1) : '—'}°、RMS ${metrics.rms != null ? metrics.rms.toFixed(2) : '—'}° —— 属于**跟踪误差**，不是航向漂移`,
            '',
            '**下一步（按顺序）**',
            '',
            '1. 确认固件在 ω≠0 时的模式：多数实现对**陀螺角速度**做 PI（速率环），该调速率环的 Kp/Ki（导航工程里叫 `RATE_KP` / `RATE_KI` / `RATE_LPF_ALPHA`），不是航向 Kp',
            '2. 看 ω 指令是否过大、目标变化是否超出响应能力',
            '3. 速率环增益能不能在线改取决于你的协议（可选扩展）；不能就改常量重编译',
            '',
            `> 未计入 5 轮迭代（当前会话 \`${session}\`）：调错环比调不对更费时间。`,
          ].join('\n')
        }
      }

      let flatness = null
      const dt = medianDt(series.t)
      if (dt) {
        try {
          const err = g.act.map((v, i) => (g.cmd ? v - g.cmd[i] : v))
          flatness = spectralFlatness(welch(err, 1 / dt, { nperseg: 64 }).psd)
        } catch {
          flatness = null
        }
      }

      // ③ 测量分辨率地板 + 工程档案门限（优先级：args.limits > 档案 limits > 默认）
      let floorRpm = null
      const floorNotes = []
      try {
        const probe = await probeProject(projectDir)
        if (!overrides && probe?.profile?.present && probe.limits && typeof probe.limits === 'object') {
          const byLoop = probe.limits[loop]
          const flat = byLoop && typeof byLoop === 'object' ? byLoop : probe.limits
          const num = {}
          for (const [k, v] of Object.entries(flat)) if (Number.isFinite(Number(v))) num[k] = Number(v)
          if (Object.keys(num).length) overrides = num
        }
        floorRpm = probe?.resolution?.rpmStep ?? null
      } catch { /* 探测失败不影响 trial */ }
      if (floorRpm && floorRpm > 0) {
        const eff = { ...(overrides ?? {}) }
        let raised = false
        for (const s of limitsFor(loop, mode, overrides)) {
          if (s.unit === 'RPM' && s.limit < floorRpm) {
            eff[s.key] = Math.ceil(floorRpm * 10) / 10
            floorNotes.push(`- ⚠️ ${s.label} 门限 ${s.limit} ${s.unit} 低于测速量化台阶 **${floorRpm.toFixed(1)} RPM**（1 个编码器计数 = 60/(窗口×CPR)）→ 按 ${eff[s.key]} RPM 判`)
            raised = true
          }
        }
        if (raised) overrides = eff
      }

      const ev = evaluate(loop, mode, metrics, overrides)
      const roundLegs = splitLegs(g.xs, g.cmd, g.act)
      const legSum = roundLegs.length >= 2 ? summarizeLegs(roundLegs) : null
      const round = {
        n: ledger.rounds.length + 1,
        loop,
        at: nowStamp(),
        dataFile: file,
        gains,
        mode,
        metrics,
        legs: legSum && legSum.asym ? { plus: legSum.plus, minus: legSum.minus, asym: legSum.asym } : null,
        verdict: ev.pass ? 'pass' : 'fail',
      }
      appendRound(ledger, round)
      await saveLedger(projectDir, ledger)

      const lines = [
        `## ${loopName(loop)} · 第 ${round.n}/${MAX_ROUNDS} 轮`,
        '',
        `- 参数：${gains || '（未提供）'}`,
        `- 数据：\`${file}\``,
        `- 模式：${{ step: '阶跃', hold: '保持', track: '跟踪' }[mode] ?? mode}`,
        '',
        renderChecks(ev.checks),
        '',
        ...(floorNotes.length ? [...floorNotes, ''] : []),
      ]

      if (legSum && legSum.asym) {
        const f1 = (v) => (v == null ? '—' : v.toFixed(1))
        const f2 = (v) => (v == null ? '—' : v.toFixed(2))
        lines.push(
          `- 方向不对称（${roundLegs.length} 腿）：|稳态| 正 ${f1(legSum.plus.ss)} / 反 ${f1(legSum.minus.ss)}（Δ${f1(legSum.asym.ss)} ${g.unit}），`
          + `到 ±5% 差 ${f2(legSum.asym.settle)} s，过冲差 ${f1(legSum.asym.peak)}%`,
        )
        const bad = legVerdict(legSum)
        if (bad.length) lines.push(`- ⚠️ 不对称明显（${bad.join('、')}）：先查前馈方向性与机械摩擦。`)
        lines.push('')
      }

      if (ev.pass) {
        lines.push(
          '**结论：✅ 达标 → 停止迭代**',
          '',
          renderRounds(ledger.rounds),
          '',
          '### 定版：把这一轮参数写回固件（收尾）',
          '',
          '1. **写回常量**：把本轮增益写进固件的默认值（`PID_config(...)` 初值 / `#define` / 对应变量）——在线下发的增益复位就丢。',
          '2. **重编译 + 烧录 + 复位**（只改参数，不改逻辑）。',
          '3. **复验**：复位后用同样的工况、同样的档位再采一轮 → `stage=chart`，确认与调参时一致。',
          '4. **归档**：本轮参数已写进 `pid-tuning/logs/tune-log.csv`；把定版值记到 README/注释里方便下次对照。',
          '',
          `> 记录：\`${saved}\``,
        )
        return lines.join('\n')
      }

      if (round.n >= MAX_ROUNDS) {
        lines.push(renderStopReport({
          loop,
          rounds: ledger.rounds,
          spectrumHint: flatness == null
            ? null
            : `谱平坦度 ${flatness.toFixed(2)}${flatness > 0.5 ? '（接近白噪声 → 测量分辨率瓶颈）' : ''}`,
        }))
        lines.push('', `> 记录：\`${saved}\``)
        return lines.join('\n')
      }

      const adv = advise({ loop, mode, metrics, gains, history: ledger.rounds.slice(0, -1), flatness, overrides })
      const next = adv.next ? { ...parseGains(gains), [adv.next.key]: adv.next.to } : null
      lines.push(`**结论：⚠️ 未达标（第 ${round.n}/${MAX_ROUNDS} 轮）**`, '')
      if (adv.reason) lines.push(`- 判据：${adv.reason}`)
      if (next) {
        lines.push(`- 下一轮参数：\`${formatGains(next)}\``)
        const frame = gainFrame(loop, next)
        if (frame) {
          lines.push(`- 下发帧（默认协议 chassis-pid-v1 的 BB 66 帧）：\`${frame}\``)
          lines.push('  > 这条帧只在工程实现了默认 BB 66 增益协议时才能直接发（看 stage=auto 的协议对照）；不是这套协议的工程请按自己的调参帧换算，或直接改常量重编译。')
        }
      } else if (adv.escalate) {
        lines.push('- 该环继续调增益收益很低：先解决上面判据里的瓶颈。')
      }
      lines.push(
        '',
        `改完参数后重新采集同一动作，再调用 \`chassis_tune(stage="trial", dataFile=<新CSV>, gains="<新参数>", loop="${loop}")\`，会自动记为第 ${round.n + 1} 轮。`,
        '',
        CONSTRAINT,
      )
      return lines.join('\n')
    }

    // ---- 协议规格 ----
    if (stage === 'protocol') {
      return renderProtocol()
    }

    // ---- 探测模式 ----
    if (stage === 'auto') {
      if (!args.projectDir) {
        throw new Error('stage=auto 需要 projectDir（工程根目录绝对路径），否则无法识别电机和接口')
      }
      const probe = await probeProject(String(args.projectDir))
      const missing = probe.interfaces.filter((i) => !i.ok)
      return [
        renderProbe(probe, CHASSIS),
        '',
        probe.chassisLikely ? motionSummary(probe.chassisLikely) : '',
        '',
        renderParams(probe),
        '',
        '## 第 0 步：几何与量纲（最容易被跳过，但错了上层怎么调都不对）',
        '',
        '- `K=(L+W)/2` 偏一半 → ω 指令只兑现一半，航向环的等效增益也只有设计值的一半：表现是「Kp 怎么加都拉不回来」。',
        '- 补偿系数（`RATE_CMD_SCALE` 之类）是在给错的几何打补丁，标定完必须撤掉，否则双重补偿。',
        '- 控制节拍不是标称值（阻塞式 printf 会把 10 ms 拉成 11~12 ms）时，所有按固定 dt 积分的量都按同一比例失真。',
        '',
        '先跑 `chassis_tune(stage="calibrate", chassis="…")` 拿标定步骤与验收线，再进 ① 电机定速。',
        '',
        renderTelemetryTraps(),
        '',
        missing.length
          ? renderChannels(probe)
          : '> 接口齐备：默认走「在线调参（串口）」。没有串口调试口时还可以选「改常量烧录」或「改代码加接口」——`chassis_tune(stage="channel")` 看三条路的代价。',
        '',
        '> 可选：启动时问用户一句「要不要先看上次的调参进度？」——要的话 `chassis_tune(stage="session", projectDir="…")`（哪个环、第几轮、上次判定、下一步）。',
        '',
        renderPrinciples(),
      ].filter(Boolean).join('\n')
    }

    // ---- 调试通道：没有串口调试接口时，选「改常量烧录」还是「改代码加接口」----
    if (stage === 'channel') {
      if (!args.projectDir) {
        throw new Error('stage=channel 需要 projectDir：要判断工程有没有串口 / 构建 / 烧录链')
      }
      const probe = await probeProject(String(args.projectDir))
      return [renderChannels(probe), '', renderParams(probe)].filter(Boolean).join('\n')
    }

    // ---- 运动功能测试：按底盘自动选测试项 ----
    if (stage === 'motion') {
      let chassis = String(args.chassis || '').trim().toLowerCase()
      let inferred = false
      let probe = null
      if (args.projectDir) {
        try {
          probe = await probeProject(String(args.projectDir))
        } catch (err) {
          if (!chassis) throw err
        }
        if (!chassis && probe?.chassisLikely) {
          chassis = probe.chassisLikely
          inferred = true
        }
      }
      if (!chassis) {
        throw new Error('stage=motion 需要 chassis，或传 projectDir 让我按源码推断底盘类型')
      }
      if (!CHASSIS_IDS.includes(chassis)) {
        throw new Error(`未知底盘类型 "${args.chassis}"，可用：${CHASSIS_IDS.join(', ')}`)
      }
      let text = motionPlan(chassis, { inferred, speedsText: args.speeds, omegaText: args.omega })
      // 泛用性守卫：motionPlan 里的帧按「默认协议 chassis-pid-v1」写（AA 55 + 3×int16）。
      // 工程若不是这套协议（stage=auto 的协议对照能判出来），这些帧不能直接发。
      const frameNote = probe?.protocol?.matchesDefault === false
        ? '> ⛔ **本工程的串口协议不是默认的 `chassis-pid-v1`** → 下面所有 `AA 55 …` 帧只是默认协议的示例，**不能直接发给这个工程**。先把实际帧格式填进 `protocol.js`（或告诉我），再按那套格式换算这些速度值。'
        : probe
          ? '> ✅ 已确认工程实现了默认 `chassis-pid-v1`（AA 55 + 3×int16）→ 下面的帧可直接用。'
          : '> ⚠️ 没传 `projectDir`，无法确认工程是否用默认协议 `chassis-pid-v1`（AA 55 + 3×int16）。若你的固件就是照这个插件写的默认协议，可以照用；否则先 `stage=auto projectDir=…` 对一下协议，或把实际帧格式告诉我，**别把下面的帧直接发出去**。'
      text = `${frameNote}\n\n${text}`
      if (probe) text += '\n\n' + renderParams(probe)
      return text
    }

    // ---- 手册模式 ----
    const chassis = String(args.chassis || '').trim().toLowerCase()
    if (!chassis) {
      throw new Error(`stage=${stage} 需要 chassis，取值：${CHASSIS_IDS.join(', ')}`)
    }
    if (!CHASSIS_IDS.includes(chassis)) {
      throw new Error(`未知底盘类型 "${args.chassis}"，可用：${CHASSIS_IDS.join(', ')}`)
    }

    let text = stage === 'roadmap' ? roadmap(chassis) : guide(chassis, stage)

    if (args.projectDir) {
      try {
        const probe = await probeProject(String(args.projectDir))
        text += '\n\n' + renderParams(probe)
      } catch (err) {
        text += `\n\n> 工程扫描失败：${err?.message ?? String(err)}`
      }
    }
    return text
  },
}

export function apply(ctx) {
  ctx.effect(() => ctx.tools.register(tool))
}
