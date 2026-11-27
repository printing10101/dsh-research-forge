import { redactPath } from './validation.js';

/** 实验与产物溯源功能的稳定错误码。 */
export const ERROR_CODES = Object.freeze({
  ARTIFACT_NOT_FOUND: 'ARTIFACT_NOT_FOUND',
  ARTIFACT_OUTSIDE_PROJECT: 'ARTIFACT_OUTSIDE_PROJECT',
  ARTIFACT_NOT_FILE: 'ARTIFACT_NOT_FILE',
  ARTIFACT_READ_FAILED: 'ARTIFACT_READ_FAILED',
});

/** 产物快照可预期错误，工具层据此返回可读 content。 */
export class ArtifactError extends Error {
  constructor(code, message, details = {}, cause) {
    super(redactPath(message), cause === undefined ? undefined : { cause });
    this.name = 'ArtifactError';
    this.code = code;
    for (const [key, value] of Object.entries(details)) {
      this[key] = /path$/i.test(key) ? redactPath(value) : value;
    }
  }
}

export function formatArtifactError(error) {
  const code = error instanceof ArtifactError ? error.code : ERROR_CODES.ARTIFACT_READ_FAILED;
  return `实验产物溯源失败 [${code}]：${redactPath(error?.message || String(error))}`;
}
