// DSH 工具统一输出契约：返回结构化纯文本给模型，保证兼容 DSH 工具管道校验。
export const OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      content: { type: 'string', required: true },
    },
  },
  render: (_args, value) => [{ type: 'text', text: String(value?.content ?? '') }],
};
