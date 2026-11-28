import { ToolArgsError } from '@deepseek-ai/dsh-tools';
import { ValidationError } from '../core/validation.js';

/** 将 core 输入契约错误转换为宿主可识别的工具参数错误。 */
export function assertToolArgs(validate) {
  try {
    return validate();
  } catch (error) {
    if (error instanceof ValidationError) {
      throw new ToolArgsError([`${error.field}: ${error.reason}`]);
    }
    throw error;
  }
}
