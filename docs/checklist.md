# WiMap-Acquire 开发进度清单

- **当前阶段**：`Phase 2`（待启动：多机编排、双层配置、分析打标与前端升级）
- **更新日期**：2026-12-05
- **角色标注**：`[Owner]` 需求拍板与验收 · `[Coordinator]` 架构与文档维护 · `[Codex]` 实现、测试与实机验证
- **发布规则**：每完成一个 Phase 并验收通过后，执行 `git commit` 并 `git push origin main` 发布阶段版本。

---

## 1. 阶段状态

| 阶段 | 范围 | 状态 |
| --- | --- | --- |
| **Phase 0** | 实机摸底、架构设计、文档定稿（v1.0） | Done |
| **Phase 1** | Python 3.4 Agent、`ssh2` 部署、实时拉流落盘、`192.168.0.130` 实机闭环 | Done |
| **Phase 2** | 多机编排（≥ 1 TX + 3 RX）、双层配置、独立分析打标、重采队列、前端升级 | Next |
| **Phase 3** | Windows 绿色便携包构建、移动设备实机验收与使用文档更新 | Pending |

---

## 2. 已完成

- [x] `[Coordinator]` 梳理现有 Mock Demo 并开启右侧预览
- [x] `[Codex]` 完成开发机与 `192.168.0.130` 硬件/系统巡检及现有采集源码审计
- [x] `[Owner][Coordinator]` 完成核心架构、交互流程与分析模块边界对齐，定稿并冻结 v1.0 文档
- [x] `[Codex]` 完成 Phase 1 实现（`agent/wimap_agent.py`、`src/ssh-ops.js`、`src/stream-sink.js`、`src/agent-adapter.js`、`test/phase1.test.js`）、`OD-04` 缓冲实测、L1 24/24 测试与 `192.168.0.130` L2 实机闭环验证
- [x] `[Coordinator]` 验收 Phase 1 产物、更新基线与清单，并提交推送至 `origin/main`

---

## 3. 下一步

- [ ] `[Coordinator]` 拆解并调度 `Codex` 启动 Phase 2 开发
- [ ] `[Codex]` 其余采集节点通电后执行批量环境与二进制核查，并完成真实空口多机收发验证（含非空空口 CSI 实采）

---

## 4. 待跟踪事项

- [ ] **OD-03**：非 WiFi 5300 模态（`dev202h` / `robot`）在 v1 默认仅透传配置元数据、不在控制台展示硬件按钮。
- [ ] **OD-06**：单节点实测无并发发射源时 RX 为 0 帧（非空流式回传已通过 2.13 MB / 9,926 帧局域网重放验证）；真实空口非空 CSI 采集待 Phase 2 接入第二台节点（TX + RX）时一并验证。

---

## 5. 分阶段任务清单

### Phase 0 — 需求与设计定稿
- [x] `[Coordinator]` 撰写并冻结 v1.0 需求、设计、决策与进度清单

### Phase 1 — 底座与单机闭环（Win + `192.168.0.130`）
- [x] `[Codex]` 核查 `OD-04`（实测 `log_to_file_sync` 4096 B 缓冲可见阈值：~20 ms @ 1000 Hz / ~2 s @ 10 Hz）
- [x] `[Codex]` 实现 `agent/wimap_agent.py`（Python 3.4 多线程 HTTP、`nl80211` 信道读回、受控 Setup、进程托管、`~/wimap-captures/` 落盘、分块拉流、仅清理 `tmp/`）
- [x] `[Codex]` 实现 `src/ssh-ops.js`（纯 JS `ssh2` 密码部署、拉起与兜底恢复）
- [x] `[Codex]` 实现 `src/stream-sink.js` 与 `src/agent-adapter.js`（实时拉流、2B 帧头 500ms 统计、断点续传、SHA-256 校验）
- [x] `[Codex]` 完成 L1 测试（`npm run check` / `npm test` 24/24）与 `192.168.0.130` L2 实机闭环验证
- [x] `[Coordinator]` 验收 Phase 1、更新清单并 `git commit && git push origin main`

### Phase 2 — 多机编排、配置、分析打标与前端升级
- [ ] `[Codex]` 实现 `src/fleet.js`、`src/profile.js` 与 `src/store.js`（双层配置、参数换算、原子持久化、重启残留探测）
- [ ] `[Codex]` 实现 `src/analyzer.js`（4 条轻量规则、`min_packet_yield_ratio = 0.95`、故障节点定位、人工改标）
- [ ] `[Codex]` 升级 `src/workbench.js`（全 RX `READY` → TX 自动完结 → 自动分析打标 → 重置请示；顺采/集中重采与 `_attempts/` 归档；单机 `Reset NIC`）
- [ ] `[Codex]` 升级 `public/` 前端（主区 1 TX + N RX 实时状态墙、重置请示条、待重采队列、次区可折叠 XY 拓扑与日志）
- [ ] `[Codex]` 完成 1 TX + 3 RX 实机并发联调（含真实空口非空 CSI 采集）与异常恢复验收
- [ ] `[Coordinator]` 验收 Phase 2、更新清单并 `git commit && git push origin main`

### Phase 3 — 便携打包与交付
- [ ] `[Codex]` 实现 `scripts/build-portable.mjs` 与便携启动器（内置便携 `node.exe` 与打包单文件后端）
- [ ] `[Owner][Codex]` 目标移动 Windows 设备解压即跑实机验收
- [ ] `[Coordinator]` 更新 [README.md](../README.md)、收尾归档并 `git commit && git push origin main`
