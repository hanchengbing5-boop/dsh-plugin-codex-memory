# dsh-plugin-codex-memory

DeepSeek Harness 的本地跨会话记忆。新对话先获得短摘要，遇到既往决策、项目规范或报错时再检索手册和复盘。两阶段归档在后台执行，运行中的主对话无需为自动写记忆等待模型。

适配版本为 DSH **0.2.2-rc.5 ~ 0.3.0-rc.2** 和随它发布的 Cordis **4.1.0**。Windows 已使用桌面版附带的运行时、隔离配置和本地模拟模型验收。使用其他发行版前应按本页步骤重跑运行时测试。

## 左侧边栏与记忆中心（0.2.2+）

在桌面版或 Web 版启用后，插件会在左侧边栏新增两处原生界面区域：
- **导航栏入口（「记忆」）**：位于「定时任务」旁、「聊天历史」上方（`sidebar.panellist`），支持收起至窄栏与固定/取消固定；点击即可在主视图打开完整的 **记忆中心**。
- **底部实时状态卡**：位于左侧边栏底部「设置」上方（`sidebar.footer.action`），随时展示当前记忆模式（全局+工作区 / 仅全局 / 仅工作区）、手册数、待整合条数与管线健康状态，点击直达记忆中心。

在 **记忆中心** 中可以随时：
- 查看记忆模式、热层 Token 预算进度、后台萃取/整合策略、各会话萃取游标及异常明细；
- 跨作用域实时检索 `MEMORY.md`、历史复盘与技能草稿，点击命中条目直接定位高亮对应行；
- 浏览全局与各工作区的完整 Markdown 文件与 Git 提交日志 / Diff；查看 `MEMORY.md` 或 `memory_summary.md` 全文时可直接悬停删除任意不合适的记忆条，或点「+ 新增条目」往指定章节原地补充；
- 一键触发「立即萃取」「立即整合」或手动「记住一条」。

## 安装与启用

[下载 0.2.5 安装包](https://github.com/hanchengbing5-boop/dsh-plugin-codex-memory/releases/download/v0.2.5/dsh-plugin-codex-memory-0.2.5.tgz) · [MIT 许可证](LICENSE)

**桌面版**打开「插件 → 添加插件」，选择本地安装包，填写 dsh-plugin-codex-memory-0.2.5.tgz 的绝对路径。安装后启用插件并新开会话。桌面版带有指定版本的运行时。先前安装在系统 PATH 上的 dsh 可能是另一版本。

**命令行或 Web**使用版本匹配的 dsh，把下面示例中的路径替换成安装包所在路径。

~~~powershell
$DshCli = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd'
& $DshCli --version
& $DshCli plugin --profile web add 'C:\path\dsh-plugin-codex-memory-0.2.5.tgz'
& $DshCli plugin --profile web list --depth 0
& $DshCli --profile web --dump-config | Select-String 'codex-memory'
~~~

桌面插件启用后，也可以用随应用附带的命令查看 desktop profile 的已安装包。

~~~powershell
& $DshCli plugin --profile desktop list --depth 0
~~~

Profile 覆盖位于 DSH_HOME/profiles/<profile>/cordis.patch.yml。未设置 DSH_HOME 时通常在 ~/.dsh/profiles/<profile>/cordis.patch.yml。安装包会插入 codex-memory 行。把以下覆盖项加入已有 YAML 列表。示例缩短了验收时的等待，日常使用可以省略这些覆盖并采用默认值。

~~~yaml
- id: codex-memory
  config:
    memoryDir: "~/.deepseek-harness/memories"
    scope: both
    summaryMaxTokens: 2500
    idleDelayMs: 5000
    minTurnsToExtract: 2
    consolidateThreshold: 1
    cooldownMs: 0
    enableGitBackup: true
    redactSecrets: true
~~~

从源码构建时也可以不安装 Bundle，直接用绝对路径挂载。先在源码根目录运行 npm ci 和 npm run build。这两种挂载方式各选其一。

~~~yaml
- insert:
    - id: codex-memory
      name: 'C:/path/dsh-plugin-codex-memory/dist/index.js'
      config:
        scope: both
~~~

## 实际接口与适配

| 功能 | 在 0.2.2-rc.5 上核对的接口与实现 |
| --- | --- |
| 入口 | 导出 name、inject、Config 和 apply(ctx, config)。Config 用 Schemastery，内部结构化输入用 Zod。 |
| 模型请求 | systemPrompt.section 的 text 接收 AssembleContext，Agent 扩展提供 agent 和 scope。RC5 会把这类段落持久化成 system/message。插件在 llm/stream 拷贝冻结的请求，通过 ctx.llm.stream 发出补充了 system 字段的副本。原请求不派发，消息数组不改写。 |
| 工具 | ctx.tools.register(defineTool(options)) 返回注销函数。defineTool 接收每个参数的 Schema、返回结构和 render。ToolRunContext.agent 提供调用所属的 Agent。 |
| 状态 | ctx.storageDomain.open(defineDomain(spec)) 取得私有 Domain，通过 table('roots').put 保存游标和状态投影。文件日志协调 Markdown 和游标的提交，用来跨进程恢复，不依赖 Domain 缓存的读写时序。 |
| 会话 | ctx.on('session/event', (session, event) => …) 接收提交后的事件。turn/start 取消等待，turn/end 安排任务，session/disposed 提前检查。事件是 seq、type、data。按 session.eventAt(seq) 和 session.seq 增量读取，只处理子会话自己拥有的事件前缀之后的已结束回合。 |
| 后台模型 | ctx.llm.stream 消费 text-delta、usage 和 finish。未指定路由时先用该会话的路由，缺少会话路由时使用 deepseek-official/deepseek-flash。 |
| 侧边栏 UI | 浏览器端通过 `./client`（`window.__ModuleLoader__.load`）注册 `sidebar.panellist`、`sidebar.footer.action` 与 `main` 面板；宿主端通过可选 `ctx.inject(['webServer'])` 挂载 `/dsh-codex-memory/*` 同源 JSON 接口，无 WebServer 的 CLI 模式自动降级。 |

请求边界的适配保留了用户会话事件的可复放性。带摘要的请求会重新进入一次 DSH 的请求中间件，其适配器仍只接收一次对话调用。若同一 profile 的其他插件在 llm/stream 中执行副作用，应一起验收。模型主动调用检索工具时，DSH 仍按常规记录工具调用和工具结果。

## 目录与处理流程

~~~text
<memoryDir>/
├── global/
│   ├── memory_summary.md
│   ├── MEMORY.md
│   ├── raw_memories.md
│   ├── rollout_summaries/
│   ├── skills/
│   └── .archive/
├── workspaces/<canonicalPathHash>/   # 每个目录采用同样的结构
├── .internal/                        # 私有游标、提交日志
└── .git/                             # 启用 Git 快照后创建
~~~

- **摘要**包含固定的四节。插件按节确定性裁剪，优先保留各节关键条目，再按顺序补充，超限附提示。默认 2500 是全局和项目合并后的估算预算，包含注入标签和指引。使用保守的字符与 CJK 权重，实际账单以供应商计量为准。人工编辑的摘要也会在读取时应用这一预算。
- **第一阶段**从游标起按顺序分批收集已结束回合。略去系统事件、非用户输入、推理片段及本插件的检索回声。长工具输出脱敏后保留头尾。模型产出的复盘、证据和待整理条目写入 Markdown，候选技能只作为可读草稿保存。both 模式下，项目复盘保存在本项目中，全局仅收录模型标为明确跨项目的高置信偏好。scope 设为 global 时，所有来源都会归入全局。
- **第二阶段**从 0.2.0 起采用增量整合。每批最多 48 条，按约 19000 个估算 token 切分原始材料。模型只接收本批、摘要、标题及最多 24 条相关旧记录（正文与标题预算约 5000 个估算 token）。它返回分组、去重或纠正建议和短摘要。本地代码生成单行 Markdown、多来源引用、日期、置信度和索引。
- **保护旧记录**只接受有 Supersedes 证据且能对应到旧内容或指纹的替换。0.2.1 支持对常见中文礼貌用语、回答方式和句末标点做归一化，再核对完整规则。涉及明确纠正的条目单独处理。无法核实的替换或去重建议保留原记录，并另存新笔记原文。只有明确处理的原始 ID 才出队，模型漏掉的条目和来源不可读的笔记留在队列中。每批在 .archive 下生成同名的 Markdown 原文和 JSON 凭据，记录原始 ID 与结果指纹，支持逐条复核。保留 0.1.x 的文档格式、游标和 Git 历史，旧版无凭据的归档无需迁移。
- **预算与重试**手册读写上限统一为 4 MiB，摘要为 48 KiB。触及模型输出上限时下次批量减半，单条仍超限或同批连续三次非暂时性失败后暂停。网络超时等暂时性故障使用退避重试。用 /codex-memory status 查看暂停原因，检查对应文件后用 /codex-memory consolidate 手动重试。成功出队后解除暂停，队列处理完后恢复正常批量。大文件升级后请使用 0.2.0 或更高版本继续处理。
- **提交与恢复**在短持锁区间重读游标与已有文件，模型请求在锁外等待。使用带心跳的文件锁、同目录临时文件和可重放的提交日志。提交途中退出后，下次打开会重放已准备的内容。后台失败使用指数退避，pending 原文可审阅。后台可处理当前宿主已打开或恢复的会话，不会启动批量扫历史聊天。
- **隔离与脱敏**工作区按 DSH 会话头的根目录绝对路径区分，Windows 忽略大小写。模型检索仅访问本会话可见的全局和当前项目 Markdown。拒绝绝对路径、越界和存储目录中的链接。后台按模式掩码常见密钥、Bearer、JWT、私钥和连接串密码。自定义格式可在配置中补充。选用远程模型时，脱敏后的萃取素材、整合输入和召回摘要会发往对应模型。

## 配置

| 字段 | 默认值与作用 |
| --- | --- |
| memoryDir | ~/.deepseek-harness/memories |
| scope | both。也可选 global 或 workspace。 |
| summaryMaxTokens | 900（0.2.3 起下调默认值，自动剥离热层溯源标签）。允许 200–2500。 |
| dynamicRecallMaxTokens / dynamicRecallLimit | 350 / 3。按当前用户消息关键词从 `MEMORY.md` 动态召回 Top-K 相关条目；设为 0 可关闭。 |
| pinSessionSummary | true。同一会话内锁定热层摘要前缀，并将记忆追加到静态系统提示词末尾以保护 Prefix Cache。 |
| idleDelayMs / minTurnsToExtract | 60000 毫秒 / 2 个有效完成回合。 |
| consolidateThreshold | 3 条未整合的条目。 |
| cooldownMs / maxConsolidateIntervalMs | 600000 / 86400000 毫秒。手动整合可越过阈值和冷却。 |
| requestTimeoutMs | 120000 毫秒。 |
| extractModel / consolidateModel | 可独立设置 provider、model、reasoningEffort，或用 baseURL、model 与 apiKeyEnv。DSH 萃取默认 off 和 8192 输出预算，整合默认 low 和 24000。 |
| enableGitBackup | true。需要 Git 在 DSH 进程的 PATH 中。 |
| redactSecrets / extraRedactionPatterns | true / []。额外规则为 JavaScript 正则字符串，避免使用耗时的嵌套量词。 |
| debug | false。开启后将简要的已脱敏后台诊断写入宿主日志。 |

OpenAI-Compatible 路由示例。密钥仍由环境变量读取。使用原生 DSH 路由时，只填写实际已配置的 provider 和 model。

reasoningEffort 可选 off、low、high 和 max。原生 DSH 路由拒绝默认档位时，按目录能力选用替代档位或模型默认值。显式设置的档位若不受支持，会显示具体错误。OpenAI-Compatible 路由只在显式配置时发送 reasoning_effort，请按该端点支持的取值配置。

~~~yaml
- id: codex-memory
  config:
    extractModel:
      baseURL: "http://127.0.0.1:11434/v1"
      model: "your-extraction-model"
    consolidateModel:
      provider: "your-configured-provider"
      model: "your-consolidation-model"
~~~

## 交互与验收

1. 新开会话，连续提交两条可以复用的测试偏好或项目约定，等各轮正常结束。用与实际偏好无关的测试标记便于识别。默认在最近一轮结束后等待 60 秒，也可运行 /codex-memory extract 排队。
2. 输入 /codex-memory status 查看上次萃取、未整合数量和错误。若阈值未到，输入 /codex-memory consolidate 手动安排整合。
3. 到记忆目录查看 rollout_summaries、MEMORY.md、memory_summary.md 和 .archive。全局示例可运行 /codex-memory remember --global 默认用中文回答，直接写入高优先级待整理条目。
4. 新开一个未见过测试标记的会话，询问上次保存了什么。若要核对出处，要求使用 memory_search 和 memory_read。返回的行号按 Markdown 文件里的实际行号计。
5. Git 已启用时，输入 /codex-memory log 或 /codex-memory diff 查看快照。需要回滚时，先退出 DSH，再从仓库中选择已知正常的一次提交恢复手册和摘要，保留游标避免重新学习废弃事项。

~~~powershell
$MemoryRoot = Join-Path $env:USERPROFILE '.deepseek-harness\memories'
git -C $MemoryRoot log -5 --oneline
git -C $MemoryRoot restore --source <commit-id> -- global/MEMORY.md global/memory_summary.md
~~~

热层支持直接手改，下一次发请求会读取最新保存版本。会被后台学习长期引用的手改内容放到 MEMORY.md。手改 raw_memories.md 时保留每条记录头上的 raw 标记和 source。后台提交前会检查这些文件是否被编辑，并在发现冲突时重试该批次。

## 排障

| 表现 | 检查项 |
| --- | --- |
| 显示已安装但工具不可用 | 核对正在运行的 profile 和版本。插件列表证明安装状态。插件启用和新会话中的 memory_search 能力证明宿主已加载。若另一套记忆插件注册了同名工具，先在该 profile 中停用旧插件。 |
| 第一个会话还没生成记忆 | 等有效回合达到阈值和空闲计时。CLI headless 是一次性进程，退出前通常没有完整的后台空闲窗口。持续运行的桌面版或 Web 是自动沉淀的目标入口。 |
| 手册迟迟未更新 | 查看 /codex-memory status 的最近错误。检查模型路由、密钥环境变量、JSON 和来源校验。需要提前重新运行时使用 /codex-memory consolidate。 |
| Git 提交失败 | 检查 Git PATH 与路径权限。手册写入先完成，后台稍后重试快照。日志中只应看到记忆库内受管理的 Markdown。 |
| 提示文件在中断期间被编辑 | 先关闭所有使用同一记忆目录的 DSH，复制整个记忆目录作为备份。比较 .internal/pending.json 中的目标和当前文件，恢复冲突文件到提交前或提交后的已知版本，再启动以重放。 |
| 过长手册或条目被拒绝 | 查看最近错误。压缩或分主题整理过长已有手册，保留历史来源。批处理为模型输入和本地文件设了大小上限。 |

## 从源码验证

~~~powershell
npm ci
npm run typecheck
npm test
npm run build
npm run test:runtime
npm pack
~~~

运行时测试默认寻找 Windows 桌面版安装路径，也可通过 DSH_DESKTOP_EXE 显式指定。设置 DSH_MEMORY_TEST_TARBALL 可在隔离 profile 中先安装指定 tgz，检查 plugin list，然后再运行相同的双阶段和跨会话验收。默认验收使用临时目录、合成内容和监听 127.0.0.1 的模拟模型。设置 DSH_MEMORY_LIVE=1 并提供有效 DEEPSEEK_API_KEY，会把合成内容发给 DeepSeek 官方接口，验证萃取实际生成复盘和待整合 Markdown。单元测试还覆盖 Windows 路径、并发追加、提交恢复、Git、脱敏、截断诊断、推理档位和 OpenAI-Compatible 路由。

参考 [DSH 0.2.2-rc.5 的代码](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.2.2-rc.5)、[DSH 的系统提示接口](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/core/system-prompt/src/index.ts) 和 [Codex 跨会话记忆说明](https://learn.chatgpt.com/docs/customization/memories)。
