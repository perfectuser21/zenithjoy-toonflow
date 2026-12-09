export const scriptRoles = ["hook", "pain", "product", "evidence", "cta"] as const;

export type ScriptRole = typeof scriptRoles[number];
export type ScriptSegmentRole = ScriptRole | "unclassified";
export type ScriptSource = { kind: "pasted" } | { kind: "video"; path: string; revision: string };
export type ScriptSuggestion = { text: string; segmentRevision: number };
export type ScriptSegment = {
  id: string;
  role: ScriptSegmentRole;
  text: string;
  revision: number;
  speaker?: string;
  sourceAudioRange?: { start: number; end: number };
  aiSuggestion?: ScriptSuggestion;
};
export type ScriptDocument = {
  version: 1;
  source: ScriptSource;
  originalText: string;
  segments: ScriptSegment[];
};

const maxTextLength = 20000;
const maxSegments = 100;
const maxSegmentLength = 2000;

function readText(value: unknown, label: string, maxLength: number) {
  if (typeof value !== "string" || value.length > maxLength) throw new Error(`${label}格式无效`);
  return value;
}

function readRole(value: unknown): ScriptRole {
  const role = scriptRoles.find(role => role === value);
  if (!role) throw new Error("文案段落角色无效");
  return role;
}

function readSegmentRole(value: unknown): ScriptSegmentRole {
  return value === "unclassified" ? value : readRole(value);
}

function splitText(text: string) {
  const paragraphs = text.split(/\n+/).map(value => value.trim()).filter(Boolean);
  if (!paragraphs.length && text.trim()) paragraphs.push(text.trim());
  if (paragraphs.length > maxSegments || paragraphs.some(value => value.length > maxSegmentLength)) {
    throw new Error("稿件最多 100 段，单段最多 2000 字");
  }
  return paragraphs;
}

export function parseSuggestedSegments(text: string, source: string) {
  let parsed: unknown;
  try { parsed = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/gi, "")); }
  catch { throw new Error("AI 未返回有效的分段 JSON，可改用手工分段"); }
  if (!Array.isArray(parsed) || !parsed.length || parsed.length > maxSegments) throw new Error("AI 分段格式无效，可改用手工分段");
  let offset = 0;
  const mismatch = "AI 分段未完整保留当前文案，请重新分析或手工分段。";
  const segments = parsed.map((value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => key !== "role" && key !== "text")) {
      throw new Error("AI 分段格式无效，可改用手工分段");
    }
    const role = readRole("role" in value ? value.role : undefined);
    const suggested = readText("text" in value ? value.text : undefined, "AI 分段文本", maxSegmentLength).replace(/\s/g, "");
    if (!suggested) throw new Error("AI 分段格式无效，可改用手工分段");
    const start = offset;
    for (const character of suggested) {
      while (/\s/.test(source[offset] ?? "")) offset++;
      if (!source.startsWith(character, offset)) throw new Error(mismatch);
      offset += character.length;
    }
    return { role, text: readText(source.slice(start, offset).trim(), "AI 分段文本", maxSegmentLength) };
  });
  if (source.slice(offset).trim()) throw new Error(mismatch);
  return segments;
}

export function createScriptDocument(
  source: ScriptSource,
  originalText: string,
  createId: () => string = () => crypto.randomUUID(),
  suggested?: Pick<ScriptSegment, "role" | "text" | "speaker" | "sourceAudioRange">[],
): ScriptDocument {
  const text = readText(originalText, "原稿", maxTextLength).trim();
  const parts: Pick<ScriptSegment, "role" | "text" | "speaker" | "sourceAudioRange">[] = suggested ?? splitText(text).map(value => ({ role: "unclassified" as const, text: value }));
  if (parts.length > maxSegments || parts.some(part => !part.text.trim() || part.text.length > maxSegmentLength)) {
    throw new Error("稿件最多 100 段，单段最多 2000 字");
  }
  return {
    version: 1,
    source: parseSource(source),
    originalText: text,
    segments: parts.map(part => ({
      id: createId(), role: readSegmentRole(part.role), text: part.text.trim(), revision: 0,
      ...(part.speaker ? { speaker: readText(part.speaker, "说话人", 80).trim() } : {}),
      ...(part.sourceAudioRange ? { sourceAudioRange: part.sourceAudioRange } : {}),
    })),
  };
}

function parseSource(value: unknown): ScriptSource {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("文案来源无效");
  const source = value as Record<string, unknown>;
  if (source.kind === "pasted" && Object.keys(source).length === 1) return { kind: "pasted" };
  if (source.kind === "video" && Object.keys(source).length === 3) {
    const path = readText(source.path, "视频路径", 2000);
    const revision = readText(source.revision, "视频修订", 200);
    if (path && revision) return { kind: "video", path, revision };
  }
  throw new Error("文案来源无效");
}

export function parseScriptDocument(value: unknown): ScriptDocument {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("保存的文案格式无效");
  const document = value as Record<string, unknown>;
  if (document.version !== 1 || !Array.isArray(document.segments) || document.segments.length > maxSegments) throw new Error("保存的文案版本无效");
  const ids = new Set<string>();
  const segments = document.segments.map(value => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("保存的文案段落无效");
    const segment = value as Record<string, unknown>;
    const id = readText(segment.id, "段落 ID", 100);
    const text = readText(segment.text, "段落文本", maxSegmentLength);
    if (!id || ids.has(id) || !Number.isSafeInteger(segment.revision) || (segment.revision as number) < 0) throw new Error("保存的文案段落无效");
    ids.add(id);
    let aiSuggestion: ScriptSuggestion | undefined;
    if (segment.aiSuggestion !== undefined) {
      const suggestion = segment.aiSuggestion as Record<string, unknown>;
      if (!suggestion || typeof suggestion !== "object" || Array.isArray(suggestion)
        || !Number.isSafeInteger(suggestion.segmentRevision) || (suggestion.segmentRevision as number) < 0) throw new Error("保存的 AI 建议无效");
      aiSuggestion = { text: readText(suggestion.text, "AI 建议", maxSegmentLength), segmentRevision: suggestion.segmentRevision as number };
    }
    const role = readSegmentRole(segment.role);
    const speaker = segment.speaker === undefined ? undefined : readText(segment.speaker, "说话人", 80).trim();
    const range = segment.sourceAudioRange as ScriptSegment["sourceAudioRange"];
    if (range !== undefined && (!range || !Number.isFinite(range.start) || !Number.isFinite(range.end)
      || range.start < 0 || range.end <= range.start)) throw new Error("保存的参考音频范围无效");
    return { id, role, text, revision: segment.revision as number, ...(speaker ? { speaker } : {}),
        ...(range ? { sourceAudioRange: { start: range.start, end: range.end } } : {}), ...(aiSuggestion ? { aiSuggestion } : {}) };
  });
  return { version: 1, source: parseSource(document.source), originalText: readText(document.originalText, "原稿", maxTextLength), segments };
}

export function updateScriptSegment(document: ScriptDocument, id: string, change: { text?: string; role?: ScriptSegmentRole }) {
  const segment = document.segments.find(item => item.id === id);
  if (!segment) throw new Error("目标段落已不存在");
  if (change.text !== undefined) segment.text = readText(change.text, "段落文本", maxSegmentLength);
  if (change.role !== undefined) segment.role = readSegmentRole(change.role);
  segment.revision++;
  delete segment.aiSuggestion;
}

export function moveScriptSegment(document: ScriptDocument, id: string, direction: "up" | "down") {
  const index = document.segments.findIndex(item => item.id === id);
  const target = direction === "up" ? index - 1 : index + 1;
  if (index < 0 || target < 0 || target >= document.segments.length) return;
  [document.segments[index], document.segments[target]] = [document.segments[target], document.segments[index]];
}

export function applySuggestedSegments(
  document: ScriptDocument,
  suggested: { role: ScriptRole; text: string }[],
  createId: () => string = () => crypto.randomUUID(),
) {
  if (!suggested.length || suggested.length > maxSegments || suggested.some(part => !part.text.trim()
    || part.text.length > maxSegmentLength || !scriptRoles.includes(part.role))) throw new Error("AI 分段格式无效，可改用手工分段");
  document.segments = suggested.map(part => ({ id: createId(), role: part.role, text: part.text.trim(), revision: 0 }));
}

export function acceptScriptSuggestion(document: ScriptDocument, id: string) {
  const segment = document.segments.find(item => item.id === id);
  if (!segment?.aiSuggestion || segment.aiSuggestion.segmentRevision !== segment.revision) throw new Error("段落已变化，请重新生成建议");
  segment.text = segment.aiSuggestion.text;
  segment.revision++;
  delete segment.aiSuggestion;
}

export function changeScriptSource(_document: ScriptDocument, source: ScriptSource): ScriptDocument {
  return { version: 1, source: parseSource(source), originalText: "", segments: [] };
}
