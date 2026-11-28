# 架构治理进度

目标是收敛每个核心能力的所有权、实现和变更边界，使常见改动可以在明确的模块内完成。基准 `c5850c2` 为 Relay 0.1.4。历史上已有 `15eb1f7` 的重复实现清理，以及 Android、队列竞态和 WebView 兼容修复。当前治理保留这些修复建立的契约。

| 批次 | 迁移与验证 |
| --- | --- |
| 01 架构盘点与回归入口 | 已盘点 UI、原生桥接、平台实现、内核、Worker 和工具链，并登记所有权、兼容路径和后续任务。Windows 本地基线为 Vitest 21 项、Rust workspace 22 项、无本机执行功能的 core 14 项；Vite 生产构建与 Wrangler dry-run 通过。普通 PR 与 `main` 的回归工作流已纳入代码。 |

现有输出包含 Vite 体积提示、Rust `aes_gcm` 依赖中的三处弃用警告和 Windows 链接器提示。Windows 本地检查与 GitHub Actions、签名安装包、实机交互分别记录。
