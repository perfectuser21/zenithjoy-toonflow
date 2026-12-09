import logger from "morgan";
import express from "express";
import cors from "cors";
import { createHash } from "node:crypto";
import { dirname, extname, relative, resolve, sep } from "node:path";
import { lstat, readFile, readdir, unlink } from "@toonflow/file";
import type { Request, Response, NextFunction } from "express";
import buildRoute from "@/core";
import { errorFromCause } from "@/lib/responseFormat";
import { reportDiagnostic, workspaceErrorDiagnostic } from "@/lib/diagnosticReport";
import desktopRequest from "@/lib/desktop";
import { getRuntimePlatform } from "@/lib/platform";
import initializePlugins, { initializeHostedSharedCanvasNodes, initializeTrustedNodes } from "@/utils/plugins/initialize";
import { languageRequest, setLocaleFallback, translateError, translateMessage } from "@/lib/i18n";
import { detectLocale, normalizeLocale } from "@toonflow/i18n";
import { openRouterReferenceGetPath, readOpenRouterReference } from "@/utils/media/openRouterReferences";

const autoInstallProviders = ["apiMart.ts", "metaso.ts", "compshare.ts", "minimaxH3.ts", "openRouterVideo.ts", "toApis.ts", "aliyunTts.ts", "openRouterTts.ts", "volcengineTts.ts", "volcengineSeedTts.ts"];
declare const __toonflowWebHashes__: Record<string, string> | undefined;
const trustedWebHashes = typeof __toonflowWebHashes__ === "undefined" ? {} : __toonflowWebHashes__;
const hashedWebAssetCache = "public, max-age=31536000, immutable";
const isHashedWebAsset = (path: string) => /^assets\/(?:[^/]+\/)*[^/]+-[a-z0-9_-]{8}\.[^/]+$/i.test(path);


export async function createApp({
  webRoot,
  appVersion = "",
  dataDirectory,
  toolsRoot,
  nodesRoot,
  extRoot,
  providersRoot,
  skillsRoot,
  agentsRoot,
  pluginRevision,
}: {
  webRoot: string;
  appVersion?: string;
  dataDirectory?: string;
  toolsRoot?: string;
  nodesRoot?: string;
  extRoot?: string;
  providersRoot?: string;
  skillsRoot?: string;
  agentsRoot?: string;
  pluginRevision?: string;
}) {
  // conf 由下方的路由动态加载，必须先确定整个进程共用的数据目录。
  if (dataDirectory) process.env.TOONFLOW_DATA_DIR = resolve(dataDirectory);
  const { default: conf } = await import("@/utils/conf");
  const providerDirectory = resolve(dirname(conf.path), "providers");
  const providerDirectoryInfo = await lstat(providerDirectory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (providerDirectoryInfo) {
    if (providerDirectoryInfo.isSymbolicLink() || !providerDirectoryInfo.isDirectory()) throw new Error("供应商目录不能是符号链接或文件");
    // ACT: 仅迁移清理已移除的内置适配文件；不递归删除目录，不改其他用户供应商。
    for (const file of await readdir(providerDirectory, { withFileTypes: true })) {
      if (file.name.toLowerCase() !== "tfrouter.ts" || (!file.isFile() && !file.isSymbolicLink())) continue;
      await unlink(resolve(providerDirectory, file.name)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  }
  const { initializeNetwork } = await import("@/utils/network");
  await initializeNetwork();
  setLocaleFallback(() => normalizeLocale((conf.get("settings", {}).ui as { language?: unknown } | undefined)?.language)
    ?? detectLocale([Intl.DateTimeFormat().resolvedOptions().locale]));
  if (dataDirectory && toolsRoot)
    await initializePlugins(resolve(dataDirectory, "tools"), toolsRoot, /^[a-z][a-zA-Z0-9]*\.tool\.js$/, pluginRevision);
  if (dataDirectory && nodesRoot) {
    const target = resolve(dataDirectory, "nodes");
    await initializePlugins(target, nodesRoot, /^[a-z][a-zA-Z0-9]*\.umd\.js$/, pluginRevision);
    const trustedCanvas = process.env.TOONFLOW_TRUSTED_CANVAS_BETA === "1";
    if (trustedCanvas) await initializeTrustedNodes(target, nodesRoot);
    if (process.env.TOONFLOW_BACKGROUND_PRODUCTION === "1" ||
      (trustedCanvas && (await import("@/utils/multiTenant/staffAccess")).isStaffAccessConfigured())) {
      await initializeHostedSharedCanvasNodes(target, nodesRoot);
    }
  }
  if (dataDirectory && extRoot) {
    const { default: initializeExt } = await import("@/utils/plugins/initializeExt");
    await initializeExt(resolve(dataDirectory, "ext"), extRoot, pluginRevision);
  }
  // ACT: 内置媒体供应商随构建同步，其他供应商文件和独立保存的配置保留。
  if (dataDirectory && providersRoot) {
    const sourceDirectory = resolve(providersRoot, "media");
    let providerRevision = pluginRevision;
    if (providerRevision === undefined) {
      const hash = createHash("sha256");
      for (const name of autoInstallProviders) {
        const source = await readFile(resolve(sourceDirectory, name)).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return Buffer.alloc(0);
          throw error;
        });
        hash.update(name).update("\0").update(source).update("\0");
      }
      providerRevision = hash.digest("hex");
    }
    await initializePlugins(resolve(dataDirectory, "providers"), sourceDirectory, autoInstallProviders, providerRevision);
  }
  // ACT: 技能和团队只补首次安装，保留用户修改。
  if (dataDirectory && skillsRoot) await initializePlugins(resolve(dataDirectory, "skills"), skillsRoot);
  if (dataDirectory && agentsRoot) await initializePlugins(resolve(dataDirectory, "agents"), agentsRoot);
  const app = express();
  app.get(openRouterReferenceGetPath, readOpenRouterReference);
  app.locals.appVersion = appVersion;
  // ACT: 内置身份取自当前发行包的目录，不依赖作者或安装记录；更新后的同名插件仍属于内置插件。
  app.locals.builtinPlugins = Object.fromEntries(await Promise.all(
    Object.entries({ tool: toolsRoot, node: nodesRoot, ext: extRoot, skill: skillsRoot, agent: agentsRoot }).map(async ([type, root]) => {
      const entries = root ? await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      }) : [];
      const pattern = type === "tool" ? /^[a-z][a-zA-Z0-9]*\.tool\.js$/ : type === "ext" ? /^ext-[a-z][a-zA-Z0-9]*\.umd\.js$/ : /^[a-z][a-zA-Z0-9]*\.umd\.js$/;
      const names = entries.filter(entry => type === "skill" || type === "agent" ? entry.isDirectory() : entry.isFile() && pattern.test(entry.name))
        .map(entry => entry.isDirectory() ? entry.name : entry.name.replace(/\.(?:tool|umd)\.js$/, ""));
      return [type, new Set(names)];
    }),
  ));

  if (getRuntimePlatform().development) {
    await buildRoute();
    app.use(logger("dev"));
  }
  app.use(cors());
  app.use(languageRequest);
  const { initializeMultiTenantRuntime, multiTenantAccess } = await import("@/utils/multiTenant/runtime");
  initializeMultiTenantRuntime(app);
  app.use(multiTenantAccess);
  app.use("/a2a", express.json({ limit: "2mb" }));
  app.use(["/api/workspaces/files/write", "/api/assets/save"], express.raw({ type: "application/octet-stream", limit: "100mb" }));
  app.use("/api/workspaces/canvasDiagnostic", express.json({ limit: "1kb" }));
  app.use(express.json({ limit: "100mb" }));
  app.use(express.urlencoded({ extended: true, limit: "100mb" }));
  app.use("/api/ai/media/background", async (req, res, next) => {
    if (!res.locals.backgroundProduction) return next();
    if (typeof req.body?.directory !== "string" || !req.body.directory) throw Object.assign(new Error("请选择工作目录"), { status: 400 });
    const [{ resolveWorkspace }, { assertBackgroundWorkspace }] = await Promise.all([import("@/utils/workspace"), import("@/utils/multiTenant/backgroundAdmission")]);
    await assertBackgroundWorkspace(await resolveWorkspace(req, req.body.directory));
    next();
  });
  app.use("/api/desktop", desktopRequest);

  const router = await import("@/router");
  router.default(app);
  const [{ createMcpRouter }, { getMcpTools, runInMcpRequest }, { authorizeMcp }, { skillResources }] = await Promise.all([
    import("@toonflow/mcp"),
    import("@/utils/mcp/tools"),
    import("@/utils/mcp/control"),
    import("@/utils/mcp/resources"),
  ]);
  app.use("/mcp", createMcpRouter({ getTools: getMcpTools, authorize: authorizeMcp, resources: skillResources,
    runInRequest: runInMcpRequest,
    translate: translateMessage,
    translateError,
  }));
  const { createA2aRouter } = await import("@/agent/a2a");
  app.use("/a2a", createA2aRouter());
  app.use(async (req, res, next) => {
    if (process.env.TOONFLOW_TRUSTED_CANVAS_BETA !== "1" || !res.locals.multiTenantWeb || !["GET", "HEAD"].includes(req.method)) return next();
    let path: string;
    try { path = decodeURIComponent(req.path); } catch { return res.sendStatus(400); }
    const name = path === "/" ? "index.html" : path.startsWith("/") ? path.slice(1) : "";
    if (!name || name.includes("\\") || name.split("/").some(part => !part || part === "." || part === "..") || !Object.hasOwn(trustedWebHashes, name)) return res.sendStatus(404);
    const file = resolve(webRoot, name);
    const info = await lstat(file).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
    if (!info?.isFile() || info.size > 50 * 1024 * 1024) return res.sendStatus(404);
    const bytes = await readFile(file);
    if (bytes.byteLength > 50 * 1024 * 1024 || createHash("sha256").update(bytes).digest("hex") !== trustedWebHashes[name]) return res.sendStatus(404);
    return res.set("Cache-Control", isHashedWebAsset(name) ? hashedWebAssetCache : "no-store").type(extname(name)).send(bytes);
  });
  app.use(express.static(webRoot, {
    setHeaders(res, path) {
      const name = relative(webRoot, path).split(sep).join("/");
      if (isHashedWebAsset(name)) res.setHeader("Cache-Control", hashedWebAssetCache);
    },
  }));

  // 错误处理
  app.use((err: Error & { status?: number }, request: Request, response: Response, next: NextFunction) => {
    if (response.headersSent) return next(err);
    const interruptedUpload = request.method === "PUT" && request.path === "/api/workspaces/files/write"
      && typeof request.query.uploadId === "string" && err && typeof err === "object" && "type" in err
      && (err.type === "request.aborted" || err.type === "request.size.invalid");
    const cause = interruptedUpload
      ? Object.assign(new Error("上传连接中断，文件分片未收齐"), { status: 400, code: "EUPLOADINTERRUPTED" })
      : err;
    const body = errorFromCause(cause);
    const diagnostic = workspaceErrorDiagnostic(request.path, body.code, cause);
    if (diagnostic) response.set("X-Toonflow-Diagnostic-Id", reportDiagnostic(diagnostic));
    if (!diagnostic || body.code >= 500) console.error(err);
    response.status(body.code).json(body);
  });

  const { initializeMobileLinkRuntime } = await import("@/utils/mobileLink");
  initializeMobileLinkRuntime(app);
  return app;
}
