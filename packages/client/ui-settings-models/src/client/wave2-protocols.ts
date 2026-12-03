// reuse-exempt: 浏览器模型设置使用的 W2D 渠道协议枚举，与管理 API 序列化形态一致。
export const byokProtocols = [
  { id: 'openai-compatible', label: 'OpenAI Compatible', wire: 'openai-completions', local: false, baseUrl: 'https://api.openai.com/v1' },
  { id: 'anthropic-messages', label: 'Anthropic Messages', wire: 'anthropic-messages', local: false, baseUrl: '' },
  { id: 'ollama', label: 'Ollama', wire: 'openai-completions', local: true, baseUrl: 'http://127.0.0.1:11434' },
  { id: 'lm-studio', label: 'LM Studio', wire: 'openai-completions', local: true, baseUrl: 'http://127.0.0.1:1234/v1' },
] as const

export type ByokProtocol = typeof byokProtocols[number]['id']
