import path from 'node:path';

/**
 * 归一化路径，统一去除尾部多余分隔符。
 * @param {string | undefined | null} rawPath
 * @returns {string}
 */
export function normalizePath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  const resolved = path.resolve(rawPath.trim());
  return resolved.replace(/[\\/]+$/, '') || resolved;
}

/**
 * 从工具执行上下文或 agent 实例提取当前会话工作目录。
 * @param {object} execOrAgent
 * @returns {string}
 */
export function currentCwd(execOrAgent) {
  const agent = execOrAgent?.agent ?? execOrAgent;
  return normalizePath(agent?.session?.header?.cwd);
}

/**
 * 从工具执行上下文或 agent 实例提取当前会话 ID。
 * @param {object} execOrAgent
 * @returns {string}
 */
export function currentSessionId(execOrAgent) {
  const agent = execOrAgent?.agent ?? execOrAgent;
  const id = agent?.session?.header?.id ?? agent?.id;
  return typeof id === 'string' && id.trim() ? id.trim() : '';
}
