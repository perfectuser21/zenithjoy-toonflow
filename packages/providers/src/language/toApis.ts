const rules = [{
  type: "input",
  field: "apiKey" as const,
  title: "ToAPIs API Key",
  value: "",
  props: { type: "password", showPassword: true, autocomplete: "off" },
}];

export default {
  id: "toApis" as const,
  label: "ToAPIs",
  icon: "",
  version: "1.0.0",
  apiUrl: "https://api.toapis.cn",
  protocol: "openai-completions",
  readme: "使用 ToAPIs API Key 动态读取当前账号可用的文本模型。",
  rules,
  models: [],
} satisfies ProviderDefinition<typeof rules>;
