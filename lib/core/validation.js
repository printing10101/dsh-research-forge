import os from 'node:os';

export const RECORD_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** 工具与 core 共用的输入校验错误；宿主工具层负责转换为 ToolArgsError。 */
export class ValidationError extends Error {
  constructor(field, reason) {
    if (field && typeof field === 'object') {
      reason = field.reason;
      field = field.field;
    }
    super(`${field}: ${reason}`);
    this.name = 'ValidationError';
    this.code = 'INVALID_INPUT';
    this.field = field;
    this.reason = reason;
  }
}

/**
 * 校验文本长度。默认去除首尾空白；返回规范化后的值，不静默截断。
 * @param {unknown} value
 * @param {string} field
 * @param {{ max?: number, min?: number, trim?: boolean }} [options]
 * @returns {string}
 */
export function assertText(value, field, { max, min = 1, trim = true } = {}) {
  if (typeof value !== 'string') {
    throw new ValidationError(field, 'must be a string');
  }
  const normalized = trim ? value.trim() : value;
  if (normalized.length < min) {
    throw new ValidationError(field, `must contain at least ${min} character(s)`);
  }
  if (max !== undefined && normalized.length > max) {
    throw new ValidationError(field, `must contain at most ${max} characters`);
  }
  return normalized;
}

/**
 * 校验字符串数组及数组/单项上限。空数组合法，空字符串项非法。
 * @param {unknown} value
 * @param {string} field
 * @param {{ maxItems?: number, maxItemLength?: number }} [options]
 * @returns {string[]}
 */
export function assertTextArray(value, field, { maxItems, maxItemLength } = {}) {
  if (!Array.isArray(value)) {
    throw new ValidationError(field, 'must be an array of strings');
  }
  if (maxItems !== undefined && value.length > maxItems) {
    throw new ValidationError(field, `must contain at most ${maxItems} items`);
  }
  return Array.from(value, (item, index) => assertText(item, `${field}[${index}]`, {
    max: maxItemLength,
    min: 1,
  }));
}

/**
 * 校验枚举值。允许 Set 或数组，返回去除首尾空白后的值。
 * @param {unknown} value
 * @param {string} field
 * @param {Iterable<string>} allowed
 * @returns {string}
 */
export function assertEnum(value, field, allowed) {
  if (typeof value !== 'string') {
    throw new ValidationError(field, 'must be a string');
  }
  const allowedValues = allowed instanceof Set ? allowed : new Set(allowed);
  const normalized = value.trim();
  if (!allowedValues.has(normalized)) {
    throw new ValidationError(field, `must be one of: ${Array.from(allowedValues).join(', ')}`);
  }
  return normalized;
}

/**
 * 校验存储记录 ID，避免路径穿越与非法文件名字符。
 * @param {unknown} value
 * @param {string} [field]
 * @returns {string}
 */
export function assertRecordId(value, field = 'id') {
  if (typeof value !== 'string' || !RECORD_ID_PATTERN.test(value)) {
    throw new ValidationError(
      field,
      'must contain only 1-128 letters, numbers, underscores, or hyphens',
    );
  }
  return value;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 将错误消息或路径中的用户主目录替换为 ~，同时兼容 Windows 大小写与斜杠形式。
 * @param {unknown} value
 * @param {{ homeDir?: string }} [options]
 * @returns {string}
 */
export function redactPath(value, { homeDir = os.homedir() } = {}) {
  const text = String(value ?? '');
  const cleanHome = typeof homeDir === 'string' ? homeDir.replace(/[\\/]+$/, '') : '';
  if (!cleanHome) return text;

  const variants = new Set([
    cleanHome,
    cleanHome.replace(/\\/g, '/'),
    cleanHome.replace(/\//g, '\\'),
  ]);
  let redacted = text;
  for (const variant of variants) {
    if (!variant) continue;
    const pattern = new RegExp(escapeRegExp(variant), process.platform === 'win32' ? 'gi' : 'g');
    redacted = redacted.replace(pattern, '~');
  }
  return redacted;
}
