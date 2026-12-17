/// <reference path="./types.d.ts" />

import deepSeek from "./src/language/deepSeek";
import openRouter from "./src/language/openRouter";
import toApisLanguage from "./src/language/toApis";
import apiMart from "./src/media/apiMart";
import metaso from "./src/media/metaso";
import compshare from "./src/media/compshare";
import openaiImage from "./src/media/openaiImage";
import openRouterImage from "./src/media/openRouterImage";
import minimaxH3 from "./src/media/minimaxH3";
import toApis from "./src/media/toApis";
import volcengineTts from "./src/media/volcengineTts";
import volcengineSeedTts from "./src/media/volcengineSeedTts";
import volcengine from "./src/media/volcengine";
import aliyunTts from "./src/media/aliyunTts";
import openRouterTts from "./src/media/openRouterTts";

export type Provider = ProviderDefinition;
export type ProviderPrice = NonNullable<Awaited<ReturnType<NonNullable<Provider["getPrice"]>>>>;
export type ProviderPriceRequest = Parameters<NonNullable<Provider["getPrice"]>>[0];
export type ProviderPriceReference = NonNullable<ProviderPriceRequest["images"]>[number];
export type ProviderBalance = Awaited<ReturnType<NonNullable<Provider["getBalance"]>>>;
export type ProviderTools = ProviderContext["tool"];
export type ProviderTaskData = Parameters<NonNullable<ProviderContext["saveTaskData"]>>[0];
export type AudioConvertOptions = Parameters<ProviderTools["audio"]["convert"]>[1];
export type { FfmpegFactory, FfmpegCommand } from "@toonflow/ffmpeg/types";

export const languageProviders = [deepSeek, openRouter, toApisLanguage] as const;
export const mediaProviders = [apiMart, metaso, compshare, openaiImage, openRouterImage, minimaxH3, toApis, aliyunTts, openRouterTts, volcengineTts, volcengineSeedTts, volcengine] as const;

const imageReferenceLimits = new Map<string, ReadonlyMap<string, number>>([
  ["aliyun", new Map([
    ["qwen-image-3.0-pro", 3],
    ["qwen-image-3.0", 3],
    ["qwen-image-2.1-pro", 10],
    ["qwen-image-2.1-turbo", 10],
  ])],
  ["openaiImage", new Map([["gpt-image-2.5-sunburst", 4]])],
]);

export function getImageReferenceLimit(providerId: string, model: Pick<ProviderModel, "id" | "maxReferenceImages">) {
  return model.maxReferenceImages ?? imageReferenceLimits.get(providerId)?.get(model.id);
}
