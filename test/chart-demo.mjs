/**
 * 图表功能自测：不装插件也能跑。
 *
 *   node test/chart-demo.mjs [输出目录]
 *
 * 造两份「调前 / 调后」的固件遥测（含超调与纹波），依次走一遍
 * stage=chart（固件遥测 / 通用 CSV / FireWater / JSON / 多轮对比 / wheel 选择 / 默认出图目录）
 * 以及 stage=auto、指南、roadmap、protocol 的回归检查。
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply } from '../index.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT = process.argv[2] ?? join(HERE, 'out')

/** 假工程：有 CMakeLists.txt，图表应落到它的 pid-charts/ */
const PROJ = join(OUT, 'proj')
const DATA = join(PROJ, 'logs')
mkdirSync(DATA, { recursive: true })
writeFileSync(join(PROJ, 'CMakeLists.txt'), '# fake project marker\n')

let tool
apply({ effect: (fn) => fn(), tools: { register: (t) => { tool = t } } })
const run = (args) => tool.execute(args, { signal: { throwIfAborted() {} } })

const FIELDS = ['YawT', 'YawNow', 'pid_out', 'rate_damp', 'wz', 'T1', 'A1', 'T2', 'A2', 'T3', 'A3', 'T4', 'A4']
const DT = 0.03
const N = 240

/** 二阶欠阻尼阶跃响应 + 噪声 */
function resp(t, to, zeta, wn, noise) {
  const wd = wn * Math.sqrt(1 - zeta * zeta)
  const v = to - to * Math.exp(-zeta * wn * t) * (
    Math.cos(wd * t) + (zeta / Math.sqrt(1 - zeta * zeta)) * Math.sin(wd * t)
  )
  return v + (Math.random() - 0.5) * 2 * noise
}

/** 0.9 s 前静止，0.9 s 后阶跃；tune 越大越"调好了" */
function telemetry(tune) {
  const rows = []
  for (let i = 0; i < N; i++) {
    const t = i * DT
    const stepped = t >= 0.9
    const dt = t - 0.9
    const yawT = stepped ? 90 : 0
    const yawNow = stepped ? resp(dt, 90, 0.35 + tune * 0.3, 4 + tune * 2, 0.08) : 0
    const row = [yawT, yawNow, Math.sin(t * 1.7) * 8, Math.cos(t) * 0.3, 0]
    for (let w = 1; w <= 4; w++) {
      const target = stepped ? 100 - w * 5 : 0
      const act = stepped
        ? resp(dt, target, 0.4 + tune * 0.3 + w * 0.02, 8 + tune * 4 - w * 0.4, 0.4 + w * 0.05)
        : 0
      row.push(target, act)
    }
    rows.push(row)
  }
  return rows
}

const F = (v) => v.toFixed(3)

function writeFirmwareCsv(path, rows) {
  const lines = ['t_s,' + FIELDS.join(',')]
  rows.forEach((r, i) => lines.push([F(i * DT), ...r.map(F)].join(',')))
  writeFileSync(path, lines.join('\n') + '\n')
}

const before = join(DATA, 'wheel-m1-before.csv')
const after = join(DATA, 'wheel-m1-after.csv')
writeFirmwareCsv(before, telemetry(0))
writeFirmwareCsv(after, telemetry(1))

writeFileSync(join(DATA, 'generic.csv'), [
  't,target,actual',
  ...telemetry(1).map((r, i) => [F(i * DT), r[5], r[6]].join(',')),
].join('\n') + '\n')

writeFileSync(join(DATA, 'firewater.csv'),
  telemetry(1).map((r) => FIELDS.map((f, i) => `${f}:${F(r[i])}`).join(',')).join('\n') + '\n')

writeFileSync(join(DATA, 'tuned.json'), JSON.stringify({
  time: Array.from({ length: N }, (_, i) => Number(F(i * DT))),
  target: telemetry(1).map((r) => Number(F(r[5]))),
  actual: telemetry(1).map((r) => Number(F(r[6]))),
}))

const checks = []
const check = (name, ok, extra = '') => {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? ` — ${extra}` : ''}`)
}

/* ------------------------------------------------- 工具注册（API 兼容性） */

// 这条是回归检查：parameters 必须是被原样发给模型 API 的 object 根 JSON Schema。
// 传成「参数名 → 定义」的扁平对象会让每次 API 请求都被判 400（表现为连不上 API）。
check('parameters 是 object 根 JSON Schema', tool.parameters?.type === 'object')
check('required 是数组', Array.isArray(tool.parameters?.required))
check('required 只引用已声明参数', (tool.parameters?.required ?? []).every((k) => k in (tool.parameters?.properties ?? {})))
check('每个参数都有 type', Object.values(tool.parameters?.properties ?? {}).every((p) => typeof p?.type === 'string'))
check('output.schema 是 JSON Schema', tool.output?.schema?.type === 'string')
check('name 不是保留名', tool.name !== 'run_code')
check('新增参数已声明', ['loop', 'reset', 'nperseg', 'filterHz'].every((k) => k in tool.parameters.properties))

/* ---------------------------------------------------------------- 用例 */

const full = await run({
  stage: 'chart',
  dataFile: after,
  gains: 'Kp=0.32, Ki=0.02, Kd=0',
  title: '麦轮航向 + 四轮定速（调后）',
})
console.log('\n===== stage=chart：固件遥测 =====\n' + full)
const chartDir = join(PROJ, 'pid-tuning', 'charts')
check('输出含指标表', full.includes('| 稳态误差'))
check('输出含铁律提醒', full.includes('本轮只改参数'))
check('图表集中到工程根的 pid-tuning/charts/', existsSync(join(chartDir, 'wheel-m1-after-pid.svg')))
check('调参记录落在 pid-tuning/logs/', existsSync(join(PROJ, 'pid-tuning', 'logs', 'tune-log.csv')) && full.includes(join('pid-tuning', 'logs', 'tune-log.csv')))

const wheel2 = await run({ stage: 'chart', dataFile: after, wheel: '2' })
const wheel2Head = wheel2.split('### 最近几次调参')[0]
check('wheel=2 只出 M2 面板', wheel2Head.includes('M2 轮速') && !wheel2Head.includes('M3 轮速'))
check('wheel=2 的图不会覆盖全量图', existsSync(join(chartDir, 'wheel-m1-after-pid-M2.svg')))

const compare = await run({
  stage: 'chart',
  dataFile: `${before},${after}`,
  wheel: '1',
  gains: 'Kp=0.10 → 0.32',
  title: 'M1 调前 / 调后',
})
console.log('\n===== stage=chart：调前 / 调后对比 =====\n' + compare)
check('对比图含两个数据名', compare.includes('wheel-m1-before') && compare.includes('wheel-m1-after'))
check('对比指标按数据逐行', compare.includes('| wheel-m1-before |'))

check('通用 CSV 可画', (await run({ stage: 'chart', dataFile: join(DATA, 'generic.csv') })).includes('generic.csv'))
check('FireWater 可画', (await run({ stage: 'chart', dataFile: join(DATA, 'firewater.csv'), wheel: '1' })).includes('firewater.csv'))

// 串口原始日志：13 列遥测里夹着 POS/状态回包，解析器要跳过而不是报错
const mixed = []
telemetry(1).forEach((r, i) => {
  mixed.push([F(i * DT), ...r.map(F)].join(','))
  if (i % 20 === 0) mixed.push('POS:0.000,0.000,0.1,R:1,1')
  if (i % 40 === 0) mixed.push('0,0.0,0.0,0.0,0.0')
})
mixed.splice(5, 0, 'YAW_LOOP:1')
writeFileSync(join(DATA, 'mixed-serial.log'), mixed.join('\n') + '\n')
const mixedOut = await run({ stage: 'chart', dataFile: join(DATA, 'mixed-serial.log'), wheel: '1' })
check('混着 POS/回包的原始日志可画', mixedOut.includes('mixed-serial.log'))
check('跳过的非数据行会报出来', mixedOut.includes('已忽略'))

// 往复指令不是阶跃：必须走跟踪指标，不能算出 1e18 % 这种超调
const recipRows = []
for (let i = 0; i < 240; i++) {
  const t = i * DT
  const dir = Math.floor(Math.max(0, t - 0.5) / 1) % 2 === 0 ? 1 : -1
  const target = t < 0.5 ? 0 : dir * 100
  const lag = 1 - Math.exp(-(((t - 0.5) % 1) || 1) / 0.12)
  const act = target * lag
  const row = [0.1, act, 0, 0, 0]
  for (let w = 1; w <= 4; w++) row.push(target, act * (1 + w * 0.01))
  recipRows.push(row)
}
writeFirmwareCsv(join(DATA, 'reciprocating.csv'), recipRows)
const recipOut = await run({ stage: 'chart', dataFile: join(DATA, 'reciprocating.csv'), wheel: '1' })
check('往复运动走跟踪指标', recipOut.includes('跟踪指标'))
check('往复运动不再出现天文数字超调', !/\de\+\d/.test(recipOut.split('### 最近几次调参')[0]))
check('往复运动给出 RMS', recipOut.includes('RMS'))
check('JSON 可画', (await run({ stage: 'chart', dataFile: join(DATA, 'tuned.json') })).includes('tuned.json'))
const custom = await run({ stage: 'chart', dataFile: join(DATA, 'tuned.json'), outDir: join(OUT, 'custom') })
check('outDir 可覆盖默认目录', custom.includes(join('custom', 'tuned-pid.svg')) && existsSync(join(OUT, 'custom', 'tuned-pid.svg')))

/* ------------------------------------------------------- 其它阶段回归 */

/** 假工程 2：够 probe 认出电机/参数，也够触发「缺接口」路径 */
const FIXTURE = join(OUT, 'fakeproj')
mkdirSync(join(FIXTURE, 'src'), { recursive: true })
writeFileSync(join(FIXTURE, 'src', 'config.h'), [
  '#define L_chassis 0.09f',
  '#define W_chassis 0.16f',
  '#define R_wheel 0.03f',
  '#define ENC_CPR (13u * 20u)',
  '#define MEC_WHEEL_LAYOUT_X 0',
  '#define MO_FF_BASE 48.0f',
  '#define MO_FF_GAIN 0.09f',
  '#define WHEEL_IDLE_RPM 8.0f',
].join('\n') + '\n')
writeFileSync(join(FIXTURE, 'src', 'main.c'), [
  '#define MO1_PWM_A 1',
  '#define MO1_PWM_B 2',
  '#define Encoder_TIM_3 3',
  '#define MO2_PWM_A 4',
  '#define MO2_PWM_B 5',
  '#define Encoder_TIM_4 6',
  'volatile float actual_f[2];',
  'void App_Loop(void) { Mo_PID[1].Target = 0.0f; actual_f[0] = Mo_PID[1].Target; }',
].join('\n') + '\n')

// 构建 / 烧录链：给 channel 阶段判断用
writeFileSync(join(FIXTURE, 'CMakeLists.txt'), 'project(fake)\n')
writeFileSync(join(FIXTURE, 'CMakePresets.json'), '{}\n')
mkdirSync(join(FIXTURE, 'tools'), { recursive: true })
writeFileSync(join(FIXTURE, 'tools', 'openocd.cfg'), '# openocd config\n')
mkdirSync(join(FIXTURE, 'build', 'Debug'), { recursive: true })
writeFileSync(join(FIXTURE, 'build', 'Debug', 'fake.hex'), 'fake\n')

const probe = await run({ stage: 'auto', projectDir: FIXTURE })
check('auto 探测出电机清单', probe.includes('电机清单'))
check('auto 输出含铁律', probe.includes('调参铁律'))
check('auto 读出现有参数', probe.includes('当前参数'))
check('auto 缺接口措辞已改', probe.includes('默认不改程序') && probe.includes('修改建议报告'))
check('auto 带出调试通道', probe.includes('调试通道'))

// 调试通道：缺串口时的两条备选路（改常量烧录 / 改代码）
const ch = await run({ stage: 'channel', projectDir: FIXTURE })
check('channel 给三条路', ch.includes('A 在线调参') && ch.includes('B 改常量') && ch.includes('C 改代码'))
check('channel 识别构建与烧录链', ch.includes('openocd') && ch.includes('fake.hex') && ch.includes('cmake --build'))
check('缺接口时结论是 B 或 C', ch.includes('只能走 B 或 C'))
check('改代码前先出报告', ch.includes('修改建议报告'))

const guide = await run({ stage: 'heading', chassis: 'mecanum', projectDir: FIXTURE })
check('指南含铁律', guide.includes('调参铁律'))
check('指南含出图步骤', guide.includes('调完必做：出图验收'))
check('指南含当前参数', guide.includes('当前参数'))

check('roadmap 正常', (await run({ stage: 'roadmap', chassis: 'mecanum' })).includes('阶段总览'))
check('protocol 正常', (await run({ stage: 'protocol' })).length > 200)

/* --------------------------------------------------- 运动功能测试（stage=motion） */

const motion = {}
for (const id of ['mecanum', 'diff-2wheel', 'diff-4wheel', 'ackermann', 'swerve']) {
  motion[id] = await run({ stage: 'motion', chassis: id })
  check(`motion(${id}) 有能力矩阵`, motion[id].includes('能力矩阵') && motion[id].includes('组合工况'))
}
check('麦轮有 X/Y/ω 三轴', ['Vx 前后', 'Vy 横移', 'ω 自转'].every((s) => motion.mecanum.includes(s)))
check('麦轮有全向组合项', motion.mecanum.includes('Vx + Vy + ω'))
check('motion 输出往复节拍', motion.mecanum.includes('往复节拍') && motion.mecanum.includes('反向帧'))
check('motion 输出速度区间', motion.mecanum.includes('速度区间') && motion.mecanum.includes('低速') && motion.mecanum.includes('高速'))
const { negateFrame, speedFrame } = await import('../content.js')
check('AA 55 帧取反正确', negateFrame('AA 55 00 C8 00 C8 00 30') === 'AA 55 FF 38 FF 38 FF D0')
check('速度帧按档生成', speedFrame({ vx: 100 }) === 'AA 55 00 64 00 00 00 00')
const customSpeeds = await run({ stage: 'motion', chassis: 'mecanum', speeds: '80-250', omega: '12-72' })
check('自定义速度区间生效', customSpeeds.includes('80 mm/s') && customSpeeds.includes('250 mm/s') && customSpeeds.includes('72 RPM'))
check('阿克曼有反向说明', motion.ackermann.includes('δ=−15°'))
check('差速没有横移', motion['diff-2wheel'].includes('结构上做不到') && !motion['diff-2wheel'].includes('Vy 横移 | ✅'))
check('差速有 Vx+ω 弧线', motion['diff-2wheel'].includes('Vx + ω 弧线'))
check('阿克曼说明不能原地转', motion.ackermann.includes('不能原地转'))
check('阿克曼有 Vx+δ 组合', motion.ackermann.includes('Vx + δ'))
check('舵轮有就近转向', motion.swerve.includes('就近'))

// 不传 chassis：按 projectDir 源码推断（fixture 是麦轮）
const inferred = await run({ stage: 'motion', projectDir: FIXTURE })
check('motion 可按源码推断底盘', inferred.includes('按源码推断') && inferred.includes('Vx + Vy + ω'))
check('auto 带出运动测试项', probe.includes('该底盘能测的运动项'))

let motionErr = 0
try {
  await run({ stage: 'motion' })
} catch {
  motionErr++
}
check('motion 缺 chassis 又缺 projectDir 会报错', motionErr === 1)

/* ------------------------------------------------------------ 频谱 stage */

const { legVerdict, spectralFlatness, spectrumPeaks, splitLegs, summarizeLegs, welch } = await import('../chart.js')

// 往复阶梯：±100 每 1 s 换向，正向偏高 5、反向偏低 5（人为造不对称）
const ladder = []
for (let i = 0; i < 300; i++) {
  const t = i * DT
  const plus = Math.floor(t / 1) % 2 === 0
  const target = plus ? 100 : -100
  const act = target + (plus ? 5 : 5)
  ladder.push([0.1, 0, 0, 0, 0, target, act, 0, 0, 0, 0, 0, 0])
}
const ladderFile = join(DATA, 'ladder.csv')
writeFirmwareCsv(ladderFile, ladder)

const legs = splitLegs(
  ladder.map((_, i) => i * DT),
  ladder.map((r) => r[5]),
  ladder.map((r) => r[6]),
)
check('按指令自动切腿', legs.length >= 4, `legs=${legs.length}`)
const legSum = summarizeLegs(legs)
check('正/反向汇总算得对', Math.abs(legSum.plus.ss - 105) < 1 && Math.abs(legSum.minus.ss - 95) < 1)
check('不对称超阈值会报警', legVerdict(legSum).length > 0)

const ladderOut = await run({ stage: 'chart', dataFile: ladderFile, projectDir: PROJ })
check('chart 输出阶梯分段对比', ladderOut.includes('阶梯分段对比') && ladderOut.includes('方向不对称'))
const ladderTrial = await run({ stage: 'trial', dataFile: ladderFile, projectDir: PROJ, reset: true })
check('trial 也报方向不对称', ladderTrial.includes('方向不对称'))

// 已知 2 Hz 正弦 → 峰值必须落在 2 Hz 附近
const FS = 1 / DT
const sine = Array.from({ length: 512 }, (_, i) => Math.sin((2 * Math.PI * 2 * i) / FS))
const sp = welch(sine, FS, { nperseg: 128 })
const sinePeaks = spectrumPeaks(sp.freq, sp.psd, { top: 1 })
check('Welch 峰值落在 2 Hz', Math.abs(sinePeaks[0].freq - 2) < 0.6, `peak=${sinePeaks[0].freq.toFixed(2)}Hz`)
const white = Array.from({ length: 512 }, () => (Math.random() - 0.5) * 2)
const whiteSp = welch(white, FS, { nperseg: 128 })
check('白噪声谱平坦度 > 正弦', spectralFlatness(whiteSp.psd) > spectralFlatness(sp.psd) + 0.3)

function writeHeadingCsv(path, amp, noise = 0.2) {
  const rows = []
  for (let i = 0; i < 300; i++) {
    const t = i * DT
    const e = amp * Math.sin(2 * Math.PI * 1.5 * t) + (Math.random() - 0.5) * 2 * noise
    const row = [0.1, 0.1 + e, 0, 0, 0]
    for (let w = 1; w <= 4; w++) row.push(0, 0)
    rows.push(row)
  }
  writeFirmwareCsv(path, rows)
}

const specFile = join(DATA, 'spectrum-fail.csv')
writeHeadingCsv(specFile, 8)
const specOut = await run({ stage: 'spectrum', dataFile: specFile, projectDir: PROJ, filterHz: '1.2' })
check('spectrum 输出谱峰与判读', specOut.includes('### 谱峰') && specOut.includes('谱平坦度') && specOut.includes('判读'))
check('spectrum 生成 SVG', existsSync(join(PROJ, 'pid-tuning', 'charts', 'spectrum-fail-spectrum.svg')))
check('spectrum 标出低通拐点', specOut.includes('已知低通拐点：1.2 Hz'))

/* ------------------------------------------------------ 5 轮迭代 stage */

// 第 1 轮：偏差 8° 不达标 → 给出下一轮参数与帧
const failFile = specFile
const t1 = await run({ stage: 'trial', dataFile: failFile, gains: 'Kp=0.10, Ki=0.02, Kd=0', projectDir: PROJ, reset: true })
check('trial 第 1 轮判为未达标', t1.includes('第 1/5 轮') && t1.includes('未达标'))
check('trial 给出下一轮参数', t1.includes('下一轮参数') && t1.includes('Kp='))
check('trial 给出下发帧', t1.includes('BB 66 00'))

// 写 5 轮记录，第 6 次调用应直接停并报告
const passFile = join(DATA, 'heading-pass.csv')
writeHeadingCsv(passFile, 1.0, 0.1)

let last = ''
for (let i = 2; i <= 5; i++) {
  last = await run({
    stage: 'trial',
    dataFile: failFile,
    gains: `Kp=0.${10 + i * 2}, Ki=0.02, Kd=0`,
    projectDir: PROJ,
  })
}
check('第 5 轮停止并出报告', /连续 5 轮仍未达标/.test(last) || last.includes('停止测试'))
check('报告含 5 轮趋势表', last.includes('| 轮次 |') && last.includes('修改建议报告'))
check('报告指出增益不是瓶颈', last.includes('增益已不是瓶颈'))

// 达标用例：reset 后一轮就通过
const pass = await run({ stage: 'trial', dataFile: passFile, gains: 'Kp=0.15, Ki=0.02, Kd=0', projectDir: PROJ, reset: true })
check('trial 达标即停止', pass.includes('达标 → 停止迭代'))
check('迭代记录落盘（按会话分文件）', readdirSync(join(PROJ, 'pid-tuning', 'logs')).some((f) => f.startsWith('tune-loop-heading-')))

let errs = 0
for (const bad of [{ stage: 'chart' }, { stage: 'nope' }]) {
  try {
    await run(bad)
  } catch {
    errs++
  }
}
check('参数错误会抛错', errs === 2)

const failed = checks.filter((c) => !c.ok)
console.log(`\n结果：${checks.length - failed.length}/${checks.length} 通过；产物在 ${OUT}`)
if (failed.length) process.exitCode = 1
