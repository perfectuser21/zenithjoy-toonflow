import { withWorkspaceQuota } from "@/utils/workspace/quota";
import { t } from "@/lib/i18n";
import { listMediaModels, generateMedia } from "@/utils/media/generation";
import { createWorkspaceFfmpeg, executeWorkspaceFfmpeg } from "@/utils/ffmpeg";
import { createBrowserContext } from "@/utils/browser";
import { createSandboxContext } from "@toonflow/tool-sandbox/host";
import { canvasOperations, canvasSchemas, isNodeToolAllowed, nodeToolPermissionsSchema, workspaceSkillCanvasSchema, workspaceSkillRequestSchema } from "@toonflow/tool-canvas/runtime";
import { z } from "zod";
import { getRuntimePlatform } from "@/lib/platform";
import { importImage } from "@/utils/workspace/chatImages";
import { basename, dirname, join, relative, resolve } from "node:path";
import { access, constants, copyFile, createReadStream, mkdir, readFile, readdir, stat, withFileAccess } from "@toonflow/file";
import {
  defineTool, createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition, createLsToolDefinition,
  detectSupportedImageMimeTypeFromFile, parseFrontmatter, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { CanvasContext, QuestionContext, ToolContext, ToolFiles, MediaGenerationRequest } from "@toonflow/tools-scaffold/runtime";
import { minimaxH3ProviderId } from "@toonflow/providers/media/minimaxH3";
import { toApisProviderId } from "@toonflow/providers/media/toApis";
import { asrRequestSchema } from "@toonflow/tools-scaffold/runtime";
import conf from "@/utils/conf";
import { isWithin, resolveWorkspacePath, writeWorkspaceFile, renameWorkspaceFile, removeWorkspaceFile, lockWorkspaceFiles, protectWorkspaceRoot } from "@/utils/workspace/files";
import { listTools, loadTool, validateToolConfig } from "@/utils/plugins/tools";
import { listNodeServerTools, loadNodeServerTool } from "@/utils/plugins/nodes";
import { createSkillContext } from "@/agent/skills";
import { createAssetContext } from "@/agent/assets";
import { readDocument } from "@/utils/documents";
import { createMcpAgentTools } from "@/utils/mcp/servers";
import { createPluginMarketTools } from "./pluginMarket";
import { currentIdentity } from "@/utils/multiTenant/context";
import { canManageWorkspaceSkills } from "@/utils/multiTenant/workspaceAgentAccess";
import { modelGateway, requireDirectModelAccess } from "@/utils/multiTenant/gateway";
import * as mediaTasks from "@/utils/media/tasks";

export function createAgentToolContext(cwd: string, config: Record<string, unknown> = {}, canvas?: CanvasContext, question?: QuestionContext, workspaceAvailable = true): ToolContext {
  const actor = currentIdentity();
  if (actor?.role === "user") throw Object.assign(new Error("当前账号的画布助手尚未开放"), { status: 403 });
  const sourceCanvas = canvas;
  if (sourceCanvas) {
    canvas = {
      get id() { return sourceCanvas.id; },
      get tools() { return sourceCanvas.tools; },
      getNodeLabel: sourceCanvas.getNodeLabel?.bind(sourceCanvas),
      call(request, signal) {
        if (request.name === "nodeTools") {
          const { name } = canvasSchemas.nodeTools.parse(request.args);
          const permissions = nodeToolPermissionsSchema.parse(conf.get("settings", {}).agentNodeTools ?? {});
          if (!isNodeToolAllowed(name, permissions)) {
            throw new Error(t`Agent 已禁用节点函数 ${name}，请在顶部节点工具控制中开启后再调用`);
          }
        }
        return sourceCanvas.call(request, signal);
      },
    };
  }
  const skillsDirectory = join(dirname(conf.path), "skills");
  const requireWorkspace = () => { if (!workspaceAvailable) throw new Error("此对话未提供工作目录，无法使用文件或媒体操作"); };
  async function generate(mediaType: "image" | "video" | "audio", request: MediaGenerationRequest, signal?: AbortSignal) {
    requireWorkspace();
    signal?.throwIfAborted();
    const routed = modelGateway.enabled();
    if (!routed && ![minimaxH3ProviderId, toApisProviderId].includes(request.providerId)) return generateMedia(cwd, mediaType, request, signal);
    if (routed && !actor) throw Object.assign(new Error("请先登录 Toonflow"), { status: 401 });
    const taskId = crypto.randomUUID();
    await mediaTasks.start(cwd, taskId, mediaType, request, {}, actor);
    return mediaTasks.wait(cwd, taskId, actor, signal);
  }
  const resolvePath = async (path: string, readOnly = false) => {
    requireWorkspace();
    const absolute = resolve(cwd, path);
    const root = readOnly && isWithin(skillsDirectory, absolute) ? skillsDirectory : cwd;
    return (await resolveWorkspacePath(root, relative(root, absolute), true)).path;
  };
  const withWritePaths = async (paths: string[], operation: (targets: string[]) => Promise<void>) => {
    const targets = await Promise.all(paths.map(path => resolvePath(path)));
    const release = lockWorkspaceFiles(targets);
    try { await operation(targets); }
    finally { release(); }
  };
  const files: ToolFiles = {
    importImage: url => { requireWorkspace(); return importImage(cwd, url); },
    readFile: async (path, readOnly = false, options) => {
      options?.signal?.throwIfAborted();
      const target = await resolvePath(path, readOnly);
      if (options?.maxBytes === undefined) return readFile(target, { signal: options?.signal });
      if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 0) throw new Error("文件读取上限无效");
      const chunks: Buffer[] = [];
      let size = 0;
      // ACT: 多读一字节判断超限，避免 stat 后文件增长导致整个大文件进入内存。
      for await (const chunk of createReadStream(target, { end: options.maxBytes, signal: options.signal })) {
        const content = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += content.byteLength;
        if (size > options.maxBytes) throw Object.assign(new Error("文件超过读取大小上限"), { code: "EFBIG" });
        chunks.push(content);
      }
      return Buffer.concat(chunks, size);
    },
    access: async (path, readOnly = false) => access(await resolvePath(path, readOnly)),
    stat: async (path, readOnly = false) => stat(await resolvePath(path, readOnly)),
    readdir: async (path, readOnly = false, signal) => readdir(await resolvePath(path, readOnly), { signal }),
    detectImageMimeType: async (path, readOnly = false) => {
      const target = await resolvePath(path, readOnly);
      return withFileAccess([target], "read", () => detectSupportedImageMimeTypeFromFile(target));
    },
    writeFile: (path, content, exclusive = false) => withWritePaths([path], async ([target]) => {
      await writeWorkspaceFile(target, content, exclusive);
    }),
    mkdir: async (path, recursive = false) => {
      const target = await resolvePath(path);
      // ACT: 递归创建已有目录无需修改，锁父目录会与 Agent 自己持有的会话文件锁冲突。
      if (recursive && (await stat(target).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      }))?.isDirectory()) return;
      const release = lockWorkspaceFiles([target]);
      try { await mkdir(target, { recursive }); }
      finally { release(); }
    },
    rename: (path, target) => withWritePaths([path, target], async ([source, destination]) => {
      protectWorkspaceRoot(cwd, source);
      protectWorkspaceRoot(cwd, destination);
      await renameWorkspaceFile(source, resolve(dirname(destination), basename(resolve(cwd, target))));
    }),
    remove: (path, recursive = false) => withWritePaths([path], async ([target]) => {
      protectWorkspaceRoot(cwd, target);
      await removeWorkspaceFile(cwd, target, recursive);
    }),
    copyFile: (path, target, exclusive = false) => withWritePaths([path, target], async ([source, destination]) => {
      const info = await stat(source);
      await withWorkspaceQuota(destination, info.size, !exclusive, () => copyFile(source, destination, exclusive ? constants.COPYFILE_EXCL : 0));
    }),
  };
  return {
    cwd, config, files, resolvePath, writeFile: files.writeFile, canvas, question, requireDirectModelAccess,
    skills: workspaceAvailable ? createSkillContext(cwd) : undefined, assets: workspaceAvailable ? createAssetContext(cwd) : undefined,
    browser: createBrowserContext(cwd),
    // ACT: OHOS 使用禁用 WASM 的嵌入式 Node，无法启动当前沙盒子进程。
    sandbox: workspaceAvailable && getRuntimePlatform().os !== "ohos" ? createSandboxContext({ files, resolvePath }) : undefined,
    asr: {
      async transcribe(path, options = {}) {
        requireWorkspace();
        options.signal?.throwIfAborted();
        if (!canvas) throw new Error("当前对话未连接画布，无法使用浏览器语音识别");
        const source = await resolvePath(path);
        const args = asrRequestSchema.parse({ path: relative(cwd, source).replaceAll("\\", "/"), lang: options.lang });
        options.signal?.throwIfAborted();
        const result = await canvas.call({ name: "transcribeAudio", args }, options.signal);
        if (typeof result !== "string") throw new Error("语音识别返回了无效的文本");
        return result;
      },
    },
    ffmpeg: signal => { requireWorkspace(); return createWorkspaceFfmpeg(cwd, signal); },
    executeFfmpeg: (request, emit, signal) => { requireWorkspace(); return executeWorkspaceFfmpeg(cwd, request, emit, signal); },
    media: workspaceAvailable ? {
      listModels: listMediaModels,
      generateImage: (request, signal) => generate("image", request, signal),
      generateVideo: (request, signal) => generate("video", request, signal),
      generateAudio: (request, signal) => generate("audio", request, signal),
    } : undefined,
    sdk: {
      defineTool, createWriteToolDefinition, createEditToolDefinition, createLsToolDefinition,
      createReadToolDefinition: (directory, options) => {
        const operations = options?.operations ?? {
          readFile: (path: string) => files.readFile(path, true),
          access: (path: string) => files.access(path, true),
          detectImageMimeType: (path: string) => files.detectImageMimeType(path, true),
        };
        const tool = createReadToolDefinition(directory, { ...options, operations: {
          ...operations,
          readFile: async path => readDocument(path, await operations.readFile(path)),
        } });
        return { ...tool, description: `${tool.description}\nHTML、Markdown、JSON、XML、配置和代码文件读取原文；Office、OpenDocument、RTF、EPUB、CSV、PDF 在本地解析为 Markdown。offset/limit 对应读取后的行。扫描 PDF 需要先做 OCR。` };
      },
      detectSupportedImageMimeTypeFromFile: path => files.detectImageMimeType(path, true),
    },
  };
}

function createWorkspaceSkillTool(cwd: string): ToolDefinition {
  const skills = createSkillContext(cwd);
  const location = { name: z.string().min(1).max(64), path: z.string().min(1).max(4096).optional() };
  const manifest = z.string().min(1).max(128 * 1024);
  const schema = z.discriminatedUnion("action", [
    z.strictObject({ action: z.literal("list") }),
    z.strictObject({ action: z.literal("read"), ...location }),
    z.strictObject({ action: z.literal("create"), ...location, content: manifest }),
    z.strictObject({ action: z.literal("update"), ...location, content: manifest }),
  ]);
  const parameters = z.strictObject({
    action: z.enum(["list", "read", "create", "update"]), name: location.name.nullish(), path: location.path.nullable(), content: manifest.nullish(),
  });
  return {
    name: "skillOperator",
    label: "项目 Skill 操作器",
    description: "操作当前项目的 Skill。list 只需 action；read 需要 name；create 和 update 需要 name 与 content，仅在用户明确要求时使用。path 默认为 SKILL.md，新建时先保存含 name 和 description 的 SKILL.md。",
    parameters: z.toJSONSchema(parameters, { io: "input", target: "draft-07" }),
    executionMode: "sequential",
    async execute(_id, params, signal) {
      const { action, name, path, content } = parameters.parse(params);
      const request = schema.parse(action === "list" ? { action } : {
        action, name: name ?? undefined, path: path ?? undefined,
        ...(action === "read" ? {} : { content: content ?? undefined }),
      });
      signal?.throwIfAborted();
      const result = request.action === "list"
        ? skills.list("workspace").map(({ name, description, disableModelInvocation }) => ({ name, description, disableModelInvocation }))
        : request.action === "read"
          ? await skills.read({ ...request, scope: "workspace" }, signal)
          : await skills[request.action]({ ...request, scope: "workspace" }, signal);
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
    },
  };
}

function createAddSkillWorkflowTool(cwd: string, canvas: CanvasContext): ToolDefinition {
  const schema = workspaceSkillRequestSchema;
  const skills = createSkillContext(cwd);
  return {
    name: "addSkillWorkflow",
    label: "将项目 Skill 和样稿加载到画布",
    description: "先用 skillOperator 创建或检查项目 Skill。SKILL.md 正文写运行指令。需要按输入动态生成文本、图片或音频时，请设置 metadata.canvasOutputKind: auto，不声明输出标题。该模式加载为输入卡和运行 Skill 卡。固定文本输出用 metadata.canvasOutputCards，例如 [痛点一, 痛点二, 痛点三]。固定直接出图时设置 metadata.canvasOutputKind: image 并给出一个输出标题。用户点击运行 Skill 后生成输出。",
    promptGuidelines: ["用户明确要求用样稿和项目 Skill 新建相连的卡片时，创建或确认该 Skill 后直接调用 addSkillWorkflow。它自动绑定当前画布，无需先查询 getCanvas 或已有节点。"],
    parameters: z.toJSONSchema(schema, { io: "input", target: "draft-07" }),
    executionMode: "sequential",
    async execute(_id, params, signal) {
      const request = schema.parse(params);
      const skill = await skills.read({ name: request.skillName, scope: "workspace" }, signal);
      const { frontmatter, body } = parseFrontmatter(skill.content);
      const metadata = z.object({ canvasOutputCards: z.unknown().optional(), canvasOutputKind: z.unknown().optional() }).safeParse(frontmatter.metadata);
      const { canvasOutputCards, canvasOutputKind } = metadata.data ?? {};
      const args = workspaceSkillCanvasSchema.parse({
        ...request, instructions: body, outputTitles: canvasOutputCards,
        ...(canvasOutputKind === undefined ? {} : { canvasOutputKind }),
      });
      const result = await canvas.call({ name: "addSkillWorkflow", args }, signal);
      return { content: [{ type: "text", text: JSON.stringify({ source: "客户端画布回传，未由服务端核验或证明保存", data: result ?? null }) }], details: result };
    },
  };
}

export async function createAgentTools(cwd: string, canvas?: CanvasContext, question?: QuestionContext, includeMcp = true): Promise<ToolDefinition[]> {
  if (currentIdentity()?.role === "user") {
    const allowed = new Set(["getCanvas", "findCanvasNodes", "getCanvasNodes", "getCanvasEdges", "addNode", "connectNodes"]);
    const tools: ToolDefinition[] = canvas ? canvasOperations.filter(operation => allowed.has(operation.name)).map((operation): ToolDefinition => {
      const schema = operation.name === "getCanvas" ? z.strictObject({}) : operation.name === "addNode"
        ? canvasSchemas.addNode.extend({ type: z.enum(["remote-textNode", "remote-videoNode", "remote-videoGenerationNode"]) }) : operation.parameters;
      const parameters = z.toJSONSchema(schema, { io: "input", target: "draft-07" });
      // 工作区助手绑定在当前对话的画布，模型不负责填写画布 ID。
      if (parameters.properties) delete parameters.properties.canvasId;
      return {
        name: operation.name, label: operation.label, description: operation.name === "addNode"
          ? "在当前画布新增节点。文本节点 type 为 remote-textNode，视频素材节点为 remote-videoNode，视频生成节点为 remote-videoGenerationNode；这些是完整类型名，不要使用 text 或 video。"
          : operation.name === "connectNodes" ? "连接已保存画布中的节点。仅支持视频素材 video → 文本 in、视频素材 video → 视频生成 in、文本 text → 视频生成 in。"
            : operation.name === "getCanvas" ? "读取当前画布概览和可用节点类型，无需参数。查询具体节点请使用 findCanvasNodes 或 getCanvasNodes。"
              : operation.description,
        parameters,
        executionMode: "sequential",
        async execute(_id, params, signal) {
          const args = schema.parse(params) as Record<string, unknown>;
          if (args.canvasId !== undefined && args.canvasId !== canvas.id) throw new Error("只能操作本次会话绑定的画布");
          const callArgs = operation.name === "getCanvas" ? { canvasId: canvas.id, include: ["nodeTypes"], limit: 100 }
            : operation.name === "addNode" || operation.name === "connectNodes" ? args : { ...args, canvasId: canvas.id };
          const result = await canvas.call({ name: operation.name, args: callArgs }, signal);
          return { content: [{ type: "text", text: JSON.stringify({ source: "客户端画布回传，未由服务端核验或证明保存", data: result ?? null }) }], details: result };
        },
      };
    }) : [];
    if (question) {
      const schema = z.object({ title: z.string().trim().min(1).max(100), question: z.string().trim().min(1).max(4000), options: z.array(z.string().trim().min(1).max(300)).max(8).optional() });
      tools.push({ name: "askUser", label: "提问器", description: "向用户提问并等待回答。", parameters: z.toJSONSchema(schema, { io: "input", target: "draft-07" }), executionMode: "sequential",
        async execute(id, params, signal) { const result = await question.ask(id, schema.parse(params), signal); return { content: [{ type: "text", text: JSON.stringify(result) }], details: result }; } });
    }
    if (canManageWorkspaceSkills(currentIdentity())) {
      tools.push(createWorkspaceSkillTool(cwd));
      if (canvas) tools.push(createAddSkillWorkflowTool(cwd, canvas));
    }
    return tools;
  }
  const tools = createPluginMarketTools(question);
  const names = new Set(tools.map(tool => tool.name));
  const context = createAgentToolContext(cwd, {}, canvas, question);
  function appendTools(definitions: ToolDefinition[], prompt: string, label: string) {
    for (const tool of definitions) {
      if (!tool.name || typeof tool.execute !== "function") throw new Error(t`${label} 返回了无效的工具`);
      if (names.has(tool.name)) throw new Error(t`工具名称重复：${tool.name}`);
      names.add(tool.name);
      tools.push({ ...tool, promptGuidelines: [...(prompt ? [prompt] : []), ...(tool.promptGuidelines ?? [])] });
    }
  }
  const nodeServices = await listNodeServerTools();
  for (const item of nodeServices) {
    const { plugin, metadata, config } = await loadNodeServerTool(item.name);
    appendTools(await plugin.createTools({ ...context, config }), metadata.prompt ?? "", item.displayName);
  }
  for (const item of await listTools()) {
    if (nodeServices.some(node => node.name === item.name)) continue;
    if (!item.enabled) continue;
    if (item.loadError) throw new Error(`${item.displayName}：${item.loadError}`);
    const { plugin, metadata } = await loadTool(item.name);
    const config = validateToolConfig(plugin, item.config);
    const definitions = await plugin.createTools({ ...context, config });
    appendTools(definitions, metadata.prompt ?? "", item.displayName);
  }
  if (includeMcp) appendTools(await createMcpAgentTools(), "", "MCP");
  return tools;
}
