# WiMap-Acquire

WiMap 无线感知实验的多设备采集工作台。浏览器可以编辑实验方案、控制设备并预览原始文件清单，采集后的清洗和对齐由下游工具完成。

## 安装与启动

Windows 与 macOS 均需要 Node.js 22 或更高版本，首次克隆或更新依赖后在仓库根目录执行 `npm ci`。默认服务端口统一为 **`4178`**。

### macOS 本地运行（开发与调试）

macOS 端以本机回环后台服务方式运行于 [http://127.0.0.1:4178/](http://127.0.0.1:4178/)，不占用当前终端，也不接管 Tailscale Serve 转发。

| 命令 | 作用 |
| --- | --- |
| `./acquire`（或 `npm run up`） | 后台启动服务；若已在运行，自动结束旧进程后重启 |
| `./acquire stop`（或 `npm run down`） | 停止后台服务 |
| `./acquire status`（或 `npm run status`） | 查看运行状态与 `/healthz` |
| `./acquire logs`（加 `-f` 实时跟踪） | 查看最近日志（位于 `~/Library/Logs/WiMap-Acquire`） |

可通过 `PORT` 覆盖端口（如 `PORT=4179 ./acquire`）。通过 USB 网卡直连隔离实验交换机（如 `192.168.0.0/24`）时，建议在系统网络设置中将有线网口的 **路由器（Router）留空**，避免断开 Wi-Fi 时生成无效默认路由影响外网访问。

### Windows 一键启动，Mac 通过 Tailscale 访问

Windows 需安装并登录 Tailscale。

1. 在 Windows 双击仓库根目录的 `Start-Acquire.cmd`，或在仓库中运行 `npm run up`。启动器在本地健康检查和 Tailscale TCP `4178` 转发就绪后输出访问地址；重复启动会复用健康的实例。
2. Windows 打开 [本地工作台](http://127.0.0.1:4178/)。Mac 登录同一 tailnet 后，打开 [win:4178](http://win:4178/) 或 [100.93.55.50:4178](http://100.93.55.50:4178/)。可用 `curl -i http://win:4178/healthz` 确认响应为 HTTP 200，JSON 中的 `pid` 对应 Windows 上的 Node 进程。
3. 在 Windows 运行 `npm run status` 查看计划任务、Node PID、本地健康检查、转发规则和访问地址。双击 `Stop-Acquire.cmd` 或运行 `npm run down` 即可停止服务、注销计划任务并关闭 TCP `4178` 转发。停止时会比对 `443` 和 `8443` 的 Serve/Funnel 配置。

启动器为当前用户注册隐藏的登录任务 `WiMap-Acquire-Controller` 并立即运行。Node 只监听 Windows 回环地址，Tailscale Serve 为 tailnet 提供 TCP `4178` 转发。监督进程在 Node 退出或连续三次健康检查失败后重启子进程，重试间隔最长 30 秒，并每 15 秒校验 Tailscale 转发规则。日志位于 `%LOCALAPPDATA%\WiMap-Acquire\logs`。服务重启会清空内存中的采集状态。

## 手动运行

需要前台运行时，在仓库根目录执行以下命令。

```sh
npm start
```

默认地址为 `http://127.0.0.1:4178/`，用 Ctrl+C 停止。独立服务支持环境变量 `HOST`、`PORT`，也可用 `npm start -- --port 4180` 覆盖端口。Windows 一键启动器固定管理 `4178`。

## 完成一次采集

1. 默认方案包含一个 WiFi TX、两个 Intel 5300 RX 和一个机器人轨迹节点。打开 **Experiment plan**，编辑参数，也可以用 **Import JSON** 载入 [完整模板示例](examples/template.json)。**Export JSON** 下载当前草案，**Apply plan** 把草案应用到控制器。
2. 在 **Console** 依次点击 **Push parameters**、**Run pre-flight**、**Start acquisition**。展开设备行可查看坐标、采样率和检查结果。拓扑图显示平面坐标，橙色轨迹用于模拟机器人运动。
3. 点击 **Stop acquisition**。所有设备确认停止后，**View manifest** 显示本次采集的元数据、UTC 起止时间、模拟原始文件路径和估算样本数。点击 **Download JSON** 保存清单。历史清单也可以在 **Run history** 中打开。
4. 同一批次和任务使用闭区间 `index_range` 内下一个未用编号。停止成功后可直接开始下一次采集。达到上限后需扩展范围或切换批次。修改方案后需要重新下发参数并检查设备。

同一服务的多个浏览器共享控制器。刷新页面会恢复当前状态，重启服务会清空内存中的方案、编号、日志和历史。演示模式生成清单和采样数估计，实际原始数据写入由硬件适配器实现。

## 元数据与单位

示例按 `resources/datasets/experiments/template.json` 的字段和数值组织，工作台可独立运行。基础字段为 `experiment_batch`、`task`、`modal`、`index_range`。`scenario` 是可选文本，导入原模板后可直接导出。额外模态（如 `mmv`、`acoustic`）和自定义字段随元数据保留，控制器仅注册启用的 WiFi 和机器人节点。

| 字段 | 含义 |
| --- | --- |
| `wifi.tx_position` | 按 X、Y、Z 顺序排列的坐标，单位 m |
| `wifi.rx_positions` | 以 RX ID 为键，每个值为三维坐标 |
| `wifi.sample_rate`、`wifi.bandwidth` | 采样率与带宽，单位 Hz |
| `robot.velocity`、`robot.sample_rate` | 移动速度（m/s）和轨迹采样率（Hz） |

## 结构与硬件接入

| 路径 | 职责 |
| --- | --- |
| `public/` | 控制台、方案编辑器、拓扑图与历史清单 |
| `server.js` | 本机 HTTP 服务、静态资源与控制 API |
| `src/plan.js` | 元数据校验、默认方案与设备注册表 |
| `src/workbench.js` | 设备状态、参数下发、启停、编号与历史 |
| `src/adapters.js` | 异步设备接口和默认的 `MockAdapter` |
| `examples/template.json`、`test/` | 完整元数据示例与自动验证 |

在 `DeviceAdapter` 中实现 `configure(device, plan)`、`preflight()`、`start(run)` 和 `stop(run)`。通过 `new Workbench({ mode, makeAdapter })` 按设备角色构造 SSH、ROS 或 socket 适配器，再将该实例传给 `createWorkbenchServer`。所有节点收到同一个运行 ID 和逻辑 UTC 触发时间，真实设备的时钟对齐、触发精度与超时由接入层确定。

`preflight()` 可以返回含 `detail` 的对象，失败时抛出异常。`stop(run)` 返回该节点的原始文件描述。设备处理停止请求时应支持幂等重试，包括部分启动后的清理。控制器仅重试未确认停止的节点，等待全部确认后才提交清单、推进编号。

## 验证

```sh
npm run check
npm test
```

第一条命令检查前后端及控制脚本语法。测试覆盖模板往返、校验、同步触发、异常恢复、编号边界、完整 HTTP 采集流程、健康检查、启动参数与 `EADDRINUSE` 快速退出，以及 Tailscale IP 和 MagicDNS 地址的同源校验；Windows 上验证 PowerShell 启动器语法，macOS/Linux 上验证 Bash 启动器语法。
