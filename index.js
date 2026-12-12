/**
 * dsh-plugin-chassis-tune
 *
 * 一个「闭环自动调试」入口 + 一套底盘 PID 调参知识库。
 *
 * 用户说「启动闭环自动调试」时，用 stage=auto 探测工程：
 * 认出每个电机的功能、检查自动调参需要的接口是否齐备、给出从哪一步开始的选择菜单。
 * 缺接口时提示模型先征得用户同意再改工程。
 */

import { CHASSIS, STAGES, guide, roadmap } from './content.js'
import { probeProject, renderProbe, renderParams } from './detect.js'
import { renderProtocol } from './protocol.js'

export const inject = ['tools']

const CHASSIS_IDS = CHASSIS.map((c) => c.id)
const STAGE_IDS = [...STAGES.map((s) => s.id), 'roadmap', 'auto', 'protocol']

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
    + '之后按用户选择用具体 stage 取该环节的调参方案（motor-speed 电机定速 / motor-position 电机定角度 / '
    + 'heading 底盘航向 / odometry 里程计 / ins 惯性制导 / position 位置闭环 / roadmap 完整路线）。'
    + 'stage=auto 时 chassis 可省略；stage=protocol 输出串口协议规格（默认 AA/BB 帧，可在 protocol.js 换成自己的协议）。'
    + '缺接口时它会列出要补什么——改工程前必须先问用户同不同意。',
  parameters: {
    chassis: {
      type: 'string',
      description: `底盘类型，取值之一：${CHASSIS_IDS.join(' / ')}。stage=auto 时可省略（会按源码推断）`,
    },
    stage: {
      type: 'string',
      required: true,
      description: `调试阶段，取值之一：${STAGE_IDS.join(' / ')}；roadmap 是完整路线，auto 是「探测工程并给出起调菜单」，protocol 是「输出串口协议规格」`,
    },
    projectDir: {
      type: 'string',
      description: '工程根目录绝对路径。stage=auto 必填；其他 stage 填了会附带当前参数体检',
    },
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
      return [renderProbe(probe, CHASSIS), '', renderParams(probe)].filter(Boolean).join('\n')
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
