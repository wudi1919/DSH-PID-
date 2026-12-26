# Changelog

## v1.8.9 — 2026-12-26

### 识别（detect.js）
- 底盘判定改为**看谁真的被调用**（解算函数调用点 > 定义 > 关键词），不再被没接线的 swerve 头文件误导
- 舵轮/阿克曼电机角色推断：rudder/steer 方位宏、ID 数组 → 给出 drive/steer + 依据 + 置信度（待用户核对）
- 接口就绪度正则放宽（CAN 工程也能认），报告里附**命中的代码行**；协议对照要求默认 AA55 int16 解析，否则不出 ✅/❌ 表
- 新增「串口数据链」：解析函数 → 写入的变量 → 谁在消费 → 下游调用
- 扫描缓存：mtime/size 指纹，工程/档案不改不重读，改了自动重扫
- 新增 **stage=facts** → 工程档案 `chassis-tune.json`（人工确认的底盘/角色/协议/门限优先于自动推断）
- 新增 **stage=session**（可选）：读 tune-loop 记录汇总调参进度；在 stage=auto 菜单作为可选 E

### 调参流程
- 新增 `stage=calibrate`（⓿ 几何与量纲标定：编码器、采样节拍、R、K 开环标定、撤补偿系数、整圈复验）
- `stage=chart` 出图前先做「数据体检」：目标≡实际（假达标）、调试通道遗留值、帧率 vs 标称节拍
- `stage=motion` / `stage=trial` 加协议守卫：工程不是默认 AA55/BB66 协议时不再递出错的帧
- `stage=trial`：门限可覆盖（`limits=`）、测量分辨率地板（RPM 台阶）自动抬门限、去掉默认协议的 Kp 硬上限、position 类环给定性建议、达标后给「定版 4 步」
- 调参产物统一到 `<工程根>/pid-tuning/`：`charts/`、`logs/`（tune-log.csv、tune-loop-*.json）、`data/`

### 测试
- 新增 `test/detect-test.mjs`（22 条：底盘/角色/协议/缓存/档案/门限/分辨率）
- `npm test` = chart-demo（78 条）+ detect-test（22 条）

## v1.0.0 — 2026-12-12

首个公开版本：底盘 PID 调参顾问（探测工程、接口检查、各环调参方案、往复运动测试矩阵、折线图 + 指标、频谱诊断、5 轮迭代）。
