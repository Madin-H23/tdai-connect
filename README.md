# tdai-connect

> 把记忆系统一键接入任意 AI harness —— `connect` 负责一键接入,`adapt` 负责接入新 harness 的适配脚手架。

**状态:需求/设计阶段定稿(2026-11-13),拆票与实现进行中。**

- 需求与设计方案:[docs/proposals/20261113-tdai-connect-v1.md](docs/proposals/20261113-tdai-connect-v1.md)(v1.6,经双子代理审查闭环)
- 目标:任何新 harness 的接入边际成本 = 一份声明式描述文件;内置 harness 开箱即用
- 通道模型:proxy(全量注入+沉淀)→ hook+mcp → mcp → guide 四级,按使用效果自动降级并明示得失
- 运行环境:Node ≥ 22,TypeScript,`npx` 分发

## 开发流程

GitHub issue + PR 流程:分支 `t<T票号>-<slug>`、commit 尾注 `TICKET T<票号> [REQ-20261113-tdai-connect]`、PR 标题 `[T<票号>] <标题>`;每票 TDD + 审查四件套,票 GWT 全过后合入 develop。
