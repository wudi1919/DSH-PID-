/**
 * 默认串口协议描述（可替换）
 *
 * 插件不硬编码某一套帧格式：这里描述「调参需要哪些能力、每项长什么样」，
 * 检测时拿工程实现去对照，输出协议规格时也用它。
 *
 * 换成自己的板子：改这个文件即可，其余代码不用动。
 */

export const DEFAULT_PROTOCOL = {
  name: 'chassis-pid-v1',
  transport: { baud: 115200, framing: '8N1', ordering: '多字节整数一律大端' },

  /** 下发指令 */
  commands: [
    {
      id: 'speed',
      name: '速度指令帧',
      frame: 'AA 55 | Vx int16 | Vy int16 | ω int16',
      spec: '单位 mm/s、mm/s、车轮等效 RPM；范围由控制层限幅，解析层不丢帧',
      enables: ['manual'],
      detect: [/0xAA/],
    },
    {
      id: 'gain',
      name: 'PID 增益帧',
      frame: 'BB 66 | idx | p1 | p2 | p3',
      spec: '单字节参数，按索引区分作用对象；精度由固件内缩放决定',
      enables: ['gain'],
      detect: [/0xBB/],
      indices: [
        { idx: 0, target: '航向环（底盘旋转环）', scale: '×1000', params: ['Kp', 'Ki', 'Kd'] },
        { idx: '1~4', target: '单个电机的速度环', scale: '×100', params: ['Kp', 'Ki', 'Kd'] },
        { idx: 5, target: '四个电机速度环一次写', scale: '×100', params: ['Kp', 'Ki', 'Kd'] },
        { idx: 6, target: '位置环（可选扩展）', scale: 'Kp×100 / Vmax×100 / 死区×1000', params: ['Kp', 'Vmax', '死区(m)'] },
        { idx: 7, target: '速率环（可选扩展）', scale: 'Kp×100 / Ki×10 / 系数×100', params: ['Kp', 'Ki', '标定系数'] },
        { idx: 8, target: '位置锁（可选扩展）', scale: 'Kp / Ki×10 / 死区计数', params: ['Kp', 'Ki', '死区'] },
        { idx: 9, target: '增益回读（可选扩展）', scale: '—', params: ['（忽略）'] },
      ],
    },
    {
      id: 'single',
      name: '单字符指令',
      frame: 'ASCII 单字节',
      spec: '调试快捷键；运动类指令应自动退出位置闭环',
      enables: ['manual'],
      detect: [/case 'w'/, /case 'q'/],
      keys: [
        { key: 'w / s / a / d', action: '前后 / 左右平移（固定速度）' },
        { key: 'q / e', action: '自转 ±（车轮等效 RPM）' },
        { key: 'z', action: '45° 斜走' },
        { key: 'x', action: '急停（速度清零）' },
        { key: 'c', action: '航向闭环开/关' },
        { key: 't', action: '小陀螺开/关' },
        { key: 'p', action: '退出位置闭环' },
        { key: 'g', action: '回原点' },
        { key: 'o', action: '里程计/位姿清零' },
        { key: 'i', action: '姿态调试输出开/关' },
      ],
    },
  ],

  /** 回传 */
  telemetry: [
    {
      id: 'wheel',
      name: '四轮速度对比',
      frame: 'T1,A1,T2,A2,T3,A3,T4,A4',
      period: '30 ms',
      gives: ['目标速度', '实测速度'],
      enables: ['feedback'],
      detect: [/PID_PFINT_ALL/],
    },
    {
      id: 'yaw',
      name: '航向环',
      frame: 'YawT,YawNow,pid_out,阻尼,ω,T1,A1,T2,A2,T3,A3,T4,A4',
      period: '30 ms',
      gives: ['航向目标与实际', '环路输出', '四轮目标与实际'],
      enables: ['telemetry'],
      detect: [/PID_YAW_DBG/],
    },
    {
      id: 'pose',
      name: '位姿',
      frame: 'POS:x,y,θ,R1,R2',
      period: '100 ms',
      gives: ['里程计位置', '到位标志'],
      enables: ['zero'],
      detect: [/PID_POS_DBG/],
    },
    {
      id: 'imu',
      name: '姿态',
      frame: 'IMU R,P,Y,YG,L,S,M,MX,MY,MZ,GX,GY,GZ',
      period: '30 ms',
      gives: ['欧拉角', '角速度', '磁力计'],
      enables: [],
      detect: [/PID_IMU_DBG/],
    },
  ],

  /**
   * 可选扩展：工程没有也能调，但补上之后能自动到什么程度会不同。
   * 这里只提示，不判失败。
   */
  extensions: [
    { id: 6, name: '位置环在线改增益', need: '位置闭环自动扫参' },
    { id: 7, name: '速率环在线改增益', need: 'ω 环自动扫参' },
    { id: 8, name: '位置锁在线改增益', need: '定角度环自动扫参' },
    { id: 9, name: '增益回读', need: '确认写入是否生效' },
    { name: '遥测含占空比', need: '拟合速度环前馈（否则只能改常量）' },
  ],
}

function table(rows, headers) {
  return [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((r) => `| ${r.join(' | ')} |`),
  ].join('\n')
}

/** 渲染协议规格（给别人照着实现） */
export function renderProtocol(p = DEFAULT_PROTOCOL) {
  const out = []
  out.push(`# 串口协议规格：${p.name}`, '')
  out.push(`传输：${p.transport.baud} ${p.transport.framing}，${p.transport.ordering}。`)

  out.push('', '## 下发指令', '')
  out.push(table(
    p.commands.map((c) => [`\`${c.frame}\``, c.name, c.spec]),
    ['帧', '用途', '说明'],
  ))

  const gain = p.commands.find((c) => c.id === 'gain')
  if (gain?.indices) {
    out.push('', '### PID 增益帧索引', '')
    out.push(table(
      gain.indices.map((i) => [`\`${i.idx}\``, i.target, i.params.join(' / '), i.scale]),
      ['索引', '作用对象', '参数', '缩放'],
    ))
    out.push('', '> 标「可选扩展」的索引不是必需项；工程没有也能调，只是能自动到什么程度不同。')
  }

  const single = p.commands.find((c) => c.id === 'single')
  if (single?.keys) {
    out.push('', '### 单字符指令', '')
    out.push(table(single.keys.map((k) => [`\`${k.key}\``, k.action]), ['按键', '作用']))
  }

  out.push('', '## 回传', '')
  out.push(table(
    p.telemetry.map((t) => [t.name, `\`${t.frame}\``, t.period, t.gives.join('、')]),
    ['用途', '字段', '周期', '提供'],
  ))

  out.push('', '## 可选扩展', '')
  out.push(table(
    p.extensions.map((e) => [e.id ? `\`${e.id}\`` : '—', e.name, e.need]),
    ['索引', '扩展', '补上之后能做什么'],
  ))

  out.push('', '## 换成自己的协议', '')
  out.push('插件不硬编码这套帧格式：改 `protocol.js` 里的 `DEFAULT_PROTOCOL` 即可，')
  out.push('检测与规格输出都会跟着变。除帧格式外，只需要保证存在这三个能力：')
  out.push('')
  out.push('1. 能给某个电机下发目标（或通过一个机构间接驱动它）')
  out.push('2. 能读回实际值')
  out.push('3. 能在线改增益（没有也可以，但只能改常量重编译）')

  return out.join('\n')
}

export { table as renderTable }
