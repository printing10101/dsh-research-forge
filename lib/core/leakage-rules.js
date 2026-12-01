// 确定性数据泄露规则引擎：输入是 lib/python/ast_dump.py 产出的行号标注 AST（JSON），
// 输出 findings / passed。所有判断只看代码结构，不依赖模型自述，同一份代码永远得到同一份结果。

const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low'];

const WINDOW_CALL_RE = /(sliding_?window|rolling|stride|segment|slice|patch|chunk|window|unfold|frame)/i;
const GROUP_AWARE_SPLIT_RE = /^(GroupKFold|GroupShuffleSplit|LeaveOneGroupOut|LeavePGroupsOut|StratifiedGroupKFold|TimeSeriesSplit)$/;
const SPLIT_RE = /^(train_test_split|ShuffleSplit|KFold|StratifiedKFold|RepeatedKFold|RepeatedStratifiedKFold|cross_val_score|cross_validate|GridSearchCV|RandomizedSearchCV|learning_curve|validation_curve|random_split)$/;
const PREPROCESSOR_RE = /(Scaler|Normalizer|PCA|LDA|NMF|Selector|SelectKBest|SelectFromModel|SelectPercentile|RFE|RFECV|VarianceThreshold|SMOTE|Sampler|Imputer|Transformer|Encoder|Vectorizer|Binarizer|PolynomialFeatures|KBinsDiscretizer)/i;
const SELECTOR_RE = /(SelectKBest|SelectFromModel|SelectPercentile|RFE|RFECV|VarianceThreshold|chi2|f_classif|f_regression|mutual_info|Selector)/i;
const METRIC_RE = /^(accuracy_score|f1_score|precision_score|recall_score|roc_auc_score|balanced_accuracy_score|mean_squared_error|mean_absolute_error|r2_score|log_loss|cohen_kappa_score|confusion_matrix|classification_report)$/;
const GROUP_KEY_RE = /(subject|patient|bearing|unit|device|machine|engine|motor|gearbox|record|file|specimen|run_id|sample_id|case_id|test_id|wheel|instance|individual|participant|piece_id|workpiece|serial)/i;
const TIME_KEY_RE = /(time|timestamp|date|seq|order|cycle|_t$|_idx$|_index$)/i;
const TEST_NAME_RE = /(^|_)test(_|$)|_test$/i;

const RULES = Object.freeze({
  WINDOW_SPLIT_WITHOUT_GROUPS: {
    severity: 'critical',
    title: '滑窗后随机划分，相邻窗口跨训练/测试集',
    why: '同一根信号被切成重叠或相邻窗口后，训练集与测试集会共享同一段原始波形、同一个试件与同一种工况；模型只需记住片段即可得高分，测试指标严重虚高。这是轴承/振动/振动-NDT 文献里最常见、也最容易被审稿人一票否决的泄露方式。',
    fix: '按试件/文件/工况分组划分：GroupShuffleSplit 或 train_test_split(..., groups=file_ids)；划分完成后再对训练集做滑窗与增广。',
  },
  OVERLAPPING_WINDOWS_RANDOM_SPLIT: {
    severity: 'critical',
    title: '步长小于窗长，相邻窗口内容重叠，再随机划分',
    why: 'stride < window 时相邻窗口共享 (window-stride)/window 的原始采样点，随机划分后同一段波形会同时出现在训练集与测试集，模型可以直接背题。',
    fix: '先按记录/试件划分再滑窗，或令 stride ≥ window，并按 group 划分。',
  },
  PREPROCESS_FIT_BEFORE_SPLIT: {
    severity: 'critical',
    title: '预处理器在全量数据上 fit，再划分训练/测试',
    why: '归一化、降维、重采样等步骤看到了测试集的分布，测试集信息提前泄漏到训练流程；正确做法是只在训练集上 fit、对测试集只 transform。',
    fix: '把预处理器放进 Pipeline，用 train_test_split / GroupKFold 之后再 fit；或手动 scaler.fit(X_train) → transform(X_test)。',
  },
  FEATURE_SELECTION_BEFORE_SPLIT: {
    severity: 'critical',
    title: '特征选择在全量数据上执行，且不在交叉验证管道内',
    why: '用全量数据挑特征等于让测试集参与特征决策，哪怕后续交叉验证再严格也无效（selection bias）。这是 MICCAI 2026 复现研究里最常被抓到的一类泄露。',
    fix: '把 SelectKBest/RFE 等放进 Pipeline([...]) 作为第一个阶段，由 cross_val_score 统一 fit。',
  },
  TEST_SET_USED_IN_TRAINING: {
    severity: 'critical',
    title: '测试集变量直接传入 fit / train / fit_resample',
    why: '测试数据参与了训练或重采样，指标不再是泛化性能估计。',
    fix: '删除对 *_test 变量的任何 fit/train 调用；重采样只对训练集做。',
  },
  GROUP_KEY_PRESENT_BUT_UNGROUPED_SPLIT: {
    severity: 'high',
    title: '代码里存在试件/个体/记录标识列，但划分未按该列分组',
    why: '同一个 bearing / unit / file 的样本同时进入训练与测试，模型可学习到试件个体特征而非故障特征，跨试件性能被高估。',
    fix: '用 groups=df["bearing_id"] 配合 GroupKFold / GroupShuffleSplit；报告时按试件分组统计指标。',
  },
  SHUFFLED_TIME_SERIES_SPLIT: {
    severity: 'high',
    title: '带时间顺序的数据被随机打乱后划分',
    why: '时间序列随机划分会让未来信息流入训练集，实际部署时只能用过去预测未来，离线指标不可信。',
    fix: '使用 TimeSeriesSplit 或按时间切分（前 70% 训练、后 30% 测试），不要 shuffle。',
  },
  TEST_SET_RESPLIT_OR_ALIAS: {
    severity: 'high',
    title: '验证集从测试集二次切分或直接别名',
    why: '用测试集调参后再在测试集上报告指标，等于在测试集上做了模型选择。',
    fix: '从训练集切出验证集：train_test_split(X_train, ...)；测试集只在最终评估时使用一次。',
  },
  TUNING_ON_TEST: {
    severity: 'medium',
    title: '在循环中反复用测试集评估，疑似在测试集上调参',
    why: '对多组超参数都计算测试集指标并挑最好者，测试集实际上变成了验证集，报告的最优值带选择偏差。',
    fix: '循环内改用验证集或 cross_val_score；确定超参数后只在测试集上评估一次。',
  },
  NO_RANDOM_STATE: {
    severity: 'low',
    title: '划分未固定 random_state，结果不可复现',
    why: '不同人运行会得到不同的训练/测试划分，指标波动无法复现。',
    fix: 'train_test_split(..., random_state=42)，并在论文中报告该种子。',
  },
  OPAQUE_DATA_RANDOM_SPLIT: {
    severity: 'medium',
    title: '数据来自外部文件且随机划分，代码里看不到分组/滑窗逻辑',
    why: '样本从 .npy/.mat/.csv 等文件整体读入后直接随机划分，划分是否泄露取决于文件是怎么生成的：若文件里是同一根信号切出的窗口或同一试件的多个样本，随机划分就是泄露。静态分析到这里无法继续判定，必须回看生成数据的脚本。',
    fix: '核对数据生成脚本：窗口是否按文件/试件切分；若是，改为先按文件分组划分再滑窗，或在文件里保留 file_id 并用 groups= 划分。',
  },
});

const PASSED_CHECKS = Object.freeze({
  GROUP_SPLIT_USED: '使用了按组划分（groups= / GroupKFold / GroupShuffleSplit）',
  TIME_SERIES_SPLIT_USED: '使用了时间序列划分（TimeSeriesSplit）',
  PIPELINE_USED: '预处理放入 Pipeline，由交叉验证统一 fit',
  NON_OVERLAPPING_WINDOWS: '步长 ≥ 窗长，相邻窗口不共享采样点',
  RANDOM_STATE_SET: '划分固定了 random_state',
});

function dottedName(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.t === 'Name') return node.f?.id ?? null;
  if (node.t === 'Attribute') {
    const base = dottedName(node.f?.value);
    return base ? `${base}.${node.f.attr}` : node.f?.attr ?? null;
  }
  return null;
}

function lastSegment(name) {
  if (!name) return null;
  const parts = name.split('.');
  return parts[parts.length - 1];
}

function targetNames(node) {
  if (!node) return [];
  if (node.t === 'Name') return [node.f.id];
  if (node.t === 'Tuple' || node.t === 'List') return (node.f?.elts ?? []).flatMap(targetNames);
  if (node.t === 'Attribute') return [dottedName(node)];
  if (node.t === 'Starred') return targetNames(node.f?.value);
  return [];
}

function keywordMap(call) {
  const map = {};
  for (const kw of call.f?.keywords ?? []) {
    if (kw.f?.arg) map[kw.f.arg] = kw.f.value;
  }
  return map;
}

function intLiteral(node) {
  if (!node) return null;
  if (node.t === 'Constant' && typeof node.f?.value === 'number') return node.f.value;
  if (node.t === 'UnaryOp' && node.f?.op?.t === 'USub') {
    const inner = intLiteral(node.f.operand);
    return inner === null ? null : -inner;
  }
  return null;
}

/** 收集子树里的所有 Name 标识符。 */
function namesIn(node, out = new Set()) {
  if (!node || typeof node !== 'object') return out;
  if (node.t === 'Name' && node.f?.id) out.add(node.f.id);
  for (const value of Object.values(node.f ?? {})) {
    if (Array.isArray(value)) value.forEach((item) => namesIn(item, out));
    else if (value && typeof value === 'object') namesIn(value, out);
  }
  return out;
}

function stringConstants(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (node.t === 'Constant' && typeof node.f?.value === 'string') out.push({ value: node.f.value, ln: node.ln });
  const fields = node.f;
  if (fields && typeof fields === 'object') {
    for (const value of Object.values(fields)) {
      if (Array.isArray(value)) value.forEach((item) => stringConstants(item, out));
      else if (value && typeof value === 'object') stringConstants(value, out);
    }
  }
  return out;
}

function newScopeState() {
  return { calls: [], assigns: [], loops: [], functions: [], strings: [], children: [], imports: new Set() };
}

/** 收集一个作用域（模块或函数）内的调用、赋值与循环；子函数的状态挂在 children 上。 */
function collectScope(node, scope, state, insidePipeline = false, loop = null) {
  if (!node || typeof node !== 'object') return;
  const fields = node.f ?? {};

  if (node.t === 'Call') {
    const name = dottedName(fields.func) ?? '';
    const attr = fields.func?.t === 'Attribute' ? fields.func.f.attr : lastSegment(name);
    const entry = {
      node, name, attr, line: node.ln, endLine: node.el,
      args: fields.args ?? [], keywords: keywordMap(node),
      scope, insidePipeline, loop,
    };
    state.calls.push(entry);
    const nestedPipeline = insidePipeline || /Pipeline$/.test(name) || name === 'make_pipeline' || name === 'make_union';
    for (const arg of fields.args ?? []) collectScope(arg, scope, state, nestedPipeline, loop);
    for (const kw of fields.keywords ?? []) collectScope(kw.f?.value, scope, state, nestedPipeline, loop);
    collectScope(fields.func, scope, state, insidePipeline, loop);
    return;
  }

  if (node.t === 'Assign' || node.t === 'AnnAssign' || node.t === 'AugAssign') {
    const targets = node.t === 'AnnAssign' ? targetNames(fields.target) : (fields.targets ?? []).flatMap(targetNames);
    state.assigns.push({ node, targets, value: fields.value, line: node.ln, scope });
    collectScope(fields.value, scope, state, insidePipeline, loop);
    return;
  }

  if (node.t === 'For' || node.t === 'AsyncFor' || node.t === 'While') {
    const body = fields.body ?? [];
    const loopInfo = { line: node.ln, endLine: node.el ?? (body.at(-1)?.el ?? node.ln), targets: (fields.target ? [fields.target] : (fields.targets ?? [])).flatMap(targetNames) };
    state.loops.push(loopInfo);
    collectScope(fields.iter, scope, state, insidePipeline, loop);
    for (const stmt of body) collectScope(stmt, scope, state, insidePipeline, loopInfo);
    for (const stmt of fields.orelse ?? []) collectScope(stmt, scope, state, insidePipeline, loop);
    return;
  }

  if (node.t === 'FunctionDef' || node.t === 'AsyncFunctionDef') {
    state.functions.push({ name: fields.name, line: node.ln, endLine: node.el, node });
    const child = newScopeState();
    state.children.push(child);
    for (const stmt of fields.body ?? []) collectScope(stmt, fields.name, child, false, null);
    for (const stmt of fields.decorator_list ?? []) collectScope(stmt, scope, state, insidePipeline, loop);
    return;
  }

  if (node.t === 'ImportFrom' && fields.module) {
    for (const alias of fields.names ?? []) state.imports.add(`${fields.module}.${alias.f?.name ?? ''}`);
  }

  for (const [key, value] of Object.entries(fields)) {
    if (key === 'context' || key === 'type_comment') continue;
    if (Array.isArray(value)) value.forEach((item) => collectScope(item, scope, state, insidePipeline, loop));
    else if (value && typeof value === 'object') collectScope(value, scope, state, insidePipeline, loop);
  }
}

function analyzeFile(file) {
  const state = newScopeState();
  collectScope(file.tree, '<module>', state);
  stringConstants(file.tree, state.strings);
  // 函数体内的调用/赋值/循环与模块级一起参与分析；scope 字段保留来源函数名。
  const allScopes = [state, ...state.children];
  state.calls = allScopes.flatMap((s) => s.calls);
  state.assigns = allScopes.flatMap((s) => s.assigns);
  state.loops = allScopes.flatMap((s) => s.loops);
  const findings = [];
  const passed = [];
  const add = (code, line, extra = {}) => {
    const rule = RULES[code];
    findings.push({ code, severity: rule.severity, line, file: file.path, title: rule.title, why: rule.why, fix: rule.fix, detector: 'ast-python', ...extra });
  };
  const pass = (code, line) => passed.push({ code, line, file: file.path, summary: PASSED_CHECKS[code] });

  const callsIn = (scope) => state.calls.filter((c) => c.scope === scope);

  // --- 划分调用 ---
  const splitCalls = state.calls.filter((c) => SPLIT_RE.test(c.attr) && !GROUP_AWARE_SPLIT_RE.test(c.attr));
  const groupSplits = state.calls.filter((c) => GROUP_AWARE_SPLIT_RE.test(c.attr));
  const groupedKw = splitCalls.filter((c) => c.keywords.groups);
  const usesGroups = groupSplits.length > 0 || groupedKw.length > 0;
  if (usesGroups) pass(groupSplits.some((c) => c.attr === 'TimeSeriesSplit') ? 'TIME_SERIES_SPLIT_USED' : 'GROUP_SPLIT_USED', (groupSplits[0] ?? groupedKw[0]).line);
  const ungroupedSplits = usesGroups ? splitCalls.filter((c) => !c.keywords.groups) : splitCalls;

  // --- 滑窗信号与窗口参数 ---
  const windowCalls = state.calls.filter((c) => WINDOW_CALL_RE.test(c.name) && !(c.attr === 'reshape' && c.args.length < 3));
  let windowLen = null;
  let stride = null;
  for (const a of state.assigns) {
    if (!a.value) continue;
    const value = intLiteral(a.value);
    if (value === null || value <= 0) continue;
    for (const name of a.targets) {
      const base = lastSegment(name) ?? '';
      if (/^(win(dow)?(_len(gth)|_size|len|size)?|w)$/i.test(base) && windowLen === null) windowLen = value;
      if (/^(stride|hop|step(_size)?|s)$/i.test(base) && stride === null) stride = value;
    }
  }

  const firstSplit = ungroupedSplits[0];
  if (windowCalls.length > 0 && ungroupedSplits.length > 0) {
    add('WINDOW_SPLIT_WITHOUT_GROUPS', firstSplit.line, { relatedLines: windowCalls.slice(0, 3).map((c) => c.line) });
  }
  if (windowLen !== null && stride !== null && windowCalls.length > 0) {
    const overlap = Math.max(0, (windowLen - stride) / windowLen);
    if (overlap > 0 && ungroupedSplits.length > 0) {
      add('OVERLAPPING_WINDOWS_RANDOM_SPLIT', firstSplit.line, { detail: `window=${windowLen}, stride=${stride}，相邻窗口重叠 ${(overlap * 100).toFixed(0)}%` });
    } else if (overlap === 0) {
      pass('NON_OVERLAPPING_WINDOWS', windowCalls[0].line);
    }
  }

  // --- 外部文件读入的样本随机划分：代码里看不到分组/滑窗逻辑，只能提示人工核对 ---
  if (windowCalls.length === 0) {
    const LOADER_ATTRS = new Set(['load', 'loadmat', 'read_csv', 'read_pickle', 'read_excel', 'read_parquet', 'read_hdf', 'read_table', 'fromfile', 'read_tfrecord', 'load_data', 'load_pandas', 'savemat']);
    const assignedNames = new Set(state.assigns.flatMap((a) => a.targets));
    // 从外部文件读入的变量，以及由它直接派生（下标/属性/reshape 等）的变量，都算"来源不透明"。
    const loaderAssigned = new Set();
    // `a, b = np.load(x), np.load(y)` 这种元组赋值逐元素判断。
    const isLoaderExpr = (node) => {
      if (!node) return false;
      if (node.t === 'Tuple' || node.t === 'List') return (node.f?.elts ?? []).some(isLoaderExpr);
      return node.t === 'Call' && LOADER_ATTRS.has(node.f?.func?.f?.attr ?? lastSegment(dottedName(node.f?.func)));
    };
    for (const a of state.assigns) {
      if (!a.value) continue;
      const isLoaderCall = isLoaderExpr(a.value);
      const derivedFromLoaded = [...namesIn(a.value)].some((n) => loaderAssigned.has(n));
      if (isLoaderCall || derivedFromLoaded) a.targets.forEach((t) => loaderAssigned.add(t));
    }
    const opaqueSplit = ungroupedSplits.find((c) => ['train_test_split', 'ShuffleSplit', 'KFold', 'StratifiedKFold', 'RepeatedKFold'].includes(c.attr));
    if (opaqueSplit) {
      const first = dottedName(opaqueSplit.args[0]);
      if (first && (loaderAssigned.has(first) || !assignedNames.has(first))) {
        add('OPAQUE_DATA_RANDOM_SPLIT', opaqueSplit.line, { detail: `${first} 来自外部数据文件或未在本文件内生成，随机划分是否泄露取决于文件生成方式` });
      }
    }
  }

  // --- 预处理器 fit 先于划分 ---
  const ctorVar = new Map();
  for (const a of state.assigns) {
    if (a.value?.t === 'Call' && a.targets.length === 1) {
      const ctor = dottedName(a.value.f?.func);
      if (ctor && PREPROCESSOR_RE.test(ctor)) ctorVar.set(a.targets[0], ctor);
    }
  }
  const fitCalls = state.calls.filter((c) => ['fit', 'fit_transform'].includes(c.attr) && c.args.length > 0);
  const pipelineCalls = state.calls.filter((c) => /Pipeline$/.test(c.name) || c.name === 'make_pipeline');
  if (pipelineCalls.length > 0) pass('PIPELINE_USED', pipelineCalls[0].line);

  const splitLines = splitCalls.map((c) => ({ line: c.line, scope: c.scope, args: c.args.map(dottedName).filter(Boolean) }));
  const preprocessorFits = fitCalls.filter((fit) => {
    const receiver = fit.node.f?.func?.f?.value;
    const receiverName = dottedName(receiver);
    const inlineCtor = receiver?.t === 'Call' ? dottedName(receiver.f?.func) : null;
    const ctor = (receiverName && ctorVar.get(receiverName)) || inlineCtor || receiverName;
    fit.preprocessorCtor = ctor;
    return ctor && PREPROCESSOR_RE.test(ctor) && !fit.insidePipeline;
  });
  // fit_transform 产出（或被原地覆盖）的变量已"看到"全量数据，后续划分用到它同样泄露。
  const taintedVars = new Set(preprocessorFits.filter((f) => f.attr === 'fit_transform').map((f) => {
    const assign = state.assigns.find((a) => a.value === f.node);
    return assign ? assign.targets : [];
  }).flat());
  for (const fit of preprocessorFits) {
    const assignTargets = fit.attr === 'fit_transform'
      ? (state.assigns.find((a) => a.value === fit.node)?.targets ?? [])
      : [];
    const dataNames = [...new Set([dottedName(fit.args[0]), ...assignTargets].filter(Boolean))];
    if (dataNames.length === 0) continue;
    if (dataNames.some((name) => TEST_NAME_RE.test(name))) continue; // 由 TEST_SET_USED_IN_TRAINING 单独报告
    // 对标签做 OneHot/Ordinal 编码只是类别名映射，不携带测试集分布信息，不算泄露。
    if (/Encoder/.test(fit.preprocessorCtor) && dataNames.every((name) => /label|target|class|^y(_|$)/i.test(name))) continue;
    for (const { line, scope, args } of splitLines) {
      if (line <= fit.line) continue;
      const sameScope = scope === fit.scope || fit.scope === '<module>';
      const helperCalledBeforeSplit = !sameScope && fit.scope !== '<module>'
        && callsIn(scope).some((c) => c.line < line && c.name === fit.scope);
      if (!sameScope && !helperCalledBeforeSplit) continue;
      if (!args.some((a) => dataNames.includes(a) || taintedVars.has(a))) continue;
      const selector = SELECTOR_RE.test(fit.preprocessorCtor);
      add(selector ? 'FEATURE_SELECTION_BEFORE_SPLIT' : 'PREPROCESS_FIT_BEFORE_SPLIT', fit.line, { relatedLines: [line], detail: `${fit.preprocessorCtor.split('.').pop()}.${fit.attr}(...) 作用于 ${dataNames.join('/')}，在第 ${fit.line} 行；划分在第 ${line} 行` });
      break;
    }
  }

  // --- 测试集进入训练 ---
  for (const c of state.calls) {
    if (!['fit', 'train', 'fit_resample', 'partial_fit'].includes(c.attr)) continue;
    const hit = c.args.find((arg) => TEST_NAME_RE.test(dottedName(arg) ?? ''));
    if (hit) add('TEST_SET_USED_IN_TRAINING', c.line, { detail: `${c.name}(…${dottedName(hit)}…)` });
  }

  // --- 测试集二次切分 / 别名 ---
  for (const c of splitCalls) {
    if (c.attr !== 'train_test_split') continue;
    const first = dottedName(c.args[0]) ?? '';
    const targets = state.assigns.filter((a) => a.value === c.node).flatMap((a) => a.targets);
    if (TEST_NAME_RE.test(first) && targets.some((t) => /val/i.test(t))) {
      add('TEST_SET_RESPLIT_OR_ALIAS', c.line, { detail: `从 ${first} 二次切分出验证集` });
    }
  }
  for (const a of state.assigns) {
    if (a.value?.t !== 'Name') continue;
    const rhs = a.value.f.id;
    if (TEST_NAME_RE.test(rhs) && a.targets.some((t) => /val/i.test(t))) {
      add('TEST_SET_RESPLIT_OR_ALIAS', a.line, { detail: `${a.targets.join(', ')} = ${rhs}` });
    }
  }

  // --- 分组标识列存在但未分组 ---
  const groupKeyStrings = state.strings.filter((s) => s.value.length <= 40 && !/[./\s]/.test(s.value) && !/^[_A-Z0-9]+$/.test(s.value) && GROUP_KEY_RE.test(s.value));
  const groupNames = state.calls.flatMap((c) => [...c.args.map(dottedName), ...Object.values(c.keywords).map(dottedName)])
    .filter((n) => n && /(group|bearing|subject|unit_id|file_id|patient)/i.test(n));
  if ((groupKeyStrings.length > 0 || groupNames.length > 0) && ungroupedSplits.length > 0) {
    add('GROUP_KEY_PRESENT_BUT_UNGROUPED_SPLIT', firstSplit.line, {
      relatedLines: groupKeyStrings.slice(0, 3).map((s) => s.ln),
      detail: `疑似分组标识：${[...new Set(groupKeyStrings.map((s) => s.value))].slice(0, 3).join('、') || [...new Set(groupNames)].slice(0, 3).join('、')}`,
    });
  }

  // --- 时间序列被打乱 ---
  const shuffleCalls = state.calls.filter((c) => (c.attr === 'sample' && (c.keywords.frac || c.keywords.n)) || c.attr === 'shuffle' || (c.keywords.shuffle && c.keywords.shuffle.f?.value === true));
  const timeKeys = state.strings.filter((s) => s.value.length <= 30 && TIME_KEY_RE.test(s.value));
  const timeVars = state.assigns.flatMap((a) => a.targets).filter((t) => t && TIME_KEY_RE.test(lastSegment(t) ?? ''));
  if (shuffleCalls.length > 0 && (timeKeys.length > 0 || timeVars.length > 0) && ungroupedSplits.length > 0) {
    add('SHUFFLED_TIME_SERIES_SPLIT', shuffleCalls[0].line, { detail: `时间相关名称：${[...new Set([...timeKeys.map((s) => s.value), ...timeVars])].slice(0, 3).join('、') || '未命名'}` });
  }

  // --- 循环内在测试集上评估 ---
  for (const loop of state.loops) {
    const metricInLoop = state.calls.filter((c) => c.loop === loop && (METRIC_RE.test(c.attr) || /score$|evaluate$/.test(c.attr)))
      .filter((c) => [...c.args, ...Object.values(c.keywords)].some((arg) => TEST_NAME_RE.test(dottedName(arg) ?? '')));
    if (metricInLoop.length > 0) add('TUNING_ON_TEST', metricInLoop[0].line, { detail: `循环第 ${loop.line}–${loop.endLine} 行内对测试集评估 ${metricInLoop.length} 次` });
  }

  // --- random_state ---
  const tts = state.calls.filter((c) => c.attr === 'train_test_split');
  if (tts.length > 0 && tts.every((c) => c.keywords.random_state)) pass('RANDOM_STATE_SET', tts[0].line);
  for (const c of tts) if (!c.keywords.random_state) add('NO_RANDOM_STATE', c.line);

  findings.sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) || a.line - b.line);
  return { findings, passed, signals: { splitCalls: splitCalls.length, windowCalls: windowCalls.length, windowLen, stride } };
}

export function analyzePythonFiles(response) {
  const findings = [];
  const passed = [];
  const signals = {};
  for (const file of response.files ?? []) {
    const result = analyzeFile(file);
    findings.push(...result.findings);
    passed.push(...result.passed);
    signals[file.path] = result.signals;
  }
  const severityCount = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const finding of findings) severityCount[finding.severity] += 1;
  const risk = SEVERITY_ORDER.find((severity) => severityCount[severity] > 0) ?? 'none';
  return { findings, passed, severityCount, risk, signals };
}

export const LEAKAGE_SEVERITY_ORDER = SEVERITY_ORDER;
export const LEAKAGE_RULES = RULES;

const SEVERITY_BADGE = { critical: '🔴 critical', high: '🟠 high', medium: '🟡 medium', low: '🔵 low' };
const RISK_BADGE = {
  critical: '🔴 存在致命泄露风险：当前测试指标不可信',
  high: '🟠 高风险：存在会让指标虚高的划分/评估问题',
  medium: '🟡 中等风险：评估流程存在选择偏差',
  low: '🔵 低风险：仅复现性问题',
  none: '🟢 未发现已知泄露模式（仍建议人工核对划分逻辑）',
};

const code = (text) => '`' + String(text) + '`';

export function snippetFor(source, line, related = []) {
  const lines = String(source ?? '').split(/\r?\n/);
  const pick = (n) => (lines[n - 1] ?? '').trim().slice(0, 160);
  const main = pick(line);
  const extra = related.map((n) => `    ↳ L${n}: ${pick(n)}`).filter((s) => !s.endsWith(': ')).slice(0, 2);
  return [main, ...extra].filter(Boolean).join('\n');
}

export function buildScanRecord({ root, targets, response, analysis, durationMs }) {
  const findings = analysis.findings.map((f) => ({ ...f, snippet: snippetFor(response.files.find((x) => x.path === f.file)?.source, f.line, f.relatedLines) }));
  return {
    createdAt: new Date().toISOString(),
    root,
    targets,
    python: response.python ?? null,
    stats: {
      files: response.files?.length ?? 0,
      errors: response.errors?.length ?? 0,
      skipped: response.skipped?.length ?? 0,
      findings: findings.length,
      passed: analysis.passed.length,
      durationMs,
    },
    risk: analysis.risk,
    severityCount: analysis.severityCount,
    findings,
    passed: analysis.passed,
  };
}

export function renderScanMarkdown(record) {
  const lines = [];
  const c = record.severityCount;
  lines.push(`## 🔬 数据泄露扫描 · ${record.stats.files} 个文件 · ${RISK_BADGE[record.risk]}`);
  lines.push('');
  lines.push(`**问题 ${record.stats.findings} 处**（critical ${c.critical} / high ${c.high} / medium ${c.medium} / low ${c.low}） · **防护到位 ${record.stats.passed} 项** · 扫描耗时 ${(record.stats.durationMs / 1000).toFixed(1)}s · 规则确定性（AST 静态分析，不依赖模型判断）`);
  lines.push(`目标：${record.targets.map((t) => code(t)).join('、')}`);
  if (record.stats.errors > 0 || record.stats.skipped > 0) lines.push(`⚠️ 解析失败 ${record.stats.errors} 个、跳过 ${record.stats.skipped} 个文件`);
  lines.push('');
  if (record.findings.length > 0) {
    lines.push('### ❌ 发现的问题');
    lines.push('');
    lines.push('| 级别 | 规则 | 位置 | 详情 |');
    lines.push('|---|---|---|---|');
    for (const f of record.findings) lines.push(`| ${SEVERITY_BADGE[f.severity]} | \`${f.code}\` | \`${f.file}:${f.line}\` | ${f.detail ?? f.title} |`);
    lines.push('');
    lines.push('### 🔍 逐条说明');
    lines.push('');
    record.findings.forEach((f, index) => {
      lines.push(`**${index + 1}. ${SEVERITY_BADGE[f.severity]} \`${f.code}\`** — ${f.title} · \`${f.file}:${f.line}\``);
      lines.push('```python');
      lines.push(f.snippet);
      lines.push('```');
      lines.push(`- 为什么是问题：${f.why}`);
      lines.push(`- 修复：${f.fix}`);
      lines.push('');
    });
  }
  if (record.passed.length > 0) {
    lines.push('### ✅ 已通过的检查');
    lines.push('');
    for (const p of record.passed) lines.push(`- ✅ ${p.summary}（\`${p.file}:${p.line}\`）`);
    lines.push('');
  }
  lines.push('> 规则覆盖：滑窗随机划分、重叠窗口、预处理器/特征选择先于划分、测试集参与训练、分组列未用、时间序列打乱、测试集二次切分、循环调参、random_state。静态分析看结构不看语义，结果请结合数据流人工复核。');
  return lines.join('\n');
}
