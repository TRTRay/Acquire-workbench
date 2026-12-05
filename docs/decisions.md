# WiMap-Acquire 架构决策记录与实机基线

- **版本**：v1.0
- **状态**：Frozen
- **更新日期**：2026-12-05

---

## 1. 实机环境与源码基线（2026-12-05 巡检）

### 1.1 Windows 开发机
- Windows 11 Pro (Build 26200)，以太网 `192.168.0.190/24`；至 `192.168.0.130` ping 4/4、0% 丢包、RTT 0 ms。
- 预装 OpenSSH `9.5p2`、Node `v24.12.0`、Python `3.13.5` / `3.12.7`；无系统级 `sshpass` / `plink` / `rsync`。

### 1.2 测试采集节点（`192.168.0.130`，`wifi-13`）
- **系统**：Ubuntu 14.04.3 LTS (`x86_64`)、内核 `3.19.0-80-generic`、EGLIBC `2.19-0ubuntu6.6`、Upstart `1.12.1`（无 `systemd`）。
- **硬件**：Intel Celeron J1900 4C / 7.7 GB RAM / 92 GB 可用磁盘；`eth0 = 192.168.0.130/24`；Intel WiFi Link 5300 (`8086:4235`) 及补丁模块 `/lib/modules/3.19.0-80-generic/updates/iwlwifi.ko`。
- **工具与权限**：Python `3.4.0` / `2.7.6`、GCC `4.8.4`、`rsync 3.1.0`、`scp`、`curl`、`ntpdate`；无 `node`/`go`/`tmux`/`screen`/`socat`/`chronyc`/`ntpq`；`wifi-13` 具备免密 `sudo`。
- **时钟**：`NTP synchronized: no`，无外网连接。

### 1.3 节点现有源码审计
- **`setup_inject.sh` / `setup_monitor_csi.sh`**（`master` 与 `sync-v1.0` 对应文件 SHA-256 相同）：第 5–9 行存在无休眠、无重试上限、无超时的 `while [ $? -ne 0 ]` 循环；无 `set -e` 与后置校验；TX 打印的 `0x4101` 来自 `tee` 回显 stdin（`find` 为空时仍输出），须回读 `/sys/kernel/debug/iwlwifi/*/iwldvm/debug/monitor_tx_rate` 验证生效（`0x4101` 对应 Antenna A | HT | MCS1 | 单流 | HT20 | Normal GI，未初始化时为 `0x0`）。
- **`log_to_file.c` / `log_to_file_sync.c`**：`.dat` 均为无全局头的连续 `[2B big-endian length L][L bytes netlink payload]`（历史样例 `test009.dat` 首帧 `00 d5 bb`，213 B payload / 215 B 记录）；`log_to_file_sync` 额外提供 `O_CREAT|O_EXCL` 防覆盖、`READY` 即时刷新、接收丢失检测、`.timestamps.csv`、`.meta.json` 及 `SIGINT`/`SIGTERM` 优雅退出。其 DAT 文件使用 `_IOFBF` 缓冲且循环内无 `fflush`，实测首个 4096 B 块在第 20 条 215 B 记录后对读端可见（约 20 ms @ 1000 Hz、2 s @ 10 Hz、20 s @ 1 Hz）。
- **网卡读回与模式切换特性**：节点预装 `iw 3.4` 在 `iw dev <iface> info` 中不输出信道字段，需经 `AF_NETLINK` `nl80211 GET_INTERFACE` 读取实际频点与 HT 带宽；RX 切换 monitor 前需在重试循环内先 `ifconfig wlan0 down` 以避开 NetworkManager 占用导致的 `Device or resource busy`。
- **`log_to_server.c`**：写死 `192.168.0.190:6000`，仅发送解码后的 1440 B 固定 3-RX float64（丢失原始 `.dat` 与元数据）；无帧边界且单次 `send()` 不处理短写；阻塞发送无超时易反压引发 `ENOBUFS`；重连失败静默丢帧。
- **`random_packets.c`**：CLI 为 `random_packets <count> <length> <mode> <delay_us>`；基于 `CLOCK_MONOTONIC` 固定起点步进 `r = delay_us * i - E`、`usleep(r)`，名义采样率 `1_000_000 / delay_us` Hz，发完有限 `uint32 count` 包后退出返回 `0`；`delay_us * i` 为 32 位整型运算。`192.168.0.130` 上仅 `master/injection/random_packets` 已编译。

---

## 2. 架构决策记录（ADR）

| 编号 | 决策 | 依据 |
| --- | --- | --- |
| **ADR-001** | 极简 Python 3.4 本地 HTTP Agent + SSH 运维通道 | 解耦采集进程与网络连接，局域网 JSON 监测低开销易排障；适配无网 Ubuntu 14.04 / EGLIBC 2.19，避免重型跨端依赖 |
| **ADR-002** | 中控主动 HTTP 拉流 + 复用 `log_to_file_sync` | 保留 100% 原始 `.dat` 格式，采集热路径与网络解耦避免 `ENOBUFS`；单向出站适配便携机动态 IP 且规避入站防火墙 |
| **ADR-003** | 纯 JS `ssh2` 密码鉴权，不依赖 SSH key | 便携机跨设备迁移零凭证配置；避免 Windows `ssh.exe` 非交互输密码限制与 PTY 依赖 |
| **ADR-004** | 双层独立配置（`fleet.json` + `profiles/*.json`） | 分离静态节点资产与动态采集方案，支持多场景快速切换 |
| **ADR-005** | 节点 `.dat` 落盘于 `~/wimap-captures/<batch>/<task>/` 并保留，仅清理 `tmp/` | 满足 `.dat` 留存要求；文件名带 attempt 后缀兼容 `O_EXCL`；不做低磁盘预警 |
| **ADR-006** | 不做强制多机时钟同步 | 离线环境缺乏统一时间源；记录各节点与中控时间戳及 RTT 交由下游离线对齐 |
| **ADR-007** | 两层测试（L1 本地仿真 + L2 局域网实机），不建容器环境 | 容器无法仿真内核 `3.19` 与 Intel 5300 驱动；开发机可直接访问局域网实机，降低维护成本 |
| **ADR-008** | 绿色便携包（`esbuild` + 便携 `node.exe`）+ 原子 JSON 持久化 | 零原生 C++ 编译依赖，无 Tailscale/计划任务耦合，适配移动 Windows 设备解压即跑 |
| **ADR-009** | 独立初步分析与打标模块（`src/analyzer.js`），收包率阈值 `0.95` | 与控制层解耦；v1 落地 4 条轻量流式/完整性规则（`< 95%` 判废），深度 CSI 载荷校验归属独立下游模块检测中控本地 `.dat` |
| **ADR-010** | 手动逐次采集 + 先标记后集中重采 + `_attempts/` 归档 | 贴合实验室采样节奏；旧废片归档至 `_attempts/` 保留追溯，样本顶层始终提供最新数据 |
