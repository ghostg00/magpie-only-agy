# magpie-only-agy

Magpie 网关中间件插件（纯 Go/moejs 进程内运行，不重启 Bun 宿主）：**限制仅允许真正的 Antigravity（桌面版 IDE & `agy` CLI / TUI）请求使用 `agy-cli` / `agy-tui` 账号**（也支持设为整站拦截），防止 Claude Code、Codex、OpenCode、Gemini CLI 或各类协议转换代理绕过调用导致 Google 账号风控。

## 工作原理

1. **`onRequest(body, ctx)`（入站深度特征校验）**：
   - **协议校验**：必须为 `gemini` 协议（`agy` 连 Magpie 只走 Gemini API），直接拦掉 Anthropic / OpenAI Chat / Responses 客户端。
   - **第三方 Agent 黑名单**：清除零宽字符后扫描 `systemInstruction`，命中 Claude Code / Codex / OpenCode / Qoder / Gemini CLI / Hermes / Pi / Cursor / Cline 等特征立即拒绝。
   - **Antigravity 双端系统提示词骨架校验（CLI + 桌面版 IDE）**：要求 `systemInstruction` 含 `You are Antigravity`，并满足以下任一官方指纹：
     - **CLI / TUI 指纹**：含 `<identity>` 及至少 3 个 `agy` 专属结构标签（`</identity>`、`<artifacts>`、`<guidelines>`、`<communication_style>`、`<user_information>` 等）；
     - **桌面版 IDE 指纹**：含官方身份锚点（如 `designed by the Google Deepmind team`、`Advanced Agentic Coding`、`User requests are enclosed within <USER_REQUEST> tags` 等，桌面版不使用 `<identity>` XML 标签）。
   - **工具集双向校验**：拒绝出现 Claude Code（`Bash`/`Read`/`Edit`/`Glob`/`Grep`）、Codex（`apply_patch`/`shell_command`）等非 `agy` 工具名，同时要求声明至少 2 个 Antigravity 核心内置工具（同时覆盖 CLI 的 `read_file`/`write_file`/`edit_file`/`run_command` 与桌面版 IDE 的 `view_file`/`replace_file_content`/`write_to_file`/`grep_search`/`task_boundary`/`notify_user` 等）。
   - **首条用户消息包装校验**：检查首条 `user` 消息带有 Antigravity 固有的包装标签（`<USER_REQUEST>`、`<SYSTEM_MESSAGE>`、`<CONTEXT_SUMMARY>`、`<ephemeral_message>` 或 `<ADDITIONAL_METADATA>`）。
   - 若直接请求 `agy-cli/<model>` / `agy-tui/<model>` / `antigravity/<model>` 且校验不通过，立刻返回 `403`，不触碰上游。

2. **`onAccount(account, ctx)`（防裸模型名 / 路由组绕过）**：
   - 即使非 `agy` 客户端通过裸模型名（如 `gemini-4-neon`）、别名或路由组间接命中候选池，只要候选账号属于 `agy-cli` / `agy-tui` / `antigravity`，直接返回 `{ skip: true }` 跳过：
     - 组内有其他安全渠道（如 Google AI Studio / Vertex / DeepSeek）时自动降级到其他渠道；
     - 若无其他候选，Magpie 拒绝发往上游（不 fail-open）。

3. **不影响其他 Provider**：
   - 默认 `scope: "providers"`，仅保护 `["agy-cli", "agy-tui", "antigravity"]`；Claude、Codex、DeepSeek、OpenAI 等其他 Provider 仍可正常给其他客户端使用。

## 安装

### 方式一：命令行（推荐）

```sh
magpie plugin add github:ghostg00/magpie-only-agy
```

### 方式二：Magpie Web 页面

打开 `Plugins` → 输入 `github:ghostg00/magpie-only-agy` 安装，确认内置 `Gateway middleware` 与 `Only Agy` 均为开启状态。

## 配置项（Options）

可在 Web 页面 `Plugins › Installed › Only Agy › Options` 或命令行修改（修改后秒级热生效，不重启 Bun 宿主）：

```sh
magpie plugin options magpie-only-agy '{
  "scope": "providers",
  "providers": ["agy-cli", "agy-tui", "antigravity"],
  "requireIdentity": true,
  "minSystemTags": 3,
  "checkThirdParty": true,
  "checkTools": true,
  "requireTools": true,
  "minAgyTools": 2,
  "checkUserTags": true,
  "requireCaller": false,
  "status": 403,
  "message": ""
}'
```

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `scope` | `"providers"` | `"providers"` 仅保护 `providers` 列表中的供应商；设为 `"all"` 则整个 Magpie 网关只放行 `agy` 请求 |
| `providers` | `["agy-cli", "agy-tui", "antigravity"]` | 受保护的 Provider ID 列表（自动兼容 `-plugin` 后缀） |
| `requireIdentity` | `true` | 校验 `systemInstruction` 含 `<identity>`、`You are Antigravity` 及结构标签 |
| `minSystemTags` | `3` | 最少命中的 `agy` 结构标签数 |
| `checkThirdParty` | `true` | 拦截第三方 Agent 提示词黑名单（自动去零宽字符） |
| `checkTools` | `true` | 拦截 Claude Code / Codex / OpenCode 等非 `agy` 工具名 |
| `requireTools` | `true` | 要求请求包含 `agy` 核心内置工具 |
| `minAgyTools` | `2` | 最少命中的 `agy` 核心工具数 |
| `checkUserTags` | `true` | 要求首条用户消息包含 Antigravity 包装标签 |
| `allowHelpers` | `true` | 放行 Antigravity 内置无工具辅助请求（如标题生成、非流式内部辅助调用） |
| `allowSubagents` | `true` | 放行 Antigravity 派发的子代理（带 `<SYSTEM_MESSAGE>` `[Message] timestamp=` 内部信封，如浏览器/研究/自定义子代理） |
| `requireCaller` | `false` | 开启后同时要求来路身份为 `agy`（配合 `/agent/agy` 路径前缀或本机 Magpie 级联） |
| `exposeReason` | `false` | 默认关闭，避免 403 文案泄露内部校验字段方便伪造；排障时可临时设为 `true` |
| `status` | `403` | 拒绝时返回的 HTTP 状态码 |
| `message` | `""` | 自定义拒绝提示文案 |

### 常见微调场景

- **整站彻底只允许 `agy` 访问**：
  ```sh
  magpie plugin options magpie-only-agy '{"scope": "all"}'
  ```
- **需要同时强制要求走 `/agent/agy` 路径或本机 Magpie 级联**：
  ```sh
  magpie plugin options magpie-only-agy '{"requireCaller": true}'
  ```
  客户端设置 `GOOGLE_GEMINI_BASE_URL=https://你的网关/agent/agy`。
- **如果遇到 `agy` 某些极简/无工具辅助请求被误拦**：
  在 `Usage › Requests` 查看 403 原因，可按需关闭 `requireTools` 或 `checkUserTags`。

## 安全边界说明

- **能防住**：Claude Code、Codex、OpenCode、Cursor、Gemini CLI 及所有经由 New API / LiteLLM / 协议转换代理转为 Gemini 协议的非 `agy` 请求。
- **防不住**：拿到你 Gateway Key 后专门逆向抓包、一字不差伪造完整 `agy` 请求体（系统提示词 + 工具集 + XML 标签）的蓄意重放脚本。请配合 **Gateway Key 权限隔离** 共同使用，且不要泄露 Key。
- **账号风险提示**：本插件仅解决“防止非 `agy` 客户端误用/绕过”问题；在云服务器机房 IP 挂号转发本身仍存在平台风控可能，主力账号建议仅在本机直连使用。

## 本地测试

```sh
node --test test.mjs
```
