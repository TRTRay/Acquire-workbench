# WiMap-Acquire 开发进度清单

- **当前阶段**：`Phase 3`（Windows 绿色便携包构建、移动设备实机验收与使用文档更新）
- **更新日期**：2026-12-05
- **角色标注**：`[Owner]` 需求拍板与验收 · `[Coordinator]` 架构与文档维护 · `[Codex]` 实现、测试与实机验证
- **发布规则**：每完成一个 Phase 并验收通过后，执行 `git commit` 并 `git push origin main` 发布阶段版本。

---

## 1. 阶段状态

| 阶段 | 范围 | 状态 |
| --- | --- | --- |
| **Phase 0** | 实机摸底、架构设计、文档定稿（v1.0） | Done |
| **Phase 1** | Python 3.4 Agent、`ssh2` 部署、实时拉流落盘、`192.168.0.130` 实机闭环 | Done (`56b3e00`) |
| **Phase 2** | 节点兼容补强、双层配置、独立分析打标、重采队列、前端升级与三机空口联调 | Done |
| **Phase 3** | Windows 绿色便携包构建、移动设备实机验收与使用文档更新 | Pending |

---

## 2. 已完成

- [x] `[Coordinator]` 梳理现有 Mock Demo 并开启右侧预览
- [x] `[Codex]` 完成开发机与 `192.168.0.130` 硬件/系统巡检及现有采集源码审计
- [x] `[Owner][Coordinator]` 完成核心架构、交互流程与分析模块边界对齐，定稿文档
- [x] `[Codex]` 完成 Phase 1 实现、L1 24/24 测试与 `192.168.0.130` L2 实机闭环验证
- [x] `[Coordinator]` 验收 Phase 1 并推送 `56b3e00` 至 `origin/main`
- [x] `[Codex]` 完成三机（`wifi-8` / `wifi-13` / `wifi-14`）连通性核查与配置对齐（`wifi-14` 免密 `sudo`、`wifi-8` 方案 A 补齐 `log_to_file_sync`）
- [x] `[Coordinator]` 完善 v1.1 文档：[requirements.md](./requirements.md)、[design.md](./design.md)、[decisions.md](./decisions.md)、[checklist.md](./checklist.md)
- [x] `[Codex]` 完成 Phase 2 实现（WP-2.0 ~ WP-2.5）、L1 36/36 测试与三机（TX=`wifi-8`，RX=`wifi-13` / `wifi-14`）真实空口非空 CSI 联调
- [x] `[Coordinator]` 验收 Phase 2 代码与实机证据，更新进度清单并推送至 `origin/main`
- [x] `[Codex]` 完成三机空口丢包基准测试（13 组 / 26 份 `.dat`，对比 `CH 64` / `CH 149` / `CH 36` 与 320 份历史数据；确认 `CH 149` 收包率 `98.23%–99.74%`、内核与传输零丢包、`min_packet_yield_ratio = 0.95` 有效）
- [x] `[Codex][Coordinator]` 完成全中文采集台 UI 升级、`BL55_B122` 场景拓扑渲染与 `SensingData` 配置互操作（43/43 测试及双视口浏览器校验通过）
- [x] `[Codex][Coordinator]` 完善配置管理与控制台工作流（支持删空至 0 方案与页内确认弹窗、新增 `default_13x13` 场景、精简底层射频字段与 `wifi-x` 命名、控制台批次样本列表与人工打标/单条立即重采，47/47 测试及双视口校验通过）

---

## 3. 进行中与下一步

- [ ] `[Coordinator]` 拆解并调度 Phase 3（Windows 绿色便携包构建与移动 Win 验收）
- [ ] `[Codex]` 实现 `scripts/build-portable.mjs` 与便携启动器（内置便携 `node.exe` 与打包单文件后端）
- [ ] `[Owner][Codex]` 完成目标移动 Windows 设备解压即跑实机验收

---

## 4. 待跟踪事项

- [ ] **OD-03**：非 WiFi 5300 模态（`dev202h` / `robot`）在 v1 默认仅透传配置元数据、不在控制台展示硬件按钮。
- [x] **OD-06**：已关闭 — 三机空口实采（TX=`wifi-8`，RX=`wifi-13` / `wifi-14`，3000 帧 @ 1000 Hz）完成非空 `0xBB` CSI 帧采集、双端 SHA-256 核验与重采归档验证。

---

## 5. 分阶段任务清单

### Phase 0 — 需求与设计定稿
- [x] `[Coordinator]` 撰写并冻结需求、设计、决策与进度清单

### Phase 1 — 底座与单机闭环（Win + `192.168.0.130`）
- [x] `[Codex]` 核查 `OD-04`（`log_to_file_sync` 4096 B 缓冲可见阈值：~20 ms @ 1000 Hz / ~2 s @ 10 Hz）
- [x] `[Codex]` 实现 `agent/wimap_agent.py`、`src/ssh-ops.js`、`src/stream-sink.js`、`src/agent-adapter.js` 与 `test/phase1.test.js`
- [x] `[Codex]` 完成 L1 24/24 测试与 `192.168.0.130` L2 实机闭环验证
- [x] `[Coordinator]` 验收 Phase 1、更新清单并推送 `56b3e00`

### Phase 2 — 多机编排、配置、分析打标与前端升级
- [x] `[Codex]` WP-2.0：补强 `agent/wimap_agent.py` 与 `src/ssh-ops.js`（`sudo -n` + `sudo -A` 回退、内置 `agent/bin/log_to_file_sync` 方案 A 自动分发、`deployFleet` 并发部署）
- [x] `[Codex]` WP-2.1：实现 `configs/fleet.json`、`configs/profiles/*`、`src/fleet.js`、`src/profile.js` 与 `src/store.js`（双层配置、换算校验、原子持久化、重启孤儿探测）
- [x] `[Codex]` WP-2.2：实现 `src/analyzer.js`（4 条轻量规则、`min_packet_yield_ratio = 0.95`、低频缓冲下限保护、建议重置节点输出、人工改标）
- [x] `[Codex]` WP-2.3：升级 `src/workbench.js` 与 `server.js`（全 RX `READY` → TX 自动完结 → 自动分析打标 → 重置请示；顺采/集中重采与 `_attempts/` 归档；单机 `Reset NIC` 与完整 API）
- [x] `[Codex]` WP-2.4：升级 `public/` 前端（主区 1 TX + N RX 实时状态墙、重置请示条、待重采队列、次区可折叠 XY 拓扑与改标、Fleet/Profile 双配置编辑）
- [x] `[Codex]` WP-2.5：完成 L1 测试（含 1 TX + 3 RX Fake Agent 并发测试）与三机（TX=`wifi-8`、RX=`wifi-13` & `wifi-14`）L2 真实空口非空 CSI 联调（关闭 `OD-06`）
- [x] `[Coordinator]` 验收 Phase 2、更新清单并 `git commit && git push origin main`

### Phase 3 — 便携打包与交付
- [ ] `[Codex]` 实现 `scripts/build-portable.mjs` 与便携启动器（内置便携 `node.exe` 与打包单文件后端）
- [ ] `[Owner][Codex]` 目标移动 Windows 设备解压即跑实机验收
- [ ] `[Coordinator]` 更新 [README.md](../README.md)、收尾归档并 `git commit && git push origin main`
