# ChatUI 极简聊天与生图工具

ChatUI 是一个轻量、可直接部署的 OpenAI 兼容 Web 工具。它以单页前端 + Node.js 本地代理为核心，支持聊天、流式输出、思考内容展示、文本生图、图片编辑、多附件原生输入、Markdown/数学公式/Mermaid 渲染、会话管理、任务恢复、本地图片缓存、使用统计排行榜和 Docker 镜像发布。

项目定位：用尽量少的依赖快速接入第三方大模型网关、私有 OpenAI 兼容服务、聚合 API 或本地模型代理。

---

## 目录

- [功能总览](#功能总览)
- [界面与交互](#界面与交互)
- [快速开始](#快速开始)
- [Docker 部署](#docker-部署)
- [模型配置](#模型配置)
- [聊天能力](#聊天能力)
- [联网搜索](#联网搜索)
- [思考模式](#思考模式)
- [图片生成与图片编辑](#图片生成与图片编辑)
- [附件能力](#附件能力)
- [Markdown、公式与图表](#markdown公式与图表)
- [会话、本地存储与任务恢复](#会话本地存储与任务恢复)
- [使用统计与排行榜](#使用统计与排行榜)
- [MCP 用量统计与问题反馈](#mcp-用量统计与问题反馈)
- [服务端 API 与代理](#服务端-api-与代理)
- [环境变量](#环境变量)
- [目录结构](#目录结构)
- [开发与验证](#开发与验证)
- [发布与镜像仓库](#发布与镜像仓库)
- [常见问题](#常见问题)
- [安全建议](#安全建议)
- [License](#license)

---

## 功能总览

### 聊天与模型调用

- OpenAI Chat Completions 兼容接口。
- 支持流式输出；上游返回非流式响应时保持完整文本输出，不强制转换。
- 支持聊天任务后台 Job 化，刷新后可恢复未完成输出。
- 支持停止当前输出。
- 支持重新生成助手回复。
- 支持编辑用户消息后重发，并替换对应回复。
- 支持显式会话级 Agent 模型覆盖：有效 Agent 模型按“会话显式覆盖 > 全局 Agent 默认值 > 全局聊天模型”解析；不会被未明确指认为 Agent 选择的聊天字段悄悄覆盖。
- 支持全局 System Prompt。
- 支持会话级 System Prompt 覆盖。
- 支持回复完成提示音。
- 支持模型返回 `output_text`、标准 `choices[].message.content`、SSE delta 等多种兼容格式。
- 支持在设置中显式启用后，通过 Responses API 内置 `web_search` 工具联网搜索，并在回答末尾汇总去重后的来源链接；默认关闭。

### Agent 智能编排与内置工具

- 普通消息统一进入服务端轻量 Agent 内核（`/api/agent-jobs`），由模型在有限轮次内直接回答或调用可用工具，不再先运行独立意图分类、澄清或图片计划模型。43 号修订的严格终态、512 KiB 预算、预算驱动目录、`availability` 门禁、条件预取与显式联网搜索已落地；当前状态以代码与测试为准。
- 文本输出模式忠实上游：上游 SSE 时，非 `commentary` 文本增量收到即实时显示（包括工具轮次）；上游返回非流式 JSON 时完整一次显示，不强制拆分、不补发或 reset。初始等待面板和等待轨迹只在首条有效输出前显示，首条思考、正文或实时图片到达后立即隐藏且不在正文上方复活；若模型先输出 interim 文本（如“我先查询一下”）再调用工具，工具执行期间在正文之后显示独立 `.agent-live-trace` / `.agent-tool-progress` 轨迹，新正文/思考增量到达或终态后隐藏，后续新工具步骤可再次显示；MCP 客户端兼容 JSON 与 Streamable HTTP SSE 响应，原始工具结果只回传模型。
- 工具按需分层暴露：
  - **MCP**：允许工具在每轮 128 个 MCP 工具、含选择器与内置工具总定义 512 KiB 预算内直接暴露；多服务超预算时首轮仅内置工具 + 选择器，单服务超预算时首批 + 选择器并按业务说明、工具数和有限代表工具名翻页；`availability:"unavailable"` 服务显示不可用且工具不可选、不进入默认集合；`destructive` 工具默认不勾选、显式勾选后可调用；支持服务端 Token、客户端用户 Token 与管理员显式配置的“客户端鉴权优先”（有用户 Token 时优先，未设置时才回退服务端 Token，界面明示来源）；严格客户端模式的测试 Token 只用于工具发现。
  - **内置图片工具**：`image_generate`、`image_edit`，目标/参考/蒙版资源必须来自当前 Run 的受控资源清单。
  - **联网搜索**：默认关闭；在设置中显式开启 `webSearchEnabled` 后，Agent 才可调用 Responses 原生 `web_search`，回答末尾汇总去重后的来源链接。
  - **附件理解**：图片/文件作为 Responses 输入证据进入上下文，不伪装成独立工具。
- 输入区提供图标式 MCP 配置入口 `#mcpConfigBtn`（不设全局总开关，右上角数字角标显示已启用 MCP 服务数量，全部停用后隐藏）；点击打开“MCP 与插件”弹窗，在其中逐个启用/停用 MCP、勾选工具或设置客户端用户 Token。无偏好时默认不选中 `destructive` 工具，用户显式勾选后仍可调用；全部 MCP 停用或显式清空工具后跳过预取等待，普通消息仍由 Agent 处理，只是不向模型暴露 MCP 工具；只有当前消息可能携带 MCP 工具时才等待预取，预取失败或默认候选范围有不可用服务时显示可重试错误并允许重试或清空/停用后继续；若勾选工具不可解析/鉴权失败则任务明确失败，不静默降级。旧 `chatui.plugins.use-mcp.v1` 被忽略。
- 初始等待面板与输出后的工具执行轨迹复用同一紧凑时间线样式，实时显示当前状态（准备上下文、理解需求、选择 MCP 服务、调用 MCP 工具、联网搜索、生成/编辑图片、整理回答及终态）：页头为思考图标、状态标题和步骤数；每条步骤左侧是连接线与圆形状态节点，右侧单行依次显示状态胶囊、分隔线、加粗标题和右对齐说明。MCP 说明形如 `MCP · AuthineX平台 · 工具：search_code`（服务名与工具标题重复时省略服务名），联网搜索/图片显示类型与工具名，纯阶段步骤只显示标题；标题与说明均单行省略并保留 `title` 完整提示。当前行只使用中性浅色底，不使用绿色背景；桌面行高 36px、窄屏 38px，420px 及以下隐藏状态胶囊与分隔线；超过 5 行在面板内滚动并自动保持当前步骤可见；首条非空思考、正文或实时图片到达后初始等待面板立即从 `.content` 隐藏且不在正文上方复活；输出已开始但工具仍在运行时，独立工具轨迹挂载在 `.content` 之后，不替换正文或图片，新正文/思考增量到达或终态后隐藏；不展示模型隐藏思维链、工具原始参数/结果、URL 或凭据。
- 显式图片编辑器按钮与消息上的“强制生图/重新生成图片”保持确定性直发：`client/core/direct-image-route.js` 直接编译 `dispatch_contract.v1` 后进入 `/api/image-jobs`，不经过 Agent 模型；资源绑定只按规范 ID/别名精确匹配，找不到就失败，不猜附件或合成资源。
- 图片文字任务继续使用 `task_continuity.v1` 保存 `replace`/`amend` 状态；批量结果使用 `image_task_lineage.v1` 保持独立子任务 lineage。模型需要补充信息时直接输出普通文本问题，下一轮用户回复开始新的 Agent Run，不保存旧 `pendingClarification` 状态。
- 上下文按确定性策略裁剪：用户显式引用消息时保留引用上下文；Agent/Kernel 只读取窗口内安全投影后的会话历史与资源目录；超限时优先丢弃最早普通消息，不自动插入替代摘要，当前消息和精确引用无法容纳时停止发送并提示缩短内容。

### 图片能力

- 文本生成图片。
- 上传图片后编辑图片。
- 基于上一张生成图继续修改。
- 支持多图返回展示。
- 支持多图编辑上下文保存。
- 支持选择历史生成图引用，内部使用 `imgref_` / `img_` 标识。
- 支持图片预览。
- 支持单图下载和全部图片下载。
- 支持图片缩略图稳定尺寸，避免加载过程中布局跳动；生成图多图结果统一 120px 高度、宽度按原始比例自适应并自动换行。
- 支持图片本地 IndexedDB 持久化，刷新后恢复历史图片。
- 支持上游返回图片 URL、`b64_json`、`image_base64`。
- 支持无法直连的上游图片通过 `/api/image` 同源代理下载。

### 附件能力

- 支持多附件上传。
- 支持点击上传、粘贴上传。
- 支持上传进度展示。
- 支持图片附件预览。
- 支持图片附件压缩：JPEG / PNG / WebP 会尽量压缩到合适大小。
- 支持 BMP 转 PNG。
- 支持图片附件作为多模态聊天内容或图片编辑输入。
- 支持 OpenAI `input_file` 文档类型，包括 PDF、文本/代码、Word、PowerPoint 和表格文件。
- 文件编码为 Data URL，并以 `input_file.file_data` 直接放入 `/v1/responses`；不会请求 `/v1/files`。
- PDF 支持 `auto` / `low` / `high` 页面图像清晰度；非 PDF 不发送 `detail`。
- 原始文档 Blob 缓存到 IndexedDB，编辑或恢复历史消息时重新编码，不把大段 Base64 写入聊天历史。

### Markdown 与富文本展示

- 本地 `markdown-it` 渲染 Markdown。
- 支持标题、列表、任务列表、表格、引用、链接、图片、删除线、代码块等常见 GFM 能力。
- 支持 KaTeX 行内公式和块级公式。
- 支持 Mermaid 图表。
- 支持代码块语言标识。
- 支持代码块右上角复制按钮。
- 支持表格横向滚动包装。
- 支持标题自动锚点。
- 支持部分扩展 Markdown：脚注、引用式链接、mark、高/下标、常用 emoji shortcode。
- 当 `markdown-it` 不可用时有内置 legacy renderer 兜底。

### 会话与本地状态

- 多会话列表。
- 新建会话。
- 切换会话。
- 重命名会话。
- 删除会话，删除时会确认。
- 每个会话独立保存消息、展示历史、最近图片、提示词、模型选择、Header UUID。
- 支持会话侧边栏收起。
- 移动端支持会话抽屉。
- 支持每个会话输入草稿保留。
- 支持会话标题自动从首条用户消息生成。
- 支持历史消息顺序规范化和去重，避免恢复时顺序错乱。

### 任务、恢复与滚动体验

- 聊天 Job 和图片 Job 使用内存任务仓库。
- 前端使用 SSE 监听任务更新。
- SSE 断开时支持轮询/重连策略。
- 页面刷新后恢复未完成聊天任务。
- 页面刷新后恢复未完成图片生成/编辑任务。
- 输出过程中显示“正在处理/正在生成/正在修改”与已等待时间。
- 上传图片编辑时显示上传进度。
- 用户滚动离开输出焦点时不强制拉回底部。
- 正在输出离开可视焦点时显示“继续查看输出”按钮。
- 点击“继续查看输出”可回到当前输出位置。
- 新建/切换会话不会残留旧会话的输出焦点。

### 使用统计能力

- 可选 PostgreSQL 使用统计，不配置数据库时自动关闭，不影响聊天、生图和附件功能。
- 支持今日排行、昨日排行、总排行，默认每个范围返回前 10 名。
- 支持通过环境变量调整排行榜返回数量。
- 支持个人使用统计，按当前浏览器配置的 API Key 查询。
- 统计范围支持今日、昨日、总计切换。
- 前端采用懒加载：打开弹窗只查当前范围，切换到哪个范围才查询哪个范围，已查询数据会在前端缓存。
- 后端使用独立 PostgreSQL 连接池，连接串、连接池大小、超时和 SSL 均通过环境变量配置。
- 统计模块与聊天、图片、附件和 OpenAI 代理解耦，独立路由为 `/api/usage/*`。
- 可通过无状态的 `/api/mcp` MCP 接口，用用户 API Key 从外部 MCP 客户端查询个人用量、排行榜、按用户名或部门名查询聚合用量、部门统计、导出 XLSX 并提交问题反馈。

### 公告中心

- 运行期公告优先从 `CHATUI_ANNOUNCEMENTS_DIR` 读取，本地默认 `data/announcements/`，无需发版；
- 复制 `data/announcements/_template.md`，保存为固定文件名 `announcement.md` 并填写 Markdown 即可发布；
- Docker 建议将宿主机公告目录只读挂载到 `/app/data/announcements`：`-v /宿主机目录:/app/data/announcements:ro`；
- 接口只读取固定文件 `announcement.md`；其他文件名不上前台，不展示历史公告；
- 最新公告未读时会以强制遮罩展示；修改固定文件内容会通过 `/api/announcements/events` SSE 推送到在线页面并重新触发未读。

### 运行时推荐模型配置

推荐模型配置和公告共用 `CHATUI_ANNOUNCEMENTS_DIR` 目录，不需要发版：

```text
data/announcements/model-recommendation.json
```

直接编辑该文件；Docker 部署时挂载目录中的同名文件会覆盖镜像默认值。

文件字段：

```json
{
  "chat_model": "gpt-6-astra",
  "image_model": "gpt-image-2",
  "note": "处理文档、联网搜索请使用 GPT 系列。"
}
```

保存后刷新页面，公告侧栏和新会话欢迎页会使用新推荐值。文件缺失或格式错误时继续使用内置推荐值，不覆盖用户自己保存的模型配置。

### 部署与工程能力

- 无前端构建步骤，静态资源直接交付。
- 本地 vendored：`markdown-it`、`KaTeX`、KaTeX 字体、Mermaid。
- Node.js HTTP 服务静态托管前端。
- 服务端代理只允许白名单路径。
- 提供 `linux/amd64` Docker 镜像。
- 推送语义化版本 Git tag 后触发 GitHub Actions 构建镜像。
- 镜像推送到 Docker Hub 和阿里云 ACR。
- 测试覆盖前端 core/services/ui/app、服务端 API、原生附件输入、路由、任务和冒烟流程。

---

## 界面与交互

### 主界面

- 左侧会话栏：会话列表、新建会话、重命名、删除、当前会话条数。
- 收起态会话栏：保留展开、新会话、会话入口、模型配置入口。
- 移动端会话入口：小屏幕下通过浮动按钮打开会话抽屉。
- 消息区：展示用户消息、助手消息、错误消息、图片结果、附件预览。
- 输入区：附件按钮、会话提示词按钮、会话生图样式按钮、MCP 配置入口（打开“MCP 与插件”弹窗，不设全局开关，右上角角标显示已启用 MCP 服务数量）、会话模型按钮、思考开关、发送/停止按钮。
- 手机端布局：顶栏为会话按钮、皮肤切换和快捷操作预留 58px 安全区；840px 及以下皮肤切换器位于左上角会话按钮旁，350px 及以下在线人数仅保留状态点与数字；420px 及以下输入区保持单行，380px/340px 逐档压缩且无横向溢出。
- 配置弹窗：Endpoint、API Key、模型加载、模型选择、图片尺寸、全局提示词、全局生图样式提示词。

### 输入与发送

- Enter 发送。
- Shift + Enter 换行。
- 中文输入法组合结束后会重新计算输入框高度。
- 文件可通过附件按钮选择，也可直接粘贴。
- 单条文本消息最多 120,000 个字符；粘贴或输入超限内容时会在写入输入框和触发布局计算之前拒绝，建议改为上传文本文件或分段发送。
- 服务端 JSON 请求体按原始字节限制并使用严格 UTF-8 解码；非法 UTF-8 返回 HTTP 400 / `INVALID_UTF8`，不会用替换字符静默改变请求语义。
- 文件处理过程中发送按钮会禁用或提示等待。
- 输出过程中发送按钮切换为停止按钮；只有点击停止按钮才会中断，普通 Enter 不会误触停止。

### 消息操作

- 用户消息支持编辑重发。
- 助手消息支持重新生成。
- 消息支持复制。
- 助手回答支持下载为文本文件。
- 代码块支持单独复制。
- 图片支持预览、下载、分享（浏览器支持 Web Share 文件分享时）。

### 会话级设置

- 会话 System Prompt：可单独设置当前会话提示词。
- 会话生图样式提示词：可单独设置当前会话图片风格要求。
- 会话级 Agent 模型：可显式覆盖当前会话的 Agent 模型；未选择时跟随全局 Agent 模型，再回退全局聊天模型。
- 会话级设置保存在本地，仅影响当前浏览器当前会话。

---

## 快速开始

### 环境要求

```text
Node.js 20.19+
```

推荐直接使用与容器和 CI 一致的 Node.js 22 LTS。

### 克隆仓库

```bash
git clone https://github.com/MrLiuGangQiang/chatui.git
cd chatui
```

### 安装依赖

```bash
npm ci
```

### 启动服务

```bash
npm start
```

等价于：

```bash
node server.js
```

默认访问：

```text
http://127.0.0.1:8765
```

默认监听：

```text
HOST=0.0.0.0
PORT=8765
```

---

## Docker 部署

### 本地构建

```bash
docker build -t chatui .
docker run --rm -p 8765:8765 chatui
```

访问：

```text
http://127.0.0.1:8765
```

### 官方镜像地址

| 仓库 | 镜像地址 | 推荐用途 |
| --- | --- | --- |
| Docker Hub | `liugangqiang/chatui` | 海外服务器、Docker Hub 默认环境 |
| 阿里云 ACR | `registry.cn-hangzhou.aliyuncs.com/liugangqiang/chatui` | 国内服务器、阿里云或国内网络环境 |

常用标签：

| 标签 | 说明 |
| --- | --- |
| `latest` | 最新正式 Release 镜像 |
| `MAJOR.MINOR.PATCH` | 与 GitHub Release 对应的版本号，例如 `1.1.76` |

> GitHub Release tag 使用 `vMAJOR.MINOR.PATCH`，镜像标签使用去掉 `v` 的 `MAJOR.MINOR.PATCH`。例如 Release `v1.1.76` 对应镜像 `liugangqiang/chatui:1.1.76`。

### 使用 Docker Hub 镜像

```bash
docker pull liugangqiang/chatui:latest
docker run -d \
  --name chatui \
  --restart unless-stopped \
  -p 8765:8765 \
  liugangqiang/chatui:latest
```

指定版本：

```bash
docker pull liugangqiang/chatui:1.1.76
docker run -d \
  --name chatui \
  --restart unless-stopped \
  -p 8765:8765 \
  liugangqiang/chatui:1.1.76
```

### 使用阿里云 ACR 镜像

```bash
docker pull registry.cn-hangzhou.aliyuncs.com/liugangqiang/chatui:latest
docker run -d \
  --name chatui \
  --restart unless-stopped \
  -p 8765:8765 \
  registry.cn-hangzhou.aliyuncs.com/liugangqiang/chatui:latest
```

指定版本：

```bash
docker pull registry.cn-hangzhou.aliyuncs.com/liugangqiang/chatui:1.1.76
docker run -d \
  --name chatui \
  --restart unless-stopped \
  -p 8765:8765 \
  registry.cn-hangzhou.aliyuncs.com/liugangqiang/chatui:1.1.76
```

### 升级已有容器

```bash
docker pull registry.cn-hangzhou.aliyuncs.com/liugangqiang/chatui:latest
docker stop chatui || true
docker rm chatui || true
docker run -d \
  --name chatui \
  --restart unless-stopped \
  -p 8765:8765 \
  registry.cn-hangzhou.aliyuncs.com/liugangqiang/chatui:latest
```

如果需要固定版本，把 `latest` 换成明确版本号，例如 `1.1.76`。

---

## 模型配置

打开页面后点击“模型配置”。

### 基础配置

| 配置项 | 说明 |
| --- | --- |
| Endpoint Base URL | OpenAI 兼容接口地址；默认 `https://ingress.lfans.cn/v1`，也可改成自己的服务，例如 `https://api.openai.com/v1` |
| API Key | 接口密钥，保存在浏览器本地 |
| 聊天模型 | 全局默认聊天模型；未单独配置 Agent 模型时作为 Agent 模型回退 |
| Agent 模型 | 可选；作为全局默认 Agent 模型，用户在该会话显式选择会话 Agent 模型时可按会话覆盖；留空且无会话覆盖时跟随全局聊天模型 |
| 生图模型 | 用于图片生成或图片编辑 |
| 图片尺寸 | 生图尺寸，默认 `auto` |
| System Prompt | 全局聊天系统提示词 |
| 图片样式提示词 | 全局生图/修图风格要求，会附加到图片 prompt |

Endpoint 示例：

```text
https://ingress.lfans.cn/v1
https://api.openai.com/v1
https://your-gateway.example.com/v1
http://127.0.0.1:8000/v1
```

不要写到具体接口路径，例如不要写成：

```text
https://api.example.com/v1/chat/completions
```

应写成：

```text
https://api.example.com/v1
```

### 模型加载

点击“加载模型”后，ChatUI 会通过本地代理请求：

```text
GET /models
```

推荐上游返回：

```json
{
  "data": [
    { "id": "gpt-4.1", "type": "chat" },
    { "id": "gpt-image-1", "type": "image_generation" }
  ]
}
```

也支持数组：

```json
[
  { "id": "chat-model", "type": "chat" },
  { "id": "image-model", "type": "image" }
]
```

### 模型类型识别

聊天模型关键词：

- `chat`
- `text`
- `llm`
- `language`
- `completion`
- `reason`
- `assistant`
- `gpt`
- `claude`
- `gemini`
- `qwen`
- `deepseek`
- `llama`
- `mistral`

生图模型关键词：

- `image`
- `image_generation`
- `image-generation`
- `imagegeneration`
- `vision`
- `picture`
- `img`
- `dall`
- `gpt-image`
- `flux`
- `sd`
- `stable`
- `midjourney`
- `wan`
- `kling`

如果模型没有 `type` 字段，或 `type` 为空：

- 名称包含已知聊天、图片或 embedding 关键词时，会按名称推断类型，并显示 `按名称识别`。
- 名称也无法识别时保留为未知类型，同时进入聊天和生图下拉。
- 未知模型后显示红色 `未知类型` 标记。
- 加载状态会显示未知类型数量，例如 `已加载 12 个，3 个未知类型`。

---

## 聊天能力

### 请求链路

聊天、Agent 工具循环、原生文件、多模态问答、后台图片标签、反馈审核、reasoning 和联网搜索等运行时文本模型请求优先调用 `POST /responses`。Agent 内核由服务端 Responses 流式驱动执行工具调用、原生 `web_search` 与最终回答；非流式后台任务显式发送 `stream: false`，代理不会将其升级为 SSE。图片生成与编辑仍调用 Images API；代理继续保留 `/chat/completions`，用于已持久化的历史 Chat Job 恢复和兼容调用。用户关闭思考时，请求会显式发送禁用思考参数，避免供应商回退到默认思考。`web_search` 只有在用户设置 `webSearchEnabled:true` 且 Agent 允许工具集合包含它，或显式执行合同授权时才会附加。

前端会通过本地代理发送，避免浏览器跨域和直连鉴权问题。

### 流式输出

- 默认使用流式输出。
- 支持标准 SSE `data: ...`。
- 支持标准 SSE `[DONE]` 传输结束标记（Agent 成功仍以明确 `response.completed` 终态和有效输出为准，二者不能互相替代）。
- Supports parsing OpenAI reasoning deltas (`reasoning_content`, `reasoning`) and Responses API reasoning summary events.
- Agent 运行中流式失败、EOF 或协议残缺不会改成另一条聊天路线；只有普通代理在尚未输出内容且上游明确声明不支持流式时，才可做一次兼容性非流式重试，且仍必须取得完整终态。
- Reasoning requests are never silently downgraded: the selected effort is sent unchanged and upstream errors are returned as-is.

### 联网搜索

- 联网搜索默认关闭。用户在设置中显式开启 `webSearchEnabled` 后，Agent 才把 Responses 原生 `web_search` 放入允许工具目录，并由模型根据当前请求决定是否搜索；未开启或字段缺失时不注入该工具，不再经过独立路由模型。
- Agent 与联网搜索请求使用 Responses API；只有用户显式开启联网搜索且 Agent 允许工具集合包含 `web_search` 时才发送 `tools: [{ "type": "web_search" }]`，普通聊天请求不能注入该工具。
- ChatUI 复用当前 Endpoint、API Key 和 Agent 模型（未单独配置时回退聊天模型），不需要保存独立的第三方搜索服务密钥；这不代表上游模型调用免费，是否支持及如何计费由当前服务商决定。
- 回答完成后会从 Responses URL citation / sources 中提取并去重链接，追加为“来源”列表。
- 当前 Endpoint 或模型明确拒绝 `web_search` 时，Agent 以平实错误失败并提示在设置中关闭联网搜索或切换支持联网搜索的模型；不自动移除工具重试，不把无联网回答伪装成已搜索。

### 重新生成与编辑重发

- 助手消息可重新生成。
- 用户消息可编辑后重发。
- 编辑重发会尽量复用原消息位置，并替换对应助手回复。
- 历史恢复时会按 `messageIndex` / `responseIndex` 规范排序，相同索引固定 `system → user → assistant`。

### 停止输出

- 输出中点击发送按钮会执行停止；首次页面恢复和后台续接都必须先绑定 active run，停止信号才能取消对应 Job 订阅。
- 停止会向精确 Job abort endpoint 发送 keepalive POST，并 abort 当前 run 关联的聊天/图片 Job；仍在并发队列中等待的 Job 会立即退出队列，不会在稍后取得槽位后继续调用上游。
- 服务端明确拒绝停止请求时会提示重试，并保留本地 Job 指针；恢复后的 SSE 同样绑定当前 run，点击停止会立即取消本地订阅并抑制迟到更新，避免停止后继续渲染旧任务输出。
- 恢复时若服务端 Job 已不存在，会同时清除 localStorage 指针和 display 幽灵 pending 项，避免每次刷新重复请求同一个 404 Job。
- Job 一旦进入用户停止终态，迟到的成功响应或 AbortError 不会把它改回完成或“上游超时”。
- 如果已有有效内容，会保留已有输出。
- 如果只有占位内容，会显示“用户停止”。

---

## 思考模式

Thinking mode is limited to OpenAI GPT-5 models. When enabled, requests only use the OpenAI `reasoning_effort` parameter, and returned reasoning is displayed above the final answer.

### Supported efforts

| UI value / request value | Meaning |
| --- | --- |
| `low` | Low reasoning effort |
| `medium` | Medium reasoning effort |
| `high` | High reasoning effort |
| `xhigh` | Extra-high reasoning effort |
| `max` | Maximum reasoning effort |

`none` is the internal disabled state and is not shown as a selectable menu item. The legacy `minimal` value is treated as disabled and is never sent upstream.

### Interaction rules

- Reasoning is disabled by default.
- The brain icon toggles reasoning mode.
- The effort menu is disabled while reasoning mode is off.
- The toggle and effort selector are locked while a response is streaming.
- Reasoning is shown in a distinct tinted panel above the final answer whenever the provider returns it.
- The waiting timer stops as soon as the first reasoning or answer chunk arrives.
- Completed reasoning collapses automatically and can be reopened without losing content.
- No Claude, Google, Qwen, or generic-provider reasoning compatibility parameters are sent.
- The selected effort is never silently downgraded after an upstream error.

---

## 图片生成与图片编辑

### 文本生成图片

在自动模式下，输入明确生图需求会自动走生图流程。

也可手动切换到生图模式。
固定模式只筛选“本轮能否按该模式执行”，不会决定请求类型；网页/代码等文本请求不会被自动改判成生图，不匹配时会提示切换模式。

示例：

```text
生成一张赛博朋克城市夜景，16:9，霓虹灯风格
```

### 上传图片编辑

上传图片后输入修改需求：

```text
把这张图改成赛博朋克风格
```

系统会调用图片编辑接口。

### 基于上一张图继续修改

已有生成图后，可继续输入：

```text
基于上一张图，把背景换成雪山
```

系统会从 IndexedDB 恢复上一张图作为编辑输入。

### 多图与图片引用

- 图片结果可包含多张图。
- 最近生成图会保存为图片组。
- 多图默认按整组参与后续编辑。
- 用户明确“第一张/第二张/左边/右边/全部”时，由 Agent 基于会话上下文和当前资源清单决定操作范围；显式图片编辑器只按确定的资源 ID/别名绑定，不按自然语言猜选择范围。
- 图片引用使用：
  - `imgref_...`：图片组引用。
  - `img_...`：单图引用。
- 部分编辑场景会将选中的新结果合并回原图片组上下文。

### 图片尺寸

当前配置中支持：

```text
auto
1024x1024
1024x1536
1536x1024
```

最终是否支持取决于上游图片模型。

### 图片结果操作

- 点击图片可预览大图。
- 单图下载。
- 全部图片下载。
- 支持浏览器原生分享时可分享图片文件。
- 图片缩略图记录原始尺寸和缩略图尺寸，刷新恢复时保持稳定布局。

---

## 附件能力

### 支持的上传方式

- 点击附件按钮选择文件。
- 粘贴文件到输入区。
- 多文件同时上传。

### 图片附件

支持识别：

```text
png, jpg, jpeg, gif, webp, bmp, svg
```

处理能力：

- 图片预览。
- 图片压缩：原始大小超过 5 MB 的 JPEG / PNG / WebP 会先压缩，目标不超过 5 MB。
- BMP 转 PNG。
- 图片作为聊天多模态内容。
- 图片作为图片编辑输入。
- 图片缓存到 IndexedDB，避免大 base64 长期写入 localStorage。

### 文本与代码附件

常见文本/代码文件会编码为 Base64 Data URL，并作为 Responses API 的 `input_file.file_data` 直接发送。客户端不会另外提取并重复发送文档正文。

### PDF 附件

PDF 通过 OpenAI 原生文件输入处理。支持在附件标签中选择 `auto`、`low` 或 `high`；该参数只影响 PDF 页面图像处理，PDF 文本仍会被提取。包含页面图像的 PDF 理解需要支持视觉输入的模型。

### Office 附件

原生文件输入支持：

| 类型 | 常见扩展名 | 上游处理方式 |
| --- | --- | --- |
| Word / 富文档 | `.doc`, `.docx`, `.rtf`, `.odt` | 提取文本 |
| PowerPoint / 演示文稿 | `.ppt`, `.pptx`, `.pps` 等 | 提取文本 |
| Excel / 表格 | `.xls`, `.xlsx`, `.csv`, `.tsv`, `.iif` 等 | 表格增强；每个 Sheet 最多处理前 1,000 行 |

非 PDF 文件中的嵌入图片和图表不会进入模型视觉上下文；需要保留图表或排版时，请先转换为 PDF。

每个非图片附件必须严格小于 10 MB；已有草稿附件与本次新增附件按压缩后大小计算的合计不能超过 20 MB。图片原始大小超过 5 MB 时会先自动压缩，目标不超过 5 MB；压缩失败或压缩后仍超过 5 MB 时不会加入附件，并在输入区以红色错误提示保留。
Base64 编码会使 HTTP JSON 请求体增大约三分之一；使用中转站或反向代理时，应将请求体上限配置为至少 72 MiB。

### 附件上下文规则

- Agent 不再运行独立的附件意图分类模型；附件以规范资源清单与受控证据进入当前 Agent Run，工具调用只能引用清单中的资源 ID。
- 文本/PDF 文档通过 Responses API 的 `input_file.file_data` 读取；DOCX 在服务端提取正文后以文本证据进入模型；图片通过 `input_image` 证据进入模型。
- 图片编辑接口只接收图片附件。
- Base64 只在发送和未完成任务恢复时生成；聊天历史保留 IndexedDB Blob 引用，不持久化完整 Data URL。
- native 文档不会同时以内联文本重复发送。

---

## Markdown、公式与图表

### 本地前端资源

项目将 Markdown、公式和图表资源放在本地：

```text
vendor/markdown-it.min.js
vendor/katex.min.js
vendor/katex.min.css
vendor/fonts/*
vendor/mermaid.min.js
```

部署时必须包含 `vendor/`，否则 Markdown、公式或 Mermaid 可能无法渲染。

### Markdown 示例

````md
# 标题

> 引用内容

- [x] 任务列表
- 普通列表

| A | B |
|---|---|
| **粗体** | $a^2+b^2=c^2$ |

```js
console.log('hello')
```
````

### 数学公式

行内公式：

```md
$a^2 + b^2 = c^2$
```

块级公式：

```md
$$
E = mc^2
$$
```

也支持：

```md
\( inline math \)
\[ block math \]
```

### Mermaid

使用 `mermaid` 代码块：

````md
```mermaid
flowchart TD
  A[用户输入与附件] --> B[Agent Job]
  B --> C{需要调用工具?}
  C -- 否 --> D[流式最终回答]
  C -- 是 --> E[按业务说明选择 MCP 或内置工具]
  E --> F[服务端校验并执行工具]
  F --> G[工具结果回填模型]
  G --> C
  C -- 超出预算或失败 --> H[平实错误并失败关闭]
```
````

---

## 会话、本地存储与任务恢复

ChatUI 不需要数据库，主要使用浏览器本地存储。

### 存储位置

| 数据 | 存储位置 |
| --- | --- |
| 接口配置 | `localStorage` |
| API Key | `localStorage` |
| 会话元信息 | `localStorage` |
| 聊天规范消息 | `localStorage` |
| 展示历史 display | `localStorage` |
| 最近生成图片上下文 | `localStorage` + `IndexedDB` |
| 上传文档与上传/生成图片二进制 | `IndexedDB` |
| 未完成 Job 记录 | `localStorage` + `IndexedDB`（大媒体 payload） |

### 历史恢复

- `messages` 保存规范聊天历史。
- `display` 保存富媒体展示历史。
- 恢复时会结合两者修复历史展示。
- 图片不直接写入 localStorage，而是保存 `indexeddb://...` 引用。
- 清空浏览器站点数据会删除配置、历史和图片缓存。

### 任务恢复

- 聊天任务记录保存为 `CHAT_JOB_KEY:<sessionId>`。
- 图片任务记录保存为 `IMAGE_JOB_KEY:<sessionId>`。
- 页面刷新或切换回来时，会尝试恢复未完成任务。
- 如果服务端任务已过期或服务重启导致任务不存在，会显示明确错误并清理过期 pending 状态。

---
## 使用统计与排行榜

使用统计是可选能力，依赖外部 PostgreSQL 数据库中的使用日志表。未配置数据库连接时，前端统计入口仍可打开，但接口会返回不可用状态，核心聊天、生图、图片编辑和附件输入不受影响。

#### 展示能力

- 右上角使用统计按钮，点击打开独立统计弹窗。
- 个人统计默认展示今日，并支持今日、昨日、总计切换。
- 排行榜支持今日排行、昨日排行、总排行。
- 部门统计需要服务端配置访问密码后启用，点击右上角刷新按钮左侧的“部门”切换按钮进入；首次进入需输入密码，校验通过后会像 API Key 一样保存到浏览器本地。
- 部门统计支持今日排行、昨日排行、本月排行、上月排行、总排行。
- 部门统计不受排行榜数量限制，会展示所有部门。
- 部门排行可点击部门下钻查看该部门所有成员使用统计。
- 部门统计支持导出标准 `.xlsx`，第一个 Sheet 为部门排行，后续每个 Sheet 为对应部门人员使用统计；导出包含序号、开始时间、结束时间和各 token 指标。
- 排行榜默认展示前 10 名，可通过环境变量调整。
- 前三名使用金、银、铜视觉样式，但显示文本仍为 `1 / 2 / 3`。
- 指标包括：总用量、输入、输出、缓存输入、推理输出。
- 百万以上使用 `M`，亿以上使用 `B`，鼠标悬停可查看完整数值。

#### 查询策略

- 前端采用懒加载，打开弹窗只查询当前展示范围。
- 切换排行榜 Tab 时，只查询目标范围排行榜。
- 切换个人统计范围时，只查询目标范围个人统计。
- 已加载过的数据会在当前页面生命周期内缓存，重复切换不重复查询。
- 点击刷新按钮只刷新当前展示的个人统计范围和当前排行榜范围。

#### 数据库连接

- 后端使用 `pg.Pool` 连接池复用数据库连接。
- 连接串、分散连接参数、连接池最小/最大连接数、空闲超时、连接超时和 SSL 均通过环境变量配置。
- 本地 `npm start` 会自动读取仓库根目录中被 Git 忽略的 `.env.local`；文件只填补当前进程未设置的变量，不覆盖部署平台已经注入的环境变量。
- 推荐生产环境使用单变量连接串，例如：

```bash
POSTGRES_URL='postgres://user:password@postgres-host:5432/database?sslmode=disable'
```

请不要在仓库、镜像或文档中写入真实数据库账号、密码、主机或连接串。

本地开发可在 `.env.local` 中使用分散参数，避免把凭据写进启动命令或受版本控制文件：

```dotenv
PGHOST=postgres-host
PGPORT=5432
PGDATABASE=database
PGUSER=user
PGPASSWORD=password
```

---

## MCP 用量统计与问题反馈

ChatUI 在 `/api/mcp` 提供无状态 Streamable HTTP MCP JSON-RPC 2.0 服务，面向外部 MCP 客户端复用右上角“使用统计”和“问题反馈”的能力。MCP token 就是当前用户 API Key，不需要另外申请 MCP 专用凭据。

### 客户端配置

以下是通用 Streamable HTTP 配置示意；不同 MCP 客户端的字段名可能略有差异，请按客户端文档调整：

```json
{
  "mcpServers": {
    "chatui-usage": {
      "type": "http",
      "url": "https://chatui.example.com/api/mcp",
      "headers": {
        "Authorization": "Bearer <用户 API Key>"
      }
    }
  }
}
```

- 认证只接受 `Authorization: Bearer <用户 API Key>` 或 `X-API-Key: <用户 API Key>`；不要把 token 放进 query string、JSON-RPC body 或反馈正文。
- 端点只接受 `POST`，不签发 MCP session，也不提供 GET SSE 或 DELETE；支持协议版本 `2025-06-18`、`2025-03-26`、`2024-11-05`。
- 每个请求都会先按 API Key 查询 PostgreSQL 用户，再调用上游 `/models` 校验 Key；因此使用前需要配置 `POSTGRES_URL` 或等效数据库变量，并保证 Endpoint 和 Key 可用。
- 所有响应均为 `no-store` 并允许无 Cookie 的跨域读取；业务失败使用 MCP `result.isError:true` 返回平实错误说明。

### 工具

| 工具 | 功能 |
| --- | --- |
| `usage_get_overview` | 同时获取当前用户个人用量和用户排行榜，可分别指定统计范围 |
| `usage_get_personal` | 获取当前用户指定范围的完整 token 用量 |
| `usage_get_rankings` | 获取指定范围的用户 token 用量排行榜 |
| `usage_get_user_by_name` | 按完整用户名精确查询指定范围的用户聚合用量，需提供 `username` |
| `usage_get_department_summary` | 获取部门统计概览与部门排行 |
| `usage_get_department_ranking` | 获取部门排行 |
| `usage_get_department_users` | 获取指定部门的用户用量明细，需提供 `department_id` |
| `usage_get_department_by_name` | 按完整部门名精确查询部门聚合用量及部门用户用量，需提供 `department_name`，不要求部门密码 |
| `usage_export_department` | 导出部门及部门用户 XLSX，以 embedded resource/base64 返回，最大 8 MiB |
| `usage_submit_feedback` | 提交包含问题描述、复现描述和期望结果的问题反馈，服务端先审核再投递 |

统计范围支持 `today`、`yesterday`、`week`、`last_week`、`month`、`last_month`、`total`；按用户名或部门名查询不区分大小写，只返回与排行榜同级的聚合指标，未找到时返回 `found:false`。MCP 部门工具直接使用当前用户 API Key，不要求部门密码。反馈默认使用当前 API Key 可用模型中的服务端推荐模型，可用 `CHATUI_MCP_FEEDBACK_MODEL` 指定首选值，也允许调用方通过 `chat_model` 显式选择；审核通过前不会解析反馈用户名或投递到 DingTalk。

本接口是 ChatUI 对外提供的入站 MCP 服务，与下文“HTTP / MCP 插件”中由 ChatUI 主动出站调用的远程 MCP 插件是不同功能，不能混用配置或凭据。

---

## 服务端 API 与代理

### 核心 API

| API | 方法 | 说明 |
| --- | --- | --- |
| `/api/version` | GET | 返回当前应用版本，来自根目录唯一版本源 `version.json` |
| `/api/config/public` | GET | 返回 UI、features、context 与运行期推荐模型配置，`no-store` |
| `/api/announcements` | GET | 只读取固定文件 `announcement.md`；每次请求读取，前端据此判断是否需要强制阅读 |
| `/api/image` | POST | 同源图片代理下载，用于上游图片 URL 无法直接加载时 |
| `/api/chat-stream-jobs` | POST | 注册/启动聊天流式 Job |
| `/api/usage/overview` | POST | 一次查询排行榜与个人统计，body 包含 `api_key`、`model` 和范围 |
| `/api/usage/rankings` | POST | 查询指定范围排行榜，body 包含 `api_key`、`model` 与 `range` |
| `/api/usage/personal` | POST | 查询指定范围个人统计，body 包含 `api_key`、`model` 与 `range` |
| `/api/usage/department/verify` | POST | 校验部门统计访问，body 包含 `api_key`、`model` 与 `password` |
| `/api/usage/department/summary` | POST | 查询部门汇总，body 包含访问字段与 `range` |
| `/api/usage/department/rankings` | POST | 查询部门排行，body 包含访问字段与 `range` |
| `/api/usage/department/users` | POST | 查询部门人员统计，body 另含 `department_id` |
| `/api/usage/department/export` | POST | 导出部门统计标准 `.xlsx` |
| `/api/usage/feedback` | POST | 审核并提交问题反馈，body 包含 `api_key`、`model` 与 `content`；内容必须包含问题描述、复现描述和期望结果 |
| `/api/mcp` | POST | 无状态入站 MCP JSON-RPC 2.0 端点；Bearer 或 `X-API-Key` 使用用户 API Key，提供完整统计、部门导出和问题反馈工具 |

使用统计范围统一支持 `today`、`yesterday`、`week`、`last_week`、`month`、`last_month`、`total`。统计与反馈入口会先通过当前 API Key 和聊天模型向上游执行访问校验；问题反馈还会由该聊天模型审核内容完整性（内容可以简短，只要问题描述、复现描述和期望结果三项都存在，且不是空泛、占位、广告或胡言乱语即可），只有审核通过才会发送；浏览器部门接口仍需要部门密码，MCP 部门工具不要求密码。

浏览器检测到未捕获异常、未处理的 Promise 拒绝、API/功能请求网络失败或非 2xx 响应时，不会自动弹出窗口，而是把最近一次已脱敏的异常记录下来，等用户点击顶栏“问题反馈”时自动带入。普通图片、样式和可选依赖等资源加载失败不会被记录，也不会触发反馈。系统自动把已脱敏的异常信息以及当前会话最近 3 轮用户消息与助手答复填入“复现描述”；即使没有发生异常，主动点击问题反馈也会自动填入最近 3 轮会话上下文。提交前可自行检查、修改或删除。关闭反馈窗口后再次打开会恢复尚未提交的表单草稿；主动停止请求以及反馈接口自身失败不会递归触发问题反馈。

### Job API

| API | 方法 | 说明 |
| --- | --- | --- |
| `/api/agent-jobs` | POST | 创建 Agent Job（普通消息唯一执行入口） |
| `/api/agent-jobs/:id` | GET | 查询 Agent Job |
| `/api/agent-jobs/:id/events` | GET | 订阅 Agent Job SSE |
| `/api/agent-jobs/:id/abort` | POST | 中止 Agent Job |
| `/api/agent-jobs/:id/artifacts/:artifactId` | GET | 按 owner 权限读取 Agent 图片工件 |
| `/api/chat-jobs` | POST | 创建兼容/历史聊天 Job |
| `/api/chat-jobs/:id` | GET | 查询聊天 Job |
| `/api/chat-jobs/:id/events` | GET | 订阅聊天 Job SSE |
| `/api/chat-jobs/:id/abort` | POST | 中止聊天 Job |
| `/api/image-jobs` | POST | 创建图片生成/编辑 Job |
| `/api/image-jobs/:id` | GET | 查询图片 Job |
| `/api/image-jobs/:id/events` | GET | 订阅图片 Job SSE |
| `/api/image-jobs/:id/abort` | POST | 中止图片 Job |

服务端会为首次请求签发 HMAC 校验的匿名浏览器 principal Cookie，并把 Agent/Chat/Image Job 所有权绑定到该 principal 与部署级 tenant。查询、SSE、中止、删除、同 Job ID 复用以及流式代理接管都会重新校验所有权；未授权访问与不存在保持相同的公开结果，owner、tenant 和 Cookie 值不会进入 Job 快照、日志或 trace。内置前端是同源请求，会自动携带 Cookie；独立 API 客户端必须保存创建响应中的 `Set-Cookie` 并在后续 Job 请求中回传。

该 principal 提供浏览器配置文件级的匿名任务隔离，不等同于企业账号登录。需要真实用户/组织身份、单点登录或同一进程内多租户时，应在受信任认证边界接入可验证的 JWT/OIDC principal；不得用客户端自报的 session ID、随机 Header、Job ID 或 CORS 代替授权。

### OpenAI 兼容代理

所有 `/api/*` 且不属于内部 API 的请求会走代理白名单。

允许路径：

```text
/models
/chat/completions
/responses
/images/generations
/images/edits
/openai/image_edit
```

`/openai/image_edit` 是本地代理的兼容别名，服务端会将它规范化为上游 `/images/edits`。托管图片 Job 直接使用 `/images/edits`。

允许方法：

```text
GET, POST
```

代理会处理：

- `baseUrl` 规范化。
- `apiKey` 注入 Authorization。
- 自定义 Header 透传。
- 上游在超时时间内没有返回新的响应 body 内容（含流式输出中途静默）。
- SSE 转发。
- 图片上游路径规则：纯文本生图走 `/images/generations` JSON；图片编辑/参考图生成走 `/images/edits` multipart。前端/本地缓存里的 base64 会在服务端转成文件 Blob，按 `image[]` 数组字段上传；多图会重复追加多个 `image[]` 字段。
- 流式聊天 Job 同步更新。
- 错误响应标准化。

### 静态资源服务

- 默认 `/` 返回 `index.html`。
- 支持 `GET` / `HEAD`。
- 防止路径穿越。
- JS / CSS / JSON / 图片 / 字体 MIME 类型显式设置。
- JS / CSS / HTML 使用 `no-cache`。
- 其他静态资源默认 `public, max-age=3600`。
- 如果同目录存在更新的 `.br` 或 `.gz`，会按 `Accept-Encoding` 返回预压缩版本。

---

## 环境变量

直接运行 `npm start` 时，服务端会先读取根目录 `.env.local`，并且只应用尚未存在于进程环境中的变量。该文件已由 `.gitignore` 排除，仅供本机开发使用；Docker、CI 和生产部署仍应通过运行环境注入配置。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | HTTP 监听地址 |
| `PORT` | `8765` | HTTP 监听端口 |
| `UPSTREAM_TIMEOUT_MS` | `600000` | 上游有效输出空闲超时；请求开始或每收到一段可见正文/思考后重新计时，注释、空事件和 heartbeat 不续期，持续超过 10 分钟没有有效输出即中止 |
| `CHATUI_UPSTREAM_PROXY` | `not set` | HTTP/HTTPS outbound proxy for public Endpoint requests from the container; takes precedence over `HTTPS_PROXY` / `HTTP_PROXY`, for example `http://host.docker.internal:7890`. Private upstreams bypass this proxy. |
| `HTTPS_PROXY` / `HTTP_PROXY` | `not set` | Fallback outbound proxy settings when `CHATUI_UPSTREAM_PROXY` is empty. On a Linux Docker host, do not use `127.0.0.1` unless the proxy runs inside this container; use a container-reachable host or gateway address. |
| `CHATUI_VERBOSE_LOGS` | `not set` | Set to `1` to emit redacted upstream diagnostics; API keys and image/file Base64 payloads are never logged. |
| `CHATUI_ACCESS_LOG` | `true` | 每个 HTTP 请求写入一条脱敏 access 记录；core、OPTIONS、Job、proxy、static 与异常路径共享同一记录边界。 |
| `CHATUI_ACCESS_LOG_FILE` | `temp/logs/access.ndjson` | access log 路径；相对路径以仓库根目录解析。 |
| `CHATUI_ACCESS_LOG_MAX_BYTES` / `CHATUI_ACCESS_LOG_ROTATIONS` | `20971520` / `3` | access log 单文件上限与轮转数量。 |
| `CHATUI_LOG_QUEUE_MAX` / `CHATUI_LOG_QUEUE_MAX_BYTES` | `2048` / `8388608` | 每个文件日志 writer 的有界异步队列条目数/字节数；队列满时拒绝新记录而不是无限占用内存，各 access/error/server/trace 队列彼此隔离。 |
| `CHATUI_LOG_BATCH_MAX_ITEMS` / `CHATUI_LOG_BATCH_MAX_BYTES` | `64` / `262144` | 单次异步 append 的最大记录数/字节数；轮转和写入都在请求热路径之外串行执行。 |
| `CHATUI_ERROR_LOG` | `true` | 启用结构化错误日志；access log 入队失败或异步写入失败会转交该日志，不改变原 HTTP 响应。 |
| `CHATUI_ERROR_LOG_FILE` | `temp/logs/error.ndjson` | error log 路径；禁止写入凭据或完整敏感请求内容。 |
| `CHATUI_REQUEST_TRACE` | 未设置 | 设为 `1` 后把上游请求与结果异步写入本地脱敏 NDJSON，覆盖路由、续问、聊天、Responses、生图、图片编辑和图片下载链路；managed execution 会记录 `execution.accepted` / `execution.rejected`，客户端在最终请求发出前被上下文绑定校验拦截时也会写入 `source=client_pre_dispatch` 的 `execution.rejected`，同条对照 execution plan、binding evidence、缺失/可用消息资源及校验结果；默认关闭。 |
| `CHATUI_REQUEST_TRACE_FILE` | `temp/request-trace.ndjson` | 请求追踪文件路径；相对路径以仓库根目录解析。默认目录已被 Git 忽略。 |
| `CHATUI_REQUEST_TRACE_MAX_BYTES` | `20971520` | 单个请求追踪文件的轮转上限，默认 20 MiB。 |
| `CHATUI_REQUEST_TRACE_ROTATIONS` | `3` | 保留的历史轮转文件数量。 |
| `CHATUI_REQUEST_TRACE_TEXT` | `1` | 追踪启用后是否保留脱敏且限长的用户输入与模型输出。设为 `0` 时只记录长度和结构摘要。系统提示词和 reasoning 正文始终不落盘。 |
| `CHATUI_CONTEXT_WINDOW_TOKENS` | `262144` | 聊天请求上下文窗口预算，约 256k estimated tokens；超出时优先裁剪最早历史且不自动插入摘要，只影响发给模型的 payload，不删除本地会话记录；当前消息和精确绑定消息若仍超限则拒绝发送 |
| `CHATUI_CONTEXT_SUMMARIZE_OMITTED` | `0` | 设为 `1` 时，超出上下文预算的最早历史会折叠成有界的 `[自动上下文摘要]` 系统提示（而不是直接丢弃），仅影响发给模型的 payload，不修改本地会话记录 |
| `CHATUI_ALLOW_PRIVATE_UPSTREAM` | 未设置 | 默认禁止代理访问私有/内网地址；仅在明确需要访问受信任内网模型网关时设为 `1`，兼容别名为 `ALLOW_PRIVATE_UPSTREAM` |
| `CHATUI_PLUGINS_FILE` | `data/plugins.json` | HTTP/MCP 插件配置文件；该文件是部署数据，不提交、不打进镜像。生产可用只读挂载或 secret 路径覆盖 |
| `CHATUI_AUTH_DB_FILE` | `data/chatui.sqlite` | 管理后台账户与会话的 SQLite 文件；该文件是部署数据，不提交、不打进镜像；删除后可重新引导首个管理员 |
| `CHATUI_PLUGIN_TIMEOUT_MS` | `30000` | 单次 HTTP/MCP 插件工具调用超时，允许 1–120 秒 |
| `CHATUI_AGENT_MAX_TOOL_CALLS` / `CHATUI_AGENT_MAX_TOOL_ACTIONS` | `64` / `64` | 单次模型回复 / 单个 Agent 任务最多工具调用或动作数，范围 1–256；只设置其中一个时两者同时采用该值；兼容别名 `AGENT_MAX_TOOL_CALLS` / `AGENT_MAX_TOOL_ACTIONS` |
| `CHATUI_PRINCIPAL_SECRET` | 自动生成并持久化到 `data/chatui-principal-secret` | 匿名 principal Cookie 和 Job owner 的 HMAC 密钥；默认首次启动自动生成，后续重启复用。显式配置时至少 32 bytes，并优先于自动文件。不要提交、记录或暴露该值；多实例应共享同一密钥文件或显式配置同一值。 |
| `CHATUI_PRINCIPAL_SECRET_FILE` | `data/chatui-principal-secret` | 自动生成 principal 密钥的持久化路径；仅在未显式设置 `CHATUI_PRINCIPAL_SECRET` 时使用。部署时应放在持久化数据卷中。 |
| `CHATUI_TENANT_ID` | `default` | 部署级 tenant 边界，会参与 Cookie 签名和 Job owner 派生；不是客户端可声明的用户/租户字段。不同安全域应使用不同值。 |
| `CHATUI_PRINCIPAL_COOKIE_SECURE` | `auto` | `1` 始终添加 `Secure`，`0` 始终不添加，`auto` 仅在 Node 直连 TLS（或受信任代理报告 HTTPS）时添加。生产 HTTPS 反向代理部署建议显式设为 `1`。 |
| `CHATUI_TRUST_PROXY` | 未设置 | 仅在请求必经受信任反向代理时设为 `1`；此时 Cookie 的 `auto` 模式才读取 `X-Forwarded-Proto`。不要在可直连应用端口时启用。 |
| `CHATUI_PRINCIPAL_COOKIE_MAX_AGE_SECONDS` | `86400` | principal Cookie 生命周期，范围 3600-2678400 秒；应不短于需要恢复的 Job 生命周期。 |
| `JOB_TTL_MS` | `3600000` | JobStore 任务保留时长，默认 1 小时 |
| `MAX_JOBS_PER_STORE` | `200` | 每类任务最多保留数量 |
| `NODE_ENV` | Docker 中为 `production` | Node 运行环境 |
| `CHATUI_ANNOUNCEMENTS_DIR` | `data/announcements` | 运行期公告目录；相对路径按项目根目录解析，Docker 可只读挂载到 `/app/data/announcements` |
| `POSTGRES_URL` | 未设置 | PostgreSQL 单变量连接串，推荐生产部署使用，例如 `postgres://user:password@host:5432/database?sslmode=disable` |
| `POSTGRESQL_URL` | 未设置 | PostgreSQL 连接串别名 |
| `PG_DATABASE_URL` | 未设置 | PostgreSQL 连接串别名 |
| `DATABASE_URL` | 未设置 | 通用数据库连接串别名 |
| `PGHOST` / `POSTGRES_HOST` | 未设置 | PostgreSQL 主机；未使用连接串时生效 |
| `PGPORT` / `POSTGRES_PORT` | `5432` | PostgreSQL 端口；未使用连接串时生效 |
| `PGDATABASE` / `POSTGRES_DATABASE` | 未设置 | PostgreSQL 数据库名；未使用连接串时生效 |
| `PGUSER` / `POSTGRES_USER` | 未设置 | PostgreSQL 用户名；未使用连接串时生效 |
| `PGPASSWORD` / `POSTGRES_PASSWORD` | 未设置 | PostgreSQL 密码；未使用连接串时生效 |
| `PG_POOL_MIN` / `POSTGRES_POOL_MIN` | `0` | PostgreSQL 连接池最小连接数 |
| `PG_POOL_MAX` / `POSTGRES_POOL_MAX` | `10` | PostgreSQL 连接池最大连接数 |
| `PG_IDLE_TIMEOUT_MS` / `POSTGRES_IDLE_TIMEOUT_MS` | `30000` | PostgreSQL 连接池空闲连接回收时间 |
| `PG_CONNECTION_TIMEOUT_MS` / `POSTGRES_CONNECTION_TIMEOUT_MS` | `5000` | PostgreSQL 建连超时时间 |
| `PGSSL` / `POSTGRES_SSL` | 未设置 | PostgreSQL SSL 开关；可设为 `true` / `require` / `false` |
| `REDIS_URL` | 未设置 | Redis 连接串；配置后用于多实例在线人数、管理后台会话查询缓存与 MCP 工具发现缓存（当前部署使用 db 3），不可用时回退到内存/SQLite/实时发现；例如 `redis://:password@host:6379/0` |
| `USAGE_RANKING_LIMIT` | `10` | 使用排行榜每个范围返回数量，非法值回退到 10，最大 100 |
| `USAGE_STATS_RANKING_LIMIT` | 未设置 | 排行榜数量兼容别名 |
| `USAGE_ACCESS_CACHE_TTL_MS` / `USAGE_ACCESS_CACHE_MAX_ENTRIES` | `300000` / `512` | 统计/反馈 API Key+模型访问校验的 TTL 与 LRU 上限；只缓存脱敏结果，不保存原始 Key。 |
| `USAGE_ACCESS_MAX_IN_FLIGHT` / `USAGE_ACCESS_TIMEOUT_MS` | `64` / `10000` | 相同校验请求共享一个上游 `/models` 请求；全局并发上限和单次校验超时。 |
| `MAX_USAGE_REFRESH_BUCKETS` / `USAGE_REFRESH_SWEEP_INTERVAL_MS` | `4096` / `60000` | 统计刷新 IP 限流桶的硬上限与过期 sweep 周期；超过上限淘汰最旧桶。 |
| `USAGE_DEPARTMENT_PASSWORD` | `not set` | 浏览器部门统计的访问密码；未配置时浏览器部门统计关闭，MCP 部门工具不使用该密码。 |
| `USAGE_STATS_DEPARTMENT_PASSWORD` | `not set` | 浏览器部门统计密码的兼容别名；MCP 部门工具不使用该密码。 |
| `CHATUI_MCP_FEEDBACK_MODEL` | 未设置 | 入站 MCP 问题反馈可选的默认审核模型；只有该模型出现在用户 Key 的 `/models` 列表中时才采用，未命中时回退到运行时推荐模型或用户可用模型首项。 |

Docker proxy example (the proxy URL must be reachable **from inside the container**):

```bash
docker run -d --name chatui --restart unless-stopped -p 8765:8765 \
  -e CHATUI_UPSTREAM_PROXY=http://host.docker.internal:7890 \
  -e CHATUI_VERBOSE_LOGS=1 \
  liugangqiang/chatui:latest
```

If text requests work but image/file chat fails, run `docker logs --tail 200 chatui` after one failed upload. The log records only target host/path, outbound byte size and the underlying network code (such as `ECONNRESET`); it does not include credentials or Base64 data.


示例：

```bash
HOST=127.0.0.1 PORT=3000 UPSTREAM_TIMEOUT_MS=900000 CHATUI_CONTEXT_WINDOW_TOKENS=524288 node server.js
```

使用统计示例：

```bash
POSTGRES_URL='postgres://user:password@postgres-host:5432/database?sslmode=disable' \
PG_POOL_MIN=0 \
PG_POOL_MAX=10 \
USAGE_RANKING_LIMIT=10 \
USAGE_DEPARTMENT_PASSWORD='请替换为强密码' \
node server.js
```

默认安全策略会阻止私有地址上游。只有确实需要访问受信任的内网模型网关时才显式开启：

```bash
CHATUI_ALLOW_PRIVATE_UPSTREAM=1 node server.js
```

---

## 目录结构

```text
.
├── app.js                         # 浏览器端主业务编排入口
├── index.html                     # 页面结构、模板、配置弹窗、消息模板
├── styles.css                     # 全局样式、响应式布局、消息/图片/配置面板样式
├── styles/                        # 按功能拆分的补充样式
├── server.js                      # Node HTTP 启动入口
├── config/                        # 可公开的运行时配置，不得存放密钥
├── client/                        # 前端拆分模块
│   ├── core/                      # 纯逻辑：附件、消息、模型、reasoning、图片引用、路由上下文、存储
│   ├── services/                  # 请求与 payload：模型、聊天、路由、生图、图片、Job、使用统计
│   ├── ui/                        # UI 辅助：消息渲染、图片操作、滚动、实时渲染、文件动作、统计弹窗
│   └── app/                       # 应用状态：会话、持久化、运行态、图片缓存、display items
├── server/                        # 服务端模块
│   ├── app.js                     # 服务装配：JobStore、代理、路由、静态服务
│   ├── config/                    # 端口、根目录、上游超时、代理 allowlist、版本
│   ├── api/                       # HTTP 路由分发
│   ├── db/                        # 可选数据库连接池，例如 PostgreSQL
│   ├── usage/                     # 使用统计查询仓库
│   ├── mcp/                       # 入站 MCP 协议版本、工具 Schema 与结果契约
│   ├── http/                      # 请求 body、响应、安全头、静态文件服务
│   ├── proxy/                     # OpenAI 兼容代理、图片代理、Header 规范化
│   ├── security/                  # 上游 URL 安全策略
│   ├── services/                  # 服务端用例与外部集成
│   ├── validators/                # API 输入校验
│   ├── logging/                   # 安全日志与脱敏
│   ├── errors/                    # 统一应用错误
│   └── jobs/                      # 聊天任务、图片任务、SSE、abort、内存任务仓库、reasoning
├── shared/                        # 浏览器和服务端都可安全使用的共享逻辑
├── test/                          # 自动化测试
│   ├── unit/                      # 前后端单元与契约测试
│   ├── smoke/                     # HTTP 服务冒烟测试
│   └── run-tests.js               # 全量测试入口
├── vendor/                        # 本地第三方前端资源
│   ├── markdown-it.min.js
│   ├── katex.min.js
│   ├── katex.min.css
│   ├── mermaid.min.js
│   └── fonts/                     # KaTeX 字体
├── Dockerfile                     # Docker 镜像定义
├── .dockerignore                  # Docker 构建忽略文件
├── .github/workflows/release.yml   # Tag 后优先发布阿里云 ACR，再自动同步 Docker Hub
├── CONTRIBUTING.md                # 开发规范、目录边界和治理约束
├── package.json
├── package-lock.json
├── version.json
└── README.md
```

---

## 开发与验证

### 聚焦测试

按改动范围运行最接近的测试，不跑全量：

```bash
npm test -- <路径或片段>
git diff --check
```

全量 `npm test` 和 `npm run check` 只在发布流水线中每个候选运行一次。

当前测试覆盖：

- `server.js`、`app.js`、前端模块、服务端测试文件语法检查。
- 前端 core：消息、模型、附件、图片引用、路由上下文、reasoning、storage。
- 前端 services：模型、Job、Agent、聊天、生图、图片解析。
- 前端 UI：文件动作、实时渲染、滚动、消息渲染、消息操作、图片操作。
- 前端 app：状态、run、会话、持久化、display item、runtime、image store。
- API、Job 生命周期、原生附件输入、Agent 工具循环、MCP 与 HTTP 服务冒烟。

当前自动化测试以 Node/JSDOM 和 HTTP smoke 为主。

### 常用单项检查

```bash
npm run check:project
npm run check:syntax
node test/run-tests.js unit/server-hardening.test.js
node test/run-tests.js smoke/server-smoke.test.js
node test/run-tests.js --list
node test/run-tests.js unit/usage --timeout=20000
npm test -- mcp-usage usage-data-layer api-contract feedback-review
```

测试文件导出测试函数数组，不能直接执行单个 `*.test.js` 文件；聚焦运行必须通过 `test/run-tests.js`，否则可能以退出码 0 结束但实际执行 0 项。

### 启动检查

```bash
node server.js
curl -fsS http://127.0.0.1:8765/api/version
curl -fsS http://127.0.0.1:8765/ >/dev/null
```

### 检查 vendor 资源

```bash
curl -I http://127.0.0.1:8765/vendor/markdown-it.min.js
curl -I http://127.0.0.1:8765/vendor/katex.min.js
curl -I http://127.0.0.1:8765/vendor/katex.min.css
curl -I http://127.0.0.1:8765/vendor/mermaid.min.js
```

期望：

- JS 返回 `Content-Type: application/javascript`。
- CSS 返回 `Content-Type: text/css`。
- 状态码为 `200`。

---

## 发布与镜像仓库

项目在 pull request 和 `main` 推送时运行日常 CI，包括 Node.js 20.19、Node.js 22 的静态检查（项目、架构、语法），以及 `Exact Docker runtime` 容器验证。推送 `vMAJOR.MINOR.PATCH` 格式的正式 Release Git tag 会触发独立的 `linux/amd64` 发布流程：发布流水线先对当前候选运行一次 `npm run check`，失败立即终止；通过后在阿里云 ACR 构建、验证和提升镜像，再创建 GitHub Release，最后自动同步同一已验证 digest 到 Docker Hub。

### 固定镜像地址

```text
Docker Hub: liugangqiang/chatui
阿里云 ACR: registry.cn-hangzhou.aliyuncs.com/liugangqiang/chatui
```

除非明确迁移仓库，否则不要在发版时临时改镜像地址。

### Release 流程

1. 从当前 `origin/main` 准备一个干净候选，在 `docs/releases/vMAJOR.MINOR.PATCH.md` 编写本次用户可读的更新日志，并运行 `npm run release:prepare`（默认自动递增；经确认的主版本升级可运行 `npm run release:prepare -- 2.0.0`）。该命令按 `a.b.c` 规则更新根目录 `version.json`（默认从 `c=99` 的下一版进位到 `b+1.0`），同步 `package.json`、`package-lock.json` 镜像字段。
2. 本地只运行受影响的聚焦测试；本机有 Docker 时运行 `npm run preview:release` 验证候选镜像，不重复运行全量测试。
3. 将候选提交推送到 `main`，等待日常 CI（静态检查和 `Exact Docker runtime`）全部通过。
4. 在该已验证提交上创建并推送 annotated `vMAJOR.MINOR.PATCH` tag，触发发布流水线；其 `validate` 阶段对该候选只运行一次 `npm run check`，任何失败立即终止发版。
5. 发布 workflow 构建带提交 SHA 和 runtime source fingerprint 的 ACR 候选镜像，以 digest 启动验证 `/api/version` 与 `/api/changelog`（必须与候选 `docs/releases/` 一致并包含当前版本日志），再把同一 digest 提升为版本、`v` 前缀和 `latest` 标签；验证与提升之间不得重建。
6. 确认 ACR 和 Docker Hub 标签均解析到已验证 digest，容器 `/api/version` 的版本、Git SHA、source fingerprint 一致，且 `/api/changelog` 中包含当前版本日志。
7. 发布 workflow 在对应 tag 上读取 `docs/releases/vMAJOR.MINOR.PATCH.md`，用该更新日志创建或更新非草稿 GitHub Release；只有镜像 workflow、两个仓库的标签验证与 GitHub Release 都成功后才算发布完成。

### 镜像标签规则

| 标签 | 示例 | 说明 |
| --- | --- | --- |
| `latest` | `liugangqiang/chatui:latest` | 最新正式版本 |
| `MAJOR.MINOR.PATCH` | `liugangqiang/chatui:1.2.3` | 精确版本标签 |
| `vMAJOR.MINOR.PATCH` | `liugangqiang/chatui:v1.2.3` | 与 Git tag 一致的精确版本标签 |

### 公告发布规范

公告只维护一个固定文件，不展示历史列表，也不再用旧版本目录兜底：

```text
data/announcements/announcement.md
```

1. 复制 `data/announcements/_template.md`，保存为 `announcement.md`；
2. 填写 `published_at`、`badge`、`summary`、一级标题和正文；
3. 保存文件后刷新页面；服务端只读取这个文件。

修改文件内容会生成新的内容指纹并重新触发未读。其他 Markdown 文件名不会被识别。

### 版本日志与 GitHub Release 说明

正式发版需在 `docs/releases/vMAJOR.MINOR.PATCH.md` 维护本次更新日志。该文件会同时用于：

- 应用内更新日志：服务端 `/api/changelog` 读取 `docs/releases/`，Docker 镜像通过 `COPY docs/releases ./docs/releases` 提供该目录；
- GitHub Release：发布 workflow checkout 对应 tag 后读取对应版本的更新日志文件，创建或更新非草稿 Release 正文。

发布 workflow 的容器运行时校验会访问 /api/changelog，确认返回值与候选 docs/releases/ 完全一致并包含当前版本日志；缺失或不一致时在镜像提升前失败。

`docs/releases/` 仅用于发版更新日志，不要新增无关文档。

### 发布前检查

```bash
npm test -- <受影响的测试路径或片段>
git diff --check
```

本地禁止运行全量 `npm run check`。本机可用 Docker 时运行 `npm run preview:release` 验证候选镜像；全量门禁由发布流水线对每个候选执行一次，失败即终止发版。

如果涉及 Docker 镜像内容，确认 Dockerfile 包含必要目录：

```dockerfile
COPY client ./client
COPY server ./server
COPY vendor ./vendor
COPY docs/releases ./docs/releases
```

---

## 常见问题

### 页面提示 markdown-it.min.js、katex.min.js 或 mermaid.min.js 404

说明部署产物缺少 `vendor/` 目录。

处理：

- 确认 `vendor/markdown-it.min.js` 存在。
- 确认 `vendor/katex.min.js` 存在。
- 确认 `vendor/katex.min.css` 存在。
- 确认 `vendor/mermaid.min.js` 存在。
- 确认 `vendor/fonts/` 下的 KaTeX 字体存在。
- 重新构建并部署。

### 控制台提示 MIME type 不支持

通常是 JS/CSS 文件请求返回了 404 HTML 或空内容。

处理：

```bash
curl -I http://your-host/vendor/markdown-it.min.js
curl -I http://your-host/vendor/katex.min.css
```

确认状态码和 `Content-Type` 正确。

### 模型没有出现在正确下拉里

检查 `/models` 返回中的 `type` 字段。

推荐：

```json
{ "id": "your-chat-model", "type": "chat" }
{ "id": "your-image-model", "type": "image_generation" }
```

如果没有 `type`，ChatUI 会先根据模型名称推断聊天、图片或 embedding 类型，并显示 `按名称识别`；名称也无法识别时才标记为 `未知类型`，并同时出现在聊天和生图下拉中。

### 生图失败

检查：

- Endpoint 是否正确。
- 生图模型是否选择正确。
- 模型是否支持 OpenAI 兼容图片接口。
- 图片尺寸是否被该模型支持。
- API Key 是否有生图权限。
- 上游是否支持 `/images/generations` 和 `/images/edits`：纯文本生图走 `/images/generations` JSON；图片编辑/参考图生成走 `/images/edits` multipart，服务端会把 base64 输入转成 `image[]` 文件数组字段。本地兼容代理仍接受 `/openai/image_edit` 并转换为 `/images/edits`。

### 图片显示失败但返回了 URL

可能是上游图片 URL 需要鉴权或跨域不可直接访问。ChatUI 会尝试通过 `/api/image` 同源代理下载，但要求图片 URL 与 Endpoint Base URL 同源。

### 聊天没有流式输出

可能原因：

- 上游接口不支持 streaming。
- 代理或网关没有正确转发 SSE。
- 模型服务返回非标准流式格式。
- 浏览器或网络环境中断 SSE。

ChatUI 会尽量降级为普通请求。

### PDF 没有识别出文字

PDF 由上游 Responses API 处理。扫描件、图片型 PDF 需要模型支持视觉输入，并且中转站必须完整支持 `input_file.file_data`。

建议：

- 确认聊天模型支持 PDF/视觉文件输入。
- 确认中转站实现 `/v1/responses` 中的 `input_file.file_data`，且允许 Base64 请求体通过。
- 将扫描件先做 OCR，或导出为可检索 PDF、文本/Markdown 后再上传。

### 清空对话会删除配置吗？

不会。清空对话只删除当前会话聊天、展示历史和图片上下文，不删除模型配置和 API Key。

### 删除会话会删除图片缓存吗？

会删除该会话引用到的 IndexedDB 图片，并尝试清理孤儿图片缓存。

### 刷新后任务没有恢复

可能原因：

- 服务端内存 Job 已过期。
- 服务端重启后内存 Job 丢失。
- 浏览器本地 Job 记录被清理。

ChatUI 会显示“任务不存在或服务已重启”等错误，并清理过期 pending 状态。

---

## HTTP / MCP 插件

ChatUI 支持服务端受控的远程 MCP 插件（标准 `mcpServers` 配置）。配置示例见 `data/plugins.README.md`；真实配置放在 `data/plugins.json`（已忽略，不进入 Docker 镜像），管理员可在独立页面 `/admin` 新增、编辑、测试配置（鉴权方式支持服务端鉴权、客户端鉴权、客户端鉴权优先和无鉴权），并在 MCP 服务列表通过彼此独立的“是否启用”和“默认开启”开关分别控制服务硬启停与工具默认选择：“是否启用”关闭（`enabled:false`）后普通用户不可见、不可选也不可调用；“默认开启”控制该服务非破坏性工具对无显式选择偏好用户是否默认勾选；`destructive` 工具始终默认不勾选、可显式勾选；服务列表只保留一列“业务说明”展示供 Agent 选择服务的业务说明。居中的详情模态弹窗采用浅色高对比多列瀑布流完整展示工具说明，新增/编辑页采用最大宽度 1760px 的宽松自适应卡片：返回按钮位于紧凑页头右侧，宽屏标题与副标题同行、窄屏在返回按钮左侧纵向排列，顶部统一工具条放置启用开关、唯一“工具详情”入口与“取消 / 保存”，主体保留“基本信息 / 连接与鉴权 / 业务说明”三个分组，宽屏下连接字段同排，“业务说明”分组只显示一个整合“可选”标记、说明与计数的标题，其下富文本编辑器占满整行，利用横向空间缩短页面且不留下大块左右空白；业务说明随页面完整展开且不设内部滚动，保留全部必备字段、必填/可选标记、与 label 同行的简短说明和充足间距，并在保存时保留已有额外请求头。后台操作反馈采用不占文档流的右下角固定浮层提示，支持手动关闭。每个 MCP 可在后台填写 `businessDescription`（业务说明，富文本 HTML，纯文本 ≤2000 字符，兼容旧多行纯文本），保存和粘贴时均按白名单清洗，供 Agent 在超预算选择器和 MCP 工具上下文中理解服务边界；旧 `businessScope` 仅作为读取、导入和旧 PUT 请求的兼容别名，按旧字段在前、规范字段在后的顺序合并去重后迁移，不再写入配置文件或管理后台响应。普通 `/api/plugins` 公共视图与插件面板不返回、不展示业务说明，进程内 L1 Agent 业务说明元数据保留 `businessDescription` 与纯文本投影 `businessDescriptionText`，不写入 Redis，也不包含地址或凭据。编辑已有服务时已保存的 Token 不回显，只有输入新 Token 后才启用显示/隐藏切换。聊天页输入区左侧会生图样式按钮之后的 `#mcpConfigBtn` 右上角以数字角标显示已启用 MCP 服务数量（全部停用时隐藏），点击打开“MCP 与插件”弹窗，弹窗采用白色圆角无边框连接卡片布局：弹窗、页头与底栏统一白色表面，连接卡片、操作按钮和工具行以浅色分层、轻阴影与留白区分；页头显示 MCP 图标、标题、副标题与右上角图标关闭按钮，列表以“已配置的连接”为分区，每张卡片展示首字母图标、名称及名称旁的鉴权方式徽标与简短说明（服务端鉴权“无需设置，可直接使用”、客户端鉴权“必须设置用户鉴权”、客户端鉴权优先“建议设置，以获取个人级体验”、无需鉴权“无需设置，可直接使用”）、MCP/HTTP 徽标、工具总数与当前已选数（`已选 X 个`）、用户 Token 状态、带图标的“展示工具”/“设置 Token”按钮和独立启用开关；底部显示扳手图标、“已选工具：N 个”草稿摘要与“取消 / 保存”，移动端自动切换为单列卡片与自适应按钮。工具视图采用后台同款多列瀑布流卡片（清晰描边与选中态、等宽工具名、风险标签与完整说明），支持按名称或说明搜索，全选/清空作用于当前可见结果；不再保留重复的“返回列表”，右上角关闭在工具视图返回连接列表、在连接列表退出弹窗，工具视图不内联设置 Token；工具视图的“保存”保存后返回连接列表且弹窗保持打开，“取消”恢复进入工具页前的该连接选择后返回连接列表且弹窗保持打开；Token 由连接卡片打开应用内弹窗设置（显示/隐藏、行内校验、取消/Esc/遮罩不保存、留空清除），不再调用浏览器原生 prompt。输入区左侧会话生图样式按钮之后提供无文字 MCP 配置入口 `#mcpConfigBtn`，点击打开弹窗，不设置 `aria-pressed` 或全局开关。模型配置支持独立的 Agent 模型：它作为全局默认 Agent 模型；现有输入区模型控件是用户显式选择的会话级 Agent 覆盖，因此有效模型为“会话显式覆盖 > 全局 Agent 模型 > 全局聊天模型”，未被用户理解为 Agent 选择的隐式聊天字段不得覆盖 Agent。模型不支持工具调用或显式开启的联网搜索时明确提示切换支持能力的模型或在设置中关闭联网搜索，不回退旧路由。

前台默认启用全部已配置 MCP；无显式选择偏好时，仅默认选中 `availability === "ready"`、未被管理员默认关闭（`defaultEnabled !== false`）且非破坏性的发现工具。风险标签用于界面提示和安全默认，不构成授权；`destructive` 工具默认不勾选，用户显式勾选后可进入 Agent 允许集合。Agent 把这些有效选择作为 `capabilities.mcp.allowedToolIds`；用户手动勾选默认关闭/破坏性工具后显式偏好会保留，不被管理员默认值覆盖。用户可在配置弹窗逐个启用或停用 MCP；全部停用或显式清空时，普通消息仍创建 Agent Job 但不暴露 MCP；若携带的已选工具无法解析或鉴权失败，Job 失败关闭而不静默删成空工具。旧的 `chatui.plugins.use-mcp.v1` 全局偏好不再读取或迁移，残留值不会禁用 MCP。只有当前消息可能携带 MCP 工具时才等待预取；预取失败或默认候选范围存在 `unavailable` 服务时显示可重试错误并允许重试或显式清空/停用后继续，显式清空/全部停用跳过等待。

使用插件工具时，Agent 内核在有限轮次内通过 Responses function tools 执行“模型工具调用 → 服务端 MCP 请求 → 工具结果回传 → 最终回答”的循环。允许工具在每轮 128 个 MCP 工具、含选择器与内置工具总定义 512 KiB 预算内时直接暴露（包括多个 MCP，不额外增加选服轮次）；多服务超预算时首轮仅内置工具 + `mcp_select_server`，单服务超预算时首批 + 选择器，按业务说明、工具数和有限代表工具名选择并通过 `next_cursor` 翻页。完全相同调用、连续相同/空结果会按缓存/无进展规则止损并进入一次无工具最终整理，不按参数名猜轮询。支持服务端 Token、`authMode:"client"` 的客户端用户 Token（测试 Token 只用于发现），以及管理员显式配置的 `authMode:"client-first"`（有用户 Token 优先，缺失时才回退服务端 Token，界面明示来源）。每个模型轮次必须有明确完成终态和有效文本/工具调用；EOF、空输出、空工具返回、未知/无名调用和超预算都失败关闭。联网搜索默认关闭，只有设置显式开启 `webSearchEnabled` 后才注入 `web_search`；被网关明确拒绝时失败关闭，不自动删工具重试。`/api/chat-jobs` 的非流式 `pluginToolIds` 工具循环仅保留历史恢复和兼容调用。


---

## 安全建议

- 不要把真实 API Key 写入仓库。
- 不要在公共设备上长期保存 API Key。
- 生产环境建议通过 HTTPS 访问。
- 如果使用反向代理，请限制管理入口访问范围。
- 如果接入私有模型网关，请做好鉴权和访问控制。
- 服务端默认阻止代理访问私有地址段以降低 SSRF 风险；不要在公开部署中设置 `CHATUI_ALLOW_PRIVATE_UPSTREAM=1`。
- 服务端代理只允许 `/models`、`/chat/completions`、`/responses`、`/images/generations`、`/images/edits` 和兼容别名 `/openai/image_edit`。
- 浏览器尝试加载上游返回的公开图片 URL 时不会附带 API Key；需要鉴权的图片统一回退到 `/api/image`，由服务端校验图片 URL 与 Endpoint 同源后再请求。
- Chat/Image Job 已绑定服务端签发、HMAC 校验、`HttpOnly`、`SameSite=Strict` 的匿名 principal Cookie；查询、SSE、中止、删除和 Job ID 复用均按 owner fail-closed，Job ID 本身不是授权凭据。
- 入站 MCP 使用请求头中的用户 API Key 做 Bearer/X-API-Key 认证，不依赖 principal Cookie；不要把 Key 放进 URL、日志或 MCP 工具参数。
- 匿名 principal 的安全边界是浏览器配置文件，不是企业用户账号。真正的用户/组织多租户部署仍需受信任 JWT/OIDC/SSO 身份源；不要用客户端 session ID、自报 tenant 或随机 Header 替代。
- HTTPS 反向代理部署应设置 `CHATUI_PRINCIPAL_COOKIE_SECURE=1`；只有代理不可绕过时才设置 `CHATUI_TRUST_PROXY=1`。独立 API 客户端必须保存并回传 principal Cookie。
- 后台任务默认使用内存存储；可通过 `JOB_TTL_MS` 和 `MAX_JOBS_PER_STORE` 控制完成任务保留时间和单类任务上限。
- `vendor/` 是前端公开资源，不要放任何密钥。
- API Key 保存在当前浏览器 localStorage；清空站点数据会删除配置与历史。

---

## License

按仓库实际 License 为准。

---

## 项目链接

- [贡献指南](CONTRIBUTING.md)

公告图片可放在 `data/announcements/images/`，正文使用 `/announcements/images/<文件名>` 引用；Docker 需要只读挂载整个公告目录。
