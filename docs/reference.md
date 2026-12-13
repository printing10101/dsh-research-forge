# dsh-research-forge 技术规格与完整参考手册

本文档收录 `dsh-research-forge` 的完整技术实现细节、参数规范、边界条件与安全模型。概览与快速开始请见 [README_CN.md](../README_CN.md) 或 [README.md](../README.md)。

---

## 1. 确定性泄露扫描参数与实现（`research_leakage_scan`）

### 参数

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `targets` | 是 | 文件或目录数组，相对当前工作目录；目录递归扫描 `.py`，自动跳过 `.git`、`node_modules`、`venv`、`__pycache__` 等 |
| `maxFiles` | 否 | 最多扫描的文件数，1–2000，默认 300 |
| `includePassed` | 否 | 是否列出"已通过的防护检查"，默认 `true` |

路径必须在当前工作目录内（含符号链接解析后），单个文件上限 1 MB，整体超时 120 s；找不到 Python 3 时给出可操作错误，可设 `RESEARCH_FORGE_PYTHON` 指定解释器。

- **已通过的防护**（✅ 列表）：按组划分（`groups=` / `GroupKFold` / `GroupShuffleSplit`）、`TimeSeriesSplit`、预处理放入 `Pipeline`、`stride ≥ window`、固定 `random_state`。
- **实现方式**：`lib/python/ast_dump.py`（仅标准库）把源码转成带行号的 AST JSON；所有规则在 `lib/core/leakage-rules.js` 中实现并可单独测试；Node 侧负责路径校验、Python 定位、超时与落盘。记录写入 `<cwd>/.research-forge/leakage_scans/<id>.json|.md`，并同步到项目时间线（事件类型 `leakage-scan`）。
- **判定边界**：静态分析看结构不看语义——数据经 pickle/数据库/远程加载、或窗口在别的仓库里切好，AST 到此为止，这类情况以 `OPAQUE_DATA_RANDOM_SPLIT` 如实提示而不是猜一个结论。自定义封装的划分函数内部若再调用 sklearn / numpy / torch 常见入口仍可命中，但纯手写索引切片的划分不会被识别。

---

## 2. 项目级持久化工作流

1. **初始化（init）**：用 `research_project_init` 在当前目录创建项目，传入 `title`、`objective`，可选 `tags` 与 `milestones`。项目保存 `project.json` / `PROJECT.md` 并登记全局索引，同时生成首批确定性行动卡。
2. **打开（open）**：在另一目录用 `research_project_list` 找到项目，再用 `research_project_open` 写入仅含 `projectId` 的本地引用。若当前目录已有不同 ID 的本地 `project.json`，打开操作直接返回 `PROJECT_ALREADY_EXISTS`，不写 `project-ref`；同 ID 时只更新全局 `lastOpenedAt` 并返回本地项目。
3. **查看（status）**：用 `research_project_status` 读取真实记录汇总。默认 `view="overview"` 展示目标、实验、审计、预算、阻塞、时间线与下一步；`view="briefing"` 返回适合恢复会话的精简简报。
4. **继续（resume）**：用户说“继续项目”“接着做”时，优先调用 `research_project_resume`。它同步真实科研记录，返回精简 briefing 与最多 3 张行动卡；先展示原因、第一步、预期产出与风险，获得用户确认后再执行。
5. **推进（next）**：用 `research_project_next(action="select", actionId=...)` 标记已选行动，完成后用 `action="complete"`。`action="list"` 会刷新确定性规则生成的 nextActions，默认只展示 `pending` / `selected` 行动。
6. **自动同步**：创建目标、盲评、目标状态变更、论文审计、跨学科类比、实验记录与假设更新成功后，自动追加项目时间线并同步 nextActions；`research_goal_usage` 只刷新预算相关行动，不写时间线。
7. **无项目回退**：没有关联项目时，`syncProject` 安全返回空结果，原有工具继续使用当前目录 vault。

### 项目与目标边界

- 目标自动查找与 turn-stopping 守卫只在 `resolveProjectVaultDir(cwd)` 对应 vault 内查找 `status === "active"` 目标；绝不回退到其他项目。
- `completed`、`paused` 及其他非 active 目标不会作为活跃目标；没有活跃目标时同步会清除 `activeGoalId` 并生成 `create-goal`。
- `fix-review` / `re-review` 的稳定 ID 包含目标 ID、最新评审轮次与交付物 SHA256（或 `unverified`）。评审通过但交付物 STALE/unverified 时同样要求重新盲评。
- `updateProject` 与 `syncProject` 均在项目锁内重读最新项目再合并保存，避免并发覆盖。
- 行动卡保留上限为 `MAX_TERMINAL_ACTIONS = 20`（`selected` / `done` / `dismissed`），当前 `pending` 行动全部保留。

---

## 3. 宿主生命周期与动态上下文

- **动态 `systemPrompt.context`**：注册 `research-forge:project`（order 130）。每次组装上下文时根据 `cwd` 注入最长 1800 字符的项目简报；无项目或失败时返回空字符串。
- **`agent/created(source="resume")`**：仅在恢复会话且存在项目时，同步真实 vault 并向该 agent 注入一次“恢复简报 + 等待行动卡确认”指令（`WeakSet` 去重）。
- **`agent/pre-step`**：仅在最新用户消息整体匹配明确短指令（“继续 / 继续项目 / 接着做 / 接着项目 / 恢复项目 / resume / continue”）且存在项目时追加行动卡确认建议，不自动修改文件或启动长任务。
- **DSH 原生 `create_goal` 桥接**：模型调用内置目标时，在 `agent/turn-stopping` 阶段自动镜像为持久化科研目标（`source: "dsh-native-goal"`），随后盲评门禁、预算熔断与项目时间线照常生效。

---

## 4. 项目数据模型与“建议 + 一键执行”边界

- **`project.json` / `PROJECT.md`**：结构化数据与人类可读总览通过原子写入和回滚保持同步。
- **目录绑定**：项目目录直接读取 `.research-forge/project.json`；其他目录通过 `.research-forge/project-ref.json`（仅允许 `projectId` 字段）绑定全局注册表 `projects.json`，拒绝路径注入。
- **确定性建议边界**：`nextActions` 仅基于真实记录生成建议，不会自动修改用户文件、运行实验或启动长任务；执行前需获得用户明确确认。
- **当前限制**：项目体验当前通过 mock DSH 宿主边界完成端到端验收；项目快照当前同步读取五个集合的全量 JSON，超大规模记录时需后续引入索引/分页。

---

## 5. 实验记录与产物溯源字段

`research_lab_log` 除实验标题、工况、超参、指标与复盘结论外，还会写入：

- `git`：完整 `headSha`（40 位）、`shortSha`、`commit`、`branch`、`dirty`、staged/unstaged diff 统计与 untracked 列表（禁用外部 diff 与 textconv）。
- `environment`：`nodeVersion`、`platform`、`arch`、`ci`、`recordedAt`（不记录用户名、主机名或绝对路径）。
- `artifactPaths` / `artifacts`：仅保存项目相对路径、`sha256` 与 `sizeBytes`；通过 realpath + fstat 校验仍在项目根目录内，越界或缺失返回稳定错误码（`ARTIFACT_NOT_FOUND` / `ARTIFACT_NOT_FILE` / `ARTIFACT_OUTSIDE_PROJECT` / `ARTIFACT_READ_FAILED`）。
- `projectRoot`：仅保存当前工作目录 basename，不持久化绝对 `cwd`。

---

## 6. 论文审计工具参数与输出（`research_audit_paper`）

`research_audit_paper` 基于结构化字段执行确定性审计，证据用于追溯，不参与规则触发。

| 参数 | 类型 / 枚举 | 说明 |
| --- | --- | --- |
| `title` | string，必填 | 论文标题 |
| `domain` | `mechanical-vibration` / `ndt-ai` / `digital-life` / `engineering-ai` / `interdisciplinary` / `other` | 研究领域 |
| `physicalConditions` | string，必填 | 采样率、转速/载荷、传感器、材料、SNR、边界条件等；空白触发 `PHYSICAL_CONDITIONS_MISSING` |
| `splitStrategy` | `group-by-subject` / `group-by-device` / `time-based` / `random-window` / `random-iid` / `unknown`，必填 | 仅 `random-window` 触发数据泄露 critical 规则 |
| `crossConditionTested` | boolean 或 null | `false` 触发 `CROSS_CONDITION_MISSING` |
| `statisticalTestPresent` | boolean 或 null | `false` 触发 `STATISTICAL_TEST_MISSING` |
| `codeAvailability` | `verified` / `available` / `mismatch` / `none` / `unknown` | `mismatch` 为 critical，`none` 为 medium，`unknown` 为 low |
| `evidence` | array | items 含 `claim`、`source`、`locator`、`quote`、`confidence`（`low`/`medium`/`high`） |
| `customRedFlags` | string[] | 调用方模型判断的额外硬伤，输出为 `high`、`rule="model"` 的 `CUSTOM_RED_FLAG` |

critical 发现若没有对应证据，自动降级为 `high` 并追加“待证据确认”。`credibilityScore` 为 0–100 启发式初筛评分，不构成同行评审结论。

---

## 7. 输入边界与错误处理

所有工具在执行入口强制校验长度、数组上限、枚举与记录 ID（1–128 位字母、数字、下划线或连字符）。超限返回宿主 `ToolArgsError`（`INVALID_ARGS`）或 core 的 `ValidationError`（`INVALID_INPUT`），错误消息自动将用户主目录脱敏为 `~`。

| 工具 | 主要输入边界 |
| --- | --- |
| `research_goal_start` | `title` ≤ 200；`objective` ≤ 5000；`deliverablePath` ≤ 4096；`checklist` ≤ 100×500 |
| `research_goal_review` | `summary` ≤ 5000；`criticalFlaws` / `requiredFixes` / `strengths` 各 ≤ 100×1000；`deliverableVersion` ≤ 100 |
| `research_goal_status` | `checkpointNote` ≤ 5000；`completedChecklistItems` ≤ 100×500；`action` 枚举 |
| `research_audit_paper` | `title` ≤ 300；`authorsOrVenue` ≤ 500；`physicalConditions` ≤ 5000；`notes` ≤ 10000；`evidence` ≤ 50 项 |
| `research_cross_analogy` | `problemStatement` ≤ 5000；`mathAbstraction` ≤ 2000；`customHypothesis` ≤ 5000 |
| `research_lab_log` | `title` ≤ 300；`conditions` / `hyperparameters` / `metrics` / `lessonLearned` 各 ≤ 10000；`artifactPaths` ≤ 100×4096 |
| `research_lab_query` | `query` ≤ 1000；`limit` 1–50 |
| `research_hypothesis_upsert` | `title` ≤ 1000；`evidenceNote` ≤ 5000；`linkedAuditIds` / `linkedExperimentIds` 各 ≤ 100 |
| `research_project_init` | `title` ≤ 200；`objective` ≤ 5000；`tags` ≤ 50×100；`milestones` ≤ 100 |

---

## 8. 自动续跑预算与失败保护

| 参数 | 默认值 | 说明 |
| --- | ---: | --- |
| `maxIterations` | 30 | 最大自动续跑轮次（1–200，不允许 `0`） |
| `maxTokens` | 200000 | 累计 token 上限（`0` 表示不限） |
| `maxDurationMs` | 86400000 | 最长运行时间，默认 24 小时（`0` 表示不限） |
| `maxCost` | 0 | 累计 cost 上限（`0` 表示不限） |
| `maxSteerFailures` | 3 | 连续 `steer` 失败熔断阈值（1–20，不允许 `0`） |

守卫按 `maxIterations` → `maxDurationMs` → `maxTokens` → `maxCost` 顺序检查；迭代耗尽进入 `max_iterations_reached`，其他预算或连续 `steer` 失败达到阈值进入 `paused`。

---

## 9. 数据存储位置与安全边界

- **项目库**：`<工作目录>/.research-forge/`（仅维护 `.git/info/exclude`，不修改用户 `.gitignore`）。
- **全局库**：`DSH_RESEARCH_FORGE_DATA` 或默认 `~/.dsh-research-forge/data/`（Windows 仅在默认目录不存在且历史目录 `E:\dsh-research-forge\data` 为目录时回退）。
- **会话隔离与链接防护**：变更动作校验 `goal.sessionId`；vault 根、collection 与单条记录文件均禁止 symlink/junction/reparse point。
- **并发锁与回滚**：per-goal 文件锁 + 独立 `.reap` 锁回收 stale lock；JSON/MD 先写 MD 再写 JSON，失败回滚旧 MD。
- **Git 安全调用**：统一附加 `-c core.fsmonitor=false -c core.untrackedCache=false` 与 `GIT_OPTIONAL_LOCKS=0`。
- **TOCTOU 说明**：交付物哈希在打开前后执行 lstat + fstat（dev/ino/size 复核），异常变化抛 `DELIVERABLE_CHANGED_DURING_READ`；高威胁场景仍需配合 OS 权限控制与外部签名。

---

## 10. 典型触发话术（DSH 对话框）

- **持久化盲评写论文**：`启动持久化科研目标：基于当前目录的实验数据写出论文初稿到 draft.md，要求内部盲评 >= 80 分且零硬伤，未达标前不要停下问我意见。`
- **先扫代码再审稿**：`用 research_leakage_scan 扫一下 src/ 和 scripts/，看看有没有滑窗泄露和测试集调参，再把结果当证据去 research_audit_paper。`
- **复现前体检**：`这个仓库我准备复现，先用 research_leakage_scan 扫一遍 .，指标虚高的话先别信。`
- **沉淀阴性结果**：`把刚才低信噪比下参数发散的失败实验记进私有失败库（research_lab_log）。`
