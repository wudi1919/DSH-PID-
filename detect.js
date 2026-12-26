/**
 * 工程探测：识别电机、底盘类型、以及自动闭环调试所需的接口是否齐备。
 *
 * 全部基于源码启发式判断，结论都带证据（文件路径），识别不准时由用户纠正。
 */

import { readFile, readdir, stat } from 'node:fs/promises'
import { join, extname, resolve } from 'node:path'
import { DEFAULT_PROTOCOL } from './protocol.js'

const SOURCE_EXT = new Set(['.h', '.c', '.hpp', '.cpp', '.cc'])
const MAX_FILES = 400
const MAX_BYTES = 800 * 1024
// 单文件 20k 会把大文件尾部的调用点截掉（navigation 的 Chassis_Control.c 有 33k 字符，
// MecSolve() 调用在第 573 行 → 被判成「没有调用点」），放宽到 64k
const MAX_FILE_CHARS = 64000

const SKIP_DIRS = new Set([
  'build', 'node_modules', 'drivers', 'cmsis', 'middlewares', 'third_party',
  'thirdparty', 'vendor', 'lib', 'libs', 'examples', 'demo', 'docs', 'out', 'dist',
])

const PARAMS = [
  ['底盘长 L', /\bL_chassis\s+([0-9.]+f?)/],
  ['底盘宽 W', /\bW_chassis\s+([0-9.]+f?)/],
  ['轮半径 R', /\bR_wheel\s+([0-9.]+f?)/],
  ['编码器 CPR', /\bENC_CPR\s+\(?\s*([0-9]+u?\s*\*\s*[0-9]+u?)/],
  ['编码器线数', /\bMOTOR_ENC_LINES\s+([0-9]+u?)/],
  ['减速比', /\bMOTOR_GEAR_RATIO\s+([0-9]+u?)/],
  ['麦轮布局', /\bMEC_WHEEL_LAYOUT_X\s+([01])/],
  ['里程计比例', /\bODOM_SCALE\s+([0-9.]+f?)/],
  ['位置环 Kp', /\bPOS_KP\s+([0-9.]+f?)/],
  ['位置环速度限幅', /\bPOS_VMAX\s+([0-9.]+f?)/],
  ['位置到达死区', /\bPOS_DEADBAND_M\s+([0-9.]+f?)/],
  ['航向到达死区', /\bPOS_TH_DEADBAND\s+([0-9.]+f?)/],
  ['航向 Kp', /\byaw_kp_base\s*=\s*([0-9.]+f?)|#define\s+YAW_KP\s+([0-9.]+f?)/],
  ['零速判定', /\bWHEEL_IDLE_RPM\s+([0-9.]+f?)/],
  ['位置锁死区', /\bHOLD_DEADBAND_CNT\s+([0-9.]+f?)/],
  ['速度前馈基值', /\bMO_FF_BASE\s+([0-9.]+f?)/],
  ['速度前馈斜率', /\bMO_FF_GAIN\s+([0-9.]+f?)/],
  ['速率环 Kp', /\bRATE_KP\s+([0-9.]+f?)/],
  ['速率环 Ki', /\bRATE_KI\s+([0-9.]+f?)/],
  ['速率反馈低通', /\bRATE_LPF_ALPHA\s+([0-9.]+f?)/],
]

/** 每个电机一项的宏，用来数电机个数并给出底层资源 */
const MOTOR_DEF = [
  ['PWM A', /\bMO(\d+)_PWM_A\b/g],
  ['PWM B', /\bMO(\d+)_PWM_B\b/g],
  ['编码器', /\bEncoder_TIM_(\d+)\b/g],
]

/** 自动闭环调试需要工程暴露的能力 */
const INTERFACES = [
  {
    id: 'target',
    name: '逐电机目标速度接口',
    why: '台架要能给「某一个电机」单独下发目标转速/位置',
    re: [
      /Mo_PID\s*\[\s*\w+\s*\]\s*\.?\s*Target\s*=/,
      /Mo_Set(Target|Speed|Rpm)/,
      /Motor_SetTarget/,
      /Mo_PID_Speed_Control\w*\s*\(/,          // RC27_BR：Mo_PID_Speed_Control_DJI(..., chassis_id[i], target, ...)
      /\b\w*Speed_Control\w*\s*\(/,            // 通用：xxx_Speed_Control(...)
      /\b(?:Motor|Mo|Wheel)_Set(?:Target|Speed|Rpm|Current)\w*\s*\(/,
    ],
  },
  {
    id: 'feedback',
    name: '逐电机实际速度反馈',
    why: '调参要把实测值读回来，否则只能看车跑',
    re: [
      /Mo_PID\s*\[\s*\w+\s*\]\s*\.?\s*Actual/,
      /Mo_Get(Actual|Speed|Rpm)/,
      /actual_f\s*\[/,
      /\.Actual\s*(?:\+=|=|;|,|\))/,            // RC27_BR：C620_stat[c][id-1].Speed.Actual += ...
      /\.Speed\.Actual\b/,
      /\b\w*(?:Get|Read)\w*(?:Actual|Speed|Rpm|Feedback)\w*\s*\(/i,
    ],
  },
  {
    id: 'telemetry',
    name: '遥测输出（串口/日志）',
    why: '阶跃响应、纹波、稳态误差都靠它量化',
    re: [
      /PID_\w*DBG\s*\(/,
      /snprintf\s*\([^)]*Actu?al/,
      /HAL_UART_Transmit\s*\(/,
      /\w*EncodeFeedback\w*\s*\(/,              // RC27_BR：Nav_EncodeFeedback(...)
      /\w*(?:SendTelemetry|Telemetry_Send|SendDebug)\w*\s*\(/i,
    ],
  },
  {
    id: 'gain',
    name: '在线改增益的接口',
    why: '不开机重烧就能扫参数；没有的话只能改常量重编译',
    re: [
      /\b0xBB\b/,
      /PID_Set(Gains|Param)/i,
      /SetPID/i,
      /\bKp\s*=\s*\(?float\)?/,
      /\bKi\s*=\s*\(?float\)?/,
      /\bSerial_ParsePID\w*\s*\(/i,
      // RC27_BR 的调参帧 0x55 0xAA + 3×int16：从帧里直接解析 Kp 高字节
      /\b(?:data|buf|rx)\s*\[\s*\w+\s*\+\s*2\s*\]\s*<<\s*8/,
    ],
  },
  {
    id: 'manual',
    name: '手动速度/自转指令通道',
    why: '航向环、速率环、位置环都要能单独给指令',
    re: [
      /UART_Data_Read/,
      /Frame_Parse/,
      /case\s+'w'/,
      /0xAA/,
      /\bNav_Feed\w*\s*\(/,                     // RC27_BR：AA55 + CRC8 的导航帧
    ],
  },
  {
    id: 'zero',
    name: '里程计/位姿清零入口',
    why: '每轮测试都要回到同一起点才好比较',
    re: [
      /OdomReset/, /ResetOdom/, /PosReset/, /GotoOrigin/,
      /\w*Odom\w*Reset\w*\s*\(/i,              // RC27_BR：Chassis_Odometry_Reset()
      /\w*Reset\w*Odom\w*\s*\(/i,
    ],
  },
]

function stripComments(text) {
  // 块注释按字符换成空格、保留换行 → 行号/偏移与原文件一致，数据链报告能指到准行
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, '')
}

/** 只保留路径末 3 段，报告更好读 */
function shortPath(f) {
  return f.split(/[\\/]/).slice(-3).join('/')
}

/** 只读浅层文件清单：根目录 + 常见子目录，用来判断构建/烧录链 */
async function listTop(dir) {
  const out = []
  for (const sub of ['', 'tools', 'cmake', 'scripts']) {
    const d = sub ? join(dir, sub) : dir
    const ents = await readdir(d).catch(() => [])
    for (const e of ents) out.push(sub ? `${sub}/${e}` : e)
  }
  // 构建产物一般在 build/<preset>/ 下，再往下看一层
  for (const preset of await readdir(join(dir, 'build')).catch(() => [])) {
    for (const e of await readdir(join(dir, 'build', preset)).catch(() => [])) {
      out.push(`build/${preset}/${e}`)
    }
  }
  return out
}

/**
 * 调试通道：有串口就走在线调参；没有串口时给出「改常量烧录」与「改代码」
 * 两条路，并判断工程有没有构建 / 烧录链。
 */
function detectChannels(interfaces, projectFiles, protocol) {
  const has = (re) => projectFiles.some((f) => re.test(f))
  const serial = Boolean(
    interfaces.find((i) => i.id === 'telemetry')?.ok && interfaces.find((i) => i.id === 'gain')?.ok,
  )
  // 有遥测 + 有在线改增益接口，但工程用的不是默认 AA/BB 协议 → 不能直接走在线调参
  const protocolMismatch = serial && protocol?.matchesDefault === false
  const build = has(/CMakeLists\.txt|CMakePresets\.json|Makefile|platformio\.ini/i)
  const flashCfg = projectFiles.find((f) => /\.cfg$/i.test(f) && /openocd|wldbg|jlink|daplink|stlink/i.test(f)) ?? null
  const linker = has(/\.ld$/i)
  const hex = projectFiles.find((f) => /\.hex$/i.test(f)) ?? null
  const preset = projectFiles.find((f) => /CMakePresets\.json$/i.test(f)) ? 'Debug' : null
  return { serial, protocolMismatch, build, flashCfg, linker, hex, preset, files: projectFiles }
}

/**
 * 渲染「没有串口调试接口怎么办」的三条路
 */
export function renderChannels(p) {
  const c = p.channels
  const need = p.interfaces.filter((i) => !i.ok)
  const out = ['## 调试通道（没有串口调试接口时怎么办）', '']

  out.push(
    '| 通道 | 前提 | 每轮成本 | 说明 |',
    '| --- | --- | --- | --- |',
    `| **A 在线调参（串口）** | 遥测 + 在线改增益 | 秒级 | ${c.serial ? (c.protocolMismatch ? '⚠️ 有遥测、有在线改增益接口，但工程用的不是默认 AA/BB 协议——需要把实际帧格式告诉我 / 填进 `protocol.js` 才能自动下发' : '✅ 本工程可用：AA/BB 帧直接改参数、回读遥测，`stage=chart` / `stage=trial` 直接跑') : '❌ 本工程缺遥测或在线改增益接口'} |`,
    `| **B 改常量 + 重新烧录** | 参数是编译期常量 + 有构建/烧录链 | 1–3 分钟/轮 | ${c.build ? (c.flashCfg || c.hex ? '✅ 本工程可走：改 `#define` → 重编译 → 烧录 → 采集' : '⚠️ 有构建链，但没找到烧录配置/产物，需补烧录命令') : '❌ 没识别到构建系统'} |`,
    `| **C 改代码加接口** | 缺遥测/改增益/清零等接口 | 一次性 + 之后秒级 | 先出「修改建议报告」并等你同意，再动代码（只增不改） |`,
    '',
  )

  if (need.length) {
    out.push(`本工程缺 ${need.length} 项接口：${need.map((i) => i.name).join('、')}。`, '')
    out.push(`**结论：只能走 B 或 C。** 想快就用 B（每轮烧一次）；想长期好用就用 C（加一次接口，之后都走 A）。`, '')
  } else {
    out.push('本工程接口齐备，默认走 A；只有在你要求「不改工程、只烧常量」时才有必要用 B。', '')
    if (c.protocolMismatch) {
      out.push('> ⚠️ 但工程不是默认 AA/BB 协议（上面协议对照已标注）——自动下发前需要先把实际帧格式填进 `protocol.js`，否则只能走 B（改常量重编译）。', '')
    }
  }

  if (c.build) {
    const preset = c.preset ? `--preset ${c.preset}` : ''
    out.push(
      '### B 的具体走法（每轮）',
      '',
      '```',
      '1) 改常量（只动参数，不改逻辑）',
      '2) cmake --build build/Debug            # 或 cmake ' + preset + ' && cmake --build build/Debug',
      c.flashCfg
        ? `3) openocd -f ${c.flashCfg} -c "program ${c.hex ?? 'build/Debug/<target>.hex'} verify reset exit"`
        : '3) 用你的调试器烧录（J-Link / ST-Link / pyOCD）',
      '4) 重新采集 → chassis_tune stage=chart',
      '```',
      '',
      '> 代价：每轮要重烧；RAM 里在线改的增益会丢；参数必须是编译期常量。',
      '',
    )
  }

  out.push(
    '### C 的具体走法',
    '',
    '1. 我给出「修改建议报告」：现象与证据 → 文件:函数 → 改法（只增不改）→ 风险与是否要重烧',
    '2. 你同意后才改代码',
    '3. 加完接口后回到 A，之后每轮秒级',
    '',
    '> 铁律不变：能靠参数解决的，不烧代码；必须烧代码/改代码的，先报告再动手。',
  )
  return out.join('\n')
}

async function collectSources(dir, acc = [], depth = 0) {
  if (depth > 6 || acc.length >= MAX_FILES) return acc
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return acc
  }
  for (const e of entries) {
    if (acc.length >= MAX_FILES) break
    if (e.name.startsWith('.')) continue
    if (e.isDirectory() && SKIP_DIRS.has(e.name.toLowerCase())) continue
    const full = join(dir, e.name)
    if (e.isDirectory()) await collectSources(full, acc, depth + 1)
    else if (SOURCE_EXT.has(extname(e.name).toLowerCase())) acc.push(full)
  }
  return acc
}

/** 读取工程所有源码（去注释、限预算）。files 必须已排序 */
async function loadSourcesFrom(files) {
  const out = []
  let budget = MAX_BYTES
  for (const f of files) {
    if (budget <= 0) break
    let text
    try {
      text = await readFile(f, 'utf8')
    } catch {
      continue
    }
    budget -= text.length
    if (text.length > MAX_FILE_CHARS) text = text.slice(0, MAX_FILE_CHARS)
    out.push({ file: shortPath(f), text, code: stripComments(text) })
  }
  return { files: files.length, sources: out }
}

/* --------------------------------------------------------------------------
 * 扫描缓存：同一个工程只全量扫描一次。
 * 指纹 = 所有源文件的 (路径, mtimeMs, size)；文件没动就直接复用上次结果，
 * 有任何一个源文件改动（mtime/大小变了，或增删了文件）就自动重扫。
 * 工作流程里改了固件 → 下次 probeProject 自己会发现，不用手动清缓存。
 * ------------------------------------------------------------------------ */
const probeCache = new Map()

/** 手动清缓存（不需要通常；文件变动会自动失效）。传 dir 只清一个工程 */
export function clearProbeCache(dir) {
  if (dir) probeCache.delete(resolve(String(dir)))
  else probeCache.clear()
}

async function sourceFingerprint(files) {
  const parts = []
  for (const f of files) {
    const st = await stat(f).catch(() => null)
    if (st) parts.push(`${f}:${st.mtimeMs}:${st.size}`)
  }
  return parts.join('\n')
}

function firstMatch(sources, res) {
  for (const s of sources) {
    for (const re of res) {
      const m = re.exec(s.code)
      if (m) {
        // 连带命中行一起给出，报告里能看到「凭什么说这项接口存在」
        const lineStart = s.code.lastIndexOf('\n', m.index) + 1
        const lineEnd = s.code.indexOf('\n', m.index)
        const line = s.code.slice(lineStart, lineEnd < 0 ? undefined : lineEnd).trim()
        return { file: s.file, snippet: (line || m[0]).slice(0, 90) }
      }
    }
  }
  return null
}

/* --------------------------------------------------------------------------
 * 底盘类型判定：看「谁真的被调用」，而不是数关键词
 *
 * 老实现把去注释后的源码拼成一个大字符串，按关键词出现次数投票。多底盘
 * 代码库里这会认错——真实案例：RoboMaster 类的 RC27_BR 工程实际调用
 * `MecSolve(vx, vy, omega, rpm)`（麦轮），但目录里还留着一份没接线的
 * `Swerve_Solve.h`，里面 29 个 `SWERVE_*` 宏把 swerve 的词频顶到 30，
 * 压过 mecanum 的 8，于是麦轮工程被判定成舵轮。
 *
 * 现在的打分：
 *   ×10  解算函数在别处被**调用**（最强证据：控制链路真的在用）
 *   ×2   解算函数的定义/声明（solver 自己的文件）
 *   ×0.1 只是词里带关键词（宏定义、标识符、字符串字面量）
 * 只含 #include 的空壳 .c 视为未接线，不参与「调用/定义」计分。
 * ------------------------------------------------------------------------ */
const CHASSIS_EVIDENCE = {
  mecanum: {
    call: /\b(?:MecSolve|Mecanum[A-Za-z]*Solve|mecanum_(?:solve|calc|calculate|ik|inverse|kinematics)|Mecanum_Analysis)\s*\(/gi,
    word: /mecanum|mec_wheel|mecsolve|roller|麦轮/gi,
  },
  swerve: {
    call: /\b(?:Swerve[A-Za-z]*_(?:Solve|Calc|Calculate|IK|Inverse|Drive)|SwerveSolve|swerve_(?:solve|calc|calculate|ik|inverse|kinematics))\s*\(/gi,
    word: /swerve|steer_module|module_angle|舵轮/gi,
  },
  ackermann: {
    call: /\b(?:Ackermann[A-Za-z]*_(?:Solve|Calc|Calculate|IK)|AckermannSolve|ackermann_(?:solve|calc|calculate|steer|ik))\s*\(/gi,
    word: /ackermann|steer_angle|l_wb|阿克曼/gi,
  },
  diff: {
    call: /\b(?:Diff[A-Za-z]*_(?:Solve|Calc|Calculate|IK|Drive)|DiffSolve|diff_(?:solve|drive|calc|calculate|ik))\s*\(/gi,
    word: /differential|diff_drive|wheel_base|差速/gi,
  },
}

/** 粗略判断底盘类型：返回 { id, ranked, ambiguous } */
function inferChassis(sources) {
  const out = {}
  for (const id of Object.keys(CHASSIS_EVIDENCE)) {
    out[id] = { id, callSites: [], defSites: [], wordHits: 0, score: 0 }
  }
  for (const s of sources) {
    const lines = s.code.split('\n')
    // 只有 #include / 头文件保护宏的 .c 是空壳 → 视为未接线
    const isShell = /\.[cC]$/.test(s.file) &&
      !lines.some((l) => l.trim() && !/^\s*#\s*(include|ifndef|define|endif|ifdef)\b/.test(l))
    for (const [id, def] of Object.entries(CHASSIS_EVIDENCE)) {
      const r = out[id]
      r.wordHits += (s.code.match(new RegExp(def.word.source, 'gi')) ?? []).length
      if (isShell) continue
      const re = new RegExp(def.call.source, 'gi')
      let m
      while ((m = re.exec(s.code))) {
        const before = s.code.slice(Math.max(0, m.index - 60), m.index)
        // 前面是返回类型 → 这是定义/声明，不是调用点
        const isDecl = /\b(?:void|int|float|double|bool|static|inline|extern|uint\d+_t|int\d+_t|struct|const)\b[^\n;{}]*$/.test(before)
        if (isDecl) {
          if (r.defSites.length < 4 && !r.defSites.includes(s.file)) r.defSites.push(s.file)
        } else if (!r.callSites.includes(s.file)) r.callSites.push(s.file)
      }
    }
  }
  for (const r of Object.values(out)) {
    r.score = r.callSites.length * 10 + r.defSites.length * 2 + r.wordHits * 0.1
  }
  const ranked = Object.values(out).sort((a, b) => b.score - a.score)
  const best = ranked[0]
  const second = ranked[1]
  const ambiguous = Boolean(best && second && second.score > 0 && second.score >= best.score * 0.35)
  return { id: best && best.score > 0 ? best.id : null, ranked, ambiguous }
}

/**
 * 电机角色推断（drive / steer）：扫一次源码，给出每个电机的角色 + 依据 + 置信度。
 *
 * 依据分层：
 *   高：底盘类型本身没有转向机构（麦轮 / 差速）→ 全部驱动
 *   中：舵轮 / 阿克曼，从源码找到「每模块一份」的转向线索：
 *        · SWERVE_RUDDER_*_LF / STEER_*_1 这类带方位/序号的宏
 *        · steer_id[] / rudder_ids[N] = {…} 这样的 ID 数组（按元素个数）
 *        → 按「驱动在前、转向在后」的常见编号排布填角色（这是假设，需用户核对）
 *   待确认：判定是舵轮/阿克曼但源码里找不到可数的转向线索 → unknown
 */
function inferMotorRoles(sources, chassisLikely, motorCount) {
  const roles = new Array(motorCount).fill('drive')
  if (chassisLikely !== 'swerve' && chassisLikely !== 'ackermann') {
    return {
      roles,
      confidence: 'high',
      basis: `底盘类型 ${chassisLikely ?? '未判定'} 没有转向机构 → 全部为驱动电机`,
    }
  }
  const all = sources.map((s) => s.code).join('\n')
  const clue = /steer|rudder/i
  // ① 方位/序号后缀：SWERVE_RUDDER_DIR_LF、SWERVE_ZERO_LF_DEG、STEER_MOTOR_1 …
  //    （先取完整标识符，再从标识符尾巴取 LF/RF/… 或 _1.._8；不要在整段文本上直接匹配后缀，
  //      否则正则会把 "SWERVE_RUDDER_DIR_LF 1" 末尾的数值 1 当成序号）
  const suffixes = new Set()
  for (const m of all.matchAll(/\b\w*(?:steer|rudder|swerve)\w*\b/gi)) {
    const tok = m[0].toUpperCase()
    const cmp = tok.match(/_(LF|RF|LB|RB|FL|FR|BL|BR)(?:_|$)/)
    if (cmp) { suffixes.add(cmp[1]); continue }
    const num = tok.match(/_([1-8])(?:_|$)/)
    if (num) suffixes.add(num[1])
  }
  // ② 转向 ID / 电机表的数组
  let arrCount = 0
  let arrName = ''
  for (const m of all.matchAll(/\b\w*(?:steer|rudder)\w*\s*\[\s*[^\]]*\]\s*=\s*\{([^}]*)\}/gi)) {
    const k = m[1].split(',').filter((x) => x.trim()).length
    if (k > arrCount) { arrCount = k; arrName = m[0].slice(0, 40) }
  }
  // ③ 转向函数（仅作线索展示，不能直接当电机数）
  const steerFns = [...new Set([...all.matchAll(/\b(\w*(?:steer|rudder)\w*)\s*\(/gi)].map((m) => m[1]))].slice(0, 4)

  const steerCount = Math.max(suffixes.size, arrCount)
  const clueTxt = [
    suffixes.size ? `${suffixes.size} 个方位/序号线索（${[...suffixes].sort().join(' ')})` : '',
    arrCount ? `ID 数组长度 ${arrCount}（${arrName}）` : '',
    steerFns.length ? `转向函数 ${steerFns.join('、')}` : '',
  ].filter(Boolean).join('；')

  if (steerCount > 0 && steerCount * 2 <= motorCount) {
    // 常见编号：前一半驱动、后一半转向。这是排布假设，报告里会标注「请核对」
    for (let i = motorCount - steerCount; i < motorCount; i++) roles[i] = 'steer'
    return {
      roles,
      confidence: 'medium',
      basis: `转向线索：${clueTxt} → 按常见编号假定 M${motorCount - steerCount + 1}~M${motorCount} 为转向、其余为驱动（**编号假设，请核对**）`,
      steerCount,
    }
  }
  return {
    roles: new Array(motorCount).fill('unknown'),
    confidence: 'low',
    basis: clueTxt ? `转向线索：${clueTxt}，但与电机数（${motorCount}）对不上，无法定出角色` : `判定为 ${chassisLikely}，但源码里没找到可数的转向线索（rudder/steer 的方位宏或 ID 数组）`,
    steerCount: 0,
  }
}

/**
 * 应用工程档案 chassis-tune.json：人工确认过的事实优先于自动推断。
 * 档案由 stage=facts 写入（见 index.js）。
 */
function applyProfile(result, profile) {
  if (!profile || typeof profile !== 'object') return
  const applied = []
  if (typeof profile.chassis === 'string' && profile.chassis) {
    result.chassisLikely = profile.chassis
    applied.push(`chassis=${profile.chassis}`)
  }
  if (Array.isArray(profile.motors) && profile.motors.length) {
    result.roles = profile.motors.map((r) => (typeof r === 'string' ? r : (r && r.role) || 'unknown'))
    result.roleInfo = { roles: result.roles, confidence: 'profile', basis: '来自工程档案 chassis-tune.json（人工确认过）' }
    applied.push('motors')
  }
  if (profile.protocol && typeof profile.protocol === 'object') {
    result.protocol = { ...result.protocol, ...profile.protocol }
    applied.push('protocol')
  }
  if (profile.limits && typeof profile.limits === 'object') {
    result.limits = profile.limits
    applied.push('limits')
  }
  result.profile = { present: true, file: 'chassis-tune.json', applied, notes: profile.notes || null }
}

/**
 * 测速量化台阶：一个编码器计数对应多少 RPM。
 *   rpmStep = 60 / (测速窗口(s) × 每圈计数)
 * 能从工程参数里算出来才算（ENC_CPR 或 线数×减速比 + 测速窗口宏），算不出返回 null。
 */
function detectResolution(sources, params) {
  try {
    let cpr = null
    const cprTxt = params.get('编码器 CPR')?.value
    if (cprTxt) {
      const m = cprTxt.replace(/[uUfF]/g, '').match(/(\d+)\s*\*\s*(\d+)/)
      if (m) cpr = Number(m[1]) * Number(m[2])
    }
    if (!cpr) {
      const lines = Number(params.get('编码器线数')?.value)
      const gear = Number(params.get('减速比')?.value)
      if (Number.isFinite(lines) && Number.isFinite(gear) && lines > 0 && gear > 0) cpr = lines * gear
    }
    if (!cpr) return null
    const all = sources.map((s) => s.code).join('\n')
    const wm = /(?:APP_TELEM_PERIOD_MS|TELEM_PERIOD_MS|SPEED_WINDOW_MS|VEL_WINDOW_MS|SPEED_PERIOD_MS)\s+(\d+)U?/.exec(all)
      || /\bspd_acc\s*>=\s*(\d+)U?/.exec(all)
    if (!wm) return null
    const winMs = Number(wm[1])
    if (!(winMs > 0)) return null
    return { cpr, windowMs: winMs, rpmStep: 60 / ((winMs / 1000) * cpr) }
  } catch {
    return null
  }
}

/**
 * 探测工程：电机清单 + 接口就绪度 + 底盘初判
 */
export async function probeProject(dir, opts = {}) {
  const key = resolve(dir)
  const fileList = (await collectSources(dir)).sort()
  const profilePath = join(key, 'chassis-tune.json')
  const profileStat = await stat(profilePath).catch(() => null)
  // 档案文件也算进指纹：改了档案（人工纠正）→ 缓存自动失效重扫
  const sig = `${await sourceFingerprint(fileList)}\n#profile:${profileStat ? `${profileStat.mtimeMs}:${profileStat.size}` : 'none'}`
  const cached = probeCache.get(key)
  if (!opts.force && cached && cached.sig === sig) {
    return { ...cached.result, scan: { ...cached.result.scan, reused: true } }
  }
  const { files, sources } = await loadSourcesFrom(fileList)
  const all = sources.map((s) => s.code).join('\n')

  // ---- 参数 ----
  const params = new Map()
  for (const s of sources) {
    for (const [label, re] of PARAMS) {
      if (params.has(label)) continue
      const m = re.exec(s.code)
      if (m) params.set(label, { value: (m[1] ?? m[2] ?? '').replace(/f$/, '').replace(/u$/, '').trim(), file: s.file })
    }
  }

  // ---- 电机数量与底层资源 ----
  const motorCount = (() => {
    const m = /\bMo_number\s+(\d+)/.exec(all) || /\bCHASSIS_MOTOR_NUM\s+(\d+)/.exec(all)
    if (m) return Number(m[1])
    let n = 0
    for (const [, re] of MOTOR_DEF) {
      for (const s of sources) {
        const g = new RegExp(re.source, 'g')
        let x
        while ((x = g.exec(s.code))) n = Math.max(n, Number(x[1]))
      }
    }
    return n
  })()

  const motors = []
  for (let i = 1; i <= motorCount; i++) {
    const find = (re) => {
      for (const s of sources) {
        const g = new RegExp(re.source.replace('(\\d+)', String(i)), 'g')
        const m = g.exec(s.code)
        if (m) return s.file
      }
      return null
    }
    motors.push({
      index: i,
      pwmA: find(/\bMO(\d+)_PWM_A\b/),
      pwmB: find(/\bMO(\d+)_PWM_B\b/),
      encoder: find(/\bEncoder_TIM_(\d+)\b/),
    })
  }

  // ---- 底盘与角色推断 ----
  const inf = inferChassis(sources)
  const rawChassis = inf.id
  // inferChassis 只分到 "diff"，这里按电机数落到两轮 / 四轮
  const chassisLikely = rawChassis === 'diff'
    ? (motorCount >= 4 ? 'diff-4wheel' : 'diff-2wheel')
    : rawChassis
  // 大小写不敏感，并且认舵轮常用的 rudder（SWERVE_RUDDER_*）。
  // 只有判定为舵轮 / 阿克曼时才算「有转向电机」——别的底盘里留着没接线的
  // swerve 头文件也会出现 rudder 字样，不能因此说麦轮车有转向电机。
  const hasSteer = (chassisLikely === 'swerve' || chassisLikely === 'ackermann') &&
    /steer|rudder|module_angle|舵轮|转向/i.test(all)
  // 电机角色：按底盘类型 + 转向线索推断，附依据与置信度（在报告里列给用户核对）
  const roleInfo = inferMotorRoles(sources, chassisLikely, motorCount)
  const roles = roleInfo.roles

  // ---- 接口就绪度 ----
  const interfaces = INTERFACES.map((it) => {
    const hit = firstMatch(sources, it.re)
    return {
      id: it.id,
      name: it.name,
      why: it.why,
      ok: Boolean(hit),
      file: hit?.file ?? null,
      snippet: hit?.snippet ?? null,
    }
  })

  const protocol = checkProtocol(sources)
  const result = {
    files,
    params,
    motors,
    roles,
    roleInfo,
    chassisLikely,
    chassisEvidence: inf,
    interfaces,
    hasSteer,
    channels: detectChannels(interfaces, await listTop(dir), protocol),
    protocol,
    serialChain: traceSerialChain(sources),
    resolution: detectResolution(sources, params),
    profile: { present: false },
    scan: { files, reused: false, at: Date.now() },
  }
  // ---- 工程档案（人工确认过的事实）优先于上面的自动推断 ----
  const prof = await readFile(profilePath, 'utf8').catch(() => null)
  if (prof) {
    try {
      applyProfile(result, JSON.parse(prof))
    } catch (e) {
      result.profile = { present: false, error: e.message }
    }
  }
  probeCache.set(key, { sig, result })
  return result
}

/**
 * 按协议描述对照工程实现：哪些帧/索引存在，哪些是缺的可选扩展
 */
function checkProtocol(sources) {
  const all = sources.map((s) => s.code)
  const present = (res) => res.some((re) => all.some((t) => re.test(t)))
  // 默认协议 chassis-pid-v1 的标志：`buf[0] == 0xAA && buf[1] == 0x55` 的 8 字节 int16 帧解析。
  // 只出现 0xAA / 0x55 这两个字节不算——别的协议（0x55 0xAA 调参帧、AA55+CRC8 的
  // 12 字节 float 负载帧）也带它们，旧实现因此把自定义协议说成「速度指令帧 ✅」。
  const joined = all.join('\n')
  const matchesDefault = /0xAA\s*&&\s*\w+\[\s*\w+\s*\]\s*==\s*0x55/.test(joined)

  const commands = DEFAULT_PROTOCOL.commands.map((c) => ({
    id: c.id,
    name: c.name,
    frame: c.frame,
    ok: present(c.detect),
  }))
  const telemetry = DEFAULT_PROTOCOL.telemetry.map((t) => ({
    id: t.id,
    name: t.name,
    ok: present(t.detect),
  }))

  // 工程实际实现了 BB 帧的哪些索引
  const indices = new Set()
  for (const t of all) {
    const g = /buf\[2\]\s*==\s*(\d+)/g
    let m
    while ((m = g.exec(t))) indices.add(Number(m[1]))
    // `buf[2] < 5` 这类范围写法覆盖 1~4 号电机
    if (/buf\[2\]\s*<\s*5/.test(t)) { indices.add(1); indices.add(2); indices.add(3); indices.add(4) }
  }

  const gainSpec = DEFAULT_PROTOCOL.commands.find((c) => c.id === 'gain')
  const missingExt = (gainSpec?.indices ?? [])
    .filter((i) => typeof i.idx === 'number' && i.idx >= 6 && !indices.has(i.idx))
    .map((i) => ({ idx: i.idx, target: i.target }))

  return { commands, telemetry, indices: [...indices].sort((a, b) => a - b), missingExt, matchesDefault }
}

/* --------------------------------------------------------------------------
 * 串口数据链：收到的字节 → 解析函数 → 写入了哪些变量 → 这些变量在哪被消费
 * ------------------------------------------------------------------------ */

const CONTROL_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'do', 'else', 'sizeof', 'return'])

function lineOf(code, index) {
  let n = 1
  for (let i = 0; i < index && i < code.length; i++) if (code[i] === '\n') n++
  return n
}

/** 找函数定义并取出函数体（大括号配对）。启发式：够用来定位「哪个函数在做解析」 */
function listFunctions(code) {
  const out = []
  const re = /(^|\n)[ \t]*(?:static\s+|inline\s+|extern\s+)*[A-Za-z_][\w \t\*]*?\b([A-Za-z_]\w*)\s*\(([^;{}]*)\)\s*\{/g
  let m
  while ((m = re.exec(code))) {
    const name = m[2]
    if (CONTROL_KEYWORDS.has(name)) continue
    const open = code.indexOf('{', m.index + m[1].length)
    if (open < 0) continue
    let depth = 0
    let i = open
    for (; i < code.length; i++) {
      if (code[i] === '{') depth++
      else if (code[i] === '}') { depth--; if (depth === 0) break }
    }
    if (i >= code.length) break
    out.push({ name, params: m[3], start: m.index + m[1].length, open, end: i, body: code.slice(open, i + 1) })
    re.lastIndex = i + 1
  }
  return out
}

/** 从函数体里提取「带成员/下标的赋值目标」：Chassis_ST.Vx、Mo_PID[i].Kp、cmd->vx … */
function assignmentTargets(body) {
  const out = []
  const seen = new Set()
  const re = /([A-Za-z_]\w*)((?:\s*(?:\[[^\]]*\]|\.\s*[A-Za-z_]\w*|->\s*[A-Za-z_]\w*))+)\s*(?:<<=|>>=|\+=|-=|\*=|%=|&=|\|=|\^=|=)(?!=)/g
  let m
  while ((m = re.exec(body))) {
    const root = m[1]
    if (CONTROL_KEYWORDS.has(root)) continue
    const path = (m[1] + m[2]).replace(/\s+/g, '')
    if (seen.has(path)) continue
    seen.add(path)
    out.push({ root, path })
  }
  return out
}

/**
 * 追踪串口数据链（静态、启发式）：
 *  - 函数体里同时出现 AA 与 55（或 BB 与 66），且字节出现顺序对应帧头 → 收帧解析入口
 *  - 取它赋值的目标（带成员/下标的才算数据链上的写入；len/i 这类局部变量不算）
 *  - 再到其它文件/函数里找这些根变量被引用的位置（= 谁在消费）
 *
 * 这只是「链路证据」：能看出解析出来的值写给了谁、那个变量又被谁读；
 * 不能证明语义正确（比如写对了变量但算法用错了），最终还得看现象。
 */
function traceSerialChain(sources) {
  const fnsBySource = new Map(sources.map((o) => [o, listFunctions(o.code)]))
  const chains = []
  for (const s of sources) {
    for (const fn of fnsBySource.get(s)) {
      const b = fn.body
      const iAA = b.search(/0xAA/i); const i55 = b.search(/0x55/i)
      const iBB = b.search(/0xBB/i); const i66 = b.search(/0x66/i)
      const kinds = []
      if (iAA >= 0 && i55 >= 0) kinds.push(iAA < i55 ? 'AA 55 帧' : '55 AA 帧')
      if (iBB >= 0 && i66 >= 0) kinds.push(iBB < i66 ? 'BB 66 帧' : '66 BB 帧')
      if (!kinds.length) continue
      const targets = assignmentTargets(b)
      // 剔除形参 / 局部变量（rx、cmd、zero[12]、values[3]…）：只有全局量、结构体成员才算「数据链上的写入」
      const params = new Set((fn.params || '').split(',').map((p) => (p.match(/([A-Za-z_]\w*)\s*$/) || [])[1]).filter(Boolean))
      const locals = new Set()
      for (const m of b.matchAll(/\b(?:uint\d+_t|int\d+_t|float|double|char|bool|int|long|short|struct\s+\w+)\s*\**\s*([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*(?:=|;|,)/g)) locals.add(m[1])
      const roots = [...new Set(targets.map((t) => t.root))].filter((r) => !params.has(r) && !locals.has(r))
      const consumers = []
      for (const root of roots) {
        let hits = 0
        const sample = []
        const fnHits = new Map()
        for (const other of sources) {
          const r = new RegExp(`\\b${root}\\b`, 'g')
          let mm
          if (other === s) {
            // 同一个文件里剔除解析函数自身再数：剩下的引用才算「后面有人用」
            const code = other.code.slice(0, fn.start) + other.code.slice(fn.end + 1)
            while ((mm = r.exec(code))) hits++
            continue
          }
          while ((mm = r.exec(other.code))) {
            hits++
            if (sample.length < 2) {
              const ls = other.code.lastIndexOf('\n', mm.index) + 1
              const le = other.code.indexOf('\n', mm.index)
              const line = other.code.slice(ls, le < 0 ? undefined : le).trim()
              if (line && !sample.some((x) => x.line === line)) sample.push({ file: other.file, line: line.slice(0, 90) })
            }
            const enc = fnsBySource.get(other).find((f) => mm.index >= f.start && mm.index <= f.end)
            if (enc) fnHits.set(enc.name, (fnHits.get(enc.name) || 0) + 1)
          }
        }
        // 消费函数按引用次数排序，取最相关的几个；再看它们内部调了谁
        const consumerFns = [...fnHits.entries()].sort((a, b) => b[1] - a[1]).map(([n]) => n)
        const downstream = []
        for (const cf of consumerFns.slice(0, 3)) {
          const f = [...fnsBySource.values()].flat().find((x) => x.name === cf)
          if (!f) continue
          const calls = /\b([A-Za-z_]\w*)\s*\(/g
          let cm
          while ((cm = calls.exec(f.body))) {
            const name = cm[1]
            if (!CONTROL_KEYWORDS.has(name) && name !== cf && !downstream.includes(name)) downstream.push(name)
          }
        }
        if (hits > 0) {
          consumers.push({
            root, hits, sample,
            consumerFns: consumerFns.slice(0, 3),
            downstream: downstream.slice(0, 12),
          })
        }
      }
      chains.push({
        kinds,
        fn: fn.name,
        file: s.file,
        line: lineOf(s.code, fn.start),
        writes: targets.filter((t) => roots.includes(t.root)).map((t) => t.path),
        consumers,
      })
    }
  }
  return chains
}

/* -------------------------------------------------------------------------- */

function table(rows, headers) {
  if (!rows.length) return '_（未识别到）_'
  return [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((r) => `| ${r.join(' | ')} |`),
  ].join('\n')
}

/**
 * 渲染探测报告 + 阶段选择菜单
 */
export function renderProbe(p, chassisList) {
  const ch = chassisList?.find((c) => c.id === p.chassisLikely)
  const out = []

  out.push('## 工程探测结果', '')
  out.push(`扫描了 **${p.files}** 个源文件${p.scan?.reused ? '（源码未变动，复用上次扫描缓存，未重新读文件）' : ''}。`)
  out.push('')
  out.push(`底盘初判：**${ch ? ch.zh : p.chassisLikely ?? '未识别'}**（按源码里的实际调用关系推断；多底盘代码库由调用点决胜）。`)
  if (p.profile?.present) {
    out.push('')
    out.push(`> 📒 已读取工程档案 \`${p.profile.file}\`（人工确认，优先于自动推断）：${(p.profile.applied || []).join('、')}${p.profile.notes ? `；备注：${p.profile.notes}` : ''}`)
  } else if (p.profile?.error) {
    out.push('')
    out.push(`> ⚠️ 工程档案 chassis-tune.json 解析失败：${p.profile.error}`)
  }

  // ---- 判定依据：让「为什么是这个底盘」可核查 ----
  const ce = p.chassisEvidence
  if (ce && ce.ranked) {
    const top = ce.ranked.find((r) => r.id === p.chassisLikely) ?? ce.ranked[0]
    if (top && top.score > 0) {
      const parts = []
      if (top.callSites?.length) parts.push(`解算函数被调用：${top.callSites.slice(0, 3).join('、')}`)
      if (top.defSites?.length) parts.push(`定义/声明：${top.defSites.slice(0, 2).join('、')}`)
      if (parts.length) out.push(`- 判定依据：${parts.join('；')}`)
    }
    const others = ce.ranked.filter((r) => r !== top && r.score > 0)
    for (const o of others) {
      out.push(`- 另有 ${o.id} 的代码痕迹（调用点 ${o.callSites?.length ?? 0}、定义/声明 ${o.defSites?.length ?? 0}、关键词 ${o.wordHits}）——没有调用点就不算在用`)
    }
    if (ce.ambiguous) {
      out.push('')
      out.push('> ⚠️ 扫描到多种底盘代码且差距不大。**如果上面判错了，直接告诉我实际是哪一种**（例如「这是舵轮」），后续按你说的来，不必信这次判定。')
    }
  }

  out.push('', `### 电机清单（识别到 ${p.motors.length} 个）`, '')
  out.push(
    table(
      p.motors.map((m, i) => [
        `M${m.index}`,
        m.pwmA ? '✓' : '—',
        m.pwmB ? '✓' : '—',
        m.encoder ? '✓' : '—',
        p.roles[i] === 'steer' ? '**转向**' : p.roles[i] === 'unknown' ? '**待确认**' : '驱动',
        p.roles[i] === 'steer' ? '需要（角度环）' : p.roles[i] === 'unknown' ? '需确认' : '不需要',
      ]),
      ['电机', 'PWM A', 'PWM B', '编码器', '推断功能', '定角度环'],
    ),
  )

  // 电机角色：推断依据 + 置信度，列出来让用户核对查证
  if (p.roleInfo) {
    const conf = { high: '高', medium: '中', low: '低' }[p.roleInfo.confidence] ?? p.roleInfo.confidence
    out.push('', `> **电机角色依据（置信度 ${conf}）**：${p.roleInfo.basis}`)
    out.push('> 这是扫描源码推断的，**请你核对**：哪个电机的角色不对，直接告诉我（例如「M5~M8 是转向电机」），我按你确认的来。')
  }

  const missing = p.interfaces.filter((i) => !i.ok)

  // ---- 串口协议对照 ----
  if (p.protocol) {
    const pf = p.protocol
    out.push('', '### 串口协议对照', '')
    if (pf.matchesDefault === false) {
      out.push(
        `> ⚠️ 没有检测到默认协议 \`${DEFAULT_PROTOCOL.name}\` 的解析分支（\`buf[0] == 0xAA && buf[1] == 0x55\` 这种 **8 字节 int16** 帧）。`,
        '> 工程里出现 0xAA / 0x55 不等于用了默认协议——自定义协议的帧头、CRC、调参帧都可能带这两个字节。',
        '> 插件**不会**按默认协议给这个工程下发 AA/BB 帧；要用自动调参，请把实际帧格式告诉我，或改 `protocol.js`。',
      )
    } else {
      out.push(`按默认协议 ${DEFAULT_PROTOCOL.name} 对照工程实现：`, '')
      out.push(
        table(
          [
            ...pf.commands.map((c) => [c.ok ? '✅' : '❌', c.name, `\`${c.frame}\``]),
            ...pf.telemetry.map((t) => [t.ok ? '✅' : '—', `回传：${t.name}`, '']),
          ],
          ['状态', '项', '帧'],
        ),
      )
    }
    if (pf.indices.length) {
      out.push('', `已实现的 BB 帧索引：${pf.indices.map((i) => `\`${i}\``).join('、')}。`)
    }
    if (pf.missingExt.length) {
      out.push('', '**缺的可选扩展**（不影响开调，补上能多自动一步）：', '')
      for (const e of pf.missingExt) out.push(`- 索引 \`${e.idx}\`：${e.target}`)
    }
  }

  // ---- 串口数据链：输入字节 → 解析函数 → 写入的变量 → 谁在消费 ----
  if (p.serialChain?.length) {
    out.push('', '### 串口数据链（收到的字节 → 解析函数 → 写入 → 谁在消费）', '')
    for (const c of p.serialChain) {
      out.push(`- **${c.kinds.join(' / ')}**：由 \`${c.fn}()\`（${c.file}:${c.line}）解析`)
      if (c.writes.length) out.push(`  - 写入：${c.writes.map((w) => `\`${w}\``).join('、')}`)
      for (const u of c.consumers) {
        out.push(`  - \`${u.root}\` 在别处被引用 ${u.hits} 次，例如：${u.sample.map((x) => `\`${x.line}\`（${x.file}）`).join('；')}`)
        if (u.consumerFns?.length) {
          out.push(`    - 消费函数：${u.consumerFns.join(' / ')}${u.downstream?.length ? ` → 内部调用：${u.downstream.join('、')}` : ''}`)
        }
      }
      if (!c.consumers.length) out.push('  - ⚠️ 写进去的变量在别处没有找到引用——解析了却没人用？')
    }
    out.push('')
    out.push('> 数据链是静态近似：能看出「解析出来的值写给了谁、那个变量又被谁读」，不能证明算法语义正确。')
  }

  out.push('', '### 自动调试接口就绪度', '')
  out.push(
    table(
      p.interfaces.map((i) => [
        i.ok ? '✅' : '❌',
        i.name,
        i.file
          ? `${i.file}${i.snippet ? `<br>\`${String(i.snippet).replace(/\|/g, '\\|')}\`` : ''}`
          : '未找到',
        i.why,
      ]),
      ['状态', '接口', '位置 / 命中的代码', '为什么需要'],
    ),
  )

  if (missing.length) {
    out.push('', '### 缺的接口（默认不改程序）', '')
    out.push(`缺少 ${missing.length} 项接口。**先别动代码**：能用现有指令 + 调参数间接完成的，就先这样调；`)
    out.push('确实补不出来、非改程序不可时，也要先出报告、等用户同意。')
    out.push('')
    for (const m of missing) out.push(`- **${m.name}** —— ${m.why}`)

    // 间接调参：调不了单个电机，但能通过机构（底盘）间接驱动它
    const noMotorTarget = missing.some((m) => m.id === 'target')
    const hasChassis = !missing.some((m) => m.id === 'manual')
    if (noMotorTarget && hasChassis) {
      out.push('')
      out.push('**注意：可以「间接调」但不能直接调。**')
      out.push('')
      out.push('工程没有单电机直控接口，但有底盘级速度指令。这意味着可以只让某一个轮子转，')
      out.push('由底盘其余轮子抵消——这仍然会带动整车、并引入机构耦合，**所以必须先问用户**：')
      out.push('')
      out.push('> 这个工程没有单个电机的直控接口。我可以用底盘间接驱动某一个轮子来调，')
      out.push('> 但车会被带着动、耦合会污染数据。你要我这样调，还是给工程补一个单电机直控接口？')
    }
    out.push('')
    out.push('确实必须改程序时，先给用户一份**修改建议报告**，等同意后再动手：')
    out.push('')
    out.push(table(
      [
        ['1', '现象与证据', '哪项接口缺、为什么现在调不了（附上面识别到的文件）'],
        ['2', '改动位置', '文件:函数，越具体越好，并标明是新增还是修改'],
        ['3', '改法', '只增不改：加接口、不动现有逻辑与调度'],
        ['4', '风险', '会不会影响既有行为、要不要重烧、怎么回滚'],
        ['5', '确认', '等用户明确同意，再开始改'],
      ],
      ['项', '内容', '要求'],
    ))
  } else {
    out.push('', '### 接口齐备', '', '这个工程已经具备自动调参所需的全部接口，可以直接开始。')
  }

  if (!p.profile?.present) {
    out.push('')
    out.push('> **确认后存档案**（换电脑/换会话也直接读）：把上面的底盘类型、电机角色确认或纠正后，存进工程根 `chassis-tune.json`：')
    out.push('> `chassis_tune(stage="facts", projectDir="…", facts=\'{"chassis":"' + (p.chassisLikely ?? '…') + '","motors":[' + p.roles.map((r) => `"${r}"`).join(',') + ']}\')`')
  }
  out.push('', '### 从哪一步开始？', '')
  out.push('请用户选一个（用 ask_user_question）：')
  out.push('')
  out.push(table(
    [
      ['A', '从头开始', '电机定速 → （需要角度的电机）定角度 → 航向 → 里程计 → 位置闭环，逐环验收'],
      ['B', '只调某一环', '直接指定某一环，跳过前面（前提：下层环已可用）'],
      ['C', '只调某个电机的前两环', '台架单独调一个电机的定速 + 定角度，不上整车'],
      ['D', '跳过定角度', '非转向电机（普通驱动轮）没有角度控制需求，直接跳过第 2 环'],
      ['E', '（可选）先看调参进度', '启动时问用户一句要不要看：哪个环、第几轮、上次判定、下一步 → `stage=session`（读 pid-tuning/logs/tune-loop-*.json）'],
    ],
    ['选项', '范围', '说明'],
  ))

  const steerCount = p.roles.filter((r) => r === 'steer').length
  const unknownRoles = p.roles.filter((r) => r === 'unknown').length
  out.push('')
  if (steerCount) {
    out.push(`本项目推断有 **${steerCount}** 个转向电机需要定角度环，其余 ${p.motors.length - steerCount} 个驱动电机可跳过。`)
  } else if (unknownRoles) {
    out.push(`这是**舵轮/阿克曼**类底盘：哪些电机是驱动、哪些是转向，源码里的编号排布说明不了——${unknownRoles} 个电机标成「待确认」。**请告诉我转向电机是哪几个**，再决定谁要定角度环。`)
  } else if (!p.motors.length) {
    out.push('**未识别到电机清单**（命名不在插件已知的模式里：PWM 的 `MO1_PWM_A` / `Mo_number`，CAN 的 `CHASSIS_MOTOR_NUM`）——请告诉我电机个数和哪些是转向电机，再决定谁要定角度环。')
  } else {
    out.push('本项目没有识别到转向电机——**全部电机都可以跳过定角度环**，除非你要做里程计精确校准。')
  }
  out.push('')
  out.push('> 用户选定后，再用 `chassis_tune` 的对应 `stage` 取该环节的具体方案。')

  return out.join('\n')
}

/** 参数渲染（复用） */
export function renderParams(p) {
  if (!p.params.size) return ''
  return [
    '### 当前参数',
    '',
    table([...p.params.entries()].map(([k, v]) => [k, `\`${v.value}\``, v.file]), ['参数', '当前值', '位置']),
  ].join('\n')
}
