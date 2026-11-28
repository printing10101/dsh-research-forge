import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';

import { ArtifactError, ERROR_CODES } from './errors.js';
import { redactPath } from './validation.js';

/**
 * 采集不包含用户名、主机名或绝对路径的运行时环境快照。
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   nodeVersion?: string,
 *   platform?: string,
 *   arch?: string,
 *   now?: () => Date,
 * }} [options]
 * @returns {{ nodeVersion: string, platform: string, arch: string, ci: boolean, recordedAt: string }}
 */
export function captureEnvironmentSnapshot({
  env = process.env,
  nodeVersion = process.version,
  platform = process.platform,
  arch = process.arch,
  now = () => new Date(),
} = {}) {
  const ciValue = String(env.CI ?? '').trim().toLowerCase();
  const ci = ciValue !== '' && !['0', 'false', 'no', 'off'].includes(ciValue);

  return {
    nodeVersion,
    platform,
    arch,
    ci,
    recordedAt: now().toISOString(),
  };
}

function isPathInside(parentPath, candidatePath) {
  const relative = path.relative(parentPath, candidatePath);
  return relative === ''
    || (relative !== '..'
      && !relative.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relative));
}

/**
 * 对项目内产物逐个解析 realpath、校验边界并计算 SHA256。
 * 输入路径仅用于解析与错误消息；持久化快照只保存项目相对路径。
 * @param {string} cwd
 * @param {string[]} artifactPaths
 * @returns {Promise<Array<{ relativePath: string, sha256: string, sizeBytes: number }>>}
 */
export async function snapshotArtifacts(cwd, artifactPaths) {
  let projectRoot;
  try {
    projectRoot = await fs.promises.realpath(path.resolve(cwd));
  } catch (error) {
    throw new ArtifactError(
      ERROR_CODES.ARTIFACT_READ_FAILED,
      `无法解析项目根目录（${redactPath(error.message)}）`,
      {},
      error,
    );
  }

  const snapshots = [];
  for (const rawInputPath of artifactPaths) {
    const inputPath = String(rawInputPath);
    const resolvedPath = path.resolve(projectRoot, inputPath);
    let realPath;
    try {
      realPath = await fs.promises.realpath(resolvedPath);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
        throw new ArtifactError(
          ERROR_CODES.ARTIFACT_NOT_FOUND,
          `产物不存在：${inputPath}`,
          { inputPath },
          error,
        );
      }
      throw new ArtifactError(
        ERROR_CODES.ARTIFACT_READ_FAILED,
        `无法解析产物路径：${inputPath}（${redactPath(error.message)}）`,
        { inputPath },
        error,
      );
    }

    if (!isPathInside(projectRoot, realPath)) {
      throw new ArtifactError(
        ERROR_CODES.ARTIFACT_OUTSIDE_PROJECT,
        `产物越出项目根目录：${inputPath}`,
        { inputPath },
      );
    }

    let stat;
    let sha256;
    let handle;
    try {
      const before = await fs.promises.lstat(realPath);
      handle = await fs.promises.open(realPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      stat = await handle.stat();
      if (!stat.isFile()) {
        throw new ArtifactError(ERROR_CODES.ARTIFACT_NOT_FILE, `产物不是普通文件：${inputPath}`, { inputPath });
      }
      if (`${before.dev}:${before.ino}` !== `${stat.dev}:${stat.ino}`) {
        throw new Error('产物在打开时被替换');
      }
      const hash = createHash('sha256');
      await pipeline(handle.createReadStream(), hash);
      sha256 = hash.digest('hex');
    } catch (error) {
      if (error instanceof ArtifactError) throw error;
      throw new ArtifactError(
        ERROR_CODES.ARTIFACT_READ_FAILED,
        `无法计算产物 SHA256：${inputPath}（${redactPath(error.message)}）`,
        { inputPath },
        error,
      );
    } finally {
      await handle?.close();
    }

    snapshots.push({
      relativePath: path.relative(projectRoot, realPath).split(path.sep).join('/'),
      sha256,
      sizeBytes: stat.size,
    });
  }

  return snapshots;
}
