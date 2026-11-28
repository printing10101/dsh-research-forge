import { StorageError } from '../core/storage.js';
import { ValidationError, redactPath } from '../core/validation.js';

export function formatProjectError(error) {
  if (!(error instanceof StorageError) && !(error instanceof ValidationError)) throw error;
  const prefix = error instanceof ValidationError && error.field === 'cwd' && /no project/.test(error.reason)
    ? '当前目录未关联科研项目。'
    : `项目操作失败 [${error.code}]: ${redactPath(error.message)}`;
  return prefix;
}

export function renderActionCards(actions) {
  if (!actions.length) return '暂无下一步行动。';
  return actions.map((action, index) => [
    `### 行动卡 ${index + 1}：${action.title}`,
    `- 行动卡 ID：\`${action.id}\``,
    `- 状态：\`${action.status}\``,
    `- 原因：${action.reason || '未填写'}`,
    `- 第一步：${action.firstStep || '未填写'}`,
    `- 预期产出：${action.expectedOutput || '未填写'}`,
    `- 风险：${action.risk || '未填写'}`,
    `- 预计 tokens：${action.estimatedTokens}`,
  ].join('\n')).join('\n\n');
}
