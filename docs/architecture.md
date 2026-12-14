# ChatUI 架构与模块边界

本文描述当前仓库的运行结构、依赖方向和演进约束。它既是新增代码的边界说明，也是评审根静态入口、浏览器模块、服务端模块和共享代码时的基准。

## 1. 运行形态

ChatUI 没有独立的前端构建步骤。Node.js 服务同时承担两类职责：

1. 提供根 HTML、动态静态 bundle、模块、样式和 vendor 资源；
2. 提供配置、版本、任务、使用统计和 OpenAI 兼容代理 API。

浏览器通过 `index.html` 启动应用。`server/services/static-bundle.service.js` 读取 `index.html` 中的 `chatuiAssetManifest`，按清单顺序组合 JavaScript 与 CSS，并由 `server/http/static.js` 以 `/assets/chatui.bundle.js` 和 `/assets/chatui.bundle.css` 提供。入口响应会把 bundle URL 重写为基于内容 ETag 的版本，并注入 `__CHATUI_ENTRY_IDENTITY`（版本、Git SHA、runtime source fingerprint）。入口 HTML、直连模块/样式/JSON 等可执行资源保持 `no-store`；bundle 是唯一例外——当请求携带的 `?v=` 与服务端当前内容指纹一致时返回 `public, max-age=31536000, immutable`，裸 URL 或版本不匹配时仍返回 `no-store`，因此共享缓存不会把跨部署的旧内容钉死。浏览器启动时用 `/api/version` 的 `sourceRevision` 做一致性检查，旧页面不会在恢复历史会话或任务前继续执行。

Docker 镜像直接复制运行所需的根文件和目录，不会从 `dist/` 启动，也不会在镜像构建时生成另一套应用源码。

根目录 `version.json` 是唯一版本事实来源；服务端通过 `server/version-source.js` 读取它。`package.json` 与 `package-lock.json` 只保留 npm 安装所需的同步镜像，发布脚本会自动维护这些镜像。

## 2. 根静态入口

以下文件是受保护的运行入口：

- `index.html`：主页面、模板和静态资源装载清单；
- `app.js`：现有浏览器兼容启动与编排入口；
- `styles.css`：根样式入口；
- `favicon.svg`：站点图标；
- `server.js`：Node.js 进程入口。

这些文件由项目检查、静态服务器、Dockerfile、runtime identity 和测试共同依赖。修改、移动或删除任一根静态入口时，必须一起检查：

- `server/http/static.js` 的公开路径和缓存策略；
- `server/services/static-bundle.service.js` 与 `index.html` 的清单顺序；
- `Dockerfile` 的 `COPY` 范围；
- `server/build-identity.js` 的运行文件范围；
- unit、smoke 和 Exact Docker runtime 测试；
- README 与本文档。

不要在根目录再增加一套与 `client/` 重复的业务实现。新业务逻辑应进入下面定义的所属模块，根 `app.js` 只保留兼容启动、装配和逐步迁移所必需的代码。

## 3. 浏览器代码

### 3.1 `client/core/`

`client/core/` 保存可独立测试的领域规则和纯逻辑，例如消息、模型、附件、上下文预算、图片引用、执行资源、任务状态和输入保护。

约束：

- 不直接操作 DOM；
- 不直接发起网络请求；
- 不依赖服务端目录、数据库、文件系统或凭据；
- 输入和输出应是普通数据或显式传入的依赖；
- `client/core/browser.js` 是把 core 能力注册到浏览器命名空间的兼容适配层，不代表 core 逻辑可以依赖浏览器全局。

### 3.1.1 稳定原语与协议模块

以下模块是跨工作流复用的浏览器侧稳定原语。它们应保持输入/输出明确、可在 Node 测试中独立加载，并通过兼容注册表提供给浏览器工作流：

- `shared/route-intent.js`：作为实时模型边界协议 `route_intent.v3` 的严格 schema 与校验事实来源；`operation` 包含普通聊天、`web_search`、文件/多模态问答和图片操作；模型输出固定为 `operation`、`relation`、`goal`、`goal_mode`、`resource_refs`、`task_shape` 六个字段，协议版本由 schema 名称承载。`relation`、`goal_mode` 与资源引用是三个正交维度：`relation` 按本轮主要言语行为区分对既有内容/结果/共同要求的 follow-up 与沿用共同要求追加执行/结果的 continuation；`goal_mode=replace|amend` 描述图片文字任务状态演进，`resource_refs` 描述本轮实际使用的资源。资源使用或排除约束本身不改变 `relation`，批量形态本身也不决定 `relation`。实时解析器不接受缺少任一字段的结果；历史 v2/v1 数据只能经过显式 adapter 迁移，不能由实时解析器补默认值。图片、文件和历史消息统一使用 `iN`、`fN`、`mN` 候选键，该协议不包含 API、最终执行参数、上下文策略、幂等键或规范资源身份。默认 schema 是不可变协议模板；每次请求再基于同一请求实际发布的候选目录和可审计应用状态实例化约束：`candidate_key` 只能从本轮候选 enum 中选择，空目录令 `resource_refs.maxItems=0`，没有可用前序任务状态时 `goal_mode` 只能为 `replace`。发送 Responses 严格结构化输出前，`client/services/chat-service.js` 会复制并剥离部分供应商不支持的字符串/数组词法与容量关键字；本地校验和资源编译仍完整执行全部协议约束，未知或不可解析资源一律不得授权 dispatch。应用状态已经能确定的字段域优先在请求前收窄。对于未交付图片追问、明确沿用参考图、模型编造未发布候选键、`amend` 重复前序 base 等可由当前输入与应用状态唯一证明的强事实，运行时可以执行有专门回归测试的确定性归一化；真实评估器仍必须独立评分原始模型六字段，不能用归一化掩盖模型失败；
- `shared/responses-output.js`：作为非流式 Responses / Chat Completions 最终文本提取的唯一事实来源。它只解释 `output_text`、`output[].content[]` 与 `choices[0]` 等响应输出位置，跳过 reasoning/analysis；Responses 顶层 `text` 是结构化输出配置而不是模型正文。服务端意图代理、浏览器路由解析与真实意图评估器必须复用该模块，禁止各自递归猜测供应商 envelope；
- `client/services/request-compatibility.js`：作为非流式路由、图片指令物化和多图规划的 OpenAI 兼容能力协商层。`reasoning`、`tool_choice`、JSON Schema / JSON Object / 纯 JSON 及 Responses→Chat Completions 的兼容降级都必须在此处执行；同一 workflow 对同一 `baseUrl + model` 缓存已协商的能力组合，已被网关拒绝的参数不得在后续输出格式降级或规划阶段重新加入请求，禁止对每个逻辑阶段重复遍历兼容重试矩阵；
- `shared/task-continuity.js`：作为图片文字任务连续性的协议事实来源。`task_continuity.v1` 由一个 `base` 和按时间顺序排列的 `amendment` 组成；`replace` 建立新基础任务，`amend` 必须存在并验证前序状态，再追加本轮修订，稳定渲染时明确“后者优先”。只有缺少结构化状态的历史记录可通过显式 legacy adapter 从 `resolved_goal/input` 迁移；一旦记录声明了结构化状态，损坏、额外字段或版本不符都必须失败，不能静默回退旧文本。读取边界可对旧版本意外嵌套的完整渲染包络做无损扁平化，恢复 base 与有序 amendments，但不得丢弃语义字段或回退为普通文本。`image_task_lineage.v1` 为批量结果中的每个 `reference_id` 与图片 ID 保存独立 `task_state`，同一引用的冲突状态直接拒绝；异构批次没有隐式的单一前序任务；
- `shared/image-instruction.js`：作为图片执行指令物化协议 `image_instruction.v1` 的严格 schema 与执行前事实来源。JSON-mode 供应商若省略由 `status` 唯一要求为空的伴生字段（`ready.clarification` 或 `needs_clarification.instruction`），协议解析边界只补空字符串；语义必需字段、额外字段和矛盾值仍失败关闭。路由输出只决定 operation、资源与任务连续性；只有 `text_to_image + relation=new + goal_mode=replace`、没有任何资源/消息/dispatch 绑定、且 `current_input` 本身已是完整可执行画面指令的任务直接以用户原文建立执行任务状态（route goal 仅保留为 `userGoal` 路由元数据），不调用物化模型，也不让浓缩 goal 替代原文。其余单图任务与多图父任务都必须先经该协议物化为下游执行器/规划器唯一可执行的任务说明，或返回 `needs_clarification`。物化结果按目标形态分两种：`edit_image`（无论 goal_mode）、`image_reference_gen` 与 `text_to_image+goal_mode=replace` 输出完整自足的 provider 指令；`text_to_image+goal_mode=amend` 只输出相对前序基础要求的增量（基础见 `previous_execution.task_state`，应用物化结果时由任务连续性协议拼回），不得复述基础内容，避免 base 在最终 provider prompt 中重复出现。用户委托创作自由（“随便/你决定/you choose/up to you”）或澄清已回答（`answer_complete=true`）时允许自选具体细节，但输出形态仍按该二分执行：`amend` 仍只写增量，不得借委托输出完整自足指令。历史对话只能作为物化证据，不能把“按方案A/照你说的/上述内容/与之前生成的猫的插画保持一致”等跨轮引用语直接透传给图片 provider（图片 provider 看不到历史轮次；已绑定的输入只能以“参考图”本身命名，不得写“之前/上一张/刚才”）；物化结果、快路径准入判断和多图子任务都在执行边界拒绝仍含未解析会话引用的文本；同一执行指令内部明确声明的前一步/上一阶段属于已解析的步骤引用，不等同于历史对话引用；服务端最终执行校验也重复该不变量，绝不猜测或用关键词扩写其内容；物化 instruction 必须完整保留 `current_input` 中用户明确写出的对象、数量、顺序、否定/排除与全部细节，改写只允许消解指代和补充自足表述，禁止用省略细节的转写替代原文；
- `client/services/route-service.js`：负责把 canonical route context 投影为模型输入；当前用户消息不得重复进入历史候选，路由窗口内的既有文字消息与经过结构预算裁剪的图片/文件候选全部可见，超限时按明确的容量策略淘汰。引用消息、会话焦点、上一执行资源组和历史候选都只是模型证据，本地不得按关键词、焦点或 lineage 删除候选语义并替模型裁决；仅允许把明显失时效的历史图片候选折叠出直接目录（`conversation_focus=text`、输入无图片词汇、候选距最近对话超过 4 条消息时），明确图片指代仍通过记忆检索恢复。唯一的协议定义例外是 `current_input` 为空且本轮全部图片/文件附件可用：这没有文本语义可猜，浏览器会在请求意图模型前编译为“分析全部当前附件”的确定性路由——仅图片为 `image_qa`、仅文件为 `file_qa`、图文混合为 `multimodal_qa`，绑定每个当前附件并使用固定非空 goal，route 标记 `inputDefault=all_current_attachments`。图片/文件正文和规范资源身份始终保持本地。 跨 operation 的多个必做步骤使用 `multi_task_plan.v1` 拆成独立可执行任务，路由只澄清并让用户一次选择一个执行（一次只做一个），不提供“合并执行”伪选项。任务选择回合把计划声明的媒体候选保留在目录中，选中文件/图片任务时直接携带计划声明的绑定执行，不再重复询问“选哪个文件”。路由输入长度必须复用 `client/core/preflight-guards.js` 的 `MAX_USER_MESSAGE_CHARS`，不得在 service 或 workflow 中复制另一套阈值。
- 图片执行连续性：`route-service.js` 以模型返回的 `goal_mode` 驱动 `task_continuity.v1`，不再用 `relation` 推断文字任务继承。`replace` 的 `goal` 必须完整自足并建立全新状态，即使本轮仍是 `followup`；`amend` 只接受 `text_to_image`/`edit_image` 且必须存在有效前序状态。`text_to_image` 的执行 prompt 使用稳定渲染后的完整任务状态；其中自足直接生成（`new + replace + 无绑定`）以用户 `current_input` 原文建立该状态，路由 goal 仅作 `userGoal` 路由元数据；`edit_image` 只向上游发送当前编辑指令，因为目标图承载视觉基线，同时把完整结构化状态单独持久化；`image_reference_gen` 永远建立 replacement 状态。是否使用旧图仅由模型明确返回的 `resource_refs` 决定，`resource_refs=[]` 不得被本地焦点、最近图片或 legacy invariant 重新补图。状态经生成、结果上下文、会话存储、刷新恢复重新进入 `previous_execution.task_state`；任一持久化边界发现显式损坏状态都失败关闭。
- `shared/dispatch-contract.js`：作为 `dispatch_contract.v1` 的最终执行计划、绑定字段、上下文策略、稳定幂等键和 payload 一致性校验事实来源；只有 `operation=web_search` 可以授权精确的 `tools: [{ "type": "web_search" }]`，缺失、增加或向普通聊天注入工具都必须失败关闭；
- `shared/capability-registry.js`：作为操作、API、参数类型、参数冲突、资源类型/角色/数量约束，以及“当前轮明确请求”的非执行性路由指令（操作、关系、资源作用域）的能力注册表；`web_search` 指令覆盖明确联网检索与“查查/查一下/看看/了解 + 最新/最近/当下… + 信息类名词”（“查查最新信息”“最近有什么新闻”）等显式在线查找表述，并排除指向本地文件/图片的同类句式（“查一下最新的文档”“看看最新生成的图”）。`route-service.js` 在编译模型路由时对该指令做确定性调和：指令声明的 `web_search` 不会被弱模型降级为 `plain_chat`，其余 goal/relation/资源语义仍归模型所有；`shared/intent-claims.js` 发布 `web_search_request` 确定性声明作为模型证据，但判定唯一来自本模块的 `isExplicitWebLookup`，任何消费方都不得复制句式清单。确定性图片参数解析只使用与原文等长的 analysis view 做全半角语法归一化，provider prompt 保留原文。图片尺寸是面向用户的生成设置（默认 `auto`）：设置页选择的尺寸会在执行时作为 `size` 参数发送，未选择时请求体不含 `size`，由 provider 自动决定；原文中的分辨率、横竖构图等文字描述仍仅保留在创作提示词中，绝不形成尺寸候选、冲突或澄清。其余参数候选必须保留 span、原文 evidence 与否定极性，同一参数的重叠命中按最长 span 优先；常见中英文否定后只有一个合法补集时才可确定性选择，否则进入澄清，不能回落到可能违背否定的 `auto`，澄清选项也不得重新提供已排除值；
- `client/core/resource-identity.js`：作为图片、文件和消息的稳定资源身份事实来源；
- `client/core/message-primitives.js`：统一上下文解析、引用上下文 canonical JSON 规范化（`quoteContextJson`）、消息稳定身份、reasoning 引用文本清理，以及“图片结果已可刷新恢复”的唯一判定；只有带 `image_result` 输出身份且引用 `indexeddb://` 媒体（或等价 canonical presentation/HTML 描述）的 assistant 记录才是 durable image completion，纯 `[图片生成完成]` 文本和输入图片上下文都不能触发任务清理或覆盖完整结果；
- `client/core/image-route-context.js`：作为 `route_context_policy.v1` 的唯一事实源；历史消息摘录保留最近 6 条更完整（800 字）、更早压缩为 240 字，让意图模型看清最近话题又不撑爆预算，统一正常会话和 route-context override 的字符/Token 预算、完整旧轮次淘汰、图片/文件候选裁剪与受保护内容识别；路由上下文策略不生成历史摘要，不截断显式引用内容，受保护内容无法容纳时抛出 `ROUTE_CONTEXT_REQUIRED_CONTENT_TOO_LARGE`，workflow 不得复制第二套阈值或压缩算法；聊天执行超窗时默认按完整旧轮次淘汰，`CHATUI_CONTEXT_SUMMARIZE_OMITTED=1` 可选地把被淘汰的最早历史折叠成有界的 `[自动上下文摘要]` 系统提示（`shared/config/context-budget.js` 提供），当前消息、引用与受保护内容仍保底；
- `client/core/image-execution.js`：校验图片生成/编辑的角色映射、执行资源和 multipart 位置，确保 `target`、`reference`、`style_reference` 与 `mask` 不在工作流之间漂移；
- `client/core/text-hash.js`：统一渲染缓存、性能统计和使用量视图的文本哈希实现，调用方只能通过公开格式使用哈希，不能再复制 FNV-1a 变体。

这些模块不应直接依赖 DOM、`fetch`、应用 session 状态或上游 API；浏览器注册只属于装配层。

### 3.2 `client/services/`

`client/services/` 负责浏览器侧 API 调用、请求 payload 组合和响应解析，包括模型、聊天、路由、图片、Job、运行时版本和使用统计服务。

约束：

- 可以依赖 `client/core/` 和 `shared/` 的契约；
- 网络、副作用和序列化边界应集中在 service 中并允许注入 `fetch` 等依赖；
- 不直接渲染 DOM，不拥有会话 UI 状态；
- 不绕过 core 契约自行推断资源身份、任务状态或路由语义。

`client/services/browser.js` 和 `composition.js` 是现有浏览器命名空间的组合适配层。

### 3.2.1 路由与请求服务的拆分边界

`client/services/route-service.js` 保留路由服务的公共兼容 API，但内部职责已经按以下边界拆分：

- `route-prompts.js`：唯一维护意图路由、理解、语义审查、修复、图片规划和图片指令物化的系统提示词；所有意图节点共享“当前输入（含当前附件）> quoted > understanding/context”的证据权威声明；通过参数化工厂注入 image-plan 任务上限，浏览器入口必须在 route-service.js 之前加载；
- `route-candidates.js`：统一提供候选标签/消息正文、canonical resource ID、identity/alias 去重、availability、candidate key 分配和 catalog metadata 组装；memory-card 选择结果由 retrieval 模块注入；
- `route-semantic-normalizer.js`：只处理能够由当前输入、交付证据、候选目录和结构化前序任务唯一证明的强事实，包括未交付图片追问、短视觉约束 relation、明确参考图复用、无效被动候选键和 amend 重复 base；依赖通过工厂注入，不拥有候选检索或 dispatch 编译；
- `route-memory-retrieval.js`：负责中文/数字 ordinal 解析、生成轮次/倒序/早期历史定位、语义候选预算、clarification 保护卡片和 `resource_catalog.v1` 检索 metadata；token 匹配函数通过工厂注入；
- `route-resource-binding.js`：负责 binding role canonicalization、candidate choice、clarification slot key/choice 分配、plan binding 到 canonical resource 投影，以及 missing/ambiguous/unavailable 基础问题；
- `route-image-plan-compiler.js`：负责 `image_plan.v1` 子任务到单图 route 的第二阶段编译，包括 generate/edit operation 映射、`iN`/`fN` typed ordinal 绑定恢复、结构化图片参数覆盖、单任务折叠、批量结果组装、产品任务上限与未解析子提示词 fail-closed；最终 dispatch 编译器通过工厂注入，本模块不拥有候选目录、会话状态或 provider 调用；
- `route-service.js`：组合 candidate/retrieval/normalizer/resource-binding/image-plan-compiler 模块，从当前附件和有界上下文构造路由请求，解析模型返回的 `route_intent.v3`，并把模型选择的短候选键映射回规范资源；路由、理解、规划和审查请求统一发布 `route_evidence_priority.v1`，固定当前输入（含当前附件）> `quoted` > `understanding/context`；当前轮存在附件且输入未明确回指历史时，首轮候选目录只发布 current 资源，历史资源仅留在受限上下文中；明确历史指代或当前缺少所需资源类型时才恢复对应历史候选；历史图片通过 `route-memory-retrieval.js` 按生成轮次、倒序轮次、全局图片序号、最早切片或语义匹配选择，再由主服务编入 canonical catalog；截断目录通过 `resource_catalog.v1` 报告总量、发布量与策略。请求级 schema 只允许使用可审计的确定性事实收窄字段域：精确的只读执行锚点加省略式序号可固定 `continuation`，无前序任务状态时可固定 `goal_mode=replace`，当前输入和带精确结果锚点的新编辑指令可成为唯一 goal；其余 operation、relation、goal、goal mode、resource refs 与 task shape 仍由模型裁决。本地只做 schema、候选存在性、角色、数量、可用性、任务状态与执行契约校验，再生成最终、不可变的 `dispatch_contract.v1`。模型路径不得在返回后改写 operation、relation、goal、goal mode、resource refs 或 task shape，也不得根据会话焦点、最近图片或 legacy invariant 增加资源；仅本地非模型编译路径允许按集中策略改变 operation/relation，并必须在 route 上记录 `normalizedFrom`、`normalizationReason` 和变化明细； 引用图片进入澄清续接时，提交工作流仍须依据最终 `context_policy.quoted` 将同一引用消息保留到聊天 payload；不能因续接分支而丢弃已授权的 `<quoted_message>`，否则由共享执行校验拒绝。
- `request-compatibility.js`：仅在上游明确不支持 Structured Output 时按 `json_schema` → `json_object` → 移除结构化格式字段的顺序做协议能力降级；Responses 请求操作 `text.format`，保留的历史 Chat Completions 兼容请求操作 `response_format`。普通网络错误不得触发重复请求，原始 payload 不得被修改；
- `server/validators/dispatch-contract.validator.js`：在服务端最终执行边界再次校验计划、资源证据、参数和上下文策略。

在请求级 schema 已按确定性应用事实收窄允许值之后，路由模型输出的 `route_intent.v3` 是唯一语义裁决结果：未被收窄的 `operation`、`relation`、`goal`、`goal_mode`、`resource_refs` 与 `task_shape` 都由模型负责，返回后不得做语义改写。`goal` 只消解指代并保留用户已提出的约束，不得补充未提出的创作细节；`relation` 不隐含文字继承，`goal_mode` 不隐含图片绑定，资源引用也不反推二者。普通独立纯文本任务执行原始输入；图片任务则由结构化 task state 生成执行 prompt。`task_shape` 描述本轮是否需要多个独立执行，而非资源数量。`single` 是一次 dispatch 可返回一个可合并结果，多图问答、比较、OCR 和汇总仍为 `single`。所有图片类 `task_shape=multi` 路由只形成规划 envelope：父路由可进入 `ready`，但 `dispatchAuthorized=false` 且 `dispatchContract=null`；`image_plan.v1` 的每个子路由独立校验并取得自己的执行合同。非图片或跨 API 的 `multi` 仅标记“需要拆分”，不会进入图片规划或授权图片批次；执行门禁保留模型语义并阻止发送，要求用户拆分或重述，不依赖关键词正则。本地编译器只从模型实际看到的候选目录重建绑定，以共享能力注册表校验资源类型、角色、数量、可用性和任务状态，并生成最终、不可变的 `dispatch_contract.v1`；它不能用正则、关键词、会话焦点、资源顺序或旧执行 invariant 覆盖模型结果。上下文策略固定为：用户显式引用（`source=quoted`）时 `bound_only`；`relation=new` 且无显式引用时，图片/文件/联网检索等证据型任务为 `none`，但 `plain_chat` 作为会话型操作保持 `conversation`，避免一次误判 new 清空会话上下文；其他情况为 `conversation`。路由提示词同时在规则4要求“无法确定是否独立新主题不得选new，按3选followup”。路由模型选出的消息引用只用于资源绑定、校验与澄清，不用于缩小最终聊天历史。最终发送受模型窗口约束，超限时先丢弃最早的非绑定历史，不生成摘要；当前消息与显式引用消息必须保留，否则失败关闭。未配置意图模型、模型超时、所有模型不可用或输出不符合协议时一律阻止执行，不得降级为本地路由或普通聊天。

执行语义保真边界：`goal` 是受限的路由消解结果，不能成为资源绑定或跨轮文本任务中当前用户原文的唯一副本。独立新文本任务仍逐字执行 `current_input`；资源绑定或 `followup`/`continuation` 的文本请求则以 `execution_semantic_context.v1` 同时携带完整当前原文和路由消解，并明确规定原文优先、消解只能解释指代而不能新增、删除或覆盖原始约束。图片结果持久化到 `previous_execution` 时也必须保留完整 `executionInput`，不得按固定字符数截断；若受保护上下文或结构化任务状态本身无法容纳，必须失败关闭或澄清，不能静默截断后继续执行。

意图管线的可靠性边界如下：
- 意图识别是非流式、延迟敏感的受限 Responses 分类请求：`route-service.js` 发送 `model`、`input`、显式 `stream: false`、`tool_choice: "none"` 和严格 `text.format`，且不携带 `tools`。它不以 `temperature`、`max_output_tokens` 或 `reasoning: none` 压缩复杂的语义裁决；Schema 只承载验证约束，完整但受控的路由策略保留在系统提示词。浏览器侧只接收 `{ "output_text": ... }`，不接收上游 envelope。路由提示词和请求 envelope 固定声明证据权威顺序：当前输入与当前附件 > `quoted` 引用（只有 current input 明确指向时才补充事实）> `understanding/context`、`conversation_focus`、`previous_execution` 和更早历史；理解结果不得覆盖当前输入或 quoted 已明确的动作、目标和资源。`quoted` 与当前附件在意图层显式区分，二者同时出现仍按当前输入先判定；当前轮存在 current 图片/文件且输入未明确回指历史时，首轮候选目录只发布 current 资源，历史候选留在受限上下文中，避免历史资源与当前附件竞争；明确历史指代或当前轮缺少所需资源类型时才恢复对应历史候选。带附件的组合请求在 goal 中保留全部动作并以 `task_shape=multi` 或澄清承载。兼容端点若明确拒绝 `tool_choice`，工作流只删除该不支持参数并重试一次，绝不增加工具。图片任务规划仍是一次性非流式 JSON Responses 请求。意图识别、图片指令物化和图片任务规划一律只使用 `/responses`；兼容协商只能删除被供应商明确拒绝的参数或降级 structured-output 格式，绝不切换到 `/chat/completions`，也绝不调用 SSE。普通 5xx、网络、限流、超时或其他协议错误直接作为该 Responses 请求的失败处理。普通历史消息在 core 层投影为 240 字符摘录，当前输入保持独立完整字段，显式引用消息由统一 route-context policy 保护，不得被 workflow 二次摘要或截断。这些是请求层容量约束，不改变“路由模型是唯一语义裁决者”的边界。
- `client/app/submit-workflow-policy.js` 是 60 秒意图预算和取消错误工厂的唯一事实源。提交、重生成、primary 模型、fallback 模型、图片任务规划、Structured Output 兼容调用以及同步响应校验共同消费同一个绝对 `deadlineAt`；相对 deadline 只能缩短、不能延长已有绝对预算。即使底层 request adapter 忽略 `AbortSignal`，外层 race 也必须按截止时间结算，且兼容层每次实际请求前必须重新校验预算，禁止迟到失败在 deadline 后触发下一次 provider 调用。
- `route_model_attempt_ledger.v1` 是任务级真实请求账本：每次执行 `requestJson`/`fetch` 前原子增加 provider attempt，primary、fallback、planning、reasoning fallback 和 format fallback 分项记录；澄清续轮继承同一账本，超过 `MAX_MODEL_CALLS` 时第七次真实请求必须在发送前被阻止。
- 用户停止与超时是不同终态：停止抛出 `AbortError` / `ROUTE_INTENT_CANCELLED`，超时使用 `ROUTE_INTENT_TIMEOUT`。工作流在持久化澄清、准备 handoff 和提交终态前必须重新检查取消；handoff 与完成/失败/停止事件都必须幂等，同一尝试只能提交一个终态。
- 路由终态固定为 `ready`、`business_clarification`、`configuration_error`、`transient_error`、`invalid_model_output`、`cancelled`。只有 `business_clarification` 可以持久化 pending；鉴权、配置、网络、限流、超时、模型非法输出、规划失败或请求次数超限必须作为失败展示，不能伪装成业务澄清。
- 核心上下文的读取或结构失败统一为 `ROUTE_CONTEXT_BUILD_FAILED` 并在模型调用前失败关闭为 `route_context_unavailable`；受保护内容超过统一窗口时使用 `ROUTE_CONTEXT_REQUIRED_CONTENT_TOO_LARGE` / `route_context_too_large`。只有本地、非执行必需的图片 memory cards 可以独立降级。日志只记录错误 name/code，不记录对话原文。
- HTTP 请求错误必须保留 status、provider code 与 retryable 身份。401、403、429 和其他 4xx 不切换第二模型；只有 5xx、明确网络故障或无 4xx status 的明确可重试错误可以尝试模型 fallback。输出非法仍可尝试独立 fallback 模型，但最终仍须通过严格 schema 与执行契约。

所有运行时文本和多模态模型路径（意图识别、图片任务规划、普通聊天、文件/图片问答、后台图片标签与反馈审核）都以 Responses API 为首选，并使用 `input` 与需要时的 `text.format`。唯一的运行时 transport 例外是意图识别/图片任务规划遇到精确的 HTTP 500 `empty stream chunks`：它们把受限文本 payload 转换为一次性的非流式 `/chat/completions` 请求，仍使用 `stream: false`，而不是 SSE。`web_search` 在能力注册表中仍属于 chat 域，但只有已授权的不可变执行计划才会由 `client/app/chat-workflow.js` 附加内置工具；`client/services/chat-service.js` 只负责把该授权投影为单个工具。请求经过共享 dispatch contract 与服务端 validator 双重校验后才能发往上游。图片生成、图片编辑继续使用 Images API；服务端代理保留 `/chat/completions` 用于历史持久 Chat Job 恢复和该受控兼容回退。ChatUI 不接入或保存独立第三方搜索密钥，Endpoint 和模型必须自行支持 Responses API 的内置 `web_search`。

### 3.3 `client/ui/` 与 `client/features/`

`client/ui/` 保存 DOM 渲染、交互、滚动、消息操作、图片操作、实时渲染和使用统计视图辅助代码。`client/features/` 保存边界更集中的界面功能，例如消息 Markdown 展示、引用预览、历史导航和澄清展示。

约束：

- UI 只消费已规范化的数据和显式回调；
- 不直接拼装上游 OpenAI 请求；
- 不自行维护与 canonical message、task state 或 session state 竞争的第二份事实来源；
- 可访问性、焦点、事件解绑和资源释放属于 UI 实现的一部分。

### 3.4 `client/app/`

`client/app/` 是应用状态和工作流编排层，负责会话、持久化、提交、任务生命周期、恢复、图片工作流、Markdown 启动、配置与对话框等跨模块流程。

允许依赖 `client/core/`、`client/services/`、`client/ui/`、`client/features/` 和 `shared/`，但不应把这些层已有的底层规则复制到 workflow 中。工作流应通过显式依赖或应用 registry 组合能力，避免继续增加浏览器全局和 `with (...)` 注入范围。

### 3.4.1 应用策略与 Markdown 边界

- `client/app/submit-workflow-policy.js`：提交工作流的纯策略，包括消息索引解析、意图管线单一绝对 60 秒截止时间、可取消且可主动 race 的请求、澄清状态迁移和澄清展示辅助；具体 DOM/UI 副作用仍留在 `submit-workflow.js`；
- `client/app/submit-workflow.js` 与 `client/app/regenerate-workflow.js`：共享任务生命周期不变量；停止后不得持久化 assistant 澄清、发起业务 handoff 或提交完成事件，durable handoff 与 terminal event 必须按 submission/job identity 幂等。页面恢复只能重新连接已经由服务端持久化、且 submission/job identity 已验证的 handoff；服务端明确返回 Job 不存在时必须清理本地恢复 owner 并呈现中断态，禁止用本地 payload 重新 POST 新 Job；`accepted`、`captured`、`routing` 或缺少匹配 durable job 的 pending submit 只保留本地恢复线索，启动时必须清除而不能自动重放，以避免刷新后重复调用路由/规划模型。重新生成与编辑重发共用 runSubmit：重新生成只把原用户消息准备成相同的 editing 状态，并以 promptOverride 原文调用 submitWorkflow.onSubmit，不再独立复制路由、资源池、执行和任务生命周期；待处理澄清重放与强制生图保持薄适配器；替换链路的意图识别上下文以被替换用户轮次为边界，只携带其之前的消息与执行证据，被替换旧回复及其后内容不进入路由模型；会话处于 stopping 时点击重新生成必须等待停止终态后继续，其他运行任务占用会话时给出明确提示，不得静默吞掉点击；
- `client/app/attachments-workflow.js`：所有用户附件先执行单文件原始大小和已有/新增附件合计校验，均须严格小于 10 MB；图片原始大小超过 5 MB 时必须先压缩到 5 MB 以内，压缩失败、格式不支持或压缩后仍超限时不得加入草稿，只显示中文可操作提示。发送前必须再次按最终附件大小复核，恢复状态和直接调用不能绕过该边界；
- `client/app/image-workflow.js` 与 `client/app/media-workflow.js`：图片 Job waiter 的终态只经唯一 `finish` 收口；`client/app/job-workflow.js` 与 `client/services/job-service.js` 的 waiter 同样遵守该收口；页面隐藏不能停止终态轮询，重新可见时必须立即拉取 canonical Job 并更新当前 DOM，禁止服务端已完成但页面仍等待、刷新后才出现。终态收口不得依赖 UI 更新回调成功；回调异常、轮询 404 或连续观察失败必须转为可见错误并释放会话 busy。单图终态必须以 canonical 提交为 DOM 收口的先后边界。远端结果直连读取有 15 秒上限，失败或超时后必须在 60 秒内有界地回退 `/api/image`；只有结果 Blob 写入 IndexedDB 并形成 `image_result.v1` 后才能提交消息和清除 durable job。旧 loading DOM 已脱离时，重绘只能发生在 canonical 提交和最终 display 更新之后；完成收口不得依赖刷新触发。会话切换复用 pending DOM 缓存时必须按最新 messageIndex/responseIndex 重新定位已有节点，缓存只能复用内容和身份，不能保留过期顺序。managed job 创建前收到明确 4xx 时，必须释放 durable snapshot 和 pending 投影并呈现错误态；`server/jobs/image.js` 同时记录不含请求正文的拒绝阶段与 error code。
- `client/app/image-batch-workflow.js`：多图计划只向 `/api/image-batches` 提交一次，由服务端 parent/child Job 编排并发；浏览器只轮询 parent job，同时保留每个 child 的 durable snapshot 供刷新恢复。批量 slot/grid 只属于执行中的临时投影；进入终态后必须按 canonical `imageContext` 顺序改用 `image-result-workflow.js` 的统一结果渲染器，使实时完成态与刷新恢复态的 DOM、布局和图片位置一致；840px 及以下多槽位批次使用全宽 `repeat(auto-fit, minmax(104px, 1fr))` 自适应网格并保持 120px 槽高，单图结果不受影响。
- `client/app/scroll-focus-workflow.js`：浏览器实时输出的唯一滚动提交边界。普通回答、大文本增量渲染和 reasoning 都必须复用同一输出锚点与异步布局回调；回调须校验当前输出所有权并尊重用户手动滚动。`client/app/markdown/browser-streaming-renderer.js` 统一上报代码高亮、展开/折叠和流式表格导致的布局变化，`markdown-live-stream.js` 只是透传，不得复制第二套滚动补偿；
- `client/app/message-workflow.js`：消息操作按钮的唯一生命周期与绑定入口。流式正文和思考全文只保存在节点内存属性中，禁止每个 token 重写完整 `data-raw-text` / `data-reasoning-text` DOM attribute；终态才发布一次，读取方优先使用内存值。 display item 必须缓存已连接的 DOM node，pending 流只在第一帧做 canonical 放置；actions 状态未变化不重绑按钮，reasoning 内容未变化不重渲染。`reconcileMessageActions` 根据消息角色和终态生成唯一的 `data-actions-state`：用户消息发送后立即 `ready`，assistant 未完成统一 `pending`，成功、异常、澄清、停止及任意图片结果完成后统一 `ready`。标准按钮只从 `#messageTemplate` 克隆并由 `bindMessageActions` 绑定；`data-persist`、`data-streaming`、job 等属性只保留执行/持久化语义，不得另行决定显隐。单图、多图、聊天、历史恢复和恢复任务只能调用这一收口；图片工作流只可在同一完成后追加图片专属操作。`ensureMessageActions` 与 `reconcileCompletedMessageUi` 是兼容门面，必须委托同一实现；
- `client/app/image-caption-workflow.js`：生成图片返回后的内部内容标签（如“一只橘色小猫”vs“一条金毛犬”）。标签由 `image_plan.v1` 任务可选的 `label` 字段提供（与生图提示词同一次规划模型调用产出），不再单独调用模型识图或总结；失败时保留提示词派生描述；标签写入图片记录（`description`/`label`/`labels`/`semantic_text`）仅用于路由候选与引用上下文，使“把那只猫改成…”这类指代可绑定到具体图片；标签不渲染到聊天界面，也不阻塞图片结果展示。
- `client/app/chat-workflow.js`：最终聊天执行拥有唯一的等待计时器；用户明确选择“不思考”时，`buildResponsesPayload` 必须显式发送 `reasoning: { effort: "none" }`，不能省略字段让供应商回退到默认思考；请求进入 durable handoff 后按固定间隔原位更新“正在处理 已等待 N 秒”，首个非空思考或答案增量到达时立即释放并移除等待提示，不能依赖会话切换、正文开始或页面重绘推进计时；同一响应启动边界还要移除等待阶段专用的请求理解轨迹；
- `client/app/execution-status.js`：统一路由与最终执行阶段的高层状态词汇和 operation 映射；状态只由真实工作流事件推进，图片规划显示“正在拆分多个图片任务”，模型 fallback 显示“正在重新确认任务意图”，等待区原位更新且不记录或展示模型隐藏推理链；
- `client/features/clarification/presentation.js` 与 `client/app/clarification-choice-workflow.js`：图片候选整卡负责选择，独立预览按钮只打开预览且不得改变答案；卡片展示槽位角色、进度、来源与精简标签；桌面与窄屏保持 100px 紧凑列，640px 及以下手机按 `repeat(auto-fill, minmax(100px, 1fr))` 自适应铺满可用宽度。
- `client/services/session-snapshot-recovery.js`：会话快照的降级存储、配额错误恢复、部分快照合并和 revision 保护；它不能替代 canonical message/session store，也不能让 pending display 覆盖已提交消息；
- `client/services/stream-checkpoint-store.js`：未终态流任务的有界 `resume_cursor.v1` 存储，负责尾部裁剪、latest-wins 合并和独立 IndexedDB 写入；它只提供 provisional recovery，不得替代服务端 Job 或 canonical message/session store；
- `client/app/markdown/engine-primitives.js`：统一 task-list fallback、表格对齐 class、blockquote fence 规范化、实体解码和高亮结果校验；Node 与 Browser Markdown engine 都复用它；
  - compact emphasis 修复也由该模块统一提供：CommonMark flanking 规则会把 `**当前天气：**多云` 这类中英紧凑加粗留在字面星号，Node/Browser engine 在标准 inline 解析后只对这类未解析文本生成 strong/em，绝不改写代码或代码块内容；
- `client/app/markdown/sanitizer-policy.js`：统一 DOMPurify 标签、属性、URI 和 style 白名单及 hook。`browser-sanitizer.js` 与 `sanitizer.js` 只负责注入运行时依赖和调用策略，不能各自维护安全白名单。

Markdown 增强运行时（KaTeX、highlight.js、Mermaid）仍由本地 vendor/dependency loader 提供；将其从 Node 生产依赖移出不等于移除浏览器功能。

### 3.5 其他浏览器目录

- `client/config/`：公开、非敏感的浏览器配置常量和 storage key；
- `test/helpers/`：Node-only 测试源码断言与测试辅助代码，不属于浏览器运行契约，也不得被生产模块依赖。

### 3.6 浏览器模块注册表与静态加载顺序

`client/runtime/module-registry.js` 在 `Symbol.for('chatui.module-registry.v1')` 下提供隐藏的模块注册表。新拆出的模块通过 registry 注册并按名称解析，避免继续增加 `window.ChatUI*` 顶层导出；旧 namespace 仅为现有兼容入口保留。注册表不是业务状态，也不能成为跨模块的隐式可变容器。

`index.html` 的脚本顺序是运行契约，原则上应保持以下依赖先后：

1. `module-registry.js`、纯 core 原语和 Markdown policy/primitives；
2. 服务端无关的共享契约，特别是 `capability-registry.js` → `route-intent.js` → `dispatch-contract.js` → clarification 协议；
3. resource identity、route candidates 和 legacy adapter 等浏览器侧路由依赖；
4. `route-service.js`、`request-compatibility.js` 及其他 service 组合层；
5. `submit-workflow-policy.js`、`session-snapshot-recovery.js` 等 app policy，再加载对应 workflow；
6. 兼容启动和根 `app.js`。

变更加载顺序时必须同时运行静态 bundle 顺序测试，并确认入口页面资源没有被误纳入或删除。

### 3.7 皮肤系统与视觉层

皮肤按设计 27 定义目录、注册表与切换契约，按设计 29 决定样式分层与加载机制（机制要点如下，细节以 29 为准）。

- 样式分层与优先序（高到低）：评审后功能覆盖（post-skin 静态 head 链接）> 激活皮肤（boot 注入链接）> `skins/default`（bundle 内）> `styles/surfaces/` 视觉域 > 主题与基座。层叠关系由「装配位置」保证，不依赖 `!important` 权重对抗；本仓库历史样式表含约 9400 个 `!important`，因此否决了 CSS `@layer` 方案（`@layer` 对 important 反向排序会翻转基础层与皮肤层胜负，见 29 §3、§9）。
- bundle 只装配共享层与默认皮肤：`styles/skins/default/skin.css` 抽取 `--skin-*` 设计令牌、把 `--bg/--ds-*/--chatui-*` 别名回令牌，并作为全部 surfaces 控制点的权威默认层；自带 `styles/skins/default/scenery.jpg` 画布。
- 非默认皮肤不登记 manifest，由 `index.html` head 内联脚本按 `client/core/skin.js` 的 `skinStylesheetHref()` 注入唯一一条 `<link data-chatui-skin>`；未知或损坏的存储值失败关闭到 default 且不发请求。皮肤直链走 `/styles/` 前缀放行与 `no-store`，其 `url()` 相对路径由浏览器按皮肤目录解析，不经 bundle 重写。
- `client/features/skin-system/skin-switcher.js` 的 `syncSkinStylesheet()` 维护这条链接（改皮肤=改 href，回 default=移除），使 `data-skin` 属性、localStorage 与在场样式表三者始终一致；文档中任一时刻至多存在一条皮肤样式表链接，因此皮肤之间不可能互相影响。
- `styles/surfaces/<domain>.css` 是皮肤可见视觉策略的归属层。所有基础样式表已全部令牌化（约 1828 个控制点）：皮肤通过设令牌值（粗调）+ 直接规则（细调）控制外观，两者均为正式架构。
- `styles/skin-system.css` 提供切换器共享外壳（桌面固定右下角；840px 及以下移至顶栏左上角会话按钮右侧，触发按钮 40×40）；`styles/skins/ink/skin.css`、`styles/skins/snow/skin.css`、`styles/skins/serene/skin.css` 通过 `html[data-skin="<id>"]` 作用域承载各自配色、材质与画布（ink 生成式重映射快照与逐皮肤 swatch 色板将在阶段 3 退役/令牌化）。宁静皮肤使用日出湖泊画布、湖绿 `#3f827b` 主色与晨光纸面；ink 与 snow 各自通过本地字体令牌调整排版：ink 使用楷体标题 + Noto Serif SC 500 字重正文的古风栈，snow 使用圆润显示字体 + 清晰 UI 正文；两者只使用本地系统候选，不请求远程字体；左侧会话列表的重命名/删除按钮由基座统一为默认隐藏、悬停会话标题显示（键盘 focus、重命名态与粗指针设备例外），皮肤不得覆盖为常显；单套皮肤文件只改视觉，不改布局结构、交互、任务或数据契约；切换器位置由共享外壳统一维护。
- 手机端布局契约：840px 及以下 `.main` 通过 `box-sizing: border-box; padding-top: 58px` 预留顶栏安全区，`calm-theme` 不再在 `.main::after` 绘制顶部渐变遮罩；消息区底部以运行时测量的 `--composer-safe-bottom` 保留 composer 实际高度（CSS 仅提供回退值，不得使用 `!important` 压过内联测量值）。420px 及以下输入区保持单行：左侧工具入口 32×32、发送 40×40，运行设置开关占满剩余宽度；380px 与 340px 继续逐档压缩并隐藏重复视觉装饰，不得产生横向溢出或挤出当前模型/思考值。
- `client/core/skin.js` 是皮肤目录、校验与皮肤样式表 URL 的唯一事实源；`bootstrap-workflow.js` 在启动时初始化切换器；storage key 见 `client/config/storage-keys.js`。
- 门禁：`test/unit/skin-loading.test.js` 冻结「bundle 只含默认皮肤、注入锚点顺序、单条皮肤链接、域控制点有默认值、域规则不泄漏到其他皮肤」；`test/unit/skin-system-integrity.test.js` 保留逐皮肤视觉契约与目录隔离；`test/unit/snow-typography.test.js` 与 `test/unit/ink-typography.test.js` 冻结两套皮肤的排版令牌与无远程字体约束；`test/unit/serene-skin.test.js` 冻结宁静皮肤的画布、色板、表面与字体契约；`test/unit/mobile-layout-regression.test.js` 冻结手机端顶栏预留、切换器位置、在线徽标收缩、运行设置单行压缩与多图/澄清网格。

## 4. 服务端代码

### 4.1 `server/api/`

`server/api/router.js` 负责匹配方法和路径，并把请求分派到 `routes/` 与 `controllers/`。API 层负责 HTTP 契约、参数进入点、状态码和响应形状，不应承载可复用的业务实现或直接拼接复杂 SQL。路由器必须在一个统一的 `try/finally` access-log 边界中覆盖 core、OPTIONS、Job、MCP、proxy、static、400/405 与异常路径；每个请求恰好记录一次，并同时捕获显式 `writeHead` 与隐式 `res.statusCode`。具体 route 模块拥有其 canonical access-log 分类，router 不得把已匹配的 core endpoint 重新误标为通用 proxy。access log 的热路径只能执行脱敏、序列化和有界入队，不得直接调用同步文件系统；入队失败或后台写入失败必须转交 error log，不能改变原请求结果。

### 4.2 `server/services/`

服务端 use case 和外部集成层，例如 Release Notes、静态 bundle、图片编辑 payload、使用统计访问控制、入站 MCP 工具映射、问题反馈模型审核和钉钉投递。服务应以明确输入输出组合底层能力，避免依赖浏览器状态。反馈审核必须先于反馈用户名解析和外部投递，模型拒绝或审核不可用时不得发送反馈。浏览器反馈 HTTP 与入站 MCP 共用 `server/services/feedback.service.js`，不得各自复制审核或投递逻辑。

### 4.3 `server/jobs/`

聊天与图片 Job 的生命周期、内存存储、事件订阅、停止、恢复、reasoning 和流解析位于这里。`server/jobs/common.js` 把 `UPSTREAM_TIMEOUT_MS` 实现为首内容超时：请求创建后到第一段上游 body 内容到达前保留单个看门狗计时器；第一段内容到达后立即永久取消计时并继续刷新活动 Job，后续内容间隔和请求总时长均不再触发超时。完全没有首段内容才按阈值中止。`server/jobs/cancellation.js` 是排队取消、运行中取消和终态保护的唯一事实源：Job 在 `ConcurrencyLimiter` 队列中被停止时必须立即移除 waiter，进入上游前必须再次检查可运行状态，用户停止后的迟到成功或 AbortError 不得把终态改回完成或超时。失败/停止的执行必须释放对应幂等占位；幂等索引按 principal 与 submission/job scope 隔离，并使用完整内容 fingerprint 区分短 key 碰撞。Responses 搜索流由 Job parser 收集 URL citation / sources，在完成事件后统一去重并追加来源 Markdown；Job state 是服务端任务状态的事实来源；公开响应必须通过 compact/public snapshot 输出，不能把内部 buffer、凭据或原始大文件数据暴露给浏览器。

### 4.4 `server/http/`

负责 body 限制、响应、安全头、静态文件、压缩、ETag、缓存和公开路径。它不负责上游模型语义或浏览器工作流。请求 body 必须先按原始字节执行上限检查，再用 fatal UTF-8 decoder 一次性解码；非法字节序列返回 HTTP 400 / `INVALID_UTF8`，合法 U+FFFD 与跨 chunk 多字节字符必须保留。任何上游调用方都不得预先对 IncomingMessage 调用 `setEncoding('utf8')` 后再交给该边界。`server/http/static-path-utils.js` 集中提供静态服务与 bundle 服务共同使用的安全路径拼接和内容哈希，两个入口不得再各自维护路径穿越校验。

### 4.5 `server/proxy/` 与 `server/security/`

`server/proxy/` 负责允许路径内的 OpenAI 兼容转发、Header 处理、SSE、图片代理和上游错误规范化；`responses-stream.js` 是直接 Responses 流的 compact delta、reasoning 与搜索来源归一化边界。意图识别始终是显式禁用工具、保留正常模型 reasoning 的一次性非流式 JSON Responses 分类请求；其浏览器响应只保留 `output_text`，不得透传上游 ID、usage、工具元数据或 encrypted reasoning。图片任务规划同样始终先使用一次性非流式 JSON Responses 请求：proxy 不得把这类请求升级为 SSE、缓存 SSE 能力，或在上游错误后以 SSE 重试；若上游错误地返回 event stream，proxy 必须返回明确的非流式协议错误。客户端仅可在上游精确返回 HTTP 500 `empty stream chunks` 时发起第二个、仍为 `stream: false` 的 `/chat/completions` 请求；这不是 SSE 重试，其余错误仍按普通错误处理并选择模型 fallback。`server/security/` 负责 URL/网络访问策略，以及服务端签发的请求 principal 和 Job ownership。`request-principal.js` 是匿名 principal Cookie 的签发、HMAC 校验、tenant 绑定与响应缓存隔离的唯一事实源；`job-ownership.js` 使用不可枚举 owner key 绑定 Job，并提供统一的 owner 比较，业务路由不得自行复制 Cookie 解析或 owner 映射。

只有该边界可以根据经过校验的 Base URL、API Key 和自定义 Header 发起上游请求。该边界同时是所有上游 `User-Agent` 的唯一注入点：`server/proxy/headers.js` 统一追加 `chatui/<version>`（版本读 `version.json`），已由调用方显式指定的 `User-Agent` 保持原值；Job、插件、用量校验与反馈服务不得各自拼装请求头。日志必须经过脱敏，不能记录凭据、文件 Base64 或图片 Base64。
本地持久请求追踪由 `server/logging/request-trace.js` 统一负责，并从 `server/app.js` 注入 proxy 与 Job 边界。客户端 pre-dispatch 校验失败只能通过受限的 `/api/client-execution-trace` 诊断端点提交结构化身份摘要，再由同一追踪器脱敏落盘；客户端不得直接记录原始 payload。追踪默认关闭；启用后以有界轮转 NDJSON 记录相关请求和结果，系统提示词与 reasoning 正文不落盘，签名 URL 查询参数和自定义 Header 值也不得记录。access/error/server/request-trace 共用 `server/logging/logger.js` 的有界异步 writer 原语，但每类日志拥有独立队列；目录创建、文件 stat、轮转和 append 在单 writer 内串行，批量写入保持事件顺序，队列满时显式 drop 而非阻塞请求或无限占用内存。业务模块不得自行绕过该追踪器写入原始上游 payload。

### 4.6 `server/usage/`、`server/db/` 与相关层

- `server/db/`：PostgreSQL 配置和连接池；
- `server/usage/`：使用统计 SQL、查询结果规范化和工作簿输出；
- `server/api/controllers/usage.controller.js`：使用统计 HTTP 契约；
- `server/services/usage*.js`：用例和访问控制；`validateKey(apiKey)` 只校验用户 Key 并有界返回可用模型，供入站 MCP 认证使用；
- `server/mcp/contract.js`：入站 MCP 协议版本、服务器指令、10 个工具 Schema 与结果投影的唯一事实源；
- `server/services/mcp-usage.service.js`：把 MCP 工具参数映射到统计、部门导出和反馈用例；
- `server/validators/`：输入校验。

数据库未配置时，使用统计应显式返回不可用状态，不能影响聊天、图片和静态页面等核心功能。

### 4.7 支撑目录

- `server/config/`：服务端环境变量、仅本机 `.env.local` 加载、公开配置和 build identity 装配；本机文件只能补充缺失变量，不能覆盖部署环境，也不能进入版本控制；
- `server/version-source.js`：读取并校验根目录唯一版本源；
- `server/errors/http-error.js`：统一服务端错误类型和错误响应载荷；不得再增加只做转发的错误模块；
- `server/logging/`：安全日志；
- `server/validators/`：请求校验。

`server/app.js` 是服务端 composition root：创建数据库连接、JobStore、代理、路由和 HTTP server，并在 server 关闭时先结束 SSE、写入停止事件、等待所有日志队列 flush/close，再回调关闭完成；同时释放 sweeper 和数据库池。

### 4.8 生产依赖与浏览器 vendor 边界

根 `package.json` 的生产依赖只保留服务端运行所需的 `jszip`、`pg`、`ioredis` 和显式锁定的 `undici`。Markdown 渲染器、DOMPurify、jsdom、KaTeX、highlight.js、Mermaid 及 markdown-it 插件属于开发/测试依赖或已提交的浏览器 vendor 资源；服务端入口不得在无 devDependencies 的生产安装中 require 它们。`server/jobs/common.js` 等 Node 运行路径应直接引用显式生产依赖，不能依赖开发依赖的传递安装。

### 4.9 在线人数（presence）

- 在线定义：count = 去重后的在线浏览器/设备数。每个标签页持有独立 `clientId`（sessionStorage，每标签页一份：刷新复用、新标签页另开槽位），仅用于 SSE 连接生命周期与重连去重；服务端以 `request-principal` 签发的 principal cookie 派生 owner key，同一浏览器（同一 principal）打开多个标签页只计 1。未携带 principal 的连接回退按 clientId 计数。
- `server/services/presence.service.js` 是单实例唯一事实源：内存 `Map<clientId, {res, lastSeen, principalKey}>` 会话表，提供 join/leave/touch/sweep/closeAll，`count()` 按 principalKey 去重。配置 `REDIS_URL` 后 `server/services/presence.redis.js` 以 Redis 有序集合（member=principalKey）作为跨实例在线表，本进程仍只保存本机 SSE `res` 与 principalKey，leave 在本机已无该 principal 连接时 `ZREM`，全局计数与跨实例广播经 Redis pub/sub 达成；多实例须共享 `CHATUI_PRINCIPAL_SECRET`。
- 心跳与清理：浏览器每 30s POST `/api/presence/heartbeat` 刷新 lastSeen（Redis 模式按 principalKey 刷新共享 score）；定时 sweeper（默认 30s 间隔、120s TTL）清理假死连接，防止在线人数只涨不跌。服务关闭时 `presence.closeAll()` 先于 Node close 结束本机 SSE 连接，并移除本机连接的 principal 槽位。
- 浏览器会话与计数优先级（`client/ui/presence.js`）：每次 `start()` 开启一个会话，持有一次 `fetchSnapshot()` 与一条 SSE；会话内 SSE 是唯一实时权威，快照只在本次会话尚未收到 SSE 计数时兜底渲染，晚到的快照与已结束会话的回调都不得回写徽标。`pagehide` 结束会话（断流并解除监听），`pageshow`/`online` 重建会话（重新取快照 + 重新开流），保证 bfcache 恢复的标签页重新计入在线数并恢复徽标更新。
- 路由（`server/api/routes/presence.js`）：`GET /api/presence` 返回 `{count, timestamp}` 快照；`GET /api/presence/stream?clientId=...` 为 SSE presence 事件流（连接即在线，从 `req.authPrincipal` 派生 principalKey 计入）；`POST /api/presence/heartbeat` 返回 `{ok:true}`（同样按请求 principal 刷新）。
- 浏览器侧只通过 module-registry 注册（`presenceService`），不新增 `window.ChatUI*` 全局导出；UI 徽标位于右上角快捷按钮组（始终可见），首次收到人数前保持隐藏；宽度大于 350px 时显示“N 人在线”，350px 及以下隐藏 `.presence-label`、仅保留状态点与人数，并收紧间距和内边距。

## 5. `shared/` 边界

`shared/` 只用于浏览器和服务端都可以安全加载的稳定契约或纯函数。

禁止放入：

- 密钥、Header 值、数据库连接信息；
- Node.js 文件系统、进程、网络或数据库依赖；
- DOM、`window`、`localStorage` 等浏览器副作用；
- 服务端 controller、repository 或业务 SQL 的新实现；
- 只能由一侧理解的内部状态。

共享模块可以使用兼容 CommonJS/浏览器注册的外壳，但核心结果必须在两端保持一致。

Node-only 源码断言、fixture builder 和测试环境装配应放在 `test/helpers/` 或测试文件中，不得通过静态入口加载。

当前 `shared/usage/ranges.js` 同时包含展示标签和 SQL filter/bounds 字符串，是已知历史边界债务。新改动不得继续扩大该模式；目标边界是把浏览器安全的范围标识/标签留在 `shared/`，把 SQL 留在 `server/usage/`。

## 6. `vendor/` 边界

`vendor/` 是随应用发布的第三方浏览器资源，包括 Markdown、DOMPurify、KaTeX、highlight、Mermaid、插件和字体。

- 不放应用业务代码、配置或秘密；
- 不手工编辑 minified 文件；
- 更新时应同时核对上游版本、来源、License、loader URL、本地文件和回归测试；
- `vendor/chunks/` 当前不进入 Docker runtime identity；
- 大型增强资源可以延迟加载，但本地资源仍是默认部署能力的一部分。

## 7. 数据与请求流

### 7.1 页面启动

```text
GET /
  -> server/api/router
  -> server/http/static
  -> index.html + content-addressed bundle URLs
  -> browser core/services/ui/app registration
  -> bootstrap workflow
```

### 7.2 聊天、路由与任务

```text
用户输入/附件
  -> client core 预检和 canonical resource/context
  -> client app submit/route workflow
  -> client services 组装 API payload
  -> server API/router
  -> server-signed request principal
  -> Job owner / execution contract 校验
  -> server jobs 或 proxy
  -> 受限 OpenAI-compatible upstream
  -> SSE/Job event/JSON response
  -> client service parser
  -> task lifecycle + canonical message commit
  -> UI projection + session persistence
```

该链路必须始终满足：原始输入不因参数分析归一化而改变；上下文故障、非法模型输出和低确定性参数失败关闭；路由本身不授权高风险业务操作；停止、超时、失败与完成保持可区分且单终态；最终执行仍需服务端鉴权、参数和 `dispatch_contract.v1` 校验。Chat/Image Job 在进入创建、复用、查询、SSE、中止或删除边界时必须存在经服务端验证的 principal；owner 在 Job 放入 store 前一次性绑定且不可变，未授权与不存在的公开响应不得泄露差异，owner 信息不得进入 `publicJob`、日志或 trace。

浏览器保存会话、草稿、配置和持久化媒体引用；大媒体使用 IndexedDB。`client/app/persistence.js` 对大 Base64 数据 URL 的清理必须采用线性扫描，禁止对整条消息 HTML 使用无界贪婪正则；否则大图预览会在持久化阶段触发 V8 栈溢出。`client/app/runtime-upgrade-workflow.js` 在 runtime source fingerprint 变化时记录新身份，但不先删任务交接状态和 pending UI；恢复流程必须先连接并校验原 Job 与执行合同，只有服务端明确返回不存在或合同不兼容时才清理，已完成历史始终不受影响；`client/services/session-snapshot-recovery.js` 对旧 snapshot shape 做显式迁移后再读取，迁移失败只隔离损坏快照，不阻塞整个会话列表。 会话快照 fallback 只保存有界尾部或最小恢复记录，禁止把完整历史重复序列化到 localStorage。单条消息文本同样有界；配额重试可丢弃旧 compatibility fallback，但不能影响 canonical IndexedDB。`client/services/stream-checkpoint-store.js` 为未终态任务保存有界 `resume_cursor.v1`，每个会话最多一个 latest-wins 待写 cursor；pending checkpoint 不得重复提交完整 session snapshot，服务端 Job 是运行中正文权威来源，tail-only cursor 恢复时必须以 offset 0 重放并由服务端 aggregate 替换 provisional preview。API Key 等敏感配置不得进入备份、Release Notes、日志或模型上下文。服务端 Job 当前以进程内存为主，进程重启后不能假定任务仍存在。默认 principal 也是匿名浏览器身份而非账号登录：同源浏览器自动携带 `HttpOnly` Cookie；独立 API 客户端必须保留 Cookie。本次生产仅支持单实例；sticky session 和共享 Job 存储属于后续独立设计，不得将本次实现部署为无共享 JobStore 的多实例系统；真实用户/组织多租户必须由可验证 JWT/OIDC 等受信任身份适配器提供，不能信任客户端自报 ID。

chat Job 实时恢复按会话隔离：每个会话对其当前 Job 使用一条 `GET /api/chat-jobs/:jobId/events?contentLength=&reasoningLength=` EventSource，同一会话/Job 的多个 waiter 只共享 canonical aggregate，不同会话绝不共用连接。compact chat 帧使用默认 SSE message，只发送 `d/r` 增量、一次 `ft`、终态 `done/e/rt` 或 offset 重置 `z`；任务 ID 只存在于 URL，不得每帧重复 `id/status/error`。终态只关闭本会话连接，旧连接迟到回调必须先校验 epoch/Job 对象，不能接管新任务或造成 pending。

### 7.3 图片

图片生成和编辑遵循同一 canonical resource contract。`edit_image` 必须恰好有一个 `target`，并可同时携带内容 `reference`、`style_reference` 和至多一个独立 `mask`；`image_reference_gen` 只生成新图，不得伪装成带 `target` 的编辑。客户端只提交已校验的 source/target/reference/mask 绑定，并把多图角色按实际 multipart 顺序写入可审计映射；服务端 Job 和 proxy 负责验证映射、请求转换、上游调用、结果公开快照和停止/恢复。浏览器负责把结果持久化为稳定媒体引用并提交 canonical message。

多图批量执行使用 `/api/image-batches` 作为唯一的页面到服务端入口：浏览器提交一个 `image_batch_execution.v1`，服务端原子创建 parent batch job 与受同一 principal 约束的 child image job，并复用现有 upstream runner、并发限制、SSE、中止/删除和幂等校验；浏览器只订阅/轮询 parent job，不再在页面内并发派发子任务。

图片结果落库前，`client/app/image-result-workflow.js` 会在持久化返回图片时直接采用 `image_plan.v1` 任务自带的 `label`（见 3.4.1 的 `image-caption-workflow.js`），不单独调用模型；标签写入图片记录供路由使用，不渲染到界面，也不阻塞展示。单图结果同时持久化 `task_continuity.v1` 与对应的单条 `image_task_lineage.v1`。批量聚合只合并各 child 的 lineage；当且仅当聚合后仍只有一个独立任务时才暴露单一 `taskState`，存在多个独立任务时删除聚合级 `taskState/resolvedGoal`，避免最后完成的 child 覆盖其他任务。刷新后，单一任务可恢复为 `previous_execution.task_state`；异构批次只保留可明确定位的图片资源与逐项 lineage，不制造虚假的单一前序任务。图片任务由 durable Job 恢复完成、而非处于当前页面执行链时，单图与批量恢复都必须从 snapshot 的 `imageContext` 回灌 `prompt/routePrompt/resolvedGoal/taskState` 再接 canonical 结果；强制生图和编辑器直发也必须透传路由状态。对于缺少结构化状态的旧记录，迁移适配器必须展开既有 `任务基础要求`/`修订要求` 包络并恢复原始 base 与有序 amendments，避免下一轮修订把整段渲染文本再次当作 base 嵌套。

浏览器脚本加载顺序也是协议边界：`route-candidates.js`、`route-memory-retrieval.js`、`route-prompts.js`、`route-semantic-normalizer.js`、`route-resource-binding.js`、`route-image-plan-compiler.js` 必须在 `route-service.js` 之前注册，其中 image-plan compiler 必须在 resource binding 之后；`shared/responses-output.js` 也必须先注册；`shared/task-continuity.js` 必须在 `attachments.js`、`image-route-context.js` 和所有图片工作流之前注册。Node 的 `require()` 兼容路径不能作为浏览器加载正确性的证据；静态 bundle 测试必须冻结这些顺序。

### 7.4 使用统计

统计与反馈在浏览器侧是非模态浮层：全屏定位外壳只负责布局，不绘制页面遮罩，也不接收指针事件；只有各自的卡片参与交互，因此页面未被卡片覆盖的区域保持可用。

```text
浏览器统计 UI
  -> client usage service
  -> server usage controller/access service
  -> server usage repository
  -> optional PostgreSQL
  -> normalized JSON/XLSX
```

### 7.5 在线人数

```text
浏览器 presence 服务/UI
  -> client/services/presence.js（稳定 clientId + SSE 订阅 + 心跳，principal cookie 随请求自动携带）
  -> server presence routes（snapshot / stream / heartbeat；从 req.authPrincipal 派生 principalKey）
  -> server presence service（内存会话表按 principalKey 去重；配置 REDIS_URL 时 Redis 共享在线表 + pub/sub）
```

### 7.6 入站 MCP 用量统计与反馈

```text
外部 MCP client
  -> POST /api/mcp（无状态 Streamable HTTP JSON-RPC）
  -> server/api/routes/mcp.js（仅 header token：Bearer / X-API-Key）
  -> PostgreSQL api_keys 查询 + 上游 /models key-only 校验
  -> tools/list / tools/call
  -> server/services/mcp-usage.service.js
     -> server/services/usage.service.js -> PostgreSQL
     -> server/validators/usage.validator.js（范围校验与限流）
     -> server/services/feedback.service.js -> reviewer -> DingTalk sender
  -> MCP content / embedded resource；所有响应 no-store
```

该链路不签发 session，不提供 GET SSE 或 DELETE；`initialize`、`notifications/initialized`、`ping`、`tools/list` 和 `tools/call` 都经过同一 API Key 认证。部门工具直接使用该 API Key 查询，不要求部门密码；浏览器部门接口仍保留密码校验。导出资源最多 8 MiB。工具业务失败使用 JSON-RPC 成功 envelope 的 `result.isError:true`，不把内部异常、token 或 base64 写入用户可见文本或日志。
## 8. 禁止的依赖方向

以下方向默认禁止；确需例外时必须在架构文档和测试中明确：

- `shared -> client` 或 `shared -> server`；
- `client -> server`、数据库、SQL 或 Node-only runtime；
- `server -> client/app`、`client/ui` 或浏览器全局；
- `client/core -> client/services`、DOM 或网络；
- `client/services -> client/ui` 或应用 session state；
- `client/ui -> server payload/proxy implementation`；
- `vendor -> application code`；
- 新业务逻辑直接进入根 `app.js`；
- server-only 数据或凭据进入静态公开目录。

服务端可以依赖 `shared/`；浏览器 core/services/app/ui 可以依赖 `shared/`。高层编排可以依赖低层契约，低层契约不能反向依赖高层工作流。

- `CHATUI_ANNOUNCEMENTS_DIR`（默认 `data/announcements`）是唯一运行期公告目录。`server/services/announcements.service.js` 只读取固定文件 `announcement.md`，并通过 `/api/announcements` 提供；`server/services/announcement-events.service.js` 监听该目录，通过公开只读 `/api/announcements/events` SSE 在连接建立及内容指纹变化时推送同一快照。浏览器启动获取一次快照后保持 EventSource，页面激活时做兜底刷新，不运行 5 分钟轮询。同目录的 `model-recommendation.json` 由 `server/services/model-recommendation.service.js` 读取并通过 `/api/config/public` 下发，客户端用于公告侧栏与欢迎页推荐展示。旧 `docs/announcements` 仅保留源码归档，不进入接口或镜像。

## 9. 已知演进边界

以下是当前事实，不应被误写为已经完成的重构：

- 根 `app.js` 仍是较大的兼容入口，部分工作流实现和浏览器 namespace 仍在迁移；
- 一些 `client/app` 文件仍使用受 architecture baseline 约束的 legacy `with (...)` 注入；
- 浏览器仍保留多个 `window.ChatUI*` 兼容 namespace；
- `index.html` 清单仍含逐文件手工 query version，但执行时由动态 bundle 的内容 fingerprint 和入口 build identity 作为最终一致性依据；
- Node-only 测试辅助代码已移出 Docker 会复制的 `client/` 静态目录；
- `shared/usage/ranges.js` 尚含 server-only SQL 字符串；
- vendor 的来源、版本和 License 更新尚未由统一 manifest 完全自动化；
- Docker 会复制 `docs/releases/` 和运行期公告模板；旧 `docs/announcements` 不进入镜像或 runtime source revision，运行期 `data/announcements` 仅作为部署数据，不参与指纹；
- 当前 architecture check 主要冻结 `app.js` 大小、legacy `with` 和浏览器全局增长，并不是完整的依赖图验证器。

处理这些边界需要独立、可回归的重构，不应在无关功能改动中顺手改写。
## 10. 意图识别思维链改造状态

意图识别已按“理解 → 路由 → 校验/修复”节点流水线运行，以 `docs/intent-recognition-cot-design.md` 为唯一参考设计。节点级提示词已拆分：

- `UNDERSTAND_SYSTEM_PROMPT` 输出 `intent_understanding.v1`（`schema_version`/`dependency`/`actions` 单一契约，含完整示例，≤2900 字符）；提示词只把理解结果作为低优先级证据，不授予 operation、relation 或资源的最终裁决权；
- `ROUTE_NODE_SYSTEM_PROMPT` 输出 `route_intent.v3`（含完整示例与 relation/goal_mode/资源角色正反示例，≤7600 字符）；operation 按本轮动作、交付物和必需证据共同决定，模式、历史、连接词和泛化动词都不能单独决定 operation；提示词只引用实际 payload 路径（顶层 `understanding`、`context.delivery_evidence`、`clarification_context.*`），`image_compare` 只接受恰好两张图片；附件问答中，仅图片、仅文件、图片+文件共同回答分别对应 `image_qa`、`file_qa`、`multimodal_qa(source+attachment)`，模型将联合媒体请求降级为单模态时进入修复并不得静默漏绑；
- 复杂路径（理解证据存在）与完整版共享同一份完整规则集：`ROUTE_NODE_SYSTEM_PROMPT_COMPACT` 与 `ROUTE_NODE_SYSTEM_PROMPT` 相同（≤7600 字符，含 operation 边界、资源角色、relation 1-4、交付事实与正反示例；理解节点只补充动作/指代/依赖证据，不裁决 operation 边界、资源角色、relation 语义、goal_mode 与澄清策略，实测精简版会丢失这些规则并导致误路由）；简单路径使用独立精简版 `ROUTE_NODE_SYSTEM_PROMPT_SIMPLE`（≤4500 字符，质量优先，只移除复杂度门证明不可达的 quoted/指代/多资源段落）；理解节点失败或输出空动作时同样回退完整规则集；
- 简单路径与复杂路径都不再向模型发送旧单次巨无霸提示词；
- 理解节点结构化输出 schema 与提示词同源：不使用 OpenAI 不支持的数值边界关键字，声明且必填的字段与提示词一致（无消费者的 `ordering`/`verb` 已从契约移除）；
- 路由节点新增确定性语义校验：对 `relation=new` 与非 current 资源矛盾、quoted 证据必须 followup（new/continuation 均修复）、`amend` 无前序 base、单 action 的 operation 与 kind 映射不一致给出字段级 reasons 并做有界定向修复；主模型与 fallback 模型共用同一校验+修复路径；业务澄清与图片指令物化不参与该修复。
- `reconcileUnderstandingDependency` 在路由 payload 物化前用本地事实校正 `understanding.dependency`：quoted 正文作事实或 `actions[].resolved_refs` 指向非 current 资源时强制 followup，消除“模型照抄 dependency”与“语义校验要求 followup”的矛盾指令，避免修复轮空转后触发 fallback；
- 消息与文件/图片严格区分：提示词明确“消息（mN）只能绑 context；对引用消息文字的任务（统计字数、改写、摘要等）→ plain_chat + mN=context；file_qa/multimodal_qa 必须绑 f=attachment 文件，禁止把 mN 当文件绑定”；理解节点输出仍可能把消息任务误判为 `file_read/image_read/ocr`（降级为 `plain_text`），也可能把「总结/分析文件」「描述图片」误判为 `plain_text` 却绑定 fN/iN 资源（此时提升为 `file_read`/`image_read`），此时 `reconcileUnderstandingKinds` 仅在“该 action 绑定了 mN 消息且候选目录中完全没有所需文件/图片类型”这一确定性矛盾下降级为 `plain_text`（无引用的资源任务保持原样，走正常缺资源澄清）；路由原始输出若仍把消息绑成文件角色，`routeIntentSemanticIssuesForIntent` 会给出 `route_message_ref_role_invalid`/`route_operation_requires_file` 并进入统一修复轮（按本轮 `rejectedOutput` 判断，而非首次输出）。
- 控制类请求 `requestPurpose` 已细分：`intent_understanding`、`intent_recognition`、`route_repair`、`route_fallback`、`multi_task_planning`、`image_planning`、`image_instruction_materialization`，服务端校验白名单与 access audit 同步；修复轮把 `reasons[].code` 以 `repair_reasons` 写入 access 日志（只落稳定 code，不落提示词与正文）。
- 理解节点返回合法但 `actions=[]` 时视为不可用证据，回退完整版路由节点；`explicitImageResultCount` 只计输出结果单位，数量期望与修复门禁在简单路径与 CoT 路径一致生效；显式输出结果数超过 `image_plan` 结构上限（50）时，在调用规划器前由本地护栏确定性失败关闭（按产品上限提示分批），不再把模型无法满足的数量交给规划器。

剩余工作：goal 自洽、遗漏动作等更高层语义修复；简单路径精简版与复杂路径完整规则集均已上线（COMPACT=FULL），开放进一步收敛复杂路径提示词长度的取舍评估（需真实模型 eval 证明语义无损）。

本文不再重复该设计；任何相关改造必须先对照该文档，并同步 `manual-acceptance-test.md` 与本节的完成状态。


## HTTP/MCP 插件边界

`shared/plugin-contract.js` 是 `chatui_plugins.v1`、受限 JSON Schema 校验和 function tool 投影的唯一事实来源；无效配置整体失败为空列表，禁止部分加载。`server/services/plugin.service.js` 独占 HTTP 与 Streamable HTTP MCP 出站请求，负责公网 URL/重定向校验、Bearer 环境变量、工具发现、参数校验、超时和 512 KiB 结果上限；`server/api/routes/plugins.js` 只有只读公共视图，不提供直接调用端点。非流式 `/api/chat-jobs` 可携带 `pluginToolIds`，服务端编译白名单 tools 并在 `server/jobs/chat.js` 执行最多 6 轮 `assistant tool_calls → role=tool → final response`；Responses 流式 Job 拒绝插件传输。浏览器侧选择保存在 `chatui.plugins.selected-tools.v1`，`client/app/chat-workflow.js` 只有该列表非空时才离开既有流式路径。需审批工具在面板禁用且服务端拒绝自动调用；插件参数、结果、URL 和凭据不得进入 Job 公开视图或日志。

## 入站 MCP 边界

入站 `/api/mcp` 不是插件出站链路：它使用用户 API Key 作为 MCP token，由 `server/api/routes/mcp.js` 独占 HTTP/JSON-RPC 生命周期，协议与工具由 `server/mcp/contract.js` 定义，业务只通过 `server/services/mcp-usage.service.js` 复用统计和反馈服务。外部客户端配置、插件配置和上游凭据属于不同安全域；不得让入站 MCP 读取 `data/plugins.json`，也不得把 MCP token 透传到浏览器、Job 公开视图、access log 或 request trace。
