const rules = [{
  type: "input",
  field: "apiKey" as const,
  title: "OpenRouter API Key",
  value: "",
  props: { type: "password", showPassword: true, autocomplete: "off" },
}];

export default {
  id: "openRouter" as const,
  label: "OpenRouter",
  icon: "",
  version: "1.0.0",
  apiUrl: "https://openrouter.ai/api",
  protocol: "openai-completions",
  readme: "使用 OpenRouter API Key 动态读取当前账号可用的文本模型。",
  rules,
  models: [],
} satisfies ProviderDefinition<typeof rules>;
