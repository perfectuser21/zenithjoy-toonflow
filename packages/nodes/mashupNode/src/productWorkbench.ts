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
};

export function createProductWorkbench(): ProductWorkbenchState {
  return { productId: "", materials: [], reviews: {}, selectedIds: [] };
}

export function defaultReview(clip: ProductClip): ProductReview {
  return { spokenCopy: "", riskBasis: clip.description, group: "A", enabled: true, status: "pending" };
}
