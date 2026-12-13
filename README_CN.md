# dsh-research-forge

[![CI](https://github.com/printing10101/dsh-research-forge/actions/workflows/ci.yml/badge.svg)](https://github.com/printing10101/dsh-research-forge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520-339933.svg)](package.json)

[English](README.md) | **简体中文**

面向**机械震颤、无损检测 AI、数字生命**及跨学科工科 AI 科研工作流的 **Python AST 确定性数据泄露扫描器**与 **DeepSeek Harness (DSH)** 原生插件。内置 16 个科研工具、系统提示词规范、本地阴性结果记忆库，以及基于 `turn-stopping` 的持久化盲评自治闭环。

---

## 一眼看懂：它会读你的代码，而不是听你说

`research_leakage_scan` 对 Python 机器学习代码做 **AST 静态分析**，抓出让指标虚高的评估泄露。不靠模型自述，同一份代码永远得到同一份结果，每条发现都带 `file:line`、代码片段、原因与修复建议。

对 [examples/leaky_bearing_pipeline.py](examples/leaky_bearing_pipeline.py)（典型轴承故障诊断脚本）的真实扫描输出（节选）：

```text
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
```

同一次扫描中，[examples/clean_group_pipeline.py](examples/clean_group_pipeline.py)（`GroupShuffleSplit` + `Pipeline` + 非重叠窗口）**零误报**，并列出 3 项「防护到位」。

> **泄露藏在代码里，不在稿子里。** 审稿助手再多，没有一个在读代码。

---

## 快速开始

### 方式一：独立命令行运行（不装 DSH 也能用）

需要 **Node.js ≥ 20** 和 **Python 3.8+**：

```bash
git clone https://github.com/printing10101/dsh-research-forge.git
cd dsh-research-forge && npm ci
node scripts/scan-dir.mjs . examples   # 扫描任意目录，输出 Markdown 报告
```

### 方式二：安装为 DSH 插件

需要 **Node.js ≥ 20** 及兼容的 DSH 宿主（`engines.dsh`: `>=0.2.1-rc.2 <0.3.0-0`）。

**GitHub 直装**（未发布到 npm）：在 DSH 插件页面或命令行执行：

```bash
dsh plugin install github:printing10101/dsh-research-forge
```

安装后在 DSH profile 中启用 `cordis.patch.yml`，宿主会自动注册全部 16 个工具、科研提示词规则与 `agent/turn-stopping` 守卫。

---

## 核心能力

1. **代码 + 论文两层防灌水与数据泄露审计**
   - `research_leakage_scan`：Python AST 确定性泄露扫描（11 条规则 + 已通过防护清单），归档至 `.research-forge/leakage_scans/`。
   - `research_audit_paper`：结构化枚举审计，强制核查物理工况、数据划分、跨工况验证、统计显著性与代码一致性。
2. **持久化目标与严格盲评自治闭环（`agent/turn-stopping`）**
   - `research_goal_start` / `research_goal_review` / `research_goal_status` / `research_goal_usage`：五大维度 100 分制盲评；存在数据泄露、编造指标等 `criticalFlaws` 时自动封顶 **72 分**，硬性拒绝带病结项。
   - 内置预算熔断（迭代、时长、token、cost、连续 `steer` 失败阈值）与 DSH 原生 `create_goal` 自动桥接。
3. **跨学科数学骨架迁移**
   - `research_cross_analogy`：打通机械震颤（非线性动力学/分岔）、无损检测 AI（逆问题/稀疏弱信号）与数字生命（复杂系统/自组织涌现）之间的结构类比。
4. **本地实验库、阴性结果沉淀与项目级工作流**
   - `research_lab_log` / `research_lab_query` / `research_hypothesis_upsert`：自动记录 Git 快照、运行环境与产物 SHA256，沉淀成功与失败实验。
   - `research_project_*`：跨目录项目绑定（`project.json` + `PROJECT.md`）与确定性下一步行动卡。

### 16 个工具总览

| 分类 | 工具 |
| :--- | :--- |
| **泄露与论文审计** | `research_leakage_scan`, `research_audit_paper` |
| **持久化目标与盲评** | `research_goal_start`, `research_goal_review`, `research_goal_status`, `research_goal_usage` |
| **实验库与跨学科类比** | `research_lab_log`, `research_lab_query`, `research_hypothesis_upsert`, `research_cross_analogy` |
| **项目级持久化工作流** | `research_project_init`, `research_project_list`, `research_project_open`, `research_project_status`, `research_project_next`, `research_project_resume` |

---

## 确定性 AST 泄露扫描规则

| 级别 | 规则 | 抓什么 |
| :--- | :--- | :--- |
| 🔴 critical | `WINDOW_SPLIT_WITHOUT_GROUPS` | 滑窗/切片/patch 后使用非分组 `train_test_split` / `KFold` |
| 🔴 critical | `OVERLAPPING_WINDOWS_RANDOM_SPLIT` | 常量 `stride < window` 且随机划分（自动计算重叠比例） |
| 🔴 critical | `PREPROCESS_FIT_BEFORE_SPLIT` | Scaler / PCA / SMOTE / Imputer 在划分前 fit（`Pipeline` 内不误报） |
| 🔴 critical | `FEATURE_SELECTION_BEFORE_SPLIT` | SelectKBest / RFE 在划分或 CV 之前执行 |
| 🔴 critical | `TEST_SET_USED_IN_TRAINING` | `*_test` 变量传入 `fit` / `train` / `fit_resample` |
| 🟠 high | `GROUP_KEY_PRESENT_BUT_UNGROUPED_SPLIT` | 存在 `bearing_id` / `subject` / `unit` 等分组列但未传 `groups=` |
| 🟠 high | `SHUFFLED_TIME_SERIES_SPLIT` | 对含时间列数据执行 `.sample()` / `shuffle=True` 后再划分 |
| 🟠 high | `TEST_SET_RESPLIT_OR_ALIAS` | 从 `X_test` 二次切验证集，或 `X_val = X_test` |
| 🟡 medium | `TUNING_ON_TEST` | 循环体内反复对测试集评估指标 |
| 🟡 medium | `OPAQUE_DATA_RANDOM_SPLIT` | 从 `.npy/.mat/.csv` 直接读入并随机划分（如实标注无法判定） |
| 🔵 low | `NO_RANDOM_STATE` | 划分未固定 `random_state` |

---

## 完整技术文档

项目级工作流细节、DSH 宿主生命周期、论文审计字段、输入校验边界、自动续跑预算熔断、数据存储位置、TOCTOU 安全边界与典型触发话术，详见：

- **[完整技术规格与参考手册](docs/reference.md)**

---

## 开发与验证

```bash
npm ci
npm run lint
npm test
npm run test:coverage
npm run check:syntax
npm pack --dry-run
```

CI 在 Ubuntu 与 Windows 的 Node.js 20 / 22 矩阵上运行全部检查。

## 开源协议

[MIT](LICENSE)
