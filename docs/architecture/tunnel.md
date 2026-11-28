# Relay 隧道协议

Windows 和 Android 使用同一个 `relay-e2e/v1` 协议。局域网直接连接共享相同的会话握手和控制消息。Cloudflare Workers 提供连接路由和帧转发。已部署的中继、配对链接及旧客户端依赖现有路径和帧名。

## 路由和会话

| 层 | 契约 |
| --- | --- |
| 设备加入 | 请求 `/c/<routingToken>/__alma_e2e__`。Worker 接受可选的末尾斜杠，并以路由令牌的 SHA-256 小写十六进制值定位 Durable Object。 |
| Worker 注册 | 邀请端打开 `/agent?th=<路由令牌哈希>`，发送 `{t: "register", tokenHash, name}` 并等待 `{t: "registered"}`。Worker 以 URL 中的哈希确定房间，注册帧确认该连接接管房间。 |
| 端到端握手 | 加入端先发送文本 `hello`，邀请端返回带证明的 `hello`，加入端用 `ok` 确认。两端完成 P-256/HKDF 会话密钥派生和认证后交换 AES-GCM 密文。Worker 只持有路由和传输所需的数据。 |
| 控制消息 | 两端用加密的 `Control` 消息交换身份确认、共享状态、Codex 请求和响应、事件及心跳。控制消息上限为 32 MiB，超过 128 KiB 时发送分片。应用 WebSocket 配置限制帧和消息为 1 MiB。 |

局域网加入使用同样的路径。单个配对最多有一个活动加密隧道，两端的分享和审批决定哪一侧接受业务请求。旧版路径中的 `__alma_e2e__` 是线协议标识。

## Worker 与邀请端的帧

| 帧 | 方向 | 含义 |
| --- | --- | --- |
| `wopen` | Worker → 邀请端 | 分配 `id`，内部 `path` 使用 `/__alma_e2e__`。Worker 在发送任何该隧道的 `wmsg` 之前发送它。 |
| `wopened` | 邀请端 → Worker | 确认接收隧道。Worker 已在 `wopen` 时建立路由。 |
| `wmsg` | 双向 | `id` 标识隧道，`s` 传输文本，`b` 以标准 Base64 传输二进制。 |
| `wclose` | 双向 | 请求关闭隧道。正常关闭用 `1000`。邀请端已占用时用 `4003` 并带 `busy`。 |

Worker 将等待注册的加入端及其截止时间保存在 WebSocket 附件中，早期帧保存在 Durable Object storage。等待约 60 秒后以 `4404` 关闭。新注册会取代旧注册并以 `4000` 关闭旧邀请端，旧注册已建立的加入端收到 `1012`，仍在等待的加入端可以接入新注册。重复注册同一个活跃 socket 只重发 `registered`。

Rust 和 Worker 的本地测试共用 `tests/fixtures/tunnel-v1.json`，覆盖房间路由、打开和确认、文本传递、二进制编码与关闭约定。
