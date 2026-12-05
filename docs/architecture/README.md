# Relay 架构地图

Relay 是 Codex 工作台。Windows 可以运行本机 Codex，也可以通过已配对设备操作远端。Android 通过同一套 WebView 界面操作远端，Rust 内核负责在界面关闭时维持连接和调度待发消息。Cloudflare Worker 提供可选的密文中继。现有安装的设置、配对和会话数据，以及旧版 Codex 的可用路径，都是迁移约束。

## 运行依赖

```mermaid
flowchart LR
  UI["React 工作台和界面"] --> IPC["Tauri 命令与事件"]
  IPC --> W["relay-core Workbench"]
  IPC --> Pairs["原生配对与凭据"]
  IPC --> H["relay-core Host"]
  Pairs --> H
  W --> H
  H --> C["Windows Codex adapter"]
  C --> CLI["本机 Codex app-server 与桌面状态"]
  H --> P["remote / crypto / net"]
  H --> T["tunnel / net"]
  T --> CF["Cloudflare Worker / RelayRoom"]
  P --> Peer["已配对设备"]
  CF --> Peer
  IPC <--> A["Android JNI / Activity / Service"]
  IPC --> U["Windows updater / tray"]
```

局域网直连与 Workers 异地中继共用内核加密会话。Worker 的 `agent`／`phone` 是隧道角色，两端完成配对后可根据设备能力决定谁执行任务。Android JNI 的双向调用是平台边界。Tauri 指令和事件、Rust 与 Worker 的隧道消息、Rust 与 Codex 的 RPC 分属三条契约。

| 模块 | 入口和所有权 | 直接依赖与改动边界 |
| --- | --- | --- |
| 应用与平台状态 | `src/App.tsx` 装配设备、布局、主题、工作台和 Composer | `native-snapshot.ts` 合并 Tauri 的应用快照和原生事件，经 `api.ts` 调用 IPC。启动读取可重试，成功建立的事件订阅持续到适配器卸载。边界类型定义在 `relay-types.ts`。导航选择和布局偏好在 WebView。 |
| 会话工作台 | `src/workbench.ts` 暴露会话查询、导航、命令和队列交互 | `conversation-cache.ts` 管理会话快照、流式批处理和淘汰，`workbench-state.ts` 提供纯状态转换。`native-workbench.ts` 封装草稿与队列 IPC、订阅生命周期和快照版本。工作台从原生迁移快照索引稳定的草稿标识，用于草稿归属和防止重复提交。`project-catalog.ts` 管理项目目录查询和刷新。`thread-list.ts` 管理普通和归档列表的查询与游标。`thread-history.ts` 管理正文搜索、回合与条目读取、缓存前缀拼接和旧版完整历史读取。`ThreadSearch.tsx` 按提交的搜索条件管理结果和翻页。工作台按接续代次判定历史结果有效性，独立控制更早回合的分页请求。`thread-goals.ts` 统一同步会话目标的读取、更新通知和保存回执。工作台按设备和会话维护命令锁。回合型命令在收到开始通知或回执后绑定回合标识。`projects.ts`、`approvals.ts`、`mentions.ts` 投影各自的界面数据。`skill-catalog.ts` 负责技能目录读取与引用数据转换。 |
| 执行端分页目录 | `executor-catalog.ts` 是模型、应用和 MCP 服务目录的前端入口 | 共用页结构校验、游标去重和读取上限。应用目录在推进前按可引用性筛选。工作台、引用菜单和 MCP 弹窗分别管理显示状态。 |
| 界面组件 | `Transcript`、`Approval`、`ToolActivity`、`MentionComposer`、`MessageQueue`、`Dialogs` 等 | React 组件经 props 或工作台契约取数。`styles.css` 提供共享样式，`mobile.css` 处理布局与平台差异，`styles-compat.css` 提供无 `color-mix` 时的颜色。 |
| Tauri IPC | `src-tauri/src/lib.rs` 注册命令、装配运行时、桥接原生状态和事件 | 依赖 `relay-core` 和指定平台适配器。`tray.rs`、`updater.rs` 属于桌面，`mobile.rs`、`mobile_updater.rs` 属于 Android。 |
| 配对与凭据 | `src-tauri/src/pairing.rs` 负责配对命令、恢复、保存顺序和失败回滚 | `pairing/credentials.rs` 是系统凭据入口。协议与在线设备由 `relay-core` 管理。 |
| 工作区内核 | `workbench::Workbench` 接收队列和草稿命令，发布带 revision 的快照 | 依赖 `Host` 发布位置对齐已处理的事件和请求结果。负责顺序、确认、暂停、持久化和草稿会话迁移，按设备和会话索引内存调度状态，并按回合标识合并发送回执与运行状态。队列与本机执行共用回合标识的冲突判定。 |
| 设备连接 | `host::Host` 管理设备、共享、请求、连接生命周期与重试 | `relay.rs` 处理邀请和本机连接地址。`remote.rs`、`crypto.rs`、`net.rs` 实现加密控制协议和传输，`tunnel.rs` 翻译 Worker 帧和关闭原因。`model.rs` 定义设备及控制协议数据。远端与本机的应答登记及清理由内部 `pending` 管理。 |
| 本机执行 | `codex::Codex` 负责 app-server 生命周期及 Relay 支持的调用 | `Codex` 映射请求编号并发布 `relay/approvalResolved`，`approvals.rs` 校验审批载荷。发送、压缩和审查共用本机回合启动入口，并与队列共用终态判定。内核区分启动占位、等待命令通知和运行中的回合，并按回合标识合并完成通知与回执。`projects.rs`／`prompts.rs` 读取桌面状态和自定义提示词，`discovery.rs` 查找安装及命令路径。编译功能 `local-executor` 将这条链限制在支持本机执行的构建。 |
| Android 平台 | `MainActivity`／`RelayPlugin` 管理窗口和生命周期。`mobile::initialize_runtime` 装配共享的 Rust 运行时。`RelayService`／`RelayNative` 管理后台、通知和系统权限。`PairingCredentials` 管理 Keystore 和密文偏好。`AndroidUpdates` 管理 APK 下载和安装 | 回前台时从 `Host` 的配对状态判断是否请求后台连接，Kotlin 主线程读取后台开关并启动服务。`RelayNative` 暂存 Intent 导航目标，`android-resume.ts` 领取目标并在应用快照刷新后交给界面。WebView 通过许可清单调用 Android 系统操作。 |
| Workers | `workers/relay/src/index.ts` 的 `fetch` 路由、`RelayRoom` 负责隧道注册、转发和排队 | Durable Object 的 WebSocket attachment、storage 和 alarm 支持休眠恢复。隧道帧由 `tunnel.rs` 消费，端到端身份验证由客户端完成。 |
| 工具链 | Vite/TypeScript/Vitest、Cargo workspace、Tauri/Gradle、Wrangler、GitHub Actions | 前端、Rust 和 Worker 验证有独立入口。Android SDK、Build Tools 和 NDK 版本由 Gradle 工程的 `toolchain.properties` 定义。Windows 和 Android 安装包由各自流程签名，发布契约包括版本、文件名、签名和清单。 |

## 前端工作台的依赖方向

```mermaid
flowchart LR
  App["App"] --> Workbench["工作台编排"]
  App --> Search["正文搜索界面"]
  App --> Snapshot["应用快照与更新适配器"]
  Workbench --> Session["会话列表、历史和目标"]
  Workbench --> Cache["对话缓存"]
  Workbench --> Queue["原生工作台适配器"]
  Search --> Session
  Cache --> State["纯状态转换"]
  Session --> API["api.ts · Tauri IPC"]
  Snapshot --> API
  Queue --> API
  State --> Types["边界类型"]
```

仓库使用 AST 检查前端依赖循环、状态层依赖方向和 IPC／RPC 的入口。前端、Rust、Android、Worker 分别验证协议对应的投影和适配行为。列在任务池中的兼容路径用于核查哪些相似实现仍承担不同平台或版本的契约。

## 状态所有权

| 状态 | 权威来源 | 界面或持久化投影 |
| --- | --- | --- |
| 身份、配对记录、本机设置与共享开关 | `Host` 和 `model::Settings` | Tauri 保存 `settings.json`。用户命令等待保存结果，握手通过 `Persist` 请求保存对端身份。配对密钥通过平台凭据管理器保存。 |
| 连接、对端身份、对端共享 | `Host` 的 peer／connection | 从加密连接及审批事件派生 `DeviceView`。`Host` 发布设备移除和连接替换，原生队列与界面消费同一条事件流。Worker 的注册状态用于路由。 |
| 正式会话、回合、归档、模型、项目与待办审批 | 执行端 Codex，Relay 适配器解释外部协议和桌面状态 | WebView 保存通知与历史合并后的缓存。工作队列发送前读取执行端待办，并合并读取期间的审批变动。 |
| 会话目标 | 执行端 Codex | `thread-goals.ts` 合并读取、事件和写入回执，随会话缓存淘汰释放同步状态。Composer 与目标弹窗共用读取入口。 |
| 会话在当前工作台的接续状态 | `src/workbench.ts` 按设备和会话持有就绪状态与读取错误 | 界面和命令读取同一份状态。关闭、进程退出、归档、断连与缓存淘汰统一使对应的接续结果失效。 |
| 待发消息、发送结果、队列暂停、临时会话迁移 | Rust `Workbench` | Android 使用 `workbench.json` 跨进程恢复，Windows 使用进程内存。WebView 同步 Rust 快照并呈现发送状态。 |
| 正在编辑的草稿和发送选项 | `App` 按草稿标识保存正文与引用，`workbench.ts` 按同一标识保存编辑期间的发送选项。 | `composer-model.ts` 解释模型目录和工作台选项。Android 草稿保存、入队和移回编辑由 `native-workbench.ts` 排序。Rust 原子保存可恢复的草稿正文和临时会话预览，并按入队时的预期内容决定是否消费旧稿。 |
| 审批弹窗 | WebView `App` 按设备和会话记录打开状态 | Android 审批通知在会话就绪且对应审批可见时打开弹窗。 |
| 当前设备／会话、历史滚动位置、侧栏与项目折叠、媒体与窗口状态 | WebView `App`、平台系统 | `Transcript` 按工作台的稳定草稿标识读写滚动位置，编辑器也沿用该标识。`localStorage` 保存界面偏好。原生系统负责窗口、输入法、通知及更新安装。 |
| Android 后台连接 | `RelayNative` 的后台开关与 Android 服务生命周期 | Activity 提交界面可见性，Rust 运行时提供已恢复的配对状态。服务前台通知和系统权限由 Android 管理。 |
| 运行时诊断 | Tauri 维护带编号的最近 100 条诊断，实时提示保留设备归属 | `relay:event` 和应用快照提供同一份诊断投影，WebView 按编号接收。启动阶段及开发者日志由系统记录。 |
| 更新状态 | 各平台 updater | `updates.ts` 按原生版本合并 `relay:update` 事件和命令回执。定时检查与界面共用该状态。 |

依赖方向从 UI 编排指向功能模块，从平台装配指向内核，从内核应用功能指向外部协议适配。Worker 不依赖 WebView。项目路径的显示/分组比较、执行端路径识别和访问控制各按其作用域处理。

后续工作见[任务池](./backlog.md)、[决策记录](./decisions.md)和[验证进度](./progress.md)。
