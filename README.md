# Enterprise UI Automation Framework

可直接运行的 Playwright + Midscene 混合式 UI 自动化框架。仓库自带本地演示站点，因此安装浏览器后，确定性 smoke 不需要业务 URL、账号或模型密钥；接入真实系统时再覆盖环境配置和页面对象。

## 环境与首次运行

- Node.js 20 或更新版本
- npm 与 Playwright Chromium
- PostgreSQL 14 或更新版本

```sh
npm ci
npx playwright install chromium
npm run db:migrate
npm run typecheck
npm test
```

`npm test` 自动启动本地演示站点、运行 iframe/canvas/表格分页路径并生成 HTML、JUnit 和失败诊断。也可单独启动演示站点：`npm run demo`，访问 `http://127.0.0.1:4173/dashboard`。

## 常用命令

```sh
npm run test:smoke   # 无模型凭据的确定性用例
npm run test:ai      # 独立视觉项目；执行前要求 OPENAI_API_KEY 和 MIDSCENE_MODEL_NAME
npm run test:debug   # headed 调试
npm run test:report  # 查看 HTML 报告
npm run clean        # 清理报告与测试产物
npm run workbench    # 打开本地用例工作台（http://127.0.0.1:4174）
npm run db:migrate   # 创建/升级 PostgreSQL 表结构
```

工作台支持通过界面组合“打开页面、点击、填写、检查可见、检查文本”步骤并运行，也支持保存 Midscene 语义用例。用户、运行环境、用例、用例步骤、工作流及工作流关联均存储在 PostgreSQL；页面“运行设置”可以直接维护环境配置。工作台启动前要求 `DATABASE_URL`，不会再把业务数据写入本地 JSON。

在“运行设置”填写 OpenAI 兼容网关的 API URL 和 API Key，工作台会读取模型列表。选择模型后会自动匹配可识别的 Midscene 模型族。若网关使用自定义别名，可以手动选择模型族。保存后，API Key 在 PostgreSQL 中以密文存储。本地迁移或恢复工作台时需同时保留 `.workbench-model-key` 主密钥文件。

测试报告页可按环境和用例查看历史，并打开单次运行的逐用例结果和 HTML 报告。执行快照和结果写入 PostgreSQL，报告、JUnit、控制台日志与诊断文件存放于本机 `workbench-runs/<运行编号>/`。首页通过率与平均耗时统计最近 30 天已完成的运行。

运行按提交顺序排队。工作流在同一个页面会话内依序执行，某条用例失败后仍尝试后续用例；控制台显示逐项状态和实时日志。可以取消排队或运行中的任务，也可以从失败记录重跑失败项。重跑沿用原用例和环境快照，在新浏览器会话中开始，依赖前置用例页面状态的场景需重跑整个工作流。

编辑器会标记未保存变更，此时「保存并运行」会将草稿和排队快照一并提交。直接运行会校验页面显示的保存版本。

配置通过 `.env` 或进程环境传入，`.env.example` 是无秘密模板：

- `APP_BASE_URL`：目标应用根地址；默认 `http://127.0.0.1:4173`，不会猜测或访问生产站点。
- `APP_ALLOWED_HOSTS`：外部目标必填的精确主机 allowlist（逗号分隔）；不在列表中的主机在 Playwright 启动前拒绝。
- `PLAYWRIGHT_WORKERS`：可选正整数并发上限；CI 未指定时使用 2。
- `DATABASE_URL`：工作台 PostgreSQL 连接串；运行 `npm run db:migrate` 初始化表结构。
- `WORKBENCH_USER_EMAIL`、`WORKBENCH_USER_NAME`：当前无登录模块时的本地工作台用户归属。
- `OPENAI_API_KEY`、`MIDSCENE_MODEL_NAME`、`MIDSCENE_MODEL_FAMILY`：仅 AI 用例需要；模型族应按模型供应商与 Midscene 支持的系列填写，例如 GPT-5 系列用 `gpt-5`。`OPENAI_BASE_URL` 用于组织批准的兼容网关。

AI 项目显式通过 `npm run test:ai` 启动，不会因缺少凭据而静默跳过。模型供应商、模型名和网关配置应在组织策略批准后设置；不要将 `.env`、认证状态或真实敏感数据提交/发送给未经批准的外部模型。

## 接入被测应用

将 `APP_BASE_URL` 指向获准的测试环境，按目标站点的真实语义改造 `src/pages/` 页面对象和 `tests/` 场景。优先使用 Playwright role/label/test id 与业务状态等待；标准 HTML 表格由 DOM 完整读取，视觉模型只用于 DOM 无法表达的判断。示例中的 iframe、canvas、路由和数据仅定义本地演示契约。

## CI 与诊断

Jenkinsfile 默认执行 typecheck 和无 AI smoke，模型检查可通过 `RUN_VISUAL` 参数启用；该路径需要 Jenkins 凭据 `OPENAI_API_KEY`、`MIDSCENE_MODEL_NAME`，并可选提供 `OPENAI_BASE_URL`。流水线始终尝试发布 JUnit 和 HTML/trace 等报告，测试退出码仍决定构建成败。所有 Playwright 诊断产物位于忽略的报告目录，不应跨构建复用认证状态。

更完整的分层、治理和演进说明见 [docs/TECHNICAL_SOLUTION.md](docs/TECHNICAL_SOLUTION.md)。
