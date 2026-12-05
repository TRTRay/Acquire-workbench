# WiMap-Acquire 架构决策记录与实机基线

- **版本**：v1.1
- **状态**：Frozen
- **更新日期**：2026-12-05

---

## 1. 实机环境与源码基线（2026-12-05 巡检与对齐）

### 1.1 Windows 开发机
- Windows 11 Pro (Build 26200)，以太网 `192.168.0.190/24`；至 `wifi-8` / `wifi-13` / `wifi-14` 均为 ping 0% 丢包、RTT < 1 ms。
- 预装 OpenSSH `9.5p2`、Node `v24.12.0`、Python `3.13.5` / `3.12.7`；Node 已引入纯 JS `ssh2`（0 个原生 `.node` 模块）。

### 1.2 已对齐的三台采集节点（`wifi-8` / `wifi-13` / `wifi-14`）
- **统一系统与硬件**：Ubuntu 14.04.3 LTS (`x86_64`)、内核 `3.19.0-80-generic`、EGLIBC `2.19-0ubuntu6.6`、Upstart `1.12.1`（无 `systemd`）、4 核 J1900 / 7.7 GB RAM / 92–94 GB 可用磁盘、Intel WiFi Link 5300 (`03:00.0`)、无线接口名统一为 `wlan0`（`phy0`）、`iw 3.4`、`iwlwifi` 驱动 `srcversion C4D47D3B28FBE9F3F71F861`、Python `3.4.0`、NetworkManager 运行中。
- **SSH 握手耗时**：离线节点 `sshd` 单次握手约 10.2 s（受反向 DNS 影响），`ssh2` `readyTimeout` 设为 35 s 且多机部署并发执行。
- **权限对齐**：`wifi-13`、`wifi-8` 通过 `/etc/sudoers` 配置免密 `sudo`；`wifi-14` 已通过 `visudo` 校验安装 `/etc/sudoers.d/wifi-14-nopasswd`（`0440`），三机 `sudo -n true` 均通过。
- **二进制对齐**：`log_to_file_sync`（SHA-256 `a4fe6d0b8b6da66d819a792863ff76ba1dff8e7f94971f10c0f9a5c2eea44c4c`）在 `wifi-13`/`wifi-14` 位于 `~/wifi5300-supplementary-sync-v1.0/netlink/log_to_file_sync`，在缺失 `sync-v1.0` 包的 `wifi-8` 上已按方案 A 原子部署至 `~/wimap-agent/bin/log_to_file_sync`（`0755`，`ldd` 零缺失）；三机 `master/injection/random_packets` 均存在且可执行（`wifi-8` 为静态 ELF）。
- **空口丢包基准（2026-12-05 实测）**：13 组三机实采（124,000 发包请求、26 份 `.dat`）内核/netlink 丢包为 0、双端 SHA-256 全部一致；1000 Hz HT20 `0x4101` 下 `CH 149`（5745 MHz）单机收包率 `98.23%–99.74%`（与历史 320 份 `.dat` 中位 `99.55%–99.59%` 一致），`CH 36` 为 `96.60%–98.71%`，`CH 64` 下 `wifi-14` 受限于信道相关损耗维持 `87.96%–90.70%`（85.3% 漏帧被 `wifi-13` 正常收到）。确认 `min_packet_yield_ratio = 0.95` 有效，当前摆放推荐优先选用 `CH 149`。

### 1.3 节点源码与驱动特性
- **`setup_inject.sh` / `setup_monitor_csi.sh`**（`master` 与 `sync-v1.0` 对应文件 SHA-256 相同）：含无超时死循环且无后置校验；TX 输出的 `0x4101` 由 `tee` 回显 stdin 产生，真实状态须回读 `/sys/kernel/debug/iwlwifi/*/iwldvm/debug/monitor_tx_rate`（`0x4101` 对应 Antenna A | HT | MCS1 | 单流 | HT20 | Normal GI，未设置时为 `0x0`）。
- **`log_to_file.c` / `log_to_file_sync.c`**：`.dat` 均为无全局头的连续 `[2B big-endian length L][L bytes netlink payload]`（历史样例 `test009.dat` 首帧 `00 d5 bb`，213 B payload / 215 B 记录）；`log_to_file_sync` 额外提供 `O_CREAT|O_EXCL`、`READY` 即时刷新、接收丢失检测、`.timestamps.csv`、`.meta.json` 及 `SIGINT`/`SIGTERM` 优雅退出。其 DAT 使用 `_IOFBF` 缓冲且循环内无 `fflush`，实测首个 4096 B 块在第 20 条 215 B 记录后对读端可见（约 20 ms @ 1000 Hz、2 s @ 10 Hz、20 s @ 1 Hz）。
- **网卡读回与模式切换**：`iw 3.4` 在 `iw dev <iface> info` 中不输出信道字段，Agent 经 `AF_NETLINK` `nl80211 GET_INTERFACE` 读取频点与 HT 带宽；RX 切换 monitor 前需在重试循环内先 `ifconfig wlan0 down` 避开 NetworkManager 占用。
- **`log_to_server.c`**：写死 `192.168.0.190:6000`，仅发送解码后的 1440 B 固定 3-RX float64；无帧边界且单次 `send()` 不处理短写；阻塞发送无超时易反压引发 `ENOBUFS`。
- **`random_packets.c`**：CLI 为 `random_packets <count> <length> <mode> <delay_us>`；基于 `CLOCK_MONOTONIC` 固定起点步进，名义频率 `1_000_000 / delay_us` Hz，发完有限 `uint32 count` 包后退出返回 `0`；`delay_us * i` 为 32 位整型运算。

---

## 2. 架构决策记录（ADR）

| 编号 | 决策 | 依据 |
| --- | --- | --- |
| **ADR-001** | 极简 Python 3.4 本地 HTTP Agent + SSH 运维通道 | 解耦采集进程与网络连接，局域网 JSON 监测低开销易排障；适配无网 Ubuntu 14.04 / EGLIBC 2.19 |
| **ADR-002** | 中控主动 HTTP 拉流 + 复用 `log_to_file_sync` | 保留 100% 原始 `.dat` 格式，采集热路径与网络解耦避免 `ENOBUFS`；单向出站适配便携机动态 IP 且规避入站防火墙 |
| **ADR-003** | 纯 JS `ssh2` 密码鉴权，不依赖 SSH key | 便携机跨设备迁移零凭证配置；避免 Windows `ssh.exe` 非交互输密码限制与 PTY 依赖 |
| **ADR-004** | 双层独立配置（`fleet.json` + `profiles/*.json`） | 分离静态节点资产与动态采集方案，支持多场景快速切换 |
| **ADR-005** | 节点 `.dat` 落盘于 `~/wimap-captures/<batch>/<task>/` 并保留，仅清理 `tmp/` | 满足 `.dat` 留存要求；文件名带 attempt 后缀兼容 `O_EXCL`；不做低磁盘预警 |
| **ADR-006** | 离线不做多机时钟同步 | 后期针对落盘数据离线对齐，系统不在采集期强制校时 |
| **ADR-007** | 两层测试（L1 本地仿真 + L2 局域网实机），不建容器环境 | 容器无法仿真内核 `3.19` 与 Intel 5300 驱动；开发机可直接访问局域网实机 |
| **ADR-008** | 绿色便携包（`esbuild` + 便携 `node.exe`）+ 原子 JSON 持久化 | 零原生 C++ 编译依赖，无 Tailscale/计划任务耦合，适配移动 Windows 设备解压即跑 |
| **ADR-009** | 独立初步分析与打标模块（`src/analyzer.js`），收包率阈值 `0.95` | 与控制层解耦；v1 落地 4 条轻量流式/完整性规则（`< 95%` 判废），深度 CSI 载荷校验归属独立下游模块检测中控本地 `.dat` |
| **ADR-010** | 手动逐次采集 + 先标记后集中重采 + `_attempts/` 归档 | 贴合实验室采样节奏；旧废片归档至 `_attempts/` 保留追溯，样本顶层始终提供最新数据 |
| **ADR-011** | `sudo -n` 为主 + `sudo -A` 密码回退；方案 A 自动分发 `log_to_file_sync` | 已对齐节点走免密 `sudo`；未来新增未配置节点无需改 `/etc/sudoers` 或手动拷包即可运行 |
| **ADR-012** | 三机真机测试角色：`wifi-8` (`.80`) 作 TX，`wifi-13` / `wifi-14` 作 RX | 贴合现场硬件摆放并覆盖三机真实空口非空 CSI 联调 |
