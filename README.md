# dsh-research-forge

面向**机械震颤、无损检测 AI、数字生命**及跨学科科研工作流的 **DeepSeek Harness (DSH)** 原生宿主插件，提供 9 个科研工具、系统提示词规范及持久化目标自动续跑守卫。

## 安装

需要 Node.js 20 或更高版本，以及与 `engines.dsh` 兼容的 DSH 宿主：

```bash
npm install dsh-research-forge
```

在 DSH profile 中启用插件的 bundle patch（`cordis.patch.yml`）后，宿主会加载根入口 `dsh-research-forge`，自动注册工具、系统提示词和 `agent/turn-stopping` 守卫。

## 核心能力

1. **持久化目标与严格盲评自治闭环（基于 DSH `agent/turn-stopping` 钩子）**
   - `research_goal_start`：立项持久化科研目标（如“写出论文初稿且内部盲评 >= 80 分”）。
   - `research_goal_review`：五大维度 100 分制审稿人盲评；若存在数据泄露、编造指标、公式与代码不符等**硬伤（criticalFlaws）**，总分自动封顶 72 分，杜绝带病过关。
   - `research_goal_status`：查看、记录里程碑、暂停、恢复或正式结项（未达标时硬性拒绝结项）。
   - `research_goal_usage`：累加当前活跃目标的 token/cost 用量并返回剩余预算；仅 `active` 目标可用，用量必须为非负有限数。
   - **自动续跑守卫**：在目标达标前，只要智能体试图结束回合或中途停下问意见，插件会在 `agent/turn-stopping` 阶段自动通过 `agent.steer()` 注入下一轮修订指令，持续推进直至达标（随时支持用户在界面点击 Stop 手动中止）。
   - **预算与失败保护**：自动续跑不是无限循环。迭代、时长、token 或 cost 预算耗尽后，目标会进入 `max_iterations_reached` 或带具体原因的 `paused`；连续 `steer` 失败达到阈值也会触发熔断暂停，失败调用不会消耗续跑轮次。
2. **工科 AI 论文防灌水与数据泄露审计**
   - `research_audit_paper`：基于结构化枚举与布尔值执行确定性审计，强制提取物理工况、数据划分、跨工况验证、统计显著性与代码一致性；所有发现均输出 `findings` 并引用可复核证据，评分明确标为启发式。
3. **跨学科底层数学骨架迁移**
   - `research_cross_analogy`：打通机械震颤（非线性动力学/分岔）、无损检测 AI（逆问题/稀疏弱信号）与数字生命（复杂系统/自组织涌现）之间的结构类比与检索词生成；无关键词命中时返回 `status="no_match"` 与空 `matchedBridges`，不再默认铺开全部骨架。
4. **本地实验追踪、私有阴性结果库与假设演化树**
   - `research_lab_log`：自动采集 Git commit/diff 快照、运行时环境与产物 SHA256，记录成功实验、阴性结果（Negative Results）与意外涌现；不再持久化绝对工作目录。
   - `research_lab_query`：跨实验、失败库、论文审计、假设与类比记录检索。
   - `research_hypothesis_upsert`：追踪假设演化状态（`proposed` → `testing` → `supported` / `refuted` / `pivoted`）。

### 9 个工具清单

| 工具 | 用途 |
| --- | --- |
| `research_goal_start` | 创建并激活持久化科研目标与预算 |
| `research_goal_review` | 执行严格内部盲评并绑定交付物哈希 |
| `research_goal_status` | 查询、里程碑、暂停、恢复与结项 |
| `research_goal_usage` | 累加 token/cost 并返回剩余预算 |
| `research_audit_paper` | 论文防灌水、数据泄露与可复现性审计 |
| `research_cross_analogy` | 跨学科数学骨架迁移与检索词生成 |
| `research_lab_log` | 记录实验、阴性结果、Git 与产物溯源 |
| `research_lab_query` | 检索项目库与可选全局库 |
| `research_hypothesis_upsert` | 维护假设演化与关联记录 |

## 实验记录与产物溯源字段

`research_lab_log` 除实验标题、工况、超参、指标与复盘结论外，还会写入以下结构化字段：

- `git`：非 Git 仓库或找不到 `git` 时为 `null`；否则包含完整 HEAD SHA `headSha`（40 位）、短 SHA `shortSha`、兼容字段 `commit`（等于 `headSha`）、`branch`、`dirty`、`stagedDiffStat`、`unstagedDiffStat`、`untrackedFiles`，以及 `stagedFileCount`、`unstagedFileCount`、`untrackedFileCount`。所有 diff 命令均禁用外部 diff 与 textconv。
- `environment`：仅包含 `nodeVersion`、`platform`、`arch`、布尔值 `ci` 与 ISO 时间戳 `recordedAt`，不记录用户名、主机名或绝对路径。
- `artifactPaths`：优先保存规范化后的项目相对路径；绝对输入路径不会持久化。
- `artifacts`：逐个产物解析 realpath 并校验仍在项目根目录内后，通过打开文件、fstat 复核 inode/dev 并从同一文件描述符流式生成；items 包含项目相对路径 `relativePath`、`sha256` 与 `sizeBytes`，不保存绝对 `inputPath`。
- `projectRoot`：仅保存当前工作目录的 basename，用于人类可读识别；记录中不再保存绝对 `cwd` 字段。

产物路径相对当前工作目录解析，也允许项目内的绝对路径。缺失产物返回 `ARTIFACT_NOT_FOUND`，目录等非普通文件返回 `ARTIFACT_NOT_FILE`，绝对路径或符号链接/junction 解析后越出项目根目录时返回 `ARTIFACT_OUTSIDE_PROJECT`，读取或哈希失败返回 `ARTIFACT_READ_FAILED`。工具层会把这些错误转换为包含稳定错误码的可读 `content`，且不会写入半成品实验记录。

## 论文审计工具参数与输出

`research_audit_paper` 不再通过自由文本关键词猜测数据泄露。调用方必须先提取结构化字段，确定性规则只读取枚举、布尔值与空文本；证据用于追溯，不参与规则触发。

| 参数 | 类型 / 枚举 | 说明 |
| --- | --- | --- |
| `title` | string，必填 | 论文标题 |
| `domain` | `mechanical-vibration` / `ndt-ai` / `digital-life` / `engineering-ai` / `interdisciplinary` / `other` | 研究领域 |
| `physicalConditions` | string，必填 | 采样率、转速/载荷、传感器、材料、SNR、边界条件等；空白会触发 `PHYSICAL_CONDITIONS_MISSING` |
| `splitStrategy` | `group-by-subject` / `group-by-device` / `time-based` / `random-window` / `random-iid` / `unknown`，必填 | 数据划分策略；只有 `random-window` 会触发数据泄露 critical 规则 |
| `crossConditionTested` | boolean 或 null | 是否跨工况验证；`false` 触发 `CROSS_CONDITION_MISSING` |
| `statisticalTestPresent` | boolean 或 null | 是否有统计检验；`false` 触发 `STATISTICAL_TEST_MISSING` |
| `codeAvailability` | `verified` / `available` / `mismatch` / `none` / `unknown` | 代码状态；`mismatch` 为 critical，`none` 为 medium，`unknown` 为 low |
| `evidence` | array | 证据列表，items 必须包含 `claim`、`source`、`locator`、`quote`、`confidence`；`confidence` 为 `low` / `medium` / `high` |
| `customRedFlags` | string[] | 调用方模型判断的额外硬伤，统一输出为 `high`、`rule="model"` 的 `CUSTOM_RED_FLAG` |
| `claimedMetrics` / `notes` / `datasetInfo` / `physicsPriorUsage` / `authorsOrVenue` / `hypothesisId` | string | 保留的文本与关联字段 |

确定性发现建议把 `evidence[].claim` 直接写为对应 finding code（如 `DATA_LEAKAGE_WINDOW_RANDOM`、`CODE_PAPER_MISMATCH`），也可使用明确的数据泄露、代码不一致等等义表述。关联时先使用 finding code 精确匹配；自由文本仅做去空白、折叠连续空白与大小写规范化后的精确匹配，不使用子串匹配，因此 `No data leakage` 不会被关联为泄露证据。`findings[].evidence` 保存传入 `evidence` 数组的索引。

审计记录持久化以下结构化字段：

- `findings[]`：`code`、`severity`（`critical` / `high` / `medium` / `low` / `info`）、`message`、`evidence`、`confidence`、`rule`（`deterministic` / `model`）。
- `evidence[]`：原始证据对象，包含来源与可复核定位。
- `credibilityScore`：保留的 0-100 启发式评分；`scoreDisclaimer` 明确其仅用于初筛，不构成同行评审结论。
- `redFlags` / `warnings` / `verdict`：兼容字段，分别由 findings 汇总。

critical 发现若没有对应证据，会自动降级为 `high`，并在 `message` 中追加“待证据确认”；有对应证据时才保持 `critical`。Markdown 报告以表格展示 `code`、`severity`、`confidence`、`rule`、`message` 以及证据的 `source` 与 `locator`。

## 输入边界与错误处理

所有工具在 DSH schema 的类型校验之外，还会在执行入口强制执行长度、数组数量、枚举与记录 ID 边界。超限或非法枚举会返回宿主 `ToolArgsError`（`INVALID_ARGS`），不会静默截断；core 直接调用对应校验函数时抛出 `ValidationError`（`INVALID_INPUT`），并携带 `field` 与 `reason`。

| 工具 | 主要输入边界 |
| --- | --- |
| `research_goal_start` | `title` ≤ 200；`objective` ≤ 5000；`deliverablePath` ≤ 4096；`checklist` ≤ 100 项且每项 ≤ 500；`domain` 为枚举 |
| `research_goal_review` | `summary` ≤ 5000；`criticalFlaws` / `requiredFixes` / `strengths` 各 ≤ 100 项且每项 ≤ 1000；`deliverableVersion` ≤ 100 |
| `research_goal_status` | `checkpointNote` ≤ 5000；`completedChecklistItems` ≤ 100 项且每项 ≤ 500；`action` 为 get/list/checkpoint/complete/pause/resume/cancel 枚举 |
| `research_audit_paper` | `title` ≤ 300；`authorsOrVenue` ≤ 500；`physicalConditions` ≤ 5000；`claimedMetrics` ≤ 2000；`notes` ≤ 10000；`customRedFlags` ≤ 50 项且每项 ≤ 1000；`evidence` ≤ 50 项，且 `claim` / `source` / `locator` / `quote` 分别 ≤ 2000 / 500 / 500 / 5000；`splitStrategy` / `codeAvailability` 为枚举；两个可空布尔字段只接受 boolean/null |
| `research_cross_analogy` | `problemStatement` ≤ 5000；`mathAbstraction` ≤ 2000；`customHypothesis` ≤ 5000；`sourceDomain` / `targetDomain` 为枚举 |
| `research_lab_log` | `title` ≤ 300；`conditions` / `hyperparameters` / `metrics` / `lessonLearned` 各 ≤ 10000；`artifactPaths` ≤ 100 项且每项 ≤ 4096；`outcome` / `domain` 为枚举 |
| `research_lab_query` | `query` ≤ 1000；`limit` 为 1-50 的整数；`collection` / `domain` / `outcome` 为枚举 |
| `research_hypothesis_upsert` | `title` ≤ 1000；`evidenceNote` ≤ 5000；`status` / `domain` 为枚举；`linkedAuditIds` / `linkedExperimentIds` 各 ≤ 100 项且每项必须是合法记录 ID |
| `research_goal_usage` | `note` ≤ 1000 |

通用研究领域枚举为 `mechanical-vibration` / `ndt-ai` / `digital-life` / `engineering-ai` / `interdisciplinary` / `other`；实验 `outcome` 为 `success` / `negative` / `inconclusive` / `emergent`。记录 ID 仅允许 1-128 个字母、数字、下划线或连字符。存储、产物、目标错误及插件 logger 输出会统一将用户主目录路径脱敏为 `~`，避免在错误消息中重复泄露完整路径。

## 自动续跑预算与失败保护

`research_goal_start` 支持以下预算参数。`maxTokens`、`maxDurationMs`、`maxCost` 允许 `0`，表示不限；`maxIterations`、`maxSteerFailures` 不允许 `0`。所有参数必须为有限数，迭代与失败阈值还必须为整数。

| 参数 | 默认值 | 说明 |
| --- | ---: | --- |
| `maxIterations` | 30 | 最大自动续跑轮次，范围 1-200，不允许 `0` |
| `maxTokens` | 200000 | 累计 token 上限；`0` 表示不限 |
| `maxDurationMs` | 86400000 | 最长运行时间（24 小时）；`0` 表示不限 |
| `maxCost` | 0 | 累计 cost 上限；`0` 表示不限 |
| `maxSteerFailures` | 3 | 连续 `steer` 失败熔断阈值，范围 1-20，不允许 `0` |

- 每次模型调用后调用 `research_goal_usage`，传入本次 `tokens`、`cost` 和可选 `note`。工具会持久化累计用量并返回迭代、时长、token、cost 的剩余预算。
- 守卫按 `maxIterations` → `maxDurationMs` → `maxTokens` → `maxCost` 的顺序检查。迭代上限到达后进入终态 `max_iterations_reached`；其他预算耗尽后进入 `paused`，并记录 `pauseReason` 为 `maxDurationMs`、`maxTokens` 或 `maxCost`。
- `agent.steer()` 成功后才增加 `steerCount` 并更新 `lastSteerAt`。失败会增加 `consecutiveSteerFailures`，但不增加 `steerCount`；连续失败达到阈值后以 `pauseReason="steer_failures"` 暂停。一次成功 steer 会清零连续失败计数。

## 宿主无关 core

`dsh-research-forge/core` 只导出存储、目标引擎、审计、类比、产物溯源、Git 探测、校验与错误处理等宿主无关能力，不导入任何 `@deepseek-ai/dsh-*` 包，可在普通 Node.js 脚本或测试中独立使用：

```js
import * as core from 'dsh-research-forge/core';

const dataDir = core.storage.resolveGlobalDataDir();
const goalEngine = core['goal-engine'];
const { assertText } = core.validation;

assertText('论文初稿', 'title', { max: 200 });
console.log(dataDir, typeof goalEngine.checkGoalBudget);
```

根入口 `dsh-research-forge` 仍导出 DSH 插件契约 `name`、`inject` 和 `apply`。

## 数据存储位置

- **项目库（默认）**：当前工作目录是有效目录时，自动保存在 `<工作目录>/.research-forge/` 下，同时生成 `.json` 结构化数据与 `.md` 人类可读报告。插件只维护项目 `.git/info/exclude`，不修改用户 `.gitignore`。
- **全局库**：设置 `DSH_RESEARCH_FORGE_DATA` 可覆盖全局数据目录；未设置时使用用户目录下的 `~/.dsh-research-forge/data/`（Windows 为 `%USERPROFILE%\.dsh-research-forge\data\`）。环境变量在调用时读取，修改后对新操作生效。
- **旧目录条件回退**：仅在 Windows 上，当默认全局目录不存在且旧目录 `E:\dsh-research-forge\data` 确实是目录时，才回退到旧目录，用于读取历史数据；默认目录已存在或旧路径是文件时不会回退。
- **活跃目标索引**：`active-goals.json` 保存在上述全局库中，支持跨会话与重启恢复。旧 `GLOBAL_DATA_DIR` 导出仅作兼容，新代码应使用 `resolveGlobalDataDir()`。
- **会话隔离**：review/usage/status 的变更动作在显式 `goalId` 和自动查找时都要求 `goal.sessionId` 与当前会话一致；提供 `sessionId` 时不会回退到共享 cwd。core 在 per-goal 锁内重载最新记录后再次复验会话，旧目标 `sessionId` 为空时由第一个成功变更在锁内绑定，并发会话不能重复绑定。
- **链接防护**：vault 根、collection 目录和单条记录文件都不允许是 symlink/junction/reparse point；listRecords 同样逐文件校验。
- **`research_lab_query` 范围**：默认只查当前项目库；只有显式传入 `includeGlobal: true` 时，才额外扫描全局库。没有有效项目工作目录时，项目库回退为全局库。

## 安全边界与残余风险

- 单目标 read-modify-write 使用 per-goal 文件锁；跨进程 stale lock 由独立 `${lockPath}.reap` 锁串行回收。reaper 获取独立锁后重读 owner，确认仍是同一 dead owner token 才原子 rename 到唯一 quarantine；token 不一致不会 rename，若异常换锁导致误移且原位为空则尝试恢复。owner 记录 PID、hostname、token 与进程启动时间。
- JSON/Markdown 保存先备份旧 Markdown，先写 MD 再写 JSON；JSON 失败时恢复旧 MD。若回滚本身也失败，会保留原始写错误并将回滚异常挂到 `cause`，需要人工检查两文件一致性。
- Git 快照所有调用使用 `-c core.fsmonitor=false -c core.untrackedCache=false` 与 `GIT_OPTIONAL_LOCKS=0`，避免执行 fsmonitor hook 并减少索引写入。
- 已校验的持久化预算、用量、计数与时间字段若存在非法值，统一抛 `INVALID_GOAL_BUDGET`，不会静默保留或强制转换。`minReviewScore` 会钳制到 0-100 并保留 0；`maxIterations` 必须为 1-200 整数。`deliverablePath` 在创建时相对 `goal.cwd` 解析为规范化绝对路径。旧目标读取时只在内存中补默认值，不写盘；下一次 review/usage/checkpoint/transition 在 per-goal 锁内随正常变更持久化。
- **无法完全消除的 TOCTOU 窗口**：交付物哈希在打开前后均执行 lstat，并用 fstat 校验同一 fd 的 dev/ino；读取完成后再次 lstat，确认路径仍是同一普通文件，同时用读取前后 fstat 的 size 与实际流式字节数确认 size/hash 来自同一文件。身份变化或读取中截断/追加会抛 `DELIVERABLE_CHANGED_DURING_READ`。本地攻击者仍可能进行同 inode、同 size 的内容改写，或在校验与后续读取/rename 之间替换祖先目录；这不是内核级 openat2/文件句柄绑定。高威胁环境应使用不可被攻击者修改的目录、OS 权限控制及外部签名。
- dev/ino 身份复核在所有平台执行，不依赖 Windows 分支；平台缺少 `O_NOFOLLOW` 时同样通过打开前后 lstat + fstat 复核。链接测试在系统禁止创建 symlink 时会跳过，Windows junction 测试仍会运行。

## 典型触发话术（直接在 DSH 对话框使用）

- **持久化盲评写论文**：
  > 启动持久化科研目标：基于当前目录的实验数据写出《射线焊缝微小裂纹识别》论文初稿到 `draft.md`，要求内部盲评 >= 80 分且零硬伤，未达标前不要停下问我意见。
- **论文防灌水审计**：
  > 用 `research_audit_paper` 审计这篇轴承故障诊断论文，重点查有没有滑窗数据泄露和跨转速验证。
- **跨学科找创新点**：
  > 用 `research_cross_analogy` 把“切削颤振早期失稳预警”映射到数字生命和无损检测领域，找可迁移的数学指标。
- **沉淀与反查失败实验**：
  > 把刚才低信噪比下 VMD 参数发散的失败实验记进私有失败库（`research_lab_log`）。

## 开发与发布检查

```bash
npm ci
npm run lint
npm test
npm run test:coverage
npm run check:syntax
npm pack --dry-run
```

CI 在 Ubuntu 与 Windows（`windows-latest`）的 Node.js 20 和 22 matrix 上执行安装、lint、测试、语法检查和 npm 打包 dry-run。
