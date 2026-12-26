/**
 * 识别逻辑回归测试（detect.js / tune.js / stage=facts）：不装插件、不接硬件。
 *
 *   node test/detect-test.mjs
 *
 * 用合成的最小工程 fixture 断言：
 *   - 底盘判定看「谁真的被调用」：死 swerve 头文件不能压倒 MecSolve 调用
 *   - 电机角色：麦轮全 drive；舵轮靠 rudder 方位宏数出 4 个转向 → 后 4 个 steer
 *   - 协议：AA55+CRC8 自定义帧 → matchesDefault=false；buf[0]==0xAA && buf[1]==0x55 → true
 *   - 扫描缓存：二次 reused=true，改源码/改档案后 reused=false
 *   - 工程档案 chassis-tune.json：stage=facts 写入 → probe 优先读它
 *   - 测量分辨率地板 & 门限覆盖 & advise 不再被默认协议的 Kp 上限截断
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { probeProject, clearProbeCache } from '../detect.js'
import { limitsFor, evaluate, advise } from '../tune.js'

let pass = 0
let fail = 0
const ok = (name, cond, detail = '') => {
  if (cond) { pass++; console.log('PASS  ' + name) }
  else { fail++; console.log('FAIL  ' + name + (detail ? '  ' + detail : '')) }
}

const ROOT = mkdtempSync(join(tmpdir(), 'chassis-tune-detect-'))
let seq = 0
function fixture(files) {
  const dir = join(ROOT, 'fx' + (++seq))
  mkdirSync(dir, { recursive: true })
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text, 'utf8')
  return dir
}

let tool
apply({ effect: (fn) => fn(), tools: { register: (t) => { tool = t } } })
const run = (args) => tool.execute(args, { signal: { throwIfAborted() {} } })

/* ---------------------------------------------------------- 1. 底盘判定 */
const deadSwerve = [
  '#define SWERVE_ZERO_LF_DEG 1.0f',
  '#define SWERVE_ZERO_LB_DEG 1.0f',
  '#define SWERVE_ZERO_RB_DEG 1.0f',
  '#define SWERVE_ZERO_RF_DEG 1.0f',
  '#define SWERVE_RUDDER_DIR_LF 1',
  '#define SWERVE_RUDDER_DIR_LB 1',
  '#define SWERVE_RUDDER_DIR_RB 1',
  '#define SWERVE_RUDDER_DIR_RF 1',
  '#define SWERVE_WHEEL_RADIUS_M 0.1f',
  'void Swerve_Solve(float vx, float vy, float w);',
].join('\n') + '\n'

const mecanumDir = fixture({
  'MecSolve.h': 'void MecSolve(float vx, float vy, float w, float *rpm);\n',
  'MecSolve.c': '#include "MecSolve.h"\nvoid MecSolve(float vx, float vy, float w, float *rpm) { rpm[0] = vx + vy + w; }\n',
  'control.c': '#include "MecSolve.h"\n#define Mo_number 4\nvoid control_step(void) { float r[4]; MecSolve(0.1f, 0.2f, 0.3f, r); }\n',
  'Swerve_Solve.h': deadSwerve, // 没接线的旧头文件
})
const pm = await probeProject(mecanumDir)
ok('死 swerve 头文件不压倒 MecSolve 调用 → mecanum', pm.chassisLikely === 'mecanum', `got ${pm.chassisLikely}`)
ok('mecanum 4 电机全 drive（高置信）', pm.roles.join(',') === 'drive,drive,drive,drive' && pm.roleInfo.confidence === 'high', pm.roles.join(','))

const swerveDir = fixture({
  'Swerve_Solve.h': deadSwerve,
  'Swerve_Solve.c': '#include "Swerve_Solve.h"\nvoid Swerve_Solve(float vx, float vy, float w) { (void)vx; }\n',
  'control.c': '#include "Swerve_Solve.h"\n#define Mo_number 8\nvoid step(void) { Swerve_Solve(1, 2, 3); }\n',
})
const ps = await probeProject(swerveDir)
ok('Swerve_Solve 被调用 → swerve', ps.chassisLikely === 'swerve', `got ${ps.chassisLikely}`)
ok('舵轮 8 电机：4 drive + 4 steer（由 4 个 rudder 方位线索）', ps.roles.join(',') === 'drive,drive,drive,drive,steer,steer,steer,steer', ps.roles.join(','))
ok('角色置信度 = medium（编号假设，需用户核对）', ps.roleInfo.confidence === 'medium', ps.roleInfo.confidence)

/* ---------------------------------------------------------- 2. 协议判定 */
const customProto = fixture({
  'proto.c': 'void Nav_Feed(unsigned char *data) { if (data[0] == 0x55 && data[1] == 0xAA) { } }\n',
})
const pc = await probeProject(customProto)
ok('自定义 0x55 0xAA 帧 → matchesDefault=false', pc.protocol.matchesDefault === false, String(pc.protocol.matchesDefault))

const defaultProto = fixture({
  'parse.c': 'void parse(unsigned char *buf) { if (buf[0] == 0xAA && buf[1] == 0x55) { } }\n',
})
const pd = await probeProject(defaultProto)
ok('buf[0]==0xAA && buf[1]==0x55 → matchesDefault=true', pd.protocol.matchesDefault === true, String(pd.protocol.matchesDefault))

/* ---------------------------------------------------------- 3. 扫描缓存 */
const cacheDir = fixture({ 'a.c': 'void f(void) { int x = 0; }\n' })
const c1 = await probeProject(cacheDir)
const c2 = await probeProject(cacheDir)
ok('第一次扫描 reused=false，第二次 reused=true', c1.scan.reused === false && c2.scan.reused === true, `${c1.scan.reused}/${c2.scan.reused}`)
writeFileSync(join(cacheDir, 'a.c'), 'void f(void) { int x = 0; }\nvoid g(void) { }\n', 'utf8')
const c3 = await probeProject(cacheDir)
ok('改源码后缓存失效 reused=false', c3.scan.reused === false, String(c3.scan.reused))

/* ---------------------------------------------------------- 4. 工程档案 */
const factsDir = fixture({
  'control.c': '#include "MecSolve.h"\n#define Mo_number 4\nvoid control_step(void) { float r[4]; MecSolve(0.1f, 0.2f, 0.3f, r); }\n',
  'MecSolve.h': 'void MecSolve(float vx, float vy, float w, float *rpm);\n',
  'MecSolve.c': 'void MecSolve(float vx, float vy, float w, float *rpm) { rpm[0] = vx; }\n',
})
const f0 = await probeProject(factsDir)
ok('无档案 → profile.present=false', f0.profile?.present === false)
await run({ stage: 'facts', projectDir: factsDir, facts: JSON.stringify({ chassis: 'mecanum', motors: ['drive', 'steer', 'drive', 'steer'], limits: { maxAbs: 7 }, notes: '人工确认' }) })
ok('stage=facts 写出 chassis-tune.json', existsSync(join(factsDir, 'chassis-tune.json')))
const f1 = await probeProject(factsDir)
ok('读档案：chassis/roles/limits 覆盖自动推断', f1.chassisLikely === 'mecanum' && f1.roles.join(',') === 'drive,steer,drive,steer' && f1.profile?.present === true && f1.limits?.maxAbs === 7, JSON.stringify({ r: f1.roles, p: f1.profile, l: f1.limits }))
ok('档案生效后 roleInfo.confidence=profile', f1.roleInfo?.confidence === 'profile', String(f1.roleInfo?.confidence))
ok('写档案后扫描不是缓存复用', f1.scan.reused === false, String(f1.scan.reused))
let badFacts = false
try { await run({ stage: 'facts', projectDir: factsDir, facts: '{bad json' }) } catch { badFacts = true }
ok('非法 facts JSON 抛错', badFacts)
let badChassis = false
try { await run({ stage: 'facts', projectDir: factsDir, facts: JSON.stringify({ chassis: 'hovercraft' }) }) } catch { badChassis = true }
ok('未知 chassis 抛错', badChassis)

/* ---------------------------------------------------------- 5. 分辨率地板 + 门限 + advise */
const resDir = fixture({
  'app.c': '#define APP_TELEM_PERIOD_MS 30U\n',
  'cfg.h': '#define ENC_CPR (13 * 20)\n',
})
const pr = await probeProject(resDir)
ok('测速量化台阶 = 60/(0.03*260) ≈ 7.69 RPM', pr.resolution && Math.abs(pr.resolution.rpmStep - 7.69) < 0.01, JSON.stringify(pr.resolution))

ok('limitsFor 默认 heading maxAbs=5', limitsFor('heading', 'hold').find((s) => s.key === 'maxAbs').limit === 5)
ok('limitsFor 可覆盖 → 3', limitsFor('heading', 'hold', { maxAbs: 3 }).find((s) => s.key === 'maxAbs').limit === 3)
const evd = evaluate('heading', 'hold', { maxAbs: 8, mae: 1, ripple: 0.2 })
const evo = evaluate('heading', 'hold', { maxAbs: 8, mae: 1, ripple: 0.2 }, { maxAbs: 10 })
ok('默认门限 8>5 不达标；覆盖 maxAbs=10 后达标', evd.pass === false && evo.pass === true)

const adv = advise({ loop: 'heading', mode: 'hold', metrics: { maxAbs: 8, mae: 3, ripple: 0.2 }, gains: 'Kp=0.30, Ki=0.02', history: [] })
ok('advise 不再被默认协议上限 0.255 截断：Kp 0.30 → 0.375', adv.next && adv.next.key === 'Kp' && Math.abs(adv.next.to - 0.375) < 1e-9, JSON.stringify(adv.next))

const advPos = advise({ loop: 'position', mode: 'hold', metrics: { maxAbs: 0.05, mae: 0.02 }, gains: 'Kp=1.2', history: [] })
ok('position 环有定性建议（不再“暂无自动建议”）', /里程计|标定/.test(advPos.reason), advPos.reason)

/* ---------------------------------------------------------- 收尾 */
rmSync(ROOT, { recursive: true, force: true })
console.log(`\n结果：${pass}/${pass + fail} 通过`)
process.exit(fail ? 1 : 0)
