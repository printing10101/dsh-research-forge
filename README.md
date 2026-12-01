# dsh-research-forge

面向**机械震颤、无损检测 AI、数字生命**及跨学科科研工作流的 **DeepSeek Harness (DSH)** 原生宿主插件，提供 16 个科研工具、系统提示词规范及持久化目标自动续跑守卫。

## 一眼看懂：它会读你的代码，而不是听你说

`research_leakage_scan` 对 Python 机器学习代码做 **AST 静态分析**，抓出让指标虚高的评估泄露。不靠模型自述，同一份代码永远得到同一份结果，每条发现都带 `file:line`、代码片段、原因与修复。

对 [examples/leaky_bearing_pipeline.py](examples/leaky_bearing_pipeline.py)（一个典型的轴承诊断脚本）扫描的真实输出（节选）：

```
## 🔬 数据泄露扫描 · 2 个文件 · 🔴 存在致命泄露风险：当前测试指标不可信

**问题 7 处**（critical 3 / high 2 / medium 1 / low 1） · **防护到位 3 项** · 扫描耗时 0.3s

| 级别 | 规则 | 位置 | 详情 |
|---|---|---|---|
| 🔴 critical | `PREPROCESS_FIT_BEFORE_SPLIT` | `examples/leaky_bearing_pipeline.py:18` | StandardScaler.fit_transform(...) 作用于 X，在第 18 行；划分在第 22 行 |
| 🔴 critical | `WINDOW_SPLIT_WITHOUT_GROUPS` | `examples/leaky_bearing_pipeline.py:22` | 滑窗后随机划分，相邻窗口跨训练/测试集 |
| 🔴 critical | `OVERLAPPING_WINDOWS_RANDOM_SPLIT` | `examples/leaky_bearing_pipeline.py:22` | window=1024, stride=512，相邻窗口重叠 50% |
| 🟠 high | `GROUP_KEY_PRESENT_BUT_UNGROUPED_SPLIT` | `examples/leaky_bearing_pipeline.py:22` | 疑似分组标识：bearing_id |
| 🟠 high | `TEST_SET_RESPLIT_OR_ALIAS` | `examples/leaky_bearing_pipeline.py:30` | X_val = X_test |
| 🟡 medium | `TUNING_ON_TEST` | `examples/leaky_bearing_pipeline.py:27` | 循环第 25–28 行内对测试集评估 1 次 |
| 🔵 low | `NO_RANDOM_STATE` | `examples/leaky_bearing_pipeline.py:22` | 划分未固定 random_state，结果不可复现 |

**2. 🔴 `WINDOW_SPLIT_WITHOUT_GROUPS`** · `examples/leaky_bearing_pipeline.py:22`
    X_train, X_test, y_train, y_test = train_test_split(X, y, test_size=0.2)
        ↳ L13: return np.lib.stride_tricks.sliding_window_view(signal, window)[::stride]
- 为什么是问题：同一根信号被切成重叠或相邻窗口后，训练集与测试集会共享同一段原始波形……测试指标严重虚高。
- 修复：按试件/文件/工况分组划分：GroupShuffleSplit 或 train_test_split(..., groups=file_ids)；划分完成后再滑窗。
```

同一次扫描里，[examples/clean_group_pipeline.py](examples/clean_group_pipeline.py)（GroupShuffleSplit + Pipeline + 非重叠窗口）零误报，并列出 3 项"防护到位"。

为什么需要它：MICCAI 2026 的复现研究靠 AI 做代码审查才抓到 CV 外做特征选择、scaler 在全量数据上 fit；AI Scientist v2 的一篇论文训练/测试重叠 57%，人类审稿人读稿子没发现，作者读代码才发现。**泄露藏在代码里，不在稿子里。** 审稿助手再多，没有一个在读代码。

不装 DSH 也能用：

```bash
git clone https://github.com/printing10101/dsh-research-forge.git
cd dsh-research-forge && npm ci
node scripts/scan-dir.mjs . examples            # 扫任意目录，输出 Markdown 报告
```

## 安装

需要 Node.js 20 或更高版本，以及与 `engines.dsh` 兼容的 DSH 宿主（`>=0.2.1-rc.2 <0.3.0-0`）。

**安装（GitHub 直装，未发布到 npm）**：在 DSH「插件」页面选择从 GitHub 安装，填入

```
github:printing10101/dsh-research-forge
```

或在 DSH profile 目录下执行同一条命令 `dsh plugin install github:printing10101/dsh-research-forge`。

从源码开发：

```bash
git clone https://github.com/printing10101/dsh-research-forge.git
cd dsh-research-forge && npm ci && npm test
```

安装后在 DSH profile 中启用插件的 bundle patch（`cordis.patch.yml`），宿主会加载根入口 `dsh-research-forge`，自动注册工具、系统提示词和 `agent/turn-stopping` 守卫。

## 核心能力

1. **持久化目标与严格盲评自治闭环（基于 DSH `agent/turn-stopping` 钩子）**
   - `research_goal_start`：立项持久化科研目标（如“写出论文初稿且内部盲评 >= 80 分”）。
   - `research_goal_review`：五大维度 100 分制审稿人盲评；若存在数据泄露、编造指标、公式与代码不符等**硬伤（criticalFlaws）**，总分自动封顶 72 分，杜绝带病过关。
   - `research_goal_status`：查看、记录里程碑、暂停、恢复或正式结项（未达标时硬性拒绝结项）。
   - `research_goal_usage`：累加当前活跃目标的 token/cost 用量并返回剩余预算；仅 `active` 目标可用，用量必须为非负有限数。
   - **自动续跑守卫**：在目标达标前，只要智能体试图结束回合或中途停下问意见，插件会在 `agent/turn-stopping` 阶段自动通过 `agent.steer()` 注入下一轮修订指令，持续推进直至达标（随时支持用户在界面点击 Stop 手动中止）。
   - **预算与失败保护**：自动续跑不是无限循环。迭代、时长、token 或 cost 预算耗尽后，目标会进入 `max_iterations_reached` 或带具体原因的 `paused`；连续 `steer` 失败达到阈值也会触发熔断暂停，失败调用不会消耗续跑轮次。
   - **与 DSH 内置 `create_goal` 的桥接**：模型若调用了内置目标而不是 `research_goal_start`，插件会在 `agent/turn-stopping` 时通过宿主 `goals` 服务读取该原生目标（`phase === "active"`），自动镜像为持久化科研目标（`source: "dsh-native-goal"`，记录 `nativeGoal.id/revision`），随后盲评门禁、预算熔断与项目时间线照常生效并接管续跑；同一原生目标只镜像一次，宿主没有 `dsh-goal` 服务时桥接静默禁用。
2. **工科 AI 论文防灌水与数据泄露审计（稿子 + 代码两层）**
   - `research_leakage_scan`：对工作目录内的 Python 代码做 **AST 级确定性泄露扫描**（滑窗随机划分、重叠窗口、预处理器/特征选择先于划分、测试集参与训练、分组列未用、时间序列打乱、测试集二次切分、循环调参、外部文件数据随机划分、random_state），输出 `file:line` + 代码片段 + 原因 + 修复，归档到 `leakage_scans`。需要本机 Python 3.8+。
   - `research_audit_paper`：基于结构化枚举与布尔值执行确定性审计，强制提取物理工况、数据划分、跨工况验证、统计显著性与代码一致性；所有发现均输出 `findings` 并引用可复核证据，评分明确标为启发式。有代码时先扫代码，再把结果作为 `evidence` 传入，审计不再只凭模型自述。
3. **跨学科底层数学骨架迁移**
   - `research_cross_analogy`：打通机械震颤（非线性动力学/分岔）、无损检测 AI（逆问题/稀疏弱信号）与数字生命（复杂系统/自组织涌现）之间的结构类比与检索词生成；无关键词命中时返回 `status="no_match"` 与空 `matchedBridges`，不再默认铺开全部骨架。
4. **本地实验追踪、私有阴性结果库与假设演化树**
   - `research_lab_log`：自动采集 Git commit/diff 快照、运行时环境与产物 SHA256，记录成功实验、阴性结果（Negative Results）与意外涌现；不再持久化绝对工作目录。
   - `research_lab_query`：跨实验、失败库、论文审计、假设与类比记录检索。
   - `research_hypothesis_upsert`：追踪假设演化状态（`proposed` → `testing` → `supported` / `refuted` / `pivoted`）。

### 16 个工具清单

| 工具 | 用途 |
| --- | --- |
| `research_goal_start` | 创建并激活持久化科研目标与预算 |
| `research_goal_review` | 执行严格内部盲评并绑定交付物哈希 |
| `research_goal_status` | 查询、里程碑、暂停、恢复与结项 |
| `research_goal_usage` | 累加 token/cost 并返回剩余预算 |
| `research_leakage_scan` | **AST 级确定性数据泄露扫描**（file:line + 片段 + 修复） |
| `research_audit_paper` | 论文防灌水、数据泄露与可复现性审计 |
| `research_cross_analogy` | 跨学科数学骨架迁移与检索词生成 |
| `research_lab_log` | 记录实验、阴性结果、Git 与产物溯源 |
| `research_lab_query` | 检索项目库与可选全局库 |
| `research_hypothesis_upsert` | 维护假设演化与关联记录 |
| `research_project_init` | 初始化项目、全局登记并返回总览 |
| `research_project_list` | 列出全局项目与最近打开时间 |
| `research_project_open` | 打开全局项目并绑定当前目录 |
| `research_project_status` | 查看项目总览或精简 briefing |
| `research_project_next` | 列出、选择或完成下一步行动卡 |
| `research_project_resume` | “继续项目”时恢复 briefing 与 top 3 行动卡 |

## 确定性泄露扫描（`research_leakage_scan`）

**参数**

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `targets` | 是 | 文件或目录数组，相对当前工作目录；目录递归扫描 `.py`，自动跳过 `.git`、`node_modules`、`venv`、`__pycache__` 等 |
| `maxFiles` | 否 | 最多扫描的文件数，1–2000，默认 300 |
| `includePassed` | 否 | 是否列出"已通过的防护检查"，默认 `true` |

路径必须在当前工作目录内（含符号链接解析后），单个文件上限 1 MB，整体超时 120 s；找不到 Python 3 时给出可操作错误，可设 `RESEARCH_FORGE_PYTHON` 指定解释器。

**规则（全部为确定性 AST 规则，`detector: "ast-python"`）**

| 级别 | 规则 | 抓什么 |
| --- | --- | --- |
| 🔴 critical | `WINDOW_SPLIT_WITHOUT_GROUPS` | 文件里有滑窗/切片/patch 调用，却用 `train_test_split` / `KFold` 等非分组划分 |
| 🔴 critical | `OVERLAPPING_WINDOWS_RANDOM_SPLIT` | 常量 `stride < window`，算出相邻窗口重叠比例 |
| 🔴 critical | `PREPROCESS_FIT_BEFORE_SPLIT` | Scaler / PCA / SMOTE / Imputer 在划分前 `fit`/`fit_transform`（含 `X = scaler.fit_transform(X)` 原地覆盖；Pipeline 内不报；对标签做 OneHot 不报） |
| 🔴 critical | `FEATURE_SELECTION_BEFORE_SPLIT` | SelectKBest / RFE 等在划分或 CV 之前执行 |
| 🔴 critical | `TEST_SET_USED_IN_TRAINING` | `*_test` 变量传入 `fit` / `train` / `fit_resample` |
| 🟠 high | `GROUP_KEY_PRESENT_BUT_UNGROUPED_SPLIT` | 代码里出现 `bearing_id` / `subject` / `unit` 等分组列，划分却没用 `groups=` |
| 🟠 high | `SHUFFLED_TIME_SERIES_SPLIT` | `.sample()` / `shuffle=True` 作用在带时间列的数据上再划分 |
| 🟠 high | `TEST_SET_RESPLIT_OR_ALIAS` | 从 `X_test` 二次切验证集，或 `X_val = X_test` |
| 🟡 medium | `TUNING_ON_TEST` | 循环体内反复对测试集算指标 |
| 🟡 medium | `OPAQUE_DATA_RANDOM_SPLIT` | 样本整体从 `.npy/.mat/.csv` 读入后直接随机划分，代码里看不到分组/滑窗逻辑——如实标注"无法判定"，要求回看数据生成脚本 |
| 🔵 low | `NO_RANDOM_STATE` | 划分未固定 `random_state` |

**已通过的防护**（✅ 列表）：按组划分（`groups=` / `GroupKFold` / `GroupShuffleSplit`）、`TimeSeriesSplit`、预处理放入 `Pipeline`、`stride ≥ window`、固定 `random_state`。

**实现方式**：`lib/python/ast_dump.py`（仅标准库）把源码转成带行号的 AST JSON；所有规则在 `lib/core/leakage-rules.js` 中实现并可单独测试；Node 侧负责路径校验、Python 定位、超时与落盘。记录写入 `<cwd>/.research-forge/leakage_scans/<id>.json|.md`，并同步到项目时间线（事件类型 `leakage-scan`）。

**边界**：静态分析看结构不看语义——数据经 pickle/数据库/远程加载、或窗口在别的仓库里切好，AST 到此为止，这类情况以 `OPAQUE_DATA_RANDOM_SPLIT` 如实提示而不是猜一个结论。

## 项目级持久化工作流

1. **初始化（init）**：用 `research_project_init` 在当前目录创建项目，传入 `title`、`objective`，可选 `tags` 与 `milestones`。项目保存 `project.json` / `PROJECT.md` 并登记全局索引，同时生成首批确定性行动卡。
2. **打开（open）**：在另一目录用 `research_project_list` 找到项目，再用 `research_project_open` 写入仅含 `projectId` 的本地引用。若当前目录已有不同 ID 的本地 `project.json`，打开操作直接返回 `PROJECT_ALREADY_EXISTS`，不写 `project-ref`；同 ID 时只更新全局 `lastOpenedAt` 并返回本地项目。进入目录后工具会自动识别该项目；原有 9 个科研工具随即将项目真实 vault 作为读写位置。
3. **查看（status）**：用 `research_project_status` 读取真实记录汇总。默认 `view="overview"` 展示目标、实验、审计、预算、阻塞、时间线与下一步；`view="briefing"` 返回适合恢复会话的精简简报。
4. **继续（resume）**：用户说“继续项目”“接着做”时，优先调用 `research_project_resume`。它同步真实科研记录，返回精简 briefing 与最多 3 张行动卡；先展示原因、第一步、预期产出与风险，获得用户确认后再执行。
5. **推进（next）**：用 `research_project_next(action="select", actionId=...)` 标记已选行动，完成后用 `action="complete"`。`action="list"` 会刷新确定性规则生成的 nextActions，默认只展示 `pending` / `selected` 行动，不展示已终态卡；`complete` 仍返回刚完成的那张卡。工具不会自动执行研究动作。
6. **自动同步**：创建目标、盲评、目标状态变更、论文审计、跨学科类比、实验记录与假设更新成功后，自动追加项目时间线并同步 nextActions；`research_goal_usage` 只刷新预算相关行动，不写时间线，避免用量记录造成噪声。科研记录一旦写入成功，项目同步失败不会反转工具结果，而是在返回内容末尾追加“项目同步警告：...”。
7. **无项目回退**：没有关联项目时，`syncProject` 安全返回空结果，原有工具继续使用当前目录 vault；项目工具的只读操作返回可读提示，不会隐式创建项目。

项目与目标边界：

- 目标自动查找与 turn-stopping 守卫只在 `resolveProjectVaultDir(cwd)` 对应 vault 内查找 `status === "active"` 目标；session 索引指向其他 vault 时忽略，绝不回退到其他项目。显式 `goalId` 也只从当前项目 vault 读取并校验 session。
- `completed`、`paused` 及其他非 active 目标不会作为活跃目标；原 `activeGoalId` 失效时可回退到当前 vault 的其他 active 目标，没有活跃目标时同步会清除该字段并生成 `create-goal`。
- `fix-review` / `re-review` 的稳定 ID 包含目标 ID、最新评审轮次与交付物 SHA256（或 `unverified`）。失败盲评完成后仍保留 pending 的 `re-review`，新一轮评审会生成新行动 ID；评审通过但交付物 STALE/unverified 时同样要求重新盲评。
- `updateProject(cwdOrProject, mutator, { event })` 在项目锁内重读最新项目、应用修改并只保存一次；`syncProject` 也在该锁内基于最新 project 重新调用 `collectProjectSnapshot(cwd, currentProject)` 与 `generateNextActions`，再合并 `nextActions`、`activeGoalId`、`currentFocus`、`blockers`，event 同锁追加。锁外旧快照不会覆盖并发写入的目标、焦点或阻塞。
- 行动卡保留上限为 `MAX_TERMINAL_ACTIONS = 20`：`selected` / `done` / `dismissed` 合计最多保留最近 20 张，超出时淘汰最旧 terminal 卡；当前 `pending` 行动不占 terminal 名额并全部保留。`PROJECT.md` 与 overview 因此最多展示 20 张 terminal 卡，`research_project_next(action="list")` 默认只展示 `pending` / `selected`。

项目初始化边界：`title` ≤ 200、`objective` ≤ 5000、`tags` ≤ 50 项且每项 ≤ 100、`milestones` ≤ 100 项。`view` 仅允许 `overview` / `briefing`，`action` 仅允许 `list` / `select` / `complete`；`select` / `complete` 必须提供合法记录 ID 形式的 `actionId`。

## 宿主生命周期与动态上下文

插件在 DSH 宿主边界安装三类项目体验能力，核心存储与推导逻辑仍为宿主无关模块：

- **动态 `systemPrompt.context`**：注册 `research-forge:project`（order 130）。每次模型请求组装上下文时，根据当前 agent 的 `cwd` 读取项目快照，并自动注入最长 1800 字符的项目简报；没有项目或读取失败时返回空字符串，不阻断原有对话。
- **`agent/created(source="resume")`**：仅在恢复会话且存在项目时，先同步真实 vault，再向该 agent 注入一次“恢复简报 + 等待行动卡确认”指令。注入状态按 agent 实例用 `WeakSet` 去重；`startup`、无项目或注入失败不会反复打扰宿主。
- **`agent/pre-step`**：宿主决定进入下一步后，只检查最新用户消息是否整体匹配明确短指令“继续 / 继续项目 / 接着做 / 接着项目 / 恢复项目 / resume / continue”（允许首尾空白和尾随标点）。“继续解释公式”“continue reading”等长句不会触发，历史消息也不会重复触发。若当前目录存在项目，则同步项目并追加一条行动卡确认指令，同时保留宿主 decision 的其他字段；插件只追加建议，不直接修改文件或启动长任务。宿主 `next()` 抛出的异常仍向上传播。

## 项目数据模型与目录绑定

- **`project.json`**：结构化项目记录，包含 `id`、`title`、`objective`、`status`、`currentFocus`、`activeGoalId`、`tags`、`milestones`、`blockers`、`nextActions`、`timeline`、时间戳、`schemaVersion` 与绝对 `vaultDir`。
- **`PROJECT.md`**：由同一份项目数据生成的人类可读总览，展示目标、焦点、活跃目标、里程碑、阻塞、下一步行动卡与最近时间线；JSON 与 Markdown 通过原子写入和回滚保持同步。
- **目录绑定**：项目所在目录直接读取 `.research-forge/project.json`；其他目录通过 `.research-forge/project-ref.json` 绑定，该文件只允许一个 `projectId` 字段，拒绝任意 `vaultDir` 路径注入。
- **全局注册表**：`projects.json` 保存在 `DSH_RESEARCH_FORGE_DATA` 指向的全局数据目录（默认 `~/.dsh-research-forge/data/`），记录项目 ID、vault 路径、标题与 `lastOpenedAt`，用于跨目录 `list/open`。
- **旧工具兼容**：目标、盲评、实验、审计、类比、假设与查询工具统一通过 `resolveProjectVaultDir(cwd)` 选择存储位置；有项目时写项目真实 vault，无项目时保持原工作目录 vault 行为。

## “建议 + 一键执行”边界

`nextActions` 是基于真实目标、评审、实验、阻塞与预算的**确定性建议**，不是自动研究执行器。`research_project_next` 的 `list/select/complete` 只刷新、选择或完成行动状态；插件不会因为生成行动卡而自动修改用户文件、运行实验、调用外部服务或启动长任务。需要执行时，应先向用户展示第一步、预期产出与风险，获得明确确认后再由智能体调用相应工具。

## 当前限制

- **宿主验收范围**：当前项目体验通过 mock DSH 宿主边界完成端到端验收，覆盖工具注册、动态上下文、恢复注入与 pre-step 指令；真实 DSH UI 的上下文呈现、恢复入口和交互样式尚未验证。
- **读取规模**：项目快照当前同步读取 `goals`、`experiments`、`audits`、`hypotheses`、`analogies` 五个集合的全部 JSON 记录后再排序、筛选与截断。记录量极大时需要后续引入索引、缓存或分页读取，避免每次上下文组装都全量扫描。
- **泄露扫描的判定边界**：规则基于 AST 结构，覆盖 sklearn / numpy 常见写法与 `train_test_split`、`KFold`、`cross_val_score`、torch `random_split` 等入口；自定义封装的划分函数（如自写 `split_dataset()`）内部若再调用这些入口仍可命中，但纯手写索引切片的划分不会被识别。`OPAQUE_DATA_RANDOM_SPLIT` 是"无法判定"而非"有问题"，需要人工回看数据生成脚本。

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
| `research_project_init` | `title` ≤ 200；`objective` ≤ 5000；`tags` ≤ 50 项且每项 ≤ 100；`milestones` ≤ 100 项 |
| `research_project_list` | `limit` 为 1-100 的整数 |
| `research_project_open` | `projectId` 必须是 1-128 位字母、数字、下划线或连字符 |
| `research_project_status` | `view` 为 overview/briefing |
| `research_project_next` | `action` 为 list/select/complete；select/complete 的 `actionId` 必须是合法记录 ID |
| `research_project_resume` | 不接受额外参数 |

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

`dsh-research-forge/core` 只导出存储、项目存储与项目引擎、目标引擎、审计、类比、产物溯源、Git 探测、校验与错误处理等宿主无关能力，不导入任何 `@deepseek-ai/dsh-*` 包，可在普通 Node.js 脚本或测试中独立使用：

```js
import * as core from 'dsh-research-forge/core';

const dataDir = core.storage.resolveGlobalDataDir();
const goalEngine = core['goal-engine'];
const projectEngine = core['project-engine'];
const { assertText } = core.validation;

assertText('论文初稿', 'title', { max: 200 });
console.log(dataDir, typeof goalEngine.checkGoalBudget, typeof projectEngine.collectProjectSnapshot);
```

根入口 `dsh-research-forge` 仍导出 DSH 插件契约 `name`、`inject` 和 `apply`。

## 数据存储位置

- **项目库（默认）**：当前工作目录是有效目录时，自动保存在 `<工作目录>/.research-forge/` 下，同时生成 `.json` 结构化数据与 `.md` 人类可读报告。插件只维护项目 `.git/info/exclude`，不修改用户 `.gitignore`。
- **全局库**：设置 `DSH_RESEARCH_FORGE_DATA` 可覆盖全局数据目录；未设置时使用用户目录下的 `~/.dsh-research-forge/data/`（Windows 为 `%USERPROFILE%\.dsh-research-forge\data\`）。环境变量在调用时读取，修改后对新操作生效。
- **旧目录条件回退**：仅在 Windows 上，当默认全局目录不存在且旧目录 `E:\dsh-research-forge\data` 确实是目录时，才回退到旧目录，用于读取历史数据；默认目录已存在或旧路径是文件时不会回退。
- **活跃目标索引**：`active-goals.json` 保存在上述全局库中，支持跨会话与重启恢复。旧 `GLOBAL_DATA_DIR` 导出仅作兼容，新代码应使用 `resolveGlobalDataDir()`。
- **项目注册表与绑定**：全局 `projects.json` 记录可跨目录打开的项目；项目目录直接使用 `.research-forge/project.json`，其他目录仅通过 `.research-forge/project-ref.json` 的 `projectId` 引用已注册项目。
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
- **先扫代码再审稿**：
  > 用 `research_leakage_scan` 扫一下 `src/` 和 `scripts/`，看看这套轴承诊断代码有没有滑窗泄露和测试集调参，再把结果当证据去 `research_audit_paper`。
- **复现他人工作前**：
  > 这个仓库我准备复现，先用 `research_leakage_scan` 扫一遍 `.`，指标虚高的话先别信。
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
