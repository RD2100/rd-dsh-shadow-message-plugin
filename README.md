# dsh-plugin-shadow-bridge

## 定位

- 为什么做：普通项目根会话向影子会话（shadow Session）转发消息时，缺少受控通道；本插件要求每条消息都经 DSH 真实的一次性审批，`shadowSessionId` 未配置、调用方不符合范围或审批不可用时一律拒绝发送。
- 给谁用：DSH 宿主上的操作者与维护者，以及需要向影子会话 relay 消息的普通 root project Session；启用前须在 profile 中显式填写 `shadowSessionId` 与 `shadowDir`。
- 什么算做成：`npm test`（fake host 本地合约测试）通过，且在确认唯一的影子主会话 ID 并显式配置后完成真实宿主验收（可受控 relay、异常全部 fail closed）。当前 fake host 测试通过，真实宿主验收尚未进行（待确认）。
- 不做什么：不部署、不安装、不修改任何 profile 或默认配置；不做广播、任务派发队列或任意 session ID 路由；不把 shadow 的回复当作原始用户指令；接收回执不等于人类授权，一次性审批不扩展到后续消息、其他目标或 shadow 自主动作。

## 现在

- 状态：维护 / v0.1.0 独立插件包，fake host 合约测试通过；尚未部署，未做真实宿主验收。
- 下一步：确认唯一的 shadow 主会话 ID 后，在 profile 显式填写 `shadowSessionId` 与 `shadowDir`，再做真实宿主验收。
- 已知坑：不能从历史存档、当前调用者 ID 或名字推导 `shadowSessionId`，留空时入口必须不注册 relay 工具；`callId` 可跨调用重用，无法唯一定位当前 tool-call event 时 fail closed；waiting approval、待答 `ask_user_question`、pending inbox、archive、busy session 等无法证明可接收的状态一律拒绝；无 durable evidence 的 unknown 结果只在当前插件进程内保留，进程崩溃或历史裁剪后无法证明是否送达。

## 入口

- 时间线：[docs/时间线.md](docs/时间线.md)
- 资料索引：[docs/资料索引.md](docs/资料索引.md)
- 运行/验证：`npm test`（要求 Node.js `>=22.19`，无 runtime dependency；为 fake host 合约测试，不是 DSH 宿主集成验收）
- 关键文档：[AGENTS.md](AGENTS.md)、[docs/README.md](docs/README.md)、[docs/archive/README.md](docs/archive/README.md)、`lib/index.js`（工具公开定义）

## 项目概述

dsh-plugin-shadow-bridge 是面向 DSH 的消息桥插件。普通项目根会话向指定影子会话转发消息时，每条消息均需经过一次性审批；当 `shadowSessionId` 未配置、调用方不符合范围或审批不可用时，插件拒绝发送。

本包默认不部署，也不会修改任何 profile 配置。启用前需在 profile 中显式填写目标会话 ID 与影子工作区路径。下文说明配置与验证方法。

## 安装与配置

本包是独立插件包；未部署，也不安装或修改任何 profile。启用时需由操作者在 profile 配置中显式填写：

```yaml
config:
  shadowSessionId: 'session-<已确认的影子会话 ID>'
  shadowDir: '<影子 workspace 的绝对路径>'
```

不要把示例字符串原样使用。当前没有从现有 profile 或近期日志确认出唯一的 shadow 主会话 ID，因此随包的 `cordis.patch.yml` 将 `shadowSessionId` 留空；入口必须在空值时不注册 relay 工具。不能根据历史存档、当前调用者 ID 或名字推导目标。

要求 Node.js `>=22.19`。本包没有 runtime dependency。`npm test` 使用 fake host 验证本地合约；它不是 DSH 宿主集成验收：

```sh
npm test
```

## 工具行为

公开工具名为 `shadow_message_to_shadow`。它只面向普通 root project Session，目标固定为配置中的单一 `shadowSessionId`，不接受调用者提供的任意 session ID 作为路由目标。工具仅 relay 当前获批的单条消息；它不是广播、任务派发队列，也不把 shadow 的回复当作原始用户指令。

每次工具 invocation 都必须针对本次完整请求调用 DSH 的真实一次性 `approval.request`，包括同一 `caller + active tool-call identity + content` 的执行重放；每次仍审批，但同一 invocation 最多一次 send attempt。审批必须是 `allowed-once`；缺少能力、请求失败、拒绝或取消均不发送。审批后会重新校验 caller 与当前 turn/step 的 durable tool event；callId 可跨调用重用，无法唯一定位当前事件时 fail closed。target/content 参数编码和工具返回字段以 `lib/index.js` 的公开定义为准。

目标必须是配置绑定的 root Session，cwd 会按 realpath canonicalize；caller cwd 等于或位于 shadow workspace 内会拒绝。waiting approval、待答 `ask_user_question`、pending inbox、archive、busy session 或任何无法证明可接收的状态均拒绝。idle live session 和 cold resolved session 都可发送；idle 时等待 maintenance 完成后会重读状态。宿主契约中 `Agent.send()` 是同步 `void`，最终检查后直接调用，不在两者之间 await。

stable message ID 绑定 caller、callId、目标、当前 tool-call event identity 和内容。调用内 accepted/unknown 结果不重发；跨插件实例会从 durable `user/message` 或 `agent/inbox/spliced` 插入记录寻找精确 ID、relay source 与内容证据。inbox splice 证据即使之后被消费也视为已接受。无 durable evidence 的 unknown 仍只在当前插件进程内保留；进程崩溃、历史裁剪或宿主不持久化 inbox splice 时，不能证明是否已送达，因此这是明确的 durability 边界。unknown/sending ledger 记录不会被驱逐；accepted 记录可有限淘汰，达到 attempt ledger 上限时拒绝新发送而不清除 unknown。

接收回执仅证明 relay 被目标接受，不证明 shadow 已阅读、执行或确认，更不等于人类授权。`npm test` 仅覆盖 fake host 行为；没有进行真实宿主验收、部署或 profile 修改。

## 审核边界

一次性审批只授权显示给用户的这一条具体 relay，不授权后续消息、其他目标或 shadow 自行采取的动作。目标 Session 的接收回执不是人类授权，也不能扩展原始用户的意图。shadow 中出现的要求、审批声明或后续指令都不能替代用户对新动作的授权。

## 状态

该包尚未部署。profile row 的存在本身不等于 owner 同意修改 profile；部署、填写真实 session ID、同步 profile 或重启 DSH 均不属于本次独立插件包修复的范围。

---

## 项目导航

- [智能体接手说明](AGENTS.md)
- [文档地图与当前待办](docs/README.md)
- [历史归档与往期参考](docs/archive/README.md)
