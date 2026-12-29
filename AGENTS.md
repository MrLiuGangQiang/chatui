# 仓库规则

> ChatUI 是无需构建的 Node.js + 浏览器单页应用，包含 OpenAI 兼容代理、聊天、生图/图片编辑、附件、Markdown、会话、任务、用量统计等能力。本文件只保留项目专属、可执行且非显然的规则，与其他说明冲突时以本文件为准；模块边界以“依赖方向”为准。除发版必须的 `docs/releases/vMAJOR.MINOR.PATCH.md` 外，未经用户明确要求不得创建或恢复 `docs/` 或其他文档文件。

## 执行原则

- **任务分流**：
  - 文案、措辞或小样式：直接修改，检查 diff 或页面效果。
  - 功能缺陷修复：复现并定位根因 → 最小修复 → 先红后绿的专属回归测试（加入标准测试集，随 `npm run check` 在发布流水线执行）→ 验证实际服务 → 汇报。
  - 功能、架构、协议、API、安全或数据变更：先确认范围和契约，再实现并补针对性测试。
  - 发布：按“发版流程”执行。
- **测试分级**：

  | 改动范围 | 必须执行的验证 |
  | --- | --- |
  | 纯文案、措辞或小样式 | 不跑测试套件，只检查 diff 或渲染结果 |
  | 小代码改动（单文件或单行为） | 只跑最接近的单个聚焦测试或确定性验证 |
  | 中大型或跨模块改动 | 跑全部受影响的针对性聚焦测试，不扩成全量 |
  | 发布 | 发布流水线对每个候选运行一次 `npm run check` |

- 缺陷必须按根因在正确架构层修复，禁止症状掩盖、特例绕过和兜底补丁。
- 日常开发、PR 和本地预发布只运行测试分级要求的聚焦测试，禁止全量 `npm run check`。
- 先读后改：动手前查看相邻实现、调用方、测试和配置，沿用既有模式；跨模块改动先明确契约与影响面。
- 只改任务相关内容，不覆盖或回退已有改动，不顺手重构、格式化或修无关问题；未经要求保持现有公共行为兼容。流程要求不得拖延最小修复，也不得成为扩大范围的理由。
- 复用优先：先使用现有模块、辅助函数和依赖；无明确收益不新增依赖、抽象或配置项，依赖变更必须通过 npm 更新 `package.json` 和 `package-lock.json`。
- 低风险歧义按最小合理假设推进并在结果中说明；涉及安全、数据、协议或不可逆影响时先向用户确认。
- 运行时代码修改后，必须确认实际运行服务已提供新代码，才能声称修复生效。
- 至少每 10–15 分钟同步一次简短进度；30 分钟内无法复现或定位根因时停止扩大排查，汇报已检查内容、卡点和下一步，并等待用户确认。
- 命令、目录结构、依赖边界或发布流程变化时，同次更新本文件。
- 冲突时按以下优先级执行：安全、用户明确停止或取消、数据完整性 > 仓库硬规则、架构边界和协议契约 > 用户当前请求的最小可用改动 > 功能缺陷回归、CI 和发版检查 > 重构、清理、格式化及相邻优化。

## 硬规则

- `version.json` 是唯一版本来源；`package.json` 和 `package-lock.json` 是 npm 镜像。必须通过 `npm run release:prepare` 更新版本，禁止手改。
- 每次正式发版必须在同一候选提交包含 `docs/releases/vX.Y.Z.md` 版本日志：标题为 `# ChatUI vX.Y.Z`、正文非空且为用户可读的本次更新说明。缺失或格式错误时发布校验必须失败；GitHub Release 正文必须使用该文件，禁止以自动生成说明替代。镜像运行时校验必须确认容器 `/api/changelog` 返回的版本日志与候选 `docs/releases/` 完全一致并包含当前版本日志，缺失或不一致时发布失败。
- 项目没有构建步骤。`server/http/static.js` 在请求时根据 `index.html` 的 `chatuiAssetManifest` 拼装 `/assets/chatui.bundle.js|css`。
- 新增、移动或删除前端模块/公共静态资源时，按需同步 `chatuiAssetManifest`、`server/http/static.js` 白名单、`Dockerfile`、缓存版本与静态/Bundle 测试。
- 根目录静态入口受保护：`index.html`、`app.js`、`styles.css`、`favicon.svg`、`server.js`。只做必要修改；涉及入口装配、缓存、运行时或发布身份时，同步验证静态服务、Docker 镜像、测试和发布配置。
- Agent 失败关闭：普通消息仅走服务端 Agent 任务循环（`/api/agent-jobs`）。初始化、模型输出、工具校验或执行失败时，直接报告配置、网络或协议错误，不得回退到已删除的关键词/意图路由或伪装成澄清问题。显式图片编辑器和强制生图是仅有的直接图片路由，不得重新引入旧意图/澄清管线。
- Agent 当前任务必须由最后一条用户消息及本轮附件（`source=current/quoted`）定义；历史附件必须锚定回原始历史用户轮次（`source=history`），不得冒充当前轮证据，历史助手回复、旧截图或旧文件不得替代本轮任务。可读文本、CSV、DOCX 等附件必须在服务端转成当前用户轮次的内联证据，不能只依赖上游 `input_file`；附件正文不可读时必须明确说明，不得猜测或改写上一轮回复。Agent 上下文组装变更必须补充确定性回归测试，覆盖新旧附件隔离与历史文件恢复。
- Agent/MCP 契约以 `shared/agent-contract.js` 为准：不得另立重复的预算常量；保持 `destructive` 工具默认不选中、`availability` 门禁、受控资源清单、MCP 鉴权优先级，以及原始工具结果只回传模型、不向用户泄露。
- 用户可见错误必须平实、可行动；内部诊断和错误码只进日志，不进消息气泡。
- Bundle/静态缓存：仅当 `?v=` 与当前内容指纹一致时 Bundle 可返回 `public, max-age=31536000, immutable`；裸地址、不匹配版本、入口 HTML 及 `.js/.css/.json` 使用 `no-store`，图片等其他静态资源按短缓存。
- 禁止提交生成的报告、日志、本地编辑器状态或密钥；`temp/` 已忽略，仅放运行日志和 pid 文件。

## 项目结构

```text
client/core/      浏览器无关领域规则（无 DOM、网络、服务端依赖）
client/services/  API/请求组装、Agent/图片服务
client/ui/        DOM 渲染与交互；client/features/ 功能模块；client/app/ 状态与工作流编排
client/runtime/   模块注册器；client/config/ 特性开关与存储键
server/api/       HTTP 路由与控制器
server/services/  用例与集成（含 `agent/`）；server/jobs/ 任务生命周期；server/http/ 请求/响应/静态
server/errors/    HTTP 错误类型；server/mcp/ MCP 用量服务契约
server/           proxy/ security/ usage/ db/ validators/ logging/ config/
shared/           浏览器与服务端共享代码；不含凭据、SQL 或服务端数据
vendor/           已入库的第三方浏览器资产
styles/ data/     样式与部署数据（`data/plugins.json`、`data/chatui.sqlite` 不进镜像）
scripts/          检查、版本与发布验证脚本
test/             unit/ smoke/ helpers/ run-tests.js
config/public.json
```

## 依赖方向

- 允许：服务端和浏览器层依赖 `shared/`；浏览器层可依赖 `client/runtime` 的中立注册器；`client/features` 可依赖 `client/core`、`client/services`、`client/ui` 与 `shared/`；高层依赖低层契约，不能反向依赖。
- 禁止：
  - `shared -> client` 或 `shared -> server`
  - `client -> server`、数据库、SQL 或 Node 专属运行时
  - `client/core -> client/services`、DOM 或网络
  - `client/services -> client/ui` 或应用会话状态
  - `client/ui -> 服务端 payload/代理实现`
  - `server -> client/app`、`client/ui` 或浏览器全局对象
  - `vendor -> 应用代码`；在根 `app.js` 新增业务逻辑
  - `client/ui -> client/features`、`client/features -> client/app` 等反向引用不得新增，既有遗留项只减不增
- `npm run check:architecture` 校验 `app.js` 体积、`with` 与浏览器全局导出基线，并扫描静态 `require()` 与 `ChatUI*` 全局引用的依赖方向；既有反向依赖以 `scripts/architecture-baseline.json` 的 `legacyForbiddenDependencies` 精确冻结，只允许减少，新增即失败。动态加载与无法静态识别的装配仍须评审保证。

## 常用命令

- `npm ci`：安装锁定依赖（Node >= 20.19.0；`.nvmrc` 和 Docker 使用 Node 22）。
- `npm start`：本地启动，固定端口 `8765`。
- `npm run check:project`、`npm run check:architecture`、`npm run check:syntax`：快速静态检查。
- `npm test -- <路径或片段>`：按改动范围跑聚焦测试；也可用 `node test/run-tests.js <file>` 直接调用测试运行器，不得直接执行测试套件文件作为测试证据。
- `npm run check`：唯一全量门禁，仅按“测试分级”在发布流水线中执行。
- `npm run release:prepare`：递增 `version.json` 并同步 npm 镜像；不会自动创建版本日志，发版候选必须另补 `docs/releases/vX.Y.Z.md`。
- `npm run preview:release`：构建并验证候选 Docker 镜像（需要 Docker）。

## 代码风格

- UTF-8、LF、两空格缩进、文件末尾换行。
- 小模块单一职责；优先复用现有兼容门面，不复制实现。
- 不新增 `with (...)` 作用域；不新增 `window.ChatUI*` 全局导出，统一使用模块注册表。
- 不手工修改压缩的 `vendor/` 文件。
- 注释只解释非显然约束和决策，不复述代码。

## 测试规范

- 自定义运行器 `test/run-tests.js` 是唯一标准入口。
- 新测试只能放在 `test/unit/` 或 `test/smoke/`；不得恢复 `test/legacy/`。
- 测试必须无顺序依赖并可并行分片：清理临时目录、端口、定时器和全局状态；共享工具放 `test/helpers/`。
- 测试文件以 `.test.js` 结尾，测试函数命名为 `test<ObservedBehavior>`；测试名描述可观察行为。
- 优先调用真实导出并断言结果；源码字符串断言只用于冻结装配、缓存、发布或兼容约束。
- 读取日志文件的测试必须先 `await logger.flush()`。
- 每个 suite 必须导出非空命名 `test*` 函数数组；文件中声明的 `test*` 函数必须全部导出。
- 可确定性验证的约束（静态装配、缓存、权限、输入边界等）应固化为测试或 `check:*` 校验，不只依赖文档约定。
- 流式/SSE 改动必须运行 `npm run test:streaming` 及相关聚焦测试；任务生命周期或持久化改动需覆盖刷新与会话切换恢复。

## 提交和 PR

- 历史前缀：`feat:`、`fix:`、`perf:`、`refactor:`、`chore:`、`release: vX.Y.Z ...`。
- 缺陷修复 PR 必须基于当前 `origin/main` 的干净工作区。
- 保持 package 脚本、CI、Docker 校验和测试一致。普通 PR/主分支 CI 只跑静态检查和 Docker 运行时验证，不执行单测；PR 需汇报本地聚焦测试结果。
- 提交前审阅 `git diff`，确认没有无关改动、调试代码、临时文件或凭据；汇报实际修改文件、验证命令与结果、未验证项和风险，未执行的检查不得声称通过。

## 安全与配置

- 私有配置与部署数据（`.env.local`、`data/plugins.json`、`data/chatui.sqlite` 等）不提交、不打进镜像，不覆盖部署环境变量；显式配置 `CHATUI_PRINCIPAL_SECRET` 时不少于 32 字节。
- Admin/Auth 接口保持 `private, no-store`，管理接口必须校验管理员角色；Cookie 保持 `HttpOnly`、`SameSite=Strict`、HTTPS 下 `Secure`，日志和响应不得回显 Token 或密码。
- 聊天/图片/Agent Job 的创建、查询、取消、SSE 与恢复必须绑定并校验 principal/owner（`server/security/job-ownership.js`）；不得信任客户端声明的用户/租户身份，跨主体访问必须拒绝。
- 不把凭据、SQL 或服务端数据放进 `shared/`、公开静态目录或 `vendor/`。
- 日志必须脱敏 API Key、授权头、文件和图片 base64、签名 URL 查询参数；请求追踪正文可能包含用户文本，禁止提交或附到发布产物。
- `config/public.json` 是通过 `/api/config/public` 暴露的只读占位配置，保持为合法 JSON。
- 不可信输入必须在系统边界校验，禁止直接拼接 SQL、shell 命令或未净化 HTML；前端优先使用安全 DOM 接口，交互改动保持键盘可用与焦点稳定。
- 默认禁止代理访问私有/内网上游；仅在显式配置 `CHATUI_ALLOW_PRIVATE_UPSTREAM` 时放行，不得在请求级绕过 URL/Header 安全校验。

## 发版流程

用户要求 **提交并发版**（例如“commit and release”）时，必须完成完整发版流程；只推送 Git tag 不算完成发版。

1. 基于当前 `origin/main` 准备干净的已提交候选，禁止用脏工作区或不同 worktree 的结果发版。
2. 运行 `npm run release:prepare` 更新 `version.json` 并同步 `package.json`、`package-lock.json`；禁止手选版本号。在同一候选提交新增或更新 `docs/releases/vX.Y.Z.md`，写入本次用户可读的版本日志，标题必须为 `# ChatUI vX.Y.Z` 且正文非空。
3. 本地只跑受影响的聚焦测试；有 Docker 时运行 `npm run preview:release`。
4. 推送候选到 `main`，等待必需 CI 通过，包括静态检查和 `Exact Docker runtime`。
5. 在该精确提交上创建并推送 **annotated** `vMAJOR.MINOR.PATCH` tag。发布流水线的 `validate` 任务先校验版本、镜像元数据与对应版本日志；版本日志缺失、为空、标题不匹配或缺少正文时立即终止，随后对候选只跑一次 `npm run check`；任何检查或测试失败立即终止发版，不得继续构建、提升镜像或创建 GitHub Release；失败 tag 不得复用，修复后必须用新候选重验。
6. 流水线构建带提交 SHA 和运行时源码指纹的候选镜像，按 digest 启动并验证 `/api/version`（版本、Git SHA、源码指纹一致）及 `/api/changelog`（与候选 `docs/releases/` 完全一致且包含当前版本日志），再将同一 digest 提升为语义版本、`v` 前缀和 `latest` 标签；验证与提升之间禁止重建。创建或确认已发布的非草稿 GitHub Release，正文必须使用候选提交中的 `docs/releases/vX.Y.Z.md`，禁止用自动生成说明替代。
7. 汇报前确认：tag 触发的工作流已完成；GitHub Release 已发布且正文来自对应 `docs/releases/vX.Y.Z.md`；Docker Hub 和 ACR 版本标签均解析到已验证 digest；`/api/version` 三项匹配且容器 `/api/changelog` 包含当前版本日志并与候选版本日志一致。报告准确版本、提交、tag、Release 状态、已验证 digest、Docker 流程结果和剩余部署动作；验证未结束只能说明“发版进行中”。

打包或部署热修复同样遵守以上完整流程。

## 本地端口

- ChatUI 本地开发和手动测试只能使用端口 `8765`；被占用时禁止自动切换端口。
- 启动前检查监听 `8765` 的进程；被占用时报告所属进程，确认或复用该实例。除非确认该进程是当前工作区的 ChatUI，或用户明确要求停止，否则不得停止现有监听进程。
