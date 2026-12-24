# relay-water-check · 中转站水分检测

> 包名 / DSH 插件标识：`dsh-water-check`；仓库名：`relay-water-check`。

实测三件中转站最容易掺水的事：

1. **提示词缓存寿命（TTL）**：缓存到底能保存多久？每个时间点用独立随机前缀（预热 → 等待 → 复测一次），带基线命中校验与可选的滑动续期验证，最后给出「至少存活 ≥ X」或「存活在 A～B 之间」的区间结论。
2. **计费水分与倍率**：中转站上报的 token 是不是真实消耗？多种内容类型 × 多档长度核对输入计数、检查输出计数与 `max_tokens`、检查缓存命中是否被重复计费；可接一条官方/可信「参考渠道」逐条对比同一段文本，并按你填写的标称倍率换算**等效倍率**。
3. **模型指纹**：中转站真的在跑你点的那个模型吗？核对响应包络里的 `model` / `id` 字段、让模型自述身份、再用同一段混合文本对比目标与参考渠道的分词计数（同一模型的分词器计数应几乎相同）。

同一个引擎有几种用法：

- **DSH 插件**（DeepSeek Harness）：官方桌面/Web 版提供侧栏「水分检测」页面 + 输入框按钮；DSH Go 提供输入框上方状态条 + 原生面板。走 `ctx.llm`，支持所有 DSH 已配置渠道；长任务后台运行、持久化、宿主重启后从待执行项继续。
- **MCP 服务**（Codex / Antigravity 等支持 MCP 的客户端）：通过 stdio MCP 暴露 `water_check_ttl`、`water_check_audit` 与 `water_check_fingerprint` 工具，在对话里直接调用并显示报告。
- **通用 CLI**（不依赖 DSH）：直接对任意 `baseURL + API Key + model` 发原始 HTTP，支持 `openai-completions`、`openai-responses`（Codex 类）、`anthropic-messages`（Claude Code 类）。Codex / Claude Code / Antigravity 以及任何暴露这三种协议的客户端/中转站都能用同一套检测。

> 边界：只走 OAuth/订阅登录、不暴露 `baseURL + API key` 的托管通道（如 ChatGPT 订阅登录的 Codex）没有可测端点；只要能拿到兼容端点与密钥就能测。

## English quick start

`relay-water-check` (package / plugin id `dsh-water-check`) checks three things a model relay can bend:

1. **Prompt-cache lifetime (TTL)** — independent random prefixes per time point (warm → wait → probe), optional baseline and sliding-renewal checks, reported as `≥ X` or `A–B`.
2. **Billing water / effective multiplier** — input token counts against physical byte ceilings and an optional reference channel, output counts against `max_tokens`, cache double-charge detection, and `claimed multiplier × measured inflation`.
3. **Model fingerprint** — response `model` / `id` envelope across probes, model identity self-report, and tokenizer calibration against an optional reference channel (multiple samples, baseline subtraction, median ratio).

Three entry points share one engine: a DSH plugin (web page + DSH Go native panel), a stdio MCP server (`water_check_ttl`, `water_check_audit`, `water_check_fingerprint`), and a zero-dependency CLI (`node bin/water-check.mjs ttl|audit|fingerprint ...`). Runtime needs Node.js ≥ 22 and no `npm install`; only rebuilding `lib/client.js` from `src/` needs `npm install`.

```bash
# Cache lifetime
WATER_CHECK_API_KEY=sk-xxx node bin/water-check.mjs ttl \
  --protocol openai-completions --base-url https://relay.example.com/v1 \
  --model deepseek-v4.1-flash --points 60,300,900 --renewal

# Billing audit with an official reference channel
WATER_CHECK_API_KEY=sk-relay node bin/water-check.mjs audit \
  --protocol anthropic-messages --base-url https://relay.example.com --model claude-sonnet-4-5 \
  --claimed-multiplier 1.5 --reference-base-url https://api.anthropic.com \
  --reference-model claude-sonnet-4-5 --reference-api-key-env ANTHROPIC_API_KEY

# Model fingerprint
WATER_CHECK_API_KEY=sk-relay node bin/water-check.mjs fingerprint \
  --protocol anthropic-messages --base-url https://relay.example.com --model claude-sonnet-4-5 \
  --reference-base-url https://api.anthropic.com --reference-model claude-sonnet-4-5 \
  --reference-api-key-env ANTHROPIC_API_KEY
```

Exit codes: `audit` 0 clean / 1 suspect / 2 inflated / 3 inconclusive; `fingerprint` 0 match / 1 suspicious / 2 mismatch / 3 inconclusive; `ttl` 0 done; 4 = run failure. The rest of this README is in Chinese; `node bin/water-check.mjs --help` lists every flag.

## 快速开始：克隆后装到自己的客户端

```bash
git clone https://github.com/SpongeXT/relay-water-check.git
cd relay-water-check
```

运行时不需要 `npm install`（`lib/client.js` 已构建并提交，CLI / MCP / DSH 插件都无运行时依赖；只有修改 `src/` 后重新构建才需要 `npm install`）。下面把 `/绝对路径/relay-water-check` 换成你的克隆目录。

| 客户端 | 安装方式 |
|---|---|
| **DSH 桌面版** | 打开 DSH 插件管理器 → 从本地目录安装 → 选择克隆目录 |
| **DSH Web** | `dsh plugin --profile web add "link:/绝对路径/relay-water-check"`，重启 DSH |
| **DSH Go** | 在 App 终端或电脑终端执行 `dsh plugin --profile web add /绝对路径/relay-water-check`，重启引擎 |
| **Codex** | 在 `~/.codex/config.toml` 添加 MCP 配置，指向 `bin/water-check-mcp.mjs`（见下） |
| **Antigravity** | 在 `~/.gemini/config/mcp_config.json` 添加 MCP 配置，指向 `bin/water-check-mcp.mjs`（见下） |
| **Claude Code** | `claude mcp add water-check --env WATER_CHECK_API_KEY=sk-xxx -- node /绝对路径/relay-water-check/bin/water-check-mcp.mjs` |
| **任意终端** | `node bin/water-check.mjs --help`（无需安装） |

## 安装到 DSH

- **桌面版（desktop）**：打开 DSH 的插件管理器，选择从本地目录安装并指向克隆目录（`desktop` profile 由桌面应用独占管理，CLI 无法直接操作）。
- **Web 版（web）**：用 DSH 自带的 CLI 安装，装完重启 DSH：

```bash
dsh plugin --profile web add "link:/绝对路径/relay-water-check"
```

然后打开左侧栏 **水分检测** 或输入框右下角的 **水分检测** 按钮。页面支持切换渠道/模型、选择思考档位（默认自动，优先 `off`）、查看实时进度与历史记录、复制文本报告。

## 安装到 DSH Go（原生界面）

在 DSH Go 的本机引擎终端（或电脑上的 DSH 终端）里把克隆目录装进 App 使用的 `web` profile，装完重启引擎：

```sh
dsh plugin --profile web add "link:/绝对路径/relay-water-check"
```

之后输入框上方会出现「水分检测」状态条，点开是原生面板：选择渠道/模型，发起缓存寿命 TTL、计费审计或模型指纹检测，查看进度、历史与报告，复制或删除记录。高级参数（参考渠道、超时、载荷长度等）仍可通过网页版或 CLI 使用；网页界面在网页版继续照旧显示。

## 在 Codex / Antigravity 中使用（MCP）

Codex 和 Antigravity 没有自定义网页面板接口，通过 MCP 工具接入；界面就是它们自己的对话/工具调用卡片，工具返回完整文本报告。

**Codex**（`~/.codex/config.toml`，或项目 `.codex/config.toml`）：

```toml
[mcp_servers.water_check]
command = "node"
args = ["/绝对路径/relay-water-check/bin/water-check-mcp.mjs"]
env = { WATER_CHECK_API_KEY = "sk-xxx", WATER_CHECK_BASE_URL = "https://relay.example.com/v1", WATER_CHECK_MODEL = "deepseek-v4.1-flash" }
tool_timeout_sec = 1800
```

也可以命令行注册：

```bash
codex mcp add water_check --env WATER_CHECK_API_KEY=sk-xxx --env WATER_CHECK_BASE_URL=https://relay.example.com/v1 --env WATER_CHECK_MODEL=deepseek-v4.1-flash -- node /绝对路径/relay-water-check/bin/water-check-mcp.mjs
```

**Antigravity**（`~/.gemini/config/mcp_config.json`，或工作区 `.agents/mcp_config.json`）：

```json
{
  "mcpServers": {
    "water-check": {
      "command": "node",
      "args": ["/绝对路径/relay-water-check/bin/water-check-mcp.mjs"],
      "env": {
        "WATER_CHECK_API_KEY": "sk-xxx",
        "WATER_CHECK_BASE_URL": "https://relay.example.com/v1",
        "WATER_CHECK_MODEL": "deepseek-v4.1-flash"
      },
      "timeoutSeconds": 1800
    }
  }
}
```

也可以命令行注册：

```bash
agy mcp add -e WATER_CHECK_API_KEY=sk-xxx -e WATER_CHECK_BASE_URL=https://relay.example.com/v1 -e WATER_CHECK_MODEL=deepseek-v4.1-flash water-check -- node /绝对路径/relay-water-check/bin/water-check-mcp.mjs
```

配置后在对话里让 agent 调用 `water_check_ttl`、`water_check_audit` 或 `water_check_fingerprint` 即可；也可以在工具参数里临时传 `baseUrl` / `model` / `protocol` / `apiKeyEnv` 覆盖环境变量。TTL 默认会真实等待约 15 分钟（各时间点并行等待，总耗时≈最大时间点），记得把客户端工具超时调大（上面示例为 30 分钟）或传更短的 `points`。API Key 只从环境变量读取，不会出现在工具参数或输出里。

## 在 Capy 中使用（插件）

仓库里的 `capy-plugin/` 是一个 Capy 插件目录（Agent Plugins 1.1.0 布局）：`plugin.json` + `mcp.json` 把 `bin/water-check-mcp.mjs` 注册为 STDIO MCP 服务，`skills/water-check/SKILL.md` 告诉 Capy 何时调用三个工具，`ui.tsx` 提供一个「当前模型」面板（自动读取当前线程的模型，不需要任何 Key）。

- **从 GitHub 安装**：Settings → MCP & plugins → Add your own → GitHub repository，粘贴 `https://github.com/SpongeXT/relay-water-check/tree/main/capy-plugin`（或直接打开 `https://capy.ai/settings/mcp?github=https://github.com/SpongeXT/relay-water-check/tree/main/capy-plugin`）。
- **当前模型**：安装后线程侧边栏会出现「当前模型」标签页，自动显示当前线程的模型和推理强度，不需要填写任何 Key。这是 Capy 线程记录的声明模型；插件无法读取 Capy 的模型端点或 API Key，所以不能探测 Capy 自己托管的模型。
- **探测中转站**：如果要调用 TTL / 审计 / 指纹工具，在 Settings → MCP & plugins → water-check 服务的 Variables 里设置 `WATER_CHECK_API_KEY` 和 `WATER_CHECK_BASE_URL`（可选 `WATER_CHECK_MODEL`）；模型名也可以由 agent 从当前线程自动传入。不需要 Key 的端点（本地 Ollama 等）传 `noAuth: true` 即可。密钥只保存在 Capy，不会出现在工具输出里。
- **运行位置**：STDIO MCP 服务在 Capy 云机器上运行，所以要在云机器线程里调用这些工具；配对设备上的线程只能使用远程 MCP 服务和 UI 面板。
- **同步源码**：`capy-plugin/` 里的 `bin/` 与 `src/` 是仓库源码的快照，改完 `src/` 后执行 `npm run sync:capy` 重新复制并同步版本号。

## 通用 CLI

需要 Node.js ≥ 22（使用内置 `fetch`），无运行时依赖：

```bash
# 1) 缓存寿命探测（OpenAI Chat Completions 协议）
WATER_CHECK_API_KEY=sk-xxx node bin/water-check.mjs ttl \
  --protocol openai-completions \
  --base-url https://relay.example.com/v1 \
  --model deepseek-v4.1-flash \
  --points 60,300,900 --renewal

# 2) 计费水分审计（Claude Code 类 Anthropic Messages 协议 + 官方参考渠道）
WATER_CHECK_API_KEY=sk-relay node bin/water-check.mjs audit \
  --protocol anthropic-messages \
  --base-url https://relay.example.com \
  --model claude-sonnet-4-5 \
  --claimed-multiplier 1.5 \
  --reference-base-url https://api.anthropic.com \
  --reference-model claude-sonnet-4-5 \
  --reference-api-key-env ANTHROPIC_API_KEY

# 3) Codex 类 Responses 协议
WATER_CHECK_API_KEY=sk-relay node bin/water-check.mjs audit \
  --protocol openai-responses --base-url https://relay.example.com/v1 \
  --model gpt-6.1-sol --sizes 400,2000,8000 --claimed-multiplier 1

# 4) 模型指纹检测（Anthropic Messages 协议 + 官方参考渠道）
WATER_CHECK_API_KEY=sk-relay node bin/water-check.mjs fingerprint \
  --protocol anthropic-messages --base-url https://relay.example.com \
  --model claude-sonnet-4-5 \
  --reference-base-url https://api.anthropic.com \
  --reference-model claude-sonnet-4-5 \
  --reference-api-key-env ANTHROPIC_API_KEY
```

完整参数：`node bin/water-check.mjs --help`。审计退出码：`0` 未见异常、`1` 可疑、`2` 检测到水分、`3` 无法判定、`4` 运行失败；指纹退出码：`0` 指纹一致、`1` 可疑、`2` 指纹不符、`3` 无法判定、`4` 运行失败；加 `--json report.json` 可保存完整任务与结论。

不需要 Key 的端点（本地 Ollama / LM Studio / vLLM 等）加 `--no-auth` 即可，MCP 工具对应传 `noAuth: true`：

```bash
node bin/water-check.mjs fingerprint \
  --base-url http://127.0.0.1:11434/v1 --model qwen3:8b --no-auth
```

### 协议差异与注意点

- **openai-completions**：读取 `prompt_tokens` / `completion_tokens`、`prompt_tokens_details.cached_tokens`（OpenAI 风格）或 `prompt_cache_hit_tokens`（DeepSeek 风格）；自动带 `stream_options.include_usage`，若中转 400 拒绝该参数会自动去掉重试一次；遇到 `max_tokens`/`max_completion_tokens` 兼容性报错也会重试。
- **openai-responses**：`/responses`，读取 `response.completed` 的 `usage.input_tokens` / `input_tokens_details.cached_tokens`。
- **anthropic-messages**：`/v1/messages`，`x-api-key` + `anthropic-version: 2023-06-01`，默认在单个文本块上带 `cache_control: { type: "ephemeral" }`（不带就永远不会缓存）；`input_tokens`、`cache_read_input_tokens`、`cache_creation_input_tokens` 三桶互斥。可用 `--no-anthropic-cache` 关闭。

## 口径说明

### 缓存寿命（TTL）

- 每个时间点使用**独立随机前缀**（nonce + 长英文模板，默认 12,000 字符），并行执行：先同时预热各前缀，再各自等到点复测 1 次，总耗时≈最大时间点。因为各时间点前缀互不相同，早先的命中不会替后面的时间点续命，所以「最后一次命中」与「其后最早一次未命中」构成寿命区间。
- **命中**：`cacheReadTokens > 0` 且（占本次 prompt ≥ 20% 或 ≥ 预热 prompt 的 50%）。
- **基线校验**：预热后 5 秒复测；若不命中，结论为「未观察到缓存命中」，不会误报成「寿命很短」。
- **滑动续期验证**（可选）：同一前缀在第 `a`、`b` 秒各探测一次。两次都命中 → 命中会续期（滑动窗口 ≥ `b − a`）；`a` 命中而 `b` 未命中 → 更像固定 TTL。
- 局限：受上游负载、LRU 淘汰、路由到不同缓存节点影响；结论是实测观察，不是服务承诺。

### 计费水分审计

- **输入探针**：内容类型（英文 / 中文 / 代码 / JSON）× 长度（默认 400 / 2,000 / 8,000 字符），每个 prompt 带随机 nonce，避免缓存干扰。
  - **物理上限** `hardMax = UTF-8 字节数 + 32`：子词/字节级分词器的内容 token 不可能超过字节数。超过即「确定注水」（critical）。
  - **参考区间**：常见 BPE 分词器（DeepSeek / OpenAI / GLM）的宽区间。只有明显超出上限才标记「可疑」，不会把分词器差异当注水。
  - **长度线性**：同内容类型最大与最小长度上报几乎相同（长度涨 2.5 倍而 token 不涨）→「计数与长度无关」，critical。
  - **参考渠道对比**（最强）：选一条同模型官方/可信渠道，用完全相同文本逐条请求，算「目标 / 参考」比值。中位比 > 1.2 且多数探针 > 1.15× → critical。
- **输出探针**：短回复（要求只回 `OK`）与数字列表（1–120）。检查 `max_tokens` 是否被忽略、上报输出 token 是否超过实际收到正文+思考的 UTF-8 字节上限（可能隐藏思考链或虚报输出）。若模型默认不下发思考内容，此条只标「可疑」，不单独定罪。
- **缓存计费核对**：用同一长前缀预热后立即复测。若复测总 prompt（未缓存 + 缓存读 + 缓存写）比首次膨胀 > 1.3× 且缓存读显著 →「缓存命中重复计费」critical；未命中不指控，只提示无法核对。
- **等效倍率**：`标称倍率 × 输入计费膨胀`。膨胀优先用参考渠道实测比值，没有参考渠道时用本地参考区间估算（标注 `heuristic`）。

### 模型指纹检测

- **响应元数据**：核对响应包络里的 `model` 字段是否与请求模型一致（忽略日期/版本后缀与 provider 前缀）；`id` 前缀是否与协议匹配（`chatcmpl-` / `resp_` / `msg_`）；`usage` 字段风格（DeepSeek 的 `prompt_cache_hit_tokens` / OpenAI 的 `prompt_tokens_details` / Anthropic 的 `cache_read_input_tokens`）。`model` 不一致直接判「指纹不符」；多次探针返回的响应 `model` 归一化后不一致会标为可疑（中转可能在多个模型间轮换）；`id` 前缀与 usage 风格只作可疑/提示。DSH 宿主 `ctx.llm` 不暴露原始包络，该通道会标注「未取得响应元数据」，CLI 与 MCP 通道可核对。
- **身份自述**：分别询问「你是哪个模型」与「哪家公司创造了你」，把回复匹配到已知模型家族（Claude / GPT / DeepSeek / Gemini / 通义 / GLM / Llama / Grok / Kimi / 豆包 / 文心 / Mistral / MiniMax / Yi）。自述受系统提示与幻觉影响，只作可疑项，不单独定罪。
- **分词器校准**：发送多段中英混排 + 代码 + 数字的校准文本（默认 3 段、每段 1,200 字符，可用 `--tokenizer-samples` / `tokenizerSamples` 调整）。先发一条极短基线探针测出中转注入的固定开销（system prompt 等），从每段校准文本的 `prompt_tokens` 里扣除后再比较，避免把注入开销误判成换模型。配置参考渠道时对比目标/参考的比值，取多样本中位数，偏离 1 超过 15% 判「指纹不符」；样本间比值波动超过 15% 标为提示、超过 30% 标为可疑（可能改写了 token 计数或路由不稳定）。没有参考渠道时只对照本地宽区间做粗略校验。
- 判定：`match` 指纹一致、`suspicious` 可疑、`mismatch` 指纹不符、`inconclusive` 无法判定。默认 6 次目标请求（2 身份 + 3 分词器样本 + 1 基线；配置参考渠道时再翻倍）。

## 安全与成本

- DSH 插件只开放 loopback 同源路由；POST 需要自定义头 `x-dsh-water-check: 1`，拒绝代理转发头与跨站请求。API Key 由宿主凭据系统解析，页面与报告不读取、不打印。
- 所有探针都会发送**真实计费请求**。默认 TTL（基线 + 1/5/15 分钟）约 8 次请求，并行等待约 15 分钟（各时间点独立前缀同时预热、各自到点复测）；默认审计约 16 次目标请求（配置参考渠道时再增加输入探针数量，不含缓存）；默认指纹检测 6 次目标请求（2 身份 + 3 分词器样本 + 1 基线；配置参考渠道时翻倍）。
- 任务存于 `~/.dsh/dsh-water-check/jobs.json`（可用 `DSH_HOME` 覆盖），最多保留 20 条。

## 开发与验证

```bash
npm install          # 仅 devDependency: esbuild
npm run build        # src/client.mjs -> lib/client.js（DSH ModuleLoader bundle）
npm test             # 构建 + node --test（核心逻辑、审计场景、宿主路由、CLI 端到端、客户端 bundle）
npm run verify       # 包结构 / manifest / bundle 检查
```

目录：

```
lib/index.js              Host 插件入口（路由 + 持久化任务管理器）
lib/client.js             构建产物（不要手改）
src/core/options.mjs      默认值、范围校验、思考档位选择
src/core/catalog.mjs      渠道/模型目录与思考档位解析
src/core/dshgo.mjs        DSH Go 原生状态条、面板、表单动作与视图
src/core/payload.mjs      可复现探针载荷（nonce 模板、内容样例）
src/core/token-estimate.mjs 本地参考区间与物理上限
src/core/probe-call.mjs   通过 ctx.llm 发单次探针
src/core/ttl.mjs          TTL 计划、执行、结论推断
src/core/audit.mjs        审计计划、执行、发现与判定
src/core/fingerprint.mjs  模型指纹计划、执行、家族识别与判定
src/core/report.mjs       文本报告
src/core/jobs.mjs         后台任务、持久化、重启恢复
src/core/routes.mjs       Host 路由
src/core/http.mjs         loopback 安全围栏
src/standalone/transport.mjs 三种协议的原始 HTTP 适配
bin/water-check.mjs       通用 CLI
bin/water-check-mcp.mjs   Codex / Antigravity 等客户端用的 stdio MCP 服务
test/                     单测与端到端测试
```

## License

MIT
