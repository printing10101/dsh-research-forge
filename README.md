# dsh-research-forge

[![CI](https://github.com/printing10101/dsh-research-forge/actions/workflows/ci.yml/badge.svg)](https://github.com/printing10101/dsh-research-forge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520-339933.svg)](package.json)

**English** | [简体中文](README_CN.md)

A deterministic **Python AST data-leakage scanner** and **DeepSeek Harness (DSH)** native research plugin built for **mechanical vibration, NDT AI, digital life**, and interdisciplinary engineering-AI workflows. Ships with 16 research tools, system prompt guardrails, a local negative-results vault, and a persistent `turn-stopping` blind-review loop.

---

## Why This Exists: It Reads Your Code, Not Your Claims

`research_leakage_scan` runs **deterministic AST static analysis** over Python ML code to catch evaluation leakage that inflates reported metrics. Same code, same result—no LLM guesswork—and every finding includes `file:line`, code snippet, root cause, and a concrete fix.

Real scan output on [examples/leaky_bearing_pipeline.py](examples/leaky_bearing_pipeline.py) (a typical bearing fault-diagnosis script):

```text
## Data Leakage Scan · 2 files · CRITICAL leakage risk: reported test metrics are untrustworthy

7 issues (critical 3 / high 2 / medium 1 / low 1) · 3 safeguards passed · 0.3s

| Severity | Rule | Location | Detail |
|---|---|---|---|
| critical | PREPROCESS_FIT_BEFORE_SPLIT | examples/leaky_bearing_pipeline.py:18 | StandardScaler.fit_transform(...) called on X at L18; split at L22 |
| critical | WINDOW_SPLIT_WITHOUT_GROUPS | examples/leaky_bearing_pipeline.py:22 | Random split after sliding-window slicing; adjacent windows span train/test |
| critical | OVERLAPPING_WINDOWS_RANDOM_SPLIT | examples/leaky_bearing_pipeline.py:22 | window=1024, stride=512 (50% overlap between adjacent windows) |
| high | GROUP_KEY_PRESENT_BUT_UNGROUPED_SPLIT | examples/leaky_bearing_pipeline.py:22 | Suspected group identifier: bearing_id |
| high | TEST_SET_RESPLIT_OR_ALIAS | examples/leaky_bearing_pipeline.py:30 | X_val = X_test |
| medium | TUNING_ON_TEST | examples/leaky_bearing_pipeline.py:27 | Test set evaluated inside tuning loop (L25–L28) |
| low | NO_RANDOM_STATE | examples/leaky_bearing_pipeline.py:22 | Split does not fix random_state |
```

In the same run, [examples/clean_group_pipeline.py](examples/clean_group_pipeline.py) (`GroupShuffleSplit` + `Pipeline` + non-overlapping windows) reports **0 false positives** and lists 3 verified safeguards.

> Leakage hides in the code, not the manuscript. Most AI paper-review tools only read the prose—none of them audit the pipeline.

---

## Quick Start

### Option 1: Standalone CLI (No DSH Required)

Requires **Node.js ≥ 20** and **Python 3.8+**:

```bash
git clone https://github.com/printing10101/dsh-research-forge.git
cd dsh-research-forge && npm ci
node scripts/scan-dir.mjs . examples   # Scan any Python directory, outputs Markdown report
```

### Option 2: Install as a DeepSeek Harness (DSH) Plugin

Requires **Node.js ≥ 20** and a compatible DSH host (`engines.dsh`: `>=0.2.1-rc.2 <0.3.0-0`).

Install directly from GitHub (not published on npm):

```bash
dsh plugin install github:printing10101/dsh-research-forge
```

Enable the plugin's bundle patch (`cordis.patch.yml`) in your DSH profile to register all 16 tools, research system prompt rules, and the `agent/turn-stopping` persistence guard.

---

## Core Capabilities

1. **Deterministic Code & Paper Anti-Fluff Auditing**
   - `research_leakage_scan`: AST-level Python leakage scanner (11 deterministic rules + verified safeguards list). Writes JSON/Markdown reports to `.research-forge/leakage_scans/`.
   - `research_audit_paper`: Structured schema-based audit enforcing physical conditions, split strategy, cross-condition validation, statistical testing, and code-paper alignment.
2. **Persistent Goal & Blind-Review Loop (`agent/turn-stopping`)**
   - `research_goal_start` / `research_goal_review` / `research_goal_status` / `research_goal_usage`: Five-dimension 100-point blind review; any `criticalFlaws` (data leakage, fabricated metrics, formula-code mismatch) caps the score at **72** and blocks premature completion.
   - Automatic continuation via `agent.steer()` with hard budget circuit breakers (`maxIterations`, `maxTokens`, `maxDurationMs`, `maxCost`, `maxSteerFailures`) and native DSH `create_goal` bridging.
3. **Cross-Disciplinary Structural Analogy**
   - `research_cross_analogy`: Maps mathematical skeletons across mechanical vibration (nonlinear dynamics / bifurcation), NDT AI (inverse problems / sparse weak signals), and digital life (complex systems / self-organization).
4. **Local Experiment Vault, Negative Results & Project Workflow**
   - `research_lab_log` / `research_lab_query` / `research_hypothesis_upsert`: Captures Git commit/diff snapshots, runtime environment, and SHA-256 artifact hashes for both positive and negative results.
   - `research_project_*`: Project-level persistent state (`project.json` + `PROJECT.md`), cross-directory binding, and deterministic next-action cards.

### 16 Registered Tools

| Category | Tools |
| :--- | :--- |
| **Leakage & Paper Audit** | `research_leakage_scan`, `research_audit_paper` |
| **Persistent Goal & Blind Review** | `research_goal_start`, `research_goal_review`, `research_goal_status`, `research_goal_usage` |
| **Lab Vault & Analogy** | `research_lab_log`, `research_lab_query`, `research_hypothesis_upsert`, `research_cross_analogy` |
| **Project Workflow** | `research_project_init`, `research_project_list`, `research_project_open`, `research_project_status`, `research_project_next`, `research_project_resume` |

---

## AST Leakage Detection Rules (`research_leakage_scan`)

| Severity | Rule | What It Catches |
| :--- | :--- | :--- |
| 🔴 critical | `WINDOW_SPLIT_WITHOUT_GROUPS` | Sliding-window / patch slicing followed by ungrouped `train_test_split` / `KFold` |
| 🔴 critical | `OVERLAPPING_WINDOWS_RANDOM_SPLIT` | Constant `stride < window` with random splitting (computes overlap ratio) |
| 🔴 critical | `PREPROCESS_FIT_BEFORE_SPLIT` | `Scaler` / `PCA` / `SMOTE` / `Imputer` fit before split (ignores `Pipeline` & label encoding) |
| 🔴 critical | `FEATURE_SELECTION_BEFORE_SPLIT` | `SelectKBest` / `RFE` run before train/test split or CV |
| 🔴 critical | `TEST_SET_USED_IN_TRAINING` | `*_test` variables passed into `fit` / `train` / `fit_resample` |
| 🟠 high | `GROUP_KEY_PRESENT_BUT_UNGROUPED_SPLIT` | Group columns (`bearing_id`, `subject`, `unit`, etc.) present without `groups=` |
| 🟠 high | `SHUFFLED_TIME_SERIES_SPLIT` | `.sample()` / `shuffle=True` applied to time-indexed data before split |
| 🟠 high | `TEST_SET_RESPLIT_OR_ALIAS` | Splitting `X_test` into validation set or aliasing `X_val = X_test` |
| 🟡 medium | `TUNING_ON_TEST` | Evaluating test metrics repeatedly inside a hyperparameter loop |
| 🟡 medium | `OPAQUE_DATA_RANDOM_SPLIT` | Data loaded directly from `.npy/.mat/.csv` and randomly split (flagged as unverifiable) |
| 🔵 low | `NO_RANDOM_STATE` | Split without a fixed `random_state` |

---

## Host-Agnostic Core (`dsh-research-forge/core`)

Use the storage, goal engine, project engine, leakage rules, and validators in plain Node.js without any `@deepseek-ai/dsh-*` dependencies:

```js
import * as core from 'dsh-research-forge/core';

const dataDir = core.storage.resolveGlobalDataDir();
const goalEngine = core['goal-engine'];
const projectEngine = core['project-engine'];
```

---

## Documentation & Specifications

For full technical details—including project data models, DSH host lifecycle hooks, input validation bounds, budget circuit breakers, storage layout, and security/TOCTOU boundaries—see:

- **[Full Technical Reference (中文完整规格文档)](docs/reference.md)**
- **[简体中文 README](README_CN.md)**

---

## Development & Verification

```bash
npm ci
npm run lint
npm test
npm run test:coverage
npm run check:syntax
npm pack --dry-run
```

CI runs on Ubuntu and Windows (`windows-latest`) across Node.js 20 and 22.

## License

[MIT](LICENSE)
