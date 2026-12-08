import type { ScriptSegmentValue } from "@toonflow/nodes-scaffold/values";

export const scriptRoleLabels = {
  unclassified: "未分类", hook: "钩子", pain: "痛点", product: "产品", evidence: "证据", cta: "CTA",
} satisfies Record<ScriptSegmentValue["role"], string>;

const digits = "零一二三四五六七八九";
function ordinal(count: number) {
  if (count < 10) return digits[count] ?? "";
  if (count === 100) return "一百";
  const tens = Math.floor(count / 10);
  const units = count % 10;
  return `${tens > 1 ? digits[tens] : ""}十${units ? digits[units] : ""}`;
}

export function scriptSegmentTitles(segments: readonly Pick<ScriptSegmentValue, "role">[]) {
  const counts = new Map<ScriptSegmentValue["role"], number>();
  return segments.map(({ role }, index) => {
    if (role === "unclassified") return `段落${ordinal(index + 1)}`;
    const count = (counts.get(role) ?? 0) + 1;
    counts.set(role, count);
    const label = scriptRoleLabels[role];
    return role === "pain" || count > 1 ? `${label}${ordinal(count)}` : label;
  });
}
