# Agent 接手说明

## 项目定位

Controlled, approval-gated cross-session messaging plugin for DSH

本仓属于 RD2100 **工具/研究仓**。

## 接手顺序

1. [README.md](README.md) — 项目总入口、运行方式与边界。
2. [docs/README.md](docs/README.md) — 文档地图与当前待办（TODO）。
3. [docs/archive/README.md](docs/archive/README.md) — 往期版本、历史资料与可复用经验。

## 工作边界

- 只做当前任务必需的最小改动；不顺手重排源码目录、不改历史归档、不凭猜测删旧文件。
- 不提交密钥、令牌、`.env`、本机私有配置（包括 `project.private.config.json`）或大二进制；大归档放本仓私有正式 Release 并登记校验值。
- 改动后执行与改动范围匹配的测试/构建，并在交付说明中写明实际命令和结果；未运行的检查必须明确说明。
- 推送、合并、发布、删除 Release 等动作遵循仓库授权与双复核要求。

## 常用入口

- 测试：`npm test`（`node --import ./tests/loader-hook.mjs tests/run.mjs`）。

## 文档与归档规则

- 新增文档先登记到 `docs/README.md`；一次性交接/状态快照放 `docs/` 对应目录，不堆在根目录。
- 新增历史归档更新 `docs/archive/README.md`：名称、日期/来源、类型、存放位置或 Release 链接、SHA-256、适用场景。
- 归档不覆盖旧证据；旧资料留在原归档目录，通过统一入口链接引用。

## 本仓特别约束

- 本仓是受审批门控的跨会话消息插件；一次性审批只授权当条 relay，不扩展后续动作；未部署不代表 profile 已授权变更。

## 入口、时间线与资料索引（2026-12-22 加）

- 先读 `README.md` 顶部：定位、现在、入口。
- 来龙去脉读 `docs/时间线.md`；要原始证据查 `docs/资料索引.md`。
- 发布、重大 bug / 安全修复、关键决策、范围变化之后：在 `docs/时间线.md` 追加一行（日期 / 做了什么 / 为什么 / 结果 / 证据），并改 `README.md` 的「现在」。
- 旧文档被取代时，在开头加一行「历史资料，以 README/时间线为准」，原文不删。
