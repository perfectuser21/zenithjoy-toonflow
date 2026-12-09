import type { ScriptSegmentValue } from "@toonflow/nodes-scaffold/values";

export const scriptSegmentNodeType = "remote-scriptSegmentNode";
export const scriptVoiceNodeType = "remote-scriptVoiceNode";
export const scriptMashupNodeType = "remote-scriptMashupNode";

export function scriptDraftRevision(segments: readonly ScriptSegmentValue[]) {
  return JSON.stringify(segments.map(({ id, role, text, revision, speaker, sourceAudioRange }) =>
    speaker || sourceAudioRange ? [id, role, text, revision, speaker, sourceAudioRange] : [id, role, text, revision]));
}

export function reconcileScriptSegments(
  previous: readonly ScriptSegmentValue[],
  suggested: readonly Pick<ScriptSegmentValue, "role" | "text" | "speaker">[],
  createId: () => string = () => crypto.randomUUID(),
) {
  const unused = [...previous];
  return suggested.map(({ role, text, speaker }): ScriptSegmentValue => {
    const match = unused.findIndex(segment => segment.text === text && (!speaker || segment.speaker === speaker));
    const segment = match < 0 ? undefined : unused.splice(match, 1)[0];
    if (!segment) return { id: createId(), role, text, revision: 0, ...(speaker ? { speaker } : {}) };
    return segment.role === role ? segment : { ...segment, role, revision: segment.revision + 1 };
  });
}
