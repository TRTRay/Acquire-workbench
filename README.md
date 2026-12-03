# WiMap-Acquire

多设备无线感知实验集中控制与数据采集工作台（Demo / Workbench）。

## 定位

- 对应实验流程最前端的实操采集阶段（信号采集完成后的离线清洗与对齐在下游完成）。
- 提供实验方案交互导入/编辑与标准化元数据生成（兼容 `resources/datasets/experiments/template.json` 规范）。
- 提供多设备集中控制面板（WiFi TX、Intel 5300 RX、机器人等设备状态检查、参数下发、同步启停与采集清单预览），通过适配器层预留真实硬件接入接口。
