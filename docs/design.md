# WiMap-Acquire 系统架构与详细设计说明书

- **版本**：v1.1
- **状态**：Frozen
- **更新日期**：2026-12-05
- **关联文档**：[需求规格](./requirements.md) · [决策与基线](./decisions.md) · [开发清单](./checklist.md)

---

## 1. 系统架构

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                     移动 Windows 设备（绿色便携包）                          │
│  ┌───────────────────────────────────┐  ┌───────────────────────────────┐  │
│  │ Web 控制台 (127.0.0.1:4173)       │  │ Node.js 中控服务 (server.js)   │  │
│  │  ├─ 主区：1 TX + N RX 实时状态墙  │◄►│  [集采控制与回传模块]           │  │
│  │  ├─ 重置请示条 & 废片队列切换     │  │   ├─ Workbench 状态机/重采队列 │  │
│  │  └─ 次区：XY 拓扑 / 改标 / 日志    │  │   ├─ Fleet & Profile 双层配置 │  │
│  └───────────────────────────────────┘  │   ├─ LiveStreamSink 实时落盘  │  │
│                                         │   ├─ HttpAgentAdapter 适配    │  │
│                                         │   ├─ SshOps (ssh2 密码运维)   │  │
│                                         │   └─ AtomJsonStore 持久化     │  │
│                                         │  [实时初步分析与打标模块]       │  │
│                                         │   └─ QualityAnalyzer (轻规则)  │  │
│                                         └──────────────┬────────────────┘  │
└────────────────────────────────────────────────────────┼───────────────────┘
                                                         │ Win 主动出站
                            HTTP/JSON 控制与拉流 (8765)  │ SSH/SFTP 密码运维 (22)
                                                         ▼
┌──────────────────────────────┐  ┌──────────────────────────────┐  ┌─────┐
│ Linux TX 节点 (e.g. wifi-8)  │  │ Linux RX 节点 (wifi-13/14..) │  │ ... │
│  wimap_agent.py (Py3.4)      │  │  wimap_agent.py (Py3.4)      │  └─────┘
│  ├─ ControlledSetup (TX)     │  │  ├─ ControlledSetup (RX)     │
│  └─ random_packets 托管      │  │  ├─ log_to_file_sync 托管    │
│                              │  │  │  → ~/wimap-captures/...   │
│                              │  │  └─ 分块读流 & 校验接口       │
└──────────────────────────────┘  └──────────────────────────────┘
```

### 关键架构约束
- **单向出站**：控制、监测、拉流与部署连接均由中控主动发起，节点无需知晓中控 IP，规避动态 IP 与入站防火墙限制。
- **三面分离**：HTTP/JSON 负责常规控制与拉流；`ssh2` 密码通道仅用于 Agent/采集器部署、更新与异常兜底；`src/analyzer.js` 独立于控制层执行质量判定。
- **热路径解耦**：RX 端由 `log_to_file_sync` 顺序写入本地文件，Agent 异步尾随流式供给中控，避免网络抖动反压内核 netlink。
- **增量演进**：复用现有 [src/workbench.js](file:///C:/Personal/Workspace/projects/WiMap-Acquire/src/workbench.js)、[src/plan.js](file:///C:/Personal/Workspace/projects/WiMap-Acquire/src/plan.js)、[src/adapters.js](file:///C:/Personal/Workspace/projects/WiMap-Acquire/src/adapters.js) 及 `MockAdapter`。

---

## 2. 模块划分与交付布局

### 2.1 代码模块
| 路径 | 职责 |
| --- | --- |
| `agent/wimap_agent.py` | Ubuntu 14.04 零依赖 Python 3.4 Agent，托管驱动初始化、采包进程与分块拉流 |
| `agent/bin/log_to_file_sync` | 同构 Ubuntu 14.04 同步采集器二进制（SHA-256 `a4fe6d0b...`），供缺失节点自动分发 |
| `src/fleet.js` | 解析校验 `configs/fleet.json`，执行账号推导与单节点凭证/路径覆盖 |
| `src/profile.js` | 解析校验 `configs/profiles/*.json`，执行 `Hz/duration` 与 `count/delay_us` 换算及边界校验 |
| `src/ssh-ops.js` | 纯 JS `ssh2` 密码 SSH/SFTP 封装（并发部署 Agent、`log_to_file_sync` 补齐、`sudo -A` 辅助与异常恢复） |
| `src/agent-adapter.js` | 实现 `DeviceAdapter` 的 HTTP 适配器（心跳、Setup、启停、流与侧文件同步） |
| `src/stream-sink.js` | 中控实时拉流引擎：原始 `.dat` 落盘、2B 帧头解析、500ms 时间桶统计、断点续传、SHA-256 计算 |
| `src/analyzer.js` | 独立初步质量分析模块：输出 `valid`/`invalid`、原因码与 `reset_recommended_nodes` |
| `src/store.js` | 原子写 JSON 状态持久化（`state/workbench-state.json`） |
| `src/workbench.js` | 扩展状态机：全 RX `READY` 门禁、TX 自动收尾、分析打标、重置请示与重采队列 |
| `scripts/build-portable.mjs` | 便携包构建脚本（`esbuild` 打包后端 + 组装前端、Agent、配置与便携 `node.exe`） |

### 2.2 便携包与落盘目录
```text
WiMap-Acquire-Portable/
├── Start-Acquire.cmd                 # 启动本机 127.0.0.1:4173 并打开默认浏览器
├── runtime/node.exe                  # 便携版 Node.js 22+
├── app/
│   ├── server.bundle.mjs             # 打包后的单文件后端（含纯 JS ssh2）
│   ├── public/                       # 前端静态资源
│   └── agent/
│       ├── wimap_agent.py            # 待分发至采集节点的 Python 3.4 Agent
│       └── bin/log_to_file_sync      # 供缺失节点自动分发的同步采集器
├── configs/
│   ├── fleet.json                    # 设备资产清单
│   └── profiles/                     # 采集配置模板（含 Real 与 Mock）
├── state/workbench-state.json        # 持久化状态（配置、标记、重采队列、历史）
├── captures/
│   └── <batch>/<task>/sample-007/
│       ├── manifest.json             # 最新一次尝试的元数据、分析报告与标记
│       ├── rx1.dat                   # 样本顶层存放最新一次原始 .dat
│       ├── rx1.dat.timestamps.csv
│       ├── rx1.dat.meta.json
│       ├── tx.meta.json
│       └── _attempts/                # 重采归档历史废片，保持顶层路径稳定
│           └── attempt-01-invalid/
└── logs/controller.log
```

- **采集节点目录**：
  - 原始采集目录：`/home/<user>/wimap-captures/<batch>/<task>/sample-XXX/<node_id>-a<attempt>.dat`（带 attempt 后缀以匹配 `log_to_file_sync` 的 `O_CREAT|O_EXCL` 非覆盖行为）。
  - Agent 与临时目录：`/home/<user>/wimap-agent/`（含 `wimap_agent.py`、`bin/log_to_file_sync`、`.askpass.sh` 及 `tmp/`；`cleanup` 仅清理 `tmp/`，保留 `.dat`）。
- 既有开发机 Tailscale 托管脚本 [scripts/acquire-ctl.ps1](file:///C:/Personal/Workspace/projects/WiMap-Acquire/scripts/acquire-ctl.ps1) 保持独立保留。

---

## 3. 配置规范

### 3.1 `configs/fleet.json`
```json
{
  "schema_version": 1,
  "defaults": {
    "ssh_port": 22,
    "agent_port": 8765,
    "username_rule": "wifi-last-octet-div10",
    "password": "123456",
    "agent_remote_dir": "/home/{username}/wimap-agent",
    "capture_remote_dir": "/home/{username}/wimap-captures",
    "paths": {
      "log_to_file_sync": "/home/{username}/wifi5300-supplementary-sync-v1.0/netlink/log_to_file_sync",
      "log_to_file_sync_fallback": "/home/{username}/wimap-agent/bin/log_to_file_sync",
      "random_packets": "/home/{username}/linux-80211n-csitool-supplementary-master/injection/random_packets"
    }
  },
  "devices": [
    { "id": "wifi-8", "label": "小电脑 8", "ip": "192.168.0.80", "capabilities": ["wifi5300_tx", "wifi5300_rx"], "position": [8.5, 9.96, 0.8] },
    { "id": "wifi-13", "label": "小电脑 13", "ip": "192.168.0.130", "capabilities": ["wifi5300_tx", "wifi5300_rx"], "position": [5.3, 11.56, 0.8] },
    { "id": "wifi-14", "label": "小电脑 14", "ip": "192.168.0.140", "capabilities": ["wifi5300_tx", "wifi5300_rx"], "position": [5.3, 8.36, 0.8] }
  ]
}
```
- 规则 `wifi-last-octet-div10`：IP 末段须为 10 的正整数倍（如 `.80` → `wifi-8`、`.130` → `wifi-13`），否则须显式指定 `username`。单节点字段可覆盖 `defaults`。

### 3.2 `configs/profiles/<name>.json`
```json
{
  "schema_version": 1,
  "profile_id": "real-1tx2rx-1000hz-10s",
  "mode": "real",
  "experiment_batch": "2025-04-06",
  "task": "tracking",
  "scenario": "Indoor tracking lab",
  "index_range": [1, 60],
  "modal": ["wifi"],
  "wifi": {
    "channel": 64,
    "bandwidth": "HT20",
    "tx_rate_hex": "0x4101",
    "sample_rate_hz": 1000,
    "duration_s": 10,
    "packet_length": 100,
    "inject_mode": 1,
    "pre_roll_ms": 200,
    "post_roll_ms": 300,
    "tx_node": "wifi-8",
    "rx_nodes": ["wifi-13", "wifi-14"]
  },
  "analysis": {
    "stall_zero_seconds": 2.5,
    "min_packet_yield_ratio": 0.95,
    "max_rx_imbalance_ratio": 0.35
  }
}
```
- 参数换算：`delay_us = Math.round(1_000_000 / sample_rate_hz)`、`count = Math.round(sample_rate_hz * duration_s)`；校验 `delay_us >= 1`、`count >= 1`、`count * delay_us < 2 ** 31`，且 `tx_node` 与 `rx_nodes` 均存在于 `fleet.json` 且不重叠。

---

## 4. Linux Agent 设计（`agent/wimap_agent.py`）

### 4.1 运行约束与提权策略
- 仅使用 Python 3.4.0 标准库（禁用 f-string、`subprocess.run`、`typing`、`secrets`、`http.server.ThreadingHTTPServer`）。
- 采用 `socketserver.ThreadingMixIn` + `http.server.HTTPServer`（`daemon_threads = True`、`allow_reuse_address = True`），`Handler.wbufsize = 65536`（`BufferedWriter` 防止 Python 3.4 socket 短写），流接口使用 HTTP/1.1 显式 `Transfer-Encoding: chunked`。
- **提权回退**：优先使用 `sudo -n`；当检测到目标节点要求密码且环境变量 `SUDO_ASKPASS` 指向 `0700` 私有辅助脚本时，自动回退 `sudo -A`。
- **RX 二进制解析**：优先使用节点既有的 `log_to_file_sync`，缺失时使用 `ssh-ops.js` 自动分发至 `~/wimap-agent/bin/log_to_file_sync` 的副本。

### 4.2 受控网卡初始化流程
| 步骤 | TX (`wifi5300_tx`) | RX (`wifi5300_rx`) | 超时与校验 |
| --- | --- | --- | --- |
| 1. 清理进程 | 停止残留 `random_packets` / `log_to_file*` | 同左 | 3s 后强杀 |
| 2. 重载驱动 | `rfkill unblock all` → `modprobe -r` → `modprobe iwlwifi debug=0x40000` | `rfkill unblock all` → `modprobe -r` → `modprobe iwlwifi connector_log=0x1` | 单步超时 10s |
| 3. 等待接口 | 轮询 `ifconfig wlan0` | 轮询 `ifconfig wlan0 down` + `iwconfig wlan0 mode monitor` | 200ms 间隔，上限 10s |
| 4. 配置信道 | `iw dev wlan0 interface add mon0 type monitor` → `wlan0 down` → `mon0 up` → `iw dev mon0 set channel <ch> <bw>` → `mon0 up` | `ifconfig wlan0 up` → `iw dev wlan0 set channel <ch> <bw>` → `ifconfig wlan0 up` | 任一步非零即中止 |
| 5. 速率写入 | `tee` 写入 `tx_rate_hex` 至唯一匹配的 `monitor_tx_rate` | 跳过 | 0 个或多个匹配均报错 |
| 6. 后置读回 | 经 `nl80211 GET_INTERFACE` 校验 `mon0` 频点/HT 带宽且 `cat monitor_tx_rate == int(tx_rate_hex, 16)` | 经 `nl80211 GET_INTERFACE` 校验 `wlan0` 频点/HT 带宽与 monitor 模式 | 失败即判定 Setup 失败 |

### 4.3 进程托管与实时拉流
- 子进程使用 `subprocess.Popen(..., preexec_fn=os.setsid)` 独立进程组启动；停止时向进程组发送 `SIGINT`，超时后升级 `SIGTERM` / `SIGKILL`。
- RX 启动阻塞读取 `log_to_file_sync` stdout 直到捕获 `READY` 行（超时 5s）。
- `GET /runs/:runId/stream?offset=<n>` 先检查进程存活状态再读文件块，以 chunked 流输出；读到 EOF 且进程存活时休眠 30ms，进程退出并排空尾部后输出 `0\r\n\r\n`。

### 4.4 Agent HTTP 接口契约
| 端点 | 用途 | 关键载荷 |
| --- | --- | --- |
| `GET /health` | 存活与版本 | `{ ok, agent_version, script_sha256, utc_ms, hostname, uptime_s }` |
| `GET /status` | 状态轮询（1–2s） | `{ phase, role, nic: { iface, mode, channel, width, frequency_mhz, tx_rate_hex }, active_run: { run_id, pid, alive, bytes_written, started_at, exit_code }, last_error, startup_orphan_pids }` |
| `POST /setup` | 受控初始化 / Reset NIC | 入参 `{ role, channel, bandwidth, tx_rate_hex }`；返回 `{ ok, steps[], verified_nic }` |
| `POST /preflight` | 采前校验 | 入参 `{ role, paths, expected_nic }`；返回 `{ ok, checks[], verified_nic, utc_ms }` |
| `POST /start` | 启动采集或发包 | RX: `{ run_id, role: "rx", batch, task, sample_index, attempt, node_id }`；TX: `{ run_id, role: "tx", count, length, mode, delay_us }` |
| `GET /runs/:runId/stream` | 原始 `.dat` 实时流 | Query `?offset=<bytes>`；`application/octet-stream` chunked 流 |
| `POST /stop` | 幂等优雅停止 | `{ run_id }` → `{ ok, exit_code, dat_path, dat_size, dat_sha256, sidecars_ready }` |
| `POST /abort` | 紧急中止 | `{ run_id }` → 停止进程并清理本次 `tmp/` 文件 |
| `GET /runs/:runId/sidecars` | 拉取侧文件与校验 | `{ timestamps_csv, meta_json, dat_sha256, dat_size }` |
| `POST /runs/:runId/cleanup` | 清理中间临时文件 | 仅删除 `wimap-agent/tmp/<run_id>.json` |
| `GET /logs` | 结构化日志 | Query `?lines=200` |

---

## 5. 初步分析与打标模块（`src/analyzer.js`）

### 5.1 输入输出契约
`QualityAnalyzer` 为纯函数式规则管道，不依赖网络与设备对象：

```js
RunAnalysisInput = {
  expected_count,
  sample_rate_hz,
  duration_s,
  analysis_config, // { stall_zero_seconds, min_packet_yield_ratio, max_rx_imbalance_ratio }
  tx_result,       // { exit_code, started_at, stopped_at }
  rx_results: [
    {
      device_id, node_id, dat_path, sha256_ok, bytes_received,
      packet_count, truncated_tail_bytes,
      timeline_buckets: [ { t_ms, packets, bytes } ] // 500ms 粒度
    }
  ]
}

QualityReport = {
  verdict: 'valid' | 'invalid',
  auto_tagged: true,
  reasons: [ { code, severity, node_id, message, metrics } ],
  reset_recommended_nodes: ['wifi-14'],
  summary: '...'
}
```

### 5.2 v1 轻量规则管道与下游边界
规则序列：`[checkIntegrity, checkTxCompletion, checkRxStall, checkPacketYield, checkCrossRxBalance]`
1. `checkIntegrity`：`sha256_ok === true`、`bytes_received > 0`、`truncated_tail_bytes === 0`。
2. `checkTxCompletion`：TX 正常退出 `exit_code === 0`（手动 Abort 标记 `invalid` + `aborted_by_user`）。
3. `checkRxStall`：TX 活跃期内单 RX 连续无新包达到有效断流阈值 `effective_stall_s = Math.max(stall_zero_seconds, 4096 / (215 * sample_rate_hz) + 1)`（兼顾 `log_to_file_sync` 4096 B 块可见周期）时判 `invalid`（`rx_stall`），并将该节点加入 `reset_recommended_nodes`。
4. `checkPacketYield`：单 RX `packet_count / expected_count < min_packet_yield_ratio`（默认 **`0.95`**）判 `invalid`（`low_packet_yield`）；若接近 0 则加入 `reset_recommended_nodes`。
5. `checkCrossRxBalance`：多 RX 中单节点收包偏离中位数超过 `max_rx_imbalance_ratio` 时输出 `rx_imbalance` 警示。

- **人工改标**：通过 `PATCH /api/runs/:runId/tag` 更新 `{ verdict, note }`，保留 `auto_report` 与 `manual_override` 记录。
- **下游 CSI 检测解耦**：对 `.dat` 内部 CSI 载荷（如 `0xbb` beamforming 记录、RSSI/SNR）的深度校验由独立外部模块直接读取中控 `captures/<batch>/<task>/sample-XXX/*.dat` 与 `manifest.json`，必要时经 `PATCH /api/runs/:runId/tag` 回写标记。

---

## 6. 状态机、重采队列、控制 API 与界面布局

### 6.1 状态流转
```text
idle ─(deploy)─► synced ─(setup)─► configured ─(preflight)─► ready
                                                               │ (手动 Start)
                                                               ▼
                                                           arming_rx (全 RX READY + 拉流)
                                                               │ (等 pre_roll_ms 启 TX)
                                                               ▼
                                                           recording (掉包高亮，正常采完；支持 Abort)
                                                               │ (TX exit=0 + post_roll_ms)
                                                               ▼
                                                           finishing (SIGINT → 尾包 → SHA-256 → cleanup tmp)
                                                               │
                                                               ▼
                                                    QualityAnalyzer.analyze()
                                                 ┌─────────────┴─────────────┐
                                               valid                      invalid
                                                 ▼                           ▼
                                         落盘 manifest, 编号推进      标为废片并入待重采队列；
                                                                   若存在建议重置节点则弹出请示条
```

### 6.2 集中重采与归档规则
- 按 `(experiment_batch, task)` 汇总最新状态为 `invalid` 的样本编号构成升序 `retake_queue`。
- **顺采模式（Sequential）**：`next_index` 取 `index_range` 中最小未采编号。
- **集中重采模式（Retake）**：`next_index` 锁定 `retake_queue[0]`；重采落盘前将中控本地 `sample-XXX/` 既有文件移至 `sample-XXX/_attempts/attempt-NN-invalid/`，新文件写入顶层；通过校验后自动移出 `retake_queue`。

### 6.3 控制台主次布局
```text
┌────────────────────────────────────────────────────────────────────────────┐
│ [WiMap Acquire]  控制台 | 配置管理 | 采集历史      配置:[1发2收-1000Hz ▼]   │
├────────────────────────────────────────────────────────────────────────────┤
│ 模式: [顺采 #012] [集中重采 (待重采: 3)]         [自检]  [● 开始采集]       │
│ [条件展开] ⚠ #011 判废：wifi-14 断包  [重置 wifi-14] [重置全部 RX] [忽略]  │
├─────────────────────────────────────────────┬──────────────────────────────┤
│ 【主区 ~68%】1 TX + N RX 实时状态墙          │ 【次区 ~32%】                 │
│  TX 卡片: 在线/信道/速率/进度条/[Reset]      │  上次分析摘要 & 人工改标/备注 │
│  RX1..RXn 卡片: 实时 Hz / 累计包数 /         │  XY 平面拓扑图（可折叠）      │
│                 迷你时间桶条 / [Reset]       │  事件日志（按级别筛选）       │
└─────────────────────────────────────────────┴──────────────────────────────┘
```

### 6.4 异常处理表
| 场景 | 处理方式 |
| --- | --- |
| Setup 超时或读回不匹配 | 立即返回失败步骤与 stderr；支持单节点 `Reset NIC` |
| 任一 RX `READY` 失败/超时 | 不触发 TX，向已启动 RX 发 `/abort`，释放样本编号，状态回退至 `configured` |
| 采集中 RX 断包（后续 0 包） | 高亮异常节点并正常采完 → 自动判废入队 → 弹出请示条待操作者确认后 `Reset NIC` |
| 采集中短暂断网 | 节点继续落盘；中控按 `offset` 重连续传并校验 SHA-256 |
| `stop` 部分节点未确认 | 进入 `stop-failed`，仅重试未确认节点；持续失联时走 `ssh2` 清理 |
| 中控意外重启 | 加载 `state/workbench-state.json`，查询各机 `/status` 发现残留进程并提示清理 |

### 6.5 中控 HTTP API 契约
- **兼容既有接口**：`GET /healthz`、`GET /api/state`、`GET /api/runs/:id`、`POST /api/validate`、`PUT /api/plan`、`POST /api/commands/:action`（`configure` / `preflight` / `start` / `stop`，新增 `deploy` / `setup` / `abort`）。
- **新增接口**：
  - `GET /api/fleet`、`PUT /api/fleet`
  - `GET /api/profiles`、`POST /api/profiles`、`PUT /api/profiles/:id`、`POST /api/profiles/:id/select`
  - `POST /api/capture-mode`（`{ mode: 'sequential' | 'retake' }`）
  - `POST /api/devices/:id/reset-nic`、`POST /api/devices/reset-recommended`、`GET /api/devices/:id/logs?lines=200`
  - `PATCH /api/runs/:id/tag`（`{ verdict: 'valid' | 'invalid', note?: string }`）
  - `POST /api/prompt/dismiss`、`POST /api/orphans/clear`

---

## 7. 部署、打包与验证

- **并发部署（`src/ssh-ops.js`）**：基于纯 JS `ssh2` 通过 `Promise.all` 并发部署 Agent、按需分发 `log_to_file_sync` 至 `~/wimap-agent/bin/`，并配置 `0700` `.askpass.sh` 供 `sudo -A` 回退。
- **便携打包（`scripts/build-portable.mjs`）**：`esbuild` 打单文件后端 + 内置 `node.exe`；持久化采用临时文件写后 `rename` 原子写 JSON，无原生 C++ 编译依赖。
- **两层验证**：
  - **L1（`node --test`）**：配置校验与账号推导、Hz/微秒换算、`LiveStreamSink` 2B 帧头解析与断流续传、`QualityAnalyzer` 规则管道、集中重采归档、`sudo -A` 回退与同步器分发逻辑、基于 4 个本地 Fake HTTP Agent 的 **1 TX + 3 RX** 并发测试。
  - **L2（局域网实机回归）**：开发机 `codex` 直连三台实机（TX = `wifi-8` `.80`、RX = `wifi-13` `.130` & `wifi-14` `.140`）验证真实空口非空 CSI 采集、判废重采与单机 `Reset NIC`。
