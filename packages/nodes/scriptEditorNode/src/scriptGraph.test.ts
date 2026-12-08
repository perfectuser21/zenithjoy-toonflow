import { expect, test } from "bun:test";
import { isNodeOutput } from "@toonflow/nodes-scaffold/values";
import { reconcileScriptSegments, readOrderedScriptSegments, scriptDraftRevision } from "./scriptGraph";

test("each analyzed paragraph is a separately linked value with stable identity", () => {
  const source = [
    { role: "hook", text: "开头" },
    { role: "pain", text: "第一句。第二句。" },
    { role: "pain", text: "另一个痛点" },
    { role: "cta", text: "查看详情" },
  ] as const;
  let next = 0;
  const newId = () => "new-" + ++next;
  const first = reconcileScriptSegments([], source, newId);
  const repeated = reconcileScriptSegments(first, source, newId);
  expect(repeated).toEqual(first);
  expect(next).toBe(4);
  const edited = [...first.slice(0, 1), { ...first[1]!, text: "只改第一段痛点", revision: 1 }, ...first.slice(2)];
  expect(scriptDraftRevision(first)).not.toBe(scriptDraftRevision(edited));
  expect(readOrderedScriptSegments([
    { order: 2, segment: edited[2]! }, { order: 0, segment: edited[0]! },
    { order: 3, segment: edited[3]! }, { order: 1, segment: edited[1]! },
  ])).toEqual(edited);
  expect(isNodeOutput({ dataType: "SCRIPT_SEGMENT", value: edited[1] })).toBe(true);
  expect(isNodeOutput({ dataType: "SCRIPT_DRAFT", value: { segments: edited, revision: scriptDraftRevision(edited) } })).toBe(true);
  expect(isNodeOutput({ dataType: "SCRIPT_DRAFT", value: { segments: [edited[0], edited[0]], revision: "duplicate" } })).toBe(false);
});
