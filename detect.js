/**
 * 工程探测：识别电机、底盘类型、以及自动闭环调试所需的接口是否齐备。
 *
 * 全部基于源码启发式判断，结论都带证据（文件路径），识别不准时由用户纠正。
 */

import { readFile, readdir } from 'node:fs/promises'
import { join, extname } from 'node:path'
import { DEFAULT_PROTOCOL } from './protocol.js'

const SOURCE_EXT = new Set(['.h', '.c', '.hpp', '.cpp', '.cc'])
const MAX_FILES = 400
const MAX_BYTES = 400 * 1024
const MAX_FILE_CHARS = 20000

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
    re: [/Mo_PID\s*\[\s*\w+\s*\]\s*\.?\s*Target\s*=/, /Mo_Set(Target|Speed|Rpm)/, /Motor_SetTarget/],
  },
  {
    id: 'feedback',
    name: '逐电机实际速度反馈',
    why: '调参要把实测值读回来，否则只能看车跑',
    re: [/Mo_PID\s*\[\s*\w+\s*\]\s*\.?\s*Actual/, /Mo_Get(Actual|Speed|Rpm)/, /actual_f\s*\[/],
  },
  {
    id: 'telemetry',
    name: '遥测输出（串口/日志）',
    why: '阶跃响应、纹波、稳态误差都靠它量化',
    re: [/PID_\w*DBG\s*\(/, /snprintf\s*\([^)]*Actu?al/, /HAL_UART_Transmit\s*\(/],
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
    ],
  },
  {
    id: 'manual',
    name: '手动速度/自转指令通道',
    why: '航向环、速率环、位置环都要能单独给指令',
    re: [/UART_Data_Read/, /Frame_Parse/, /case\s+'w'/, /0xAA/],
  },
  {
    id: 'zero',
    name: '里程计/位姿清零入口',
    why: '每轮测试都要回到同一起点才好比较',
    re: [/OdomReset/, /ResetOdom/, /PosReset/, /GotoOrigin/],
  },
]

function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ')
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
function detectChannels(interfaces, projectFiles) {
  const has = (re) => projectFiles.some((f) => re.test(f))
  const serial = Boolean(
    interfaces.find((i) => i.id === 'telemetry')?.ok && interfaces.find((i) => i.id === 'gain')?.ok,
  )
  const build = has(/CMakeLists\.txt|CMakePresets\.json|Makefile|platformio\.ini/i)
  const flashCfg = projectFiles.find((f) => /\.cfg$/i.test(f) && /openocd|wldbg|jlink|daplink|stlink/i.test(f)) ?? null
  const linker = has(/\.ld$/i)
  const hex = projectFiles.find((f) => /\.hex$/i.test(f)) ?? null
  const preset = projectFiles.find((f) => /CMakePresets\.json$/i.test(f)) ? 'Debug' : null
  return { serial, build, flashCfg, linker, hex, preset, files: projectFiles }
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
    `| **A 在线调参（串口）** | 遥测 + 在线改增益 | 秒级 | ${c.serial ? '✅ 本工程可用：AA/BB 帧直接改参数、回读遥测，`stage=chart` / `stage=trial` 直接跑' : '❌ 本工程缺遥测或在线改增益接口'} |`,
    `| **B 改常量 + 重新烧录** | 参数是编译期常量 + 有构建/烧录链 | 1–3 分钟/轮 | ${c.build ? (c.flashCfg || c.hex ? '✅ 本工程可走：改 `#define` → 重编译 → 烧录 → 采集' : '⚠️ 有构建链，但没找到烧录配置/产物，需补烧录命令') : '❌ 没识别到构建系统'} |`,
    `| **C 改代码加接口** | 缺遥测/改增益/清零等接口 | 一次性 + 之后秒级 | 先出「修改建议报告」并等你同意，再动代码（只增不改） |`,
    '',
  )

  if (need.length) {
    out.push(`本工程缺 ${need.length} 项接口：${need.map((i) => i.name).join('、')}。`, '')
    out.push(`**结论：只能走 B 或 C。** 想快就用 B（每轮烧一次）；想长期好用就用 C（加一次接口，之后都走 A）。`, '')
  } else {
    out.push('本工程接口齐备，默认走 A；只有在你要求「不改工程、只烧常量」时才有必要用 B。', '')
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

/** 读取工程所有源码（去注释、限预算） */
async function loadSources(dir) {
  const files = await collectSources(dir)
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

function firstMatch(sources, res) {
  for (const s of sources) {
    for (const re of res) {
      const m = re.exec(s.code)
      if (m) return { file: s.file, snippet: m[0].slice(0, 60) }
    }
  }
  return null
}

/** 粗略判断底盘类型 */
function inferChassis(all) {
  const score = { mecanum: 0, ackermann: 0, swerve: 0, diff: 0 }
  const hit = (re, key, w = 1) => {
    const m = all.match(re)
    if (m) score[key] += (m.length) * w
  }
  hit(/mecanum|mec_wheel|mecsolve|roller|麦轮/gi, 'mecanum', 2)
  hit(/ackermann|steer_angle|l_wb|阿克曼/gi, 'ackermann', 2)
  hit(/swerve|steer_module|module_angle|舵轮/gi, 'swerve', 2)
  hit(/differential|diff_drive|wheel_base|差速/gi, 'diff', 1)
  const best = Object.entries(score).sort((a, b) => b[1] - a[1])[0]
  return best && best[1] > 0 ? best[0] : null
}

/**
 * 探测工程：电机清单 + 接口就绪度 + 底盘初判
 */
export async function probeProject(dir) {
  const { files, sources } = await loadSources(dir)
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
    const m = /\bMo_number\s+(\d+)/.exec(all)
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
  const rawChassis = inferChassis(all)
  // inferChassis 只分到 "diff"，这里按电机数落到两轮 / 四轮
  const chassisLikely = rawChassis === 'diff'
    ? (motorCount >= 4 ? 'diff-4wheel' : 'diff-2wheel')
    : rawChassis
  const hasSteer = /steer|舵|module_angle|转向/.test(all)
  const roles = motors.map((m, i) => {
    if (chassisLikely === 'swerve' && hasSteer) {
      return i < Math.ceil(motorCount / 2) ? 'drive' : 'steer'
    }
    if (chassisLikely === 'ackermann' && hasSteer && i === motorCount) return 'steer'
    return 'drive'
  })

  // ---- 接口就绪度 ----
  const interfaces = INTERFACES.map((it) => {
    const hit = firstMatch(sources, it.re)
    return { id: it.id, name: it.name, why: it.why, ok: Boolean(hit), file: hit?.file ?? null }
  })

  return {
    files,
    params,
    motors,
    roles,
    chassisLikely,
    interfaces,
    hasSteer,
    channels: detectChannels(interfaces, await listTop(dir)),
    protocol: checkProtocol(sources),
  }
}

/**
 * 按协议描述对照工程实现：哪些帧/索引存在，哪些是缺的可选扩展
 */
function checkProtocol(sources) {
  const all = sources.map((s) => s.code)
  const present = (res) => res.some((re) => all.some((t) => re.test(t)))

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

  return { commands, telemetry, indices: [...indices].sort((a, b) => a - b), missingExt }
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
  out.push(`扫描了 **${p.files}** 个源文件。`)
  out.push('')
  out.push(`底盘初判：**${ch ? ch.zh : p.chassisLikely ?? '未识别'}**（按源码关键字推断，可能不准）。`)

  out.push('', `### 电机清单（识别到 ${p.motors.length} 个）`, '')
  out.push(
    table(
      p.motors.map((m, i) => [
        `M${m.index}`,
        m.pwmA ? '✓' : '—',
        m.pwmB ? '✓' : '—',
        m.encoder ? '✓' : '—',
        p.roles[i] === 'steer' ? '**转向**' : '驱动',
        p.roles[i] === 'steer' ? '需要（角度环）' : '不需要',
      ]),
      ['电机', 'PWM A', 'PWM B', '编码器', '推断功能', '定角度环'],
    ),
  )

  const missing = p.interfaces.filter((i) => !i.ok)

  // ---- 串口协议对照 ----
  if (p.protocol) {
    const pf = p.protocol
    out.push('', '### 串口协议对照', '')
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
    if (pf.indices.length) {
      out.push('', `已实现的 BB 帧索引：${pf.indices.map((i) => `\`${i}\``).join('、')}。`)
    }
    if (pf.missingExt.length) {
      out.push('', '**缺的可选扩展**（不影响开调，补上能多自动一步）：', '')
      for (const e of pf.missingExt) out.push(`- 索引 \`${e.idx}\`：${e.target}`)
    }
  }

  out.push('', '### 自动调试接口就绪度', '')
  out.push(
    table(
      p.interfaces.map((i) => [i.ok ? '✅' : '❌', i.name, i.file ?? '未找到', i.why]),
      ['状态', '接口', '位置', '为什么需要'],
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

  out.push('', '### 从哪一步开始？', '')
  out.push('请用户选一个（用 ask_user_question）：')
  out.push('')
  out.push(table(
    [
      ['A', '从头开始', '电机定速 → （需要角度的电机）定角度 → 航向 → 里程计 → 位置闭环，逐环验收'],
      ['B', '只调某一环', '直接指定某一环，跳过前面（前提：下层环已可用）'],
      ['C', '只调某个电机的前两环', '台架单独调一个电机的定速 + 定角度，不上整车'],
      ['D', '跳过定角度', '非转向电机（普通驱动轮）没有角度控制需求，直接跳过第 2 环'],
    ],
    ['选项', '范围', '说明'],
  ))

  const steerCount = p.roles.filter((r) => r === 'steer').length
  out.push('')
  if (steerCount) {
    out.push(`本项目推断有 **${steerCount}** 个转向电机需要定角度环，其余 ${p.motors.length - steerCount} 个驱动电机可跳过。`)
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
