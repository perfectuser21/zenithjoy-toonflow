export type ProductClip = {
  id: string;
  productId: string;
  sourcePath: string;
  sourceRevision: string;
  startMs: number;
  endMs: number;
  description: string;
  tags: string[];
};

export type ProductReview = {
  spokenCopy: string;
  riskBasis: string;
  group: string;
  enabled: boolean;
  status: "pending" | "approved";
};

export type ProductBatch = {
  id: string;
  productId: string;
  createdAt: number;
  execution: "canvas" | "office";
  clips: (ProductClip & ProductReview)[];
  output?: { path: string; mimeType: string };
};

export type ProductWorkbenchState = {
  productId: string;
  materials: ProductClip[];
  reviews: Record<string, ProductReview>;
  selectedIds: string[];
  batch?: ProductBatch;
  history?: ProductBatch[];
};

export function createProductWorkbench(): ProductWorkbenchState {
  return { productId: "", materials: [], reviews: {}, selectedIds: [] };
}

export function defaultReview(clip: ProductClip): ProductReview {
  return { spokenCopy: "", riskBasis: "", group: inferGroup(clip), enabled: true, status: "pending" };
}

export type ReviewedClip = ProductClip & ProductReview;

export function inferGroup(clip: ProductClip) {
  if (clip.tags[0] === clip.productId && clip.tags[1]) return clip.tags[1];
  const label = clip.description.split("·")[1]?.trim() || clip.description;
  return label.match(/开头|开场|结尾|收尾|卖点[一二三四五六七八九0-9]*|混洗|报告|杀菌|除异味|便携|干净|痛点|场景/)?.[0] ?? "待分组";
}

export function role(group: string) {
  if (/^(开头|开场|引入|钩子)/.test(group)) return "start";
  if (/^(结尾|收尾|转化|结束)/.test(group)) return "end";
  return "middle";
}

export function risks(text: string) {
  const issues: string[] = [];
  if (/彻底|完全|根治|最强|第一|唯一|百分之百|保证|绝对|无毒|无害|零风险/.test(text)) issues.push("绝对化承诺，核对适用条件或换片");
  if (/杀菌|除菌|抑菌|消毒|病毒|真菌|感染|细菌|治疗|皮肤病|病菌|抗菌|灭菌/.test(text))
    issues.push("功效表述，核对产品标示、检测对象和使用条件");
  if (/\d+(?:\.\d+)?\s*[%％]|报告|检测|认证|实验|权威/.test(text)) issues.push("数字或检测结论，核对报告原文");
  if (/优惠|限时|到手|低价|价格|便宜|划算|赠送|买一送/.test(text)) issues.push("价格或活动，核对当前商品页");
  return issues;
}

export function fingerprint(clip: ProductClip) {
  return [clip.sourceRevision, clip.startMs, clip.endMs].join(":");
}

export function ready(clip: ReviewedClip) {
  return (
    clip.enabled &&
    clip.status === "approved" &&
    !!clip.spokenCopy.trim() &&
    !!clip.group.trim() &&
    clip.group !== "待分组" &&
    (!risks(clip.spokenCopy).length || !!clip.riskBasis.trim())
  );
}

export function testPlans(pool: ReviewedClip[]) {
  const byRole = (position: string) => pool.filter((c) => role(c.group) === position);
  const starts = byRole("start");
  const ends = byRole("end");
  const middles = byRole("middle");
  const result: { title: string; why: string; clips: ReviewedClip[] }[] = [];
  const groups = [...new Set(middles.map((c) => c.group))];
  for (let i = 0; i < 3; i++) {
    const start = starts[i % starts.length];
    const end = ends[i % ends.length];
    if (!start || !end || !groups.length) break;
    const used = new Set([fingerprint(start), fingerprint(end)]);
    const body: ReviewedClip[] = [];
    const duration = (c: ReviewedClip) => c.endMs - c.startMs;
    let ms = duration(start) + duration(end);
    for (let j = 0; j < groups.length && body.length < 3; j++) {
      const group = groups[(i + j) % groups.length];
      const options = middles.filter((c) => c.group === group && !used.has(fingerprint(c)) && duration(c) + ms <= 90000);
      const item = options[i % options.length];
      if (item) {
        body.push(item);
        ms += duration(item);
        used.add(fingerprint(item));
      }
    }
    if (!body.length || fingerprint(start) === fingerprint(end)) continue;
    const clips = [start, ...body, end];
    if (result.some((p) => p.clips.every((c, k) => c.id === clips[k]?.id) && p.clips.length === clips.length)) continue;
    result.push({
      title: (result.length ? "备选" + result.length : "首测") + " · " + body[0]!.group,
      why: result.length ? "换一个切入点或片段，比较整条表达。" : "先检查开头能否引出卖点，再听结尾是否自然。",
      clips,
    });
  }
  return result;
}
