import { makeId, saveRecord } from './storage.js';
import { resolveProjectVaultDir } from './project-store.js';
import { validateCrossAnalogyInput } from './input-validation.js';

/**
 * 内置跨学科底层数学骨架映射库：
 * 打通「机械震颤（动力学与时频信号）」「无损检测 AI（逆问题/波传播/弱信号）」「数字生命（复杂系统/自组织/演化）」。
 */
export const STRUCTURAL_BRIDGES = [
  {
    key: 'early-warning-phase-transition',
    mathCore: '非线性动力系统分岔与临界慢化（Bifurcation & Critical Slowing Down）',
    keywords: ['颤振', '失稳', '早期预警', '分岔', '混沌', '相变', 'chatter', 'bifurcation', 'early warning', 'instability'],
    mappings: {
      'mechanical-vibration': '切削颤振/转子失稳前兆检测（李雅普诺夫指数、递归图、时频熵突变）',
      'ndt-ai': '材料疲劳微裂纹萌生到宏观断裂的声发射（AE）前兆识别',
      'digital-life': '复杂生态系统/人工生命种群崩溃前的临界慢化指标（方差上升、自相关滞后增大）',
    },
    transferIdeas: [
      '将生态学/数字生命中的临界慢化指标（AR(1) 自相关 + 滑动方差 + 偏度）迁移到机械颤振或声发射早衰监测，作为物理先验特征输入轻量化时序网络。',
      '用机械动力学中的相空间重构（Takens 嵌入定理）分析数字生命多智能体的宏观涌现轨迹，量化“有序-混沌边缘”相变点。',
    ],
    searchTerms: ['critical slowing down early warning signal', 'bifurcation precursor time series', 'recurrence quantification analysis chatter'],
  },
  {
    key: 'weak-signal-inverse-sparse',
    mathCore: '强噪声背景下的逆问题与稀疏/低秩分解（Inverse Problem & Sparse/Low-Rank Recovery）',
    keywords: ['弱信号', '信噪比', '噪声', '缺陷', '超声', '射线', '焊缝', '逆问题', '小样本', 'snr', 'weak signal', 'defect', 'ndt', 'sparse'],
    mappings: {
      'mechanical-vibration': '强背景噪声下的早期轴承微弱冲击特征提取（随机共振、变分模态分解 VMD、稀疏编码）',
      'ndt-ai': '低对比度射线焊缝微小气孔/裂纹识别、超声回波弱缺陷重建（压缩感知、物理引导去噪 PINN）',
      'digital-life': '生物感知系统（如侧线感知、脉冲神经网络 SNN、随机共振）在极低信噪比下的自适应信号放大机制',
    },
    transferIdeas: [
      '把机械振动中成熟的“自适应随机共振（Stochastic Resonance）”或“广义解调”引入无损检测弱缺陷成像，先做物理增强再做检测器识别。',
      '借鉴数字生命/神经形态计算中的脉冲神经网络（SNN）事件驱动机制，过滤无损检测和振动监测中的海量平稳背景帧，只对异常突变脉冲响应。',
    ],
    searchTerms: ['stochastic resonance weak fault detection', 'physics-informed neural network NDT inverse problem', 'spiking neural network anomaly detection low SNR'],
  },
  {
    key: 'swarm-emergence-sensor-fusion',
    mathCore: '局部交互驱动的全局涌现与分布式共识（Local-to-Global Emergence & Distributed Consensus）',
    keywords: ['涌现', '数字生命', '多智能体', '集群', '自组织', '演化', '传感器融合', '图网络', 'emergence', 'alife', 'swarm', 'self-organization', 'evolution'],
    mappings: {
      'mechanical-vibration': '多测点振动传感器阵列的模态协同辨识与故障定位（图神经网络 GNN + 空间耦合动力学）',
      'ndt-ai': '多模态无损检测（超声+涡流+射线）缺陷置信度协同融合与自适应扫描路径规划',
      'digital-life': '人工生命/元胞自动机/群体智能中的局部规则涌现、信息素协同与神经演化（NEAT / MAP-Elites）',
    },
    transferIdeas: [
      '用数字生命中的质量多样性演化算法（MAP-Elites）自动搜索无损检测的数据增强策略或极端罕见缺陷仿真样本库，解决小样本长尾问题。',
      '将多智能体分布式共识机制用于大型结构件的多传感器健康监测，让每个传感器节点作为轻量 Agent 局部交互，涌现出全局损伤定位图。',
    ],
    searchTerms: ['quality diversity MAP-Elites synthetic defect generation', 'multi-agent sensor fusion structural health monitoring', 'cellular automata morphogenesis anomaly detection'],
  },
];

/**
 * 匹配最相关的跨学科数学骨架，并持久化本次结构类比记录。
 */
export function runStructuralAnalogy(cwd, input) {
  validateCrossAnalogyInput(input);
  const vaultDir = resolveProjectVaultDir(cwd);
  const now = new Date().toISOString();
  const id = makeId('analogy');

  const queryText = `${input.problemStatement || ''} ${input.sourceDomain || ''} ${input.targetDomain || ''} ${input.mathAbstraction || ''}`.toLowerCase();

  const ranked = STRUCTURAL_BRIDGES.map((bridge) => {
    let hits = 0;
    for (const kw of bridge.keywords) {
      if (queryText.includes(kw.toLowerCase())) hits += 1;
    }
    return { bridge, hits };
  }).sort((a, b) => b.hits - a.hits);

  const matched = ranked.filter((r) => r.hits > 0).map((r) => r.bridge);
  const selected = matched;

  const record = {
    id,
    sourceDomain: String(input.sourceDomain || 'unspecified').trim(),
    targetDomain: String(input.targetDomain || 'cross-domain').trim(),
    problemStatement: String(input.problemStatement || '').trim(),
    mathAbstraction: String(input.mathAbstraction || (selected[0]?.mathCore ?? '')).trim(),
    status: selected.length > 0 ? 'matched' : 'no_match',
    matchedBridges: selected.map((b) => ({
      key: b.key,
      mathCore: b.mathCore,
      mappings: b.mappings,
      transferIdeas: b.transferIdeas,
      searchTerms: b.searchTerms,
    })),
    customHypothesis: String(input.customHypothesis || '').trim(),
    createdAt: now,
    updatedAt: now,
  };

  saveRecord(vaultDir, 'analogies', record, renderAnalogyMarkdown(record));
  return record;
}

export function renderAnalogyMarkdown(rec) {
  const lines = [
    `# 跨学科结构类比与迁移档案（${rec.sourceDomain} → ${rec.targetDomain}）`,
    '',
    `- **ID**: \`${rec.id}\``,
    `- **原始瓶颈**: ${rec.problemStatement}`,
    `- **底层数学抽象**: ${rec.mathAbstraction}`,
    `- **匹配状态**: ${rec.status === 'no_match' ? 'no_match（无关键词命中）' : 'matched'}`,
    '',
  ];
  if (rec.matchedBridges.length === 0) {
    lines.push('未命中内置数学骨架；请补充更具体的现象、机制或数学抽象关键词。', '');
  }
  for (const b of rec.matchedBridges) {
    lines.push(`## 数学骨架：${b.mathCore}`);
    lines.push(`- **机械震颤映射**: ${b.mappings['mechanical-vibration']}`);
    lines.push(`- **无损检测 AI 映射**: ${b.mappings['ndt-ai']}`);
    lines.push(`- **数字生命映射**: ${b.mappings['digital-life']}`);
    lines.push('- **可迁移创新切口**:');
    for (const idea of b.transferIdeas) lines.push(`  - ${idea}`);
    lines.push(`- **推荐跨领域检索词**: \`${b.searchTerms.join('` | `')}\``);
    lines.push('');
  }
  if (rec.customHypothesis) {
    lines.push('## 衍生研究假设', rec.customHypothesis, '');
  }
  return lines.join('\n');
}
