# 更新日志 (Release Notes)

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## v1.2.0 (2026-11-29)

- **WebView2Loader.dll 迁移改为按需 UAC 提权**：仅在检测到本地 DLL 需要迁移到 System32
  且当前为普通权限时，自动弹出 UAC 请求提权；已迁移过、已是管理员、用户取消时均不弹窗，
  取消后程序以普通权限照常运行（本地 DLL 保留）
- README 同步更新 DLL 迁移说明

## v1.1.0 (2026-11-21)

- **体积瘦身**：exe 从约 12MB 降至约 2.6MB（-78%）
  - 关闭 Tauri 默认 features 中未使用的 brotli 压缩、托盘通用控件、dynamic-acl
  - release 配置启用 LTO、`opt-level="z"`、单 codegen unit、`panic="abort"`
- 删除未被调用的 `local_ip` 命令及多余的 `serde_json` 依赖
- 清理编译警告

## v1.0.1 (2026-11-21)

- 菜单悬停高亮改为主题色淡底，浅色/暗黑主题下对比度明显提升，悬停时文字加粗
- WebView2 关闭 GPU 渲染（`--disable-gpu`），降低内存占用
- 版本号升级至 1.0.1

## v1.0.0 (2026-11-20)

首个正式版本，功能清单：

- **连接类型**：串口（COM 口自动枚举、波特率 300~1500000）、TCP 客户端、TCP 服务端（多客户端 + 网卡选择）、UDP（出口网卡可选）
- **接收区**：毫秒级时标、Hex 显示、停止显示、保存接收数据、收发字节计数
- **发送区**：Hex 发送、附加换行（LF/CRLF）、7 种校验附加（ModbusCRC16 / CDIT-CRC16 / CRC32 / ADD8 / CRC8 / ADD16）、定时发送
- **多条发送**：勾选/批量/循环发送（每条独立间隔）、列表加载保存、localStorage 持久化
- **界面**：暗黑/浅色主题、面板显隐与拖拽调宽、全部连接参数持久化
- **其他**：关于 / MIT License 弹窗、动态版本号显示、单文件运行（自动迁移 WebView2Loader.dll）

许可证：MIT © 2026 心情 (xinhaojie@foxmail.com)
