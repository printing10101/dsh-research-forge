# dsh-research-forge

面向**机械震颤、无损检测 AI、数字生命**及跨学科科研工作流的 **DeepSeek Harness (DSH)** 原生宿主插件。

## 核心能力

1. **持久化目标与严格盲评自治闭环（基于 DSH `agent/turn-stopping` 钩子）**
   - `research_goal_start`：立项持久化科研目标（如“写出论文初稿且内部盲评 >= 80 分”）。
   - `research_goal_review`：五大维度 100 分制审稿人盲评；若存在数据泄露、编造指标、公式与代码不符等**硬伤（criticalFlaws）**，总分自动封顶 72 分，杜绝带病过关。
   - `research_goal_status`：查看、记录里程碑、暂停、恢复或正式结项（未达标时硬性拒绝结项）。
   - **自动续跑守卫**：在目标达标前，只要智能体试图结束回合或中途停下问意见，插件会在 `agent/turn-stopping` 阶段自动通过 `agent.steer()` 注入下一轮修订指令，持续推进直至达标（随时支持用户在界面点击 Stop 手动中止）。
2. **工科 AI 论文防灌水与数据泄露审计**
   - `research_audit_paper`：强行核查物理工况、采样率/SNR、滑窗重叠随机划分泄露、跨工况验证、统计显著性与代码一致性，输出可信度评分与红旗预警并归档。
3. **跨学科底层数学骨架迁移**
   - `research_cross_analogy`：打通机械震颤（非线性动力学/分岔）、无损检测 AI（逆问题/稀疏弱信号）与数字生命（复杂系统/自组织涌现）之间的结构类比与检索词生成。
4. **本地实验追踪、私有阴性结果库与假设演化树**
   - `research_lab_log`：自动采集 Git commit/diff 快照，记录成功实验、阴性结果（Negative Results）与意外涌现。
   - `research_lab_query`：跨实验、失败库、论文审计、假设与类比记录检索。
   - `research_hypothesis_upsert`：追踪假设演化状态（`proposed` → `testing` → `supported` / `refuted` / `pivoted`）。

## 数据存储位置

- 当前工作目录存在时，自动保存在 `<工作目录>/.research-forge/` 下（同时生成 `.json` 结构化数据与 `.md` 人类可读报告）。
- 活跃持久化目标索引保存在 `E:\dsh-research-forge\data\active-goals.json`，支持跨会话与重启恢复。

## 典型触发话术（直接在 DSH 对话框使用）

- **持久化盲评写论文**：
  > 启动持久化科研目标：基于当前目录的实验数据写出《射线焊缝微小裂纹识别》论文初稿到 `draft.md`，要求内部盲评 >= 80 分且零硬伤，未达标前不要停下问我意见。
- **论文防灌水审计**：
  > 用 `research_audit_paper` 审计这篇轴承故障诊断论文，重点查有没有滑窗数据泄露和跨转速验证。
- **跨学科找创新点**：
  > 用 `research_cross_analogy` 把“切削颤振早期失稳预警”映射到数字生命和无损检测领域，找可迁移的数学指标。
- **沉淀与反查失败实验**：
  > 把刚才低信噪比下 VMD 参数发散的失败实验记进私有失败库（`research_lab_log`）。
