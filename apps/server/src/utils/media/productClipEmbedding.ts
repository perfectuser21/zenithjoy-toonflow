import { join } from "node:path";
import type { FeatureExtractionPipeline } from "@xenova/transformers";

const model = "Xenova/paraphrase-multilingual-MiniLM-L12-v2";
const revision = "2c4055b12046f11709e9df2c122e59ffbdc2f900";
let extractor: Promise<FeatureExtractionPipeline> | undefined;

function getExtractor() {
  extractor ??= import("@xenova/transformers").then(({ pipeline }) => pipeline("feature-extraction", model, {
    revision,
    cache_dir: process.env.TOONFLOW_DATA_DIR ? join(process.env.TOONFLOW_DATA_DIR, "productEmbedding") : undefined,
  })).catch(error => {
    extractor = undefined;
    throw Object.assign(new Error("素材向量模型暂不可用", { cause: error }), { status: 503 });
  });
  return extractor;
}

export async function embedProductClipText(text: string): Promise<number[]> {
  const extract = await getExtractor();
  const tensor = await extract(text, { pooling: "mean", normalize: true });
  const vector = Array.from(tensor.data, Number);
  if (vector.length !== 384 || vector.some(value => !Number.isFinite(value))) {
    throw Object.assign(new Error("素材向量模型返回了无效结果"), { status: 502 });
  }
  return vector;
}
