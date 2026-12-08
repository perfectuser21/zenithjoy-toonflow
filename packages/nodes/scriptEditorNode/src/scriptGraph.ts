import type { ScriptSegmentValue } from "@toonflow/nodes-scaffold/values";

export const scriptSegmentNodeType = "remote-scriptSegmentNode";
export const scriptVoiceNodeType = "remote-scriptVoiceNode";
export const scriptMashupNodeType = "remote-scriptMashupNode";

export function orderScriptCards<Card extends { order: number; value: ScriptSegmentValue }>(cards: readonly Card[]) {
  const ordered = [...cards].sort((left, right) => left.order - right.order);
  return [...new Map(ordered.map(card => [card.value.id, card])).values()];
}

export function scriptDraftRevision(segments: readonly ScriptSegmentValue[]) {
  return JSON.stringify(segments.map(({ id, role, text, revision }) => [id, role, text, revision]));
}

export function reconcileScriptSegments(
  previous: readonly ScriptSegmentValue[],
  suggested: readonly Pick<ScriptSegmentValue, "role" | "text">[],
  createId: () => string = () => crypto.randomUUID(),
) {
  const unused = [...previous];
  return suggested.map(({ role, text }): ScriptSegmentValue => {
    const match = unused.findIndex(segment => segment.text === text);
    const segment = match < 0 ? undefined : unused.splice(match, 1)[0];
    if (!segment) return { id: createId(), role, text, revision: 0 };
    return segment.role === role ? segment : { ...segment, role, revision: segment.revision + 1 };
  });
}
