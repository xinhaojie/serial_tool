# 串口调试工具 (serial_tool)

参考 SSCOM 界面复刻的串口/网络调试工具，使用 **Rust + Tauri 2** 开发，前端为原生 HTML/JS，后端 Rust 通过 Tauri command 与事件通信。

![license](https://img.shields.io/badge/license-MIT-green)
![version](https://img.shields.io/badge/version-2.0.0-blue)

开源地址：[github.com/xinhaojie/serial_tool](https://github.com/xinhaojie/serial_tool)

## 功能特性

### 多窗口界面
- 单 / 双 / 四界面三种布局（界面菜单切换），每个窗口拥有独立的连接、收发状态与参数
- 点击窗格任意位置切换选中窗口，选中窗口标题栏主色高亮并显示收发字节计数
- 双 / 四窗口分割条可拖动调节各窗格大小

### 连接类型
- **串口**：自动枚举 COM 口，波特率 300~1500000，校验/数据位/停止位可配
- **TCP 客户端**：连接远程 IP/域名 + 端口
- **TCP 服务端**：可选择监听网卡（0.0.0.0 / 127.0.0.1 / 各网卡 IP），支持多客户端接入
- **UDP**：可指定出口网卡（绑定网卡 IP 强制发包出口），支持远程对端收发

### 接收区
- 毫秒级时标显示（可开关），Hex 显示切换，停止显示、清空、保存接收数据到文件
- 收/发字节计数、计数清零

### 发送区
- Hex 发送、附加换行（`\n` LF / `\r\n` CRLF 可选）
- **加校验**：None / ModbusCRC16 / CDIT-CRC16(CRC16-CCITT-FALSE) / CRC32 / ADD8 / CRC8 / ADD16，发送时自动附加
- 定时发送（间隔可设）

### Modbus 报文工具
- **报文生成**：Modbus RTU / TCP，支持 01~10 常用功能码（读线圈/离散输入/保持寄存器/输入寄存器、写单/多线圈、写单/多寄存器），生成的报文可一键替换到发送区
- **发送并等待响应**：可设超时时间（50~60000ms），多窗口模式下使用当前选中窗口收发
- **响应解析**：
  - RTU 帧 CRC 校验，校验失败报错并跳过解析（TCP 无 CRC）
  - 数据类型：16/32/64 位有/无符号整型、float/double
  - 字节序：ABCD（大端）/ BADC（字内交换）/ CDAB（字交换）/ DCBA（小端），选项随数据位宽自动切换
  - 功能码 01/02 响应按 0/1 位串解析（每字节低位在前）
  - 支持起始偏移（从数据区中间某寄存器开始解析）与粘贴报文单独解析

### 多条字符串发送区
- 每条：内容 / 间隔ms / 注释，可单条发送、勾选、行删除
- **批量发送**：按顺序发送所有勾选的行（间隔用每条自己的间隔）
- **循环发送**：循环发送勾选的行，运行期间锁定列表编辑，连接断开自动停止
- 列表可加载/保存为文本文件（`内容<TAB>间隔ms<TAB>注释`，# 开头为注释行），localStorage 自动持久化

### 其他
- 暗黑 / 浅色主题（一键切换，持久化）；菜单栏时钟显示
- 界面布局可调：右侧面板显隐 + 拖拽宽度、发送区拖拽高度
- 全部连接参数（类型、串口参数、TCP/UDP 参数）自动持久化
- 帮助菜单：功能说明 / 关于（含 GitHub 链接）/ MIT License；右下角状态栏显示版本号
- 单文件运行：仅在需要时弹 UAC 自动迁移 `WebView2Loader.dll` 到 System32（已迁移或无需操作时不会提示）

## 构建说明

### 环境要求
- Rust（stable-x86_64-pc-windows-gnu 工具链）
- Node.js（仅用于安装 Tauri CLI）
- w64devkit 或其他 MinGW 工具链（提供 `as.exe` / `windres.exe` / `dlltool.exe`）

### 步骤

```bash
npm install          # 安装 @tauri-apps/cli（前端为纯静态资源，无需构建）
cd src-tauri
cargo build --release
```

产物：`src-tauri/target/release/serial_tool.exe`

> windows-gnu 工具链下 WebView2Loader 为动态链接，发布时需将 `WebView2Loader.dll`
> 放在 exe 同目录。程序启动时若检测到尚未迁移，会弹出 UAC 请求管理员权限，确认后自动复制到
> System32 并清理本地文件；已迁移过、已是管理员或用户取消时均不弹窗，普通权限照常运行。

## 目录结构

```
├── ui/                  # 前端（纯 HTML/CSS/JS，构建时嵌入 exe）
├── src-tauri/           # Rust 后端（serialport 4 + std::net）
│   ├── src/main.rs      # 串口/TCP/UDP 会话管理、Tauri 命令
│   ├── capabilities/    # Tauri 权限配置
│   └── icons/           # 应用图标
├── LICENSE              # MIT
└── README.md
```

## 许可证

[MIT](LICENSE) © 2026 心情 (xinhaojie@foxmail.com)
