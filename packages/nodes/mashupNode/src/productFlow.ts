import { useVueFlow, type Edge, type Node } from "@vue-flow/core";
import type { ReviewedClip } from "./productWorkbench";

export type Card = { owner: string; stage: "source" | "review" | "plan" | "render"; group?: string; slot?: number };
export type Layout = { expanded?: boolean; focus: Record<string, string>; selectedPlan?: number };
export const groupOf = (clip: ReviewedClip) =>
  clip.group.trim() && clip.group.trim() !== "待分组"
    ? clip.group.trim()
    : "待分组 · " + clip.description.replace(/ 第 \d+ 段$/, "") + " · " + clip.sourceRevision.slice(-6);

export function useProductFlow(id: string) {
  const flow = useVueFlow();
  const children = () => flow.getNodes.value.filter((n) => n.data.productCard?.owner === id);
  function show(nodeId: string) {
    const n = flow.findNode(nodeId);
    if (n) void flow.setCenter(n.position.x + 174, n.position.y + 180, { zoom: 1, duration: 280 });
  }
  function overview(all = true) {
    void flow.fitView({
      nodes: [
        id,
        ...children()
          .filter((n) => all || n.data.productCard.slot === 0)
          .map((n) => n.id),
      ],
      padding: 0.08,
      maxZoom: 1,
      duration: 300,
    });
  }
  function sync(groups: string[], plans: ReviewedClip[][]) {
    const root = flow.findNode(id);
    if (!root) return;
    const old = children();
    const added: Node[] = [];
    const links: Edge[] = [];
    const { x, y } = root.position;
    const rows = new Map<string, number>();
    for (const n of old) {
      const c: Card = n.data.productCard;
      if (c.group) rows.set(c.group, c.slot ?? 0);
    }
    // 改名或合并分组后，优先复用已空的行，保持手工摆放的位置。
    const vacant = [...rows.keys()].filter((group) => !groups.includes(group));
    for (const group of groups) {
      if (rows.has(group)) continue;
      const empty = vacant.shift();
      if (!empty) break;
      rows.set(group, rows.get(empty)!);
      for (const n of old) {
        const c: Card = n.data.productCard;
        if (c.group !== empty) continue;
        c.group = group;
        n.data.label = (c.stage === "source" ? "素材 · " : "预审 · ") + group;
      }
    }
    function card(stage: Card["stage"], label: string, col: number, row: number, group?: string) {
      const saved = old.find((n) => {
        const c: Card = n.data.productCard;
        return c.stage === stage && (group ? c.group === group : c.slot === row);
      });
      if (saved) return saved.id;
      const key = crypto.randomUUID();
      const productCard: Card = { owner: id, stage, group, slot: row };
      added.push({
        id: key,
        type: root!.type,
        position: { x: x + col * 424, y: y + row * (stage === "plan" ? 680 : 452) },
        data: { label, productCard },
      });
      return key;
    }
    function connect(source: string, target: string) {
      links.push({
        id: "mix-" + id + "-" + source + "-" + target,
        source,
        target,
        sourceHandle: "next",
        targetHandle: "previous",
        deletable: false,
      });
    }
    const reviews = new Map<string, string>();
    for (const group of groups) {
      if (!rows.has(group)) rows.set(group, Math.max(-1, ...rows.values()) + 1);
      const row = rows.get(group)!;
      const source = card("source", "素材 · " + group, 1, row, group);
      const review = card("review", "预审 · " + group, 2, row, group);
      connect(id, source);
      connect(source, review);
      reviews.set(group, review);
    }
    const output = card("render", "生产与下载", 4, 0);
    for (let i = 0; i < Math.max(plans.length, 1); i++) {
      const plan = card("plan", "方案 " + (i + 1), 3, i);
      const used = plans[i]?.map(groupOf) ?? groups;
      for (const group of new Set(used)) {
        const review = reviews.get(group);
        if (review) connect(review, plan);
      }
      connect(plan, output);
    }
    const existing = flow.getEdges.value;
    const stale = existing.filter((e) => e.id.startsWith("mix-" + id + "-") && !links.some((l) => l.id === e.id));
    if (stale.length) {
      for (const edge of stale) edge.deletable = true;
      flow.removeEdges(stale);
    }
    const active = new Set(links.flatMap((link) => [link.source, link.target]));
    for (const n of old) {
      const custom = existing.some((e) => (e.source === n.id || e.target === n.id) && !e.id.startsWith("mix-" + id + "-"));
      n.hidden = !active.has(n.id) && !custom;
    }
    if (added.length) flow.addNodes(added);
    const missing = links.filter((l) => !existing.some((e) => e.id === l.id));
    if (missing.length) flow.addEdges(missing);
  }
  return { sync, overview, show, children };
}
