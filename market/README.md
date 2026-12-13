# 提交素材：让插件出现在 DSH 插件商城

市场（dshmarket）从精选列表 **awesome-dsh-plugin** 读取条目，站点与市场通常一天内收录。
本目录只放**提交用**的材料，不参与插件运行。

## 一、条目文件（复制到列表仓库）

复制 `wudi1919__DSH-PID-.yml` 到 `awesome-dsh-plugin` 仓库的 `data/plugins/` 目录，
文件名必须与 url 推出的 slug 一致：

```
data/plugins/wudi1919__DSH-PID-.yml
```

内容：

```yaml
url: https://github.com/wudi1919/DSH-PID-
name: wudi1919/DSH-PID-
category: dev
description:
  en: 'Chassis PID tuning advisor: identifies the drive and its motors from source, calibrates geometry and units first, runs reciprocating motion tests across low, mid and high speeds, charts every round with metrics plus a per-leg forward/reverse comparison, and iterates at most five rounds per session before reporting.'
  zh: '底盘 PID 调参顾问：从源码识别电机与底盘类型，先标定几何与量纲，按低/中/高三档速度跑往复运动测试，每轮出折线图与指标并做正/反向逐腿对比，每个会话最多迭代 5 轮后出报告。'
icon: https://raw.githubusercontent.com/wudi1919/DSH-PID-/main/assets/icon-180.png
```

- `category: dev`：开发工具（CI 只校验取值合法，分类贴不贴切由维护者判断，选错不会被拒）
- `icon` 必须是 **GitHub 托管的位图**（png/jpg/webp），SVG 会被拒；本仓库已放 `assets/icon-180.png`
- 描述含 `: ` 时必须加引号（上面已经加了）
- 不要写注释；YAML 里写什么就是数据

## 二、提 PR 的步骤

列表仓库 → 提 PR 有两条路：

**A. Fork + 加文件 + PR（推荐，符合 CI 流程）**

1. 打开 https://github.com/awesome-dsh-plugin/awesome-dsh-plugin → Fork
2. 在你自己的 fork 里新建 `data/plugins/wudi1919__DSH-PID-.yml`，粘贴上面内容
3. 发起 Pull Request 到上游 main，标题用：`Add wudi1919/DSH-PID- (chassis PID tuning)`
4. 等 CI + 维护者合并（通常一天内）

**B. 在列表仓库的 Discussions → Plugins 分类里发一条**（维护者会转成条目，见其 `scripts/adopt-discussions.mjs`）

标题写 `wudi1919/DSH-PID-`，正文写一段「它做什么 + 为什么值得收录」，同样能进列表。

## 三、仓库侧的准备工作（已完成）

- `package.json` 声明 `dsh.bundle`（CI 硬性要求）
- `assets/icon-180.png`：180×180 位图图标，商城卡片用
- `screenshots.json`：声明 3 张截图（详情页 App Store 式展示，之后推自己仓库即可更新）
- 仓库年龄 ≥ 1 天、非归档、非 DSH 本体（CI 另外三条）

## 四、本地先看到效果（不等收录）

dshmarket 支持用环境变量把目录源换掉（进程级）：

```
DSHM_REGISTRY_URL=<你自己的 plugins.json 地址>
```

把上游目录下载下来、追加本插件条目、放到自己的 GitHub Pages 或 raw 地址，再以该环境变量启动 DSH，
就能在自己的市场里先看到它。**只影响本机**；要让所有人都看到，仍然走第一节的 PR。
