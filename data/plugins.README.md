# ChatUI MCP 服务配置

ChatUI 直接使用标准 `mcpServers` 配置。默认读取 `data/plugins.json`，可用 `CHATUI_PLUGINS_FILE` 指向其他文件。该文件是部署数据，已排除在 Git 和 Docker 镜像之外，不要提交其中的 token。

## 推荐方式：登录后的管理后台

浏览器访问 `/admin`（例如 `http://127.0.0.1:8765/admin`），聊天页面不显示后台入口：

- 首次使用且尚无管理员时先创建管理员账号；管理员创建后注册入口自动关闭，只保留登录。
- 管理员可在界面中新增、编辑、移除、测试连接、在服务列表通过彼此独立的“是否启用”和“默认开启”开关控制服务硬启停与工具默认选择，并导入标准 `mcpServers` JSON 后保存，无需手工编辑文件。
- 配置仍保存到 `data/plugins.json`，保存成功后立即重载，无需重启服务。
- 账户与会话保存在 `data/chatui.sqlite`；配置 `REDIS_URL`（当前部署使用 db 3）后，会话查询与 MCP 工具发现会优先使用 Redis，缓存异常时自动回退。MCP 业务说明使用进程内 L1 缓存，不写入 Redis。
- `data/plugins.json`、`data/chatui.sqlite` 与 `.env.local` 均属于部署数据，不要提交到 Git 或打包进镜像。

## 服务端鉴权

在配置中直接填写 MCP 地址和 `Authorization: Bearer ...`。服务端使用该 token 自动发现工具并执行调用：

```json
{
  "mcpServers": {
    "authinex": {
      "type": "http",
      "label": "AuthineX",
      "businessDescription": "<p><strong>工单管理、项目管理</strong></p><p>查询工单进度，创建工单并查看审批流</p>",
      "url": "https://test-integration.cloudpivot.cn/api/authinex/mcp",
      "headers": {
        "Authorization": "Bearer your-upstream-token"
      }
    }
  }
}
```

不需要填写工具列表。服务端会通过 MCP `tools/list` 自动获取工具和输入 Schema，并根据远端 `annotations` 生成提示标签：

- `readOnlyHint=true`：只读；
- `destructiveHint=true`：破坏性；
- 其他或无标注：写入。

风险标签用于界面提示与默认选择策略，不构成授权；所有 `availability:"ready"` 的发现工具仍可被用户显式选择。无显式选择偏好时，工具是否默认勾选由服务端 `toolsDefaultEnabled` 派生出的 `defaultEnabled` 与风险共同决定：字段缺省或为 `true` 时仅该服务非破坏性工具默认开启，`destructive` 工具始终默认不勾选、可显式勾选（43 号目标，当前基线以代码/测试为准）。

## 服务启用控制

管理员可在 `/admin` 的 MCP 服务列表“是否启用”列直接切换服务硬开关，对应配置字段为 `enabled`：

- `enabled:false` 时，该服务不会出现在普通 `/api/plugins`、插件面板与 Agent 业务说明元数据中，其全部工具不可选择、不可调用，调用请求也不会发往上游；
- 重新启用后，服务按自身鉴权与 `toolsDefaultEnabled` 配置恢复；
- `enabled` 与 `toolsDefaultEnabled` 是两个独立维度：前者控制服务是否存在，后者只控制无显式选择偏好用户的非破坏性工具初始勾选（`destructive` 始终默认不选）。

## 工具默认开启控制

管理员可在 `/admin` 的 MCP 服务列表“默认开启”列直接切换工具开关，切换后立即保存并生效；该开关与“是否启用”互不覆盖。居中的详情模态弹窗采用浅色高对比多列瀑布流完整展示工具说明，只用于工具发现、搜索和重新加载，不包含默认开关。对应配置字段是服务级可选布尔值 `toolsDefaultEnabled`：

```json
{
  "mcpServers": {
    "authinex": {
      "type": "http",
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer your-upstream-token" },
      "toolsDefaultEnabled": false
    }
  }
}
```

- 字段缺省或为 `true` 时，该服务仅非破坏性发现工具默认开启；`false` 时全部发现工具默认关闭。`destructive` 工具始终默认不勾选，但可显式勾选（43 号目标）。
- 保存时仅 `false` 写入配置，`true` 作为默认值省略。
- 该设置只影响没有显式工具选择偏好的用户，不是权限开关；已保存的显式选择不被管理员默认值覆盖。

## 客户端鉴权

增加 `"authMode": "client"`。此时 `headers.Authorization` 里的 token 只用于工具展示，实际调用必须由用户在插件面板设置自己的 Token；用户 Token 保存在浏览器 `sessionStorage`，关闭标签页后失效。

```json
{
  "mcpServers": {
    "authinex": {
      "type": "http",
      "url": "https://test-integration.cloudpivot.cn/api/authinex/mcp",
      "headers": {
        "Authorization": "Bearer display-only-test-token"
      },
      "authMode": "client"
    }
  }
}
```

## 客户端鉴权优先

增加 `"authMode": "client-first"`。此时 `headers.Authorization` 里的 token 作为**服务端 Token**：工具发现、后台连接测试和用户未填写自己的 Token 时使用它；用户在插件面板填写自己的 Token 后，实际工具调用优先使用用户 Token。

```json
{
  "mcpServers": {
    "pmo": {
      "type": "http",
      "url": "https://test-integration.cloudpivot.cn/api/pmo/mcp",
      "headers": {
        "Authorization": "Bearer server-fallback-token"
      },
      "authMode": "client-first"
    }
  }
}
```

- 用户 Token 保存在浏览器 `sessionStorage`，关闭标签页后失效；留空保存会清除用户 Token 并恢复使用服务端 Token。
- 插件面板显示“使用服务端 Token”或“已设置用户 Token”，工具在没有用户 Token 时仍可默认选中；清空用户 Token 不影响原有工具选择。
- 非空但格式非法的用户 Token 会被直接拒绝，不会当作未设置而回退服务端 Token。
- 用户提供了 Token 但被上游 401/403 拒绝时不会静默回退服务端 Token，需重新设置或清除用户 Token 后重试。

## 无鉴权

不需要发送 Authorization 时，将 `authMode` 设为 `"none"`，并确保没有配置 `headers.Authorization`。

## 说明

- 公共 `GET /api/plugins` 为每个启用服务返回安全字段 `availability: "ready" | "unavailable"`；不可用服务不返回原始上游错误，也不得被伪装成空数组成功。
- 只支持 `type: "http"` 和 HTTPS URL。
- 不兼容旧的 `schema_version` / `plugins` 配置，也不支持 `auth.type`、`bearer` 或 `env`。
- MCP 服务级 `description` 已移除；工具自身的说明不受影响。
- `businessDescription`（业务说明，可选富文本 HTML，纯文本最多 2000 字符，兼容旧多行纯文本，只保留 `strong/b/em/i/u/s/strike/p/div/br/ul/ol/li` 白名单标签）是唯一的业务说明字段（供 Agent 选择服务与构造工具上下文），在 `/admin` 的“业务说明”分组以单个富文本编辑器维护；旧的 `businessScope` 仅作为读取、导入和旧 PUT 请求的兼容别名，按旧字段在前、规范字段在后的顺序合并去重后迁移为 `businessDescription`，不再写入配置文件或管理后台响应。普通 `/api/plugins` 与插件面板不返回该字段，进程内 L1 Agent 业务说明元数据提供 `businessDescription` 与纯文本投影 `businessDescriptionText`，不包含地址和凭据。
- 每个 `mcpServers` 条目在面板中显示为一个连接；工具在点击“展示工具”后查看和选择，无显式偏好时只选中 `availability:"ready"`、`defaultEnabled !== false` 且非破坏性的工具；`availability:"unavailable"` 服务显示不可用且工具不可选、不进入默认集合。
- 管理后台编辑已有服务时不会回显已保存的 Token；输入新 Token 前显示/隐藏按钮不可用，Token 留空表示保持不变，切换为无鉴权会移除 Authorization。连接测试只用于验证工具发现，不写入配置。
