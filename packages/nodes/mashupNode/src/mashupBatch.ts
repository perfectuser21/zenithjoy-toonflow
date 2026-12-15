export type MashupClip = { name: string; url: string; mimeType: string };
export type MashupGroup = { name: string; clips: MashupClip[] };
export const groupNames = Array.from("ABCDEFGHIJKLMNO");

export function mashupFilename(clips: MashupClip[], index: number) {
  const ordinal = String(index + 1).padStart(3, "0");
  const stems = clips.map(clip => Array.from(clip.name.replace(/\.[^.]+$/, "").replace(/[^\p{L}\p{N}._-]/gu, "_")).slice(0, 24));
  const encoder = new TextEncoder();
  for (let size = 24; size > 0; size--) {
    const name = ordinal + "_" + stems.map(stem => stem.slice(0, size).join("")).join("-") + ".mp4";
    if (encoder.encode(name).length <= 255) return name;
  }
  return ordinal + ".mp4";
}

// 各位只根据低位做循环移位，可从低到高还原序号。等长组每轮都遍历全部素材。
export function balancedAt(groups: readonly MashupClip[][], index: number) {
  const pivot = groups.findIndex(group => group.length > 1);
  const first = groups[pivot]?.length ?? 1;
  const turn = index % first;
  let prefix = 0;
  let factor = 1;
  return groups.map((group, slot) => {
    const digit = index % group.length;
    index = Math.floor(index / group.length);
    const offset = slot <= pivot + 1 ? 0 : (Math.imul(prefix, 2654435761 ^ (slot * 7919)) >>> 0);
    const pick = slot <= pivot ? digit : (digit + turn + offset) % group.length;
    if (slot > pivot) {
      prefix += factor * digit;
      factor *= group.length;
    }
    return group[pick];
  });
}

export function combinationCount(groups: readonly MashupClip[][]) {
  return groups.reduce((count, group) => count * group.length, 1);
}

export function combinationAt(groups: readonly MashupClip[][], index: number) {
  const clips: MashupClip[] = [];
  for (let slot = groups.length - 1; slot >= 0; slot--) {
    const group = groups[slot];
    clips.unshift(group[index % group.length]);
    index = Math.floor(index / group.length);
  }
  return clips;
}

export async function renderBatch(
  groups: readonly MashupClip[][], limit: number, completed: number,
  render: (clips: MashupClip[], index: number) => Promise<void>,
  pick = combinationAt,
) {
  if (groups.length < 2 || groups.length > groupNames.length || !Number.isSafeInteger(limit) || limit < 1 || limit > combinationCount(groups)) {
    throw Error("请填满各素材组，并选择有效的导出数量");
  }
  for (let index = completed; index < limit; index++) await render(pick(groups, index), index);
}
