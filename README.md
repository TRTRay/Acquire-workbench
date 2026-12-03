# WiMap-Acquire

WiMap 无线感知实验的多设备采集工作台。浏览器可以编辑实验方案、控制设备并预览原始文件清单，采集后的清洗和对齐由下游工具完成。

## 本地启动

在仓库根目录使用 Node.js 22 或更高版本。项目只用 Node.js 和浏览器原生模块，无需安装依赖或构建前端。

```sh
npm start
```

打开 [本地工作台](http://127.0.0.1:4173)。用 Ctrl+C 停止服务。需要修改端口时，可在 PowerShell 中先执行 `$env:PORT = '4180'`。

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

第一条命令检查前后端模块语法。测试覆盖模板往返、校验、同步触发、异常恢复、编号边界，以及通过 HTTP 完成一次采集并读取清单的流程。
