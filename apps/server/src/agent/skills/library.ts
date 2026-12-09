import { createHash, randomUUID } from "node:crypto";
import { dirname, join, relative } from "node:path";
import { lstat, mkdir, readFile, readdir, rename } from "@toonflow/file";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { openDatabase, type SkillLibraryRecord } from "@toonflow/multi-tenant-db";
import { canvasSkillResultSchema } from "@toonflow/tool-canvas/runtime";
import { z } from "zod";
import conf from "@/utils/conf";
import { listOrganizationSkillMemberships } from "@/utils/multiTenant/qianchuanOrganizations";
import { isWithin, lockWorkspaceFiles, resolveWorkspacePath, writeWorkspaceFile } from "@/utils/workspace/files";
import { createSkillContext, isWorkspaceSkillName, loadAgentSkills } from "./index";

const maxSkillLength = 128 * 1024;
const projectPrefix = "project:";
const archiveRoot = ".agent/archivedSkills";
const archiveName = /^[a-f0-9]{64}\.[a-f0-9-]{36}\.md$/;
const versionSchema = z.string().min(1).max(64);
const idSchema = z.string().min(1).max(128);
const directory = z.string().min(1).max(4096);
const contentSchema = z.string().min(1).max(maxSkillLength);
const targetSchema = z.discriminatedUnion("scope", [
  z.object({ scope: z.literal("team"), organizationId: z.uuid(), teamId: z.uuid() }),
  z.object({ scope: z.literal("organization"), organizationId: z.uuid() }),
]);
const newSkillSchema = z.object({ scope: z.enum(["project", "personal"]), content: contentSchema, id: z.undefined().optional() });
const editSkillSchema = z.object({ id: idSchema, version: versionSchema, content: contentSchema });
export const skillLibrarySchemas = {
  list: z.object({ directory }),
  read: z.object({ directory, id: idSchema }),
  save: z.union([newSkillSchema.extend({ directory }), editSkillSchema.extend({ directory })]),
  publish: z.object({ directory, id: idSchema, version: versionSchema, target: targetSchema }),
  archive: z.object({ directory, id: idSchema, version: versionSchema }),
  load: z.object({ directory, id: idSchema, version: versionSchema.optional() }),
};
const payloadSchema = z.object({
  scope: z.enum(["personal", "team", "organization"]),
  ownerId: z.string(), content: contentSchema, archived: z.boolean(), sourceVersion: versionSchema.optional(),
});

type SharedTarget = z.infer<typeof targetSchema> & { label: string };
type SkillPayload = z.infer<typeof payloadSchema>;
type LibraryDocument = {
  item: {
    id: string;
    name: string;
    description: string;
    scope: "project" | SkillPayload["scope"];
    version: string;
    editable: boolean;
    canArchive: boolean;
    archived: boolean;
    canvasCompatible: boolean;
  };
  content: string;
  canvas: z.infer<typeof canvasSkillResultSchema> | undefined;
};

let database: ReturnType<typeof openDatabase> | undefined;

async function getDatabase() {
  database ??= openDatabase(dirname(conf.path));
  const db = await database.catch(error => {
    database = undefined;
    throw error;
  });
  if (!db) {
    database = undefined;
    fail("Skill 库的数据源尚未初始化", 503);
  }
  return db;
}

async function accessSkillStorage<T>(operation: () => Promise<T>) {
  try { return await operation(); }
  catch {
    fail("Skill 库存储暂不可用，请稍后重试", 503);
  }
}

function fail(message: string, status: number): never {
  throw Object.assign(new Error(message), { status });
}

function missing(): never {
  return fail("找不到此 Skill，或当前账号没有访问权限", 404);
}

function checkVersion(current: string, expected: string) {
  if (current !== expected) fail("Skill 已更新，请重新打开后再试", 409);
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function skillContent(content: string) {
  const { frontmatter, body } = parseFrontmatter(content);
  const { name, description, metadata } = frontmatter;
  if (typeof name !== "string" || !isWorkspaceSkillName(name) || typeof description !== "string" || !description.trim()) {
    fail("SKILL.md 需要有效的 name 和非空 description", 400);
  }
  const parsedMetadata = z.object({ canvasOutputCards: z.unknown().optional(), canvasOutputKind: z.unknown().optional() }).safeParse(metadata);
  const canvasOutputKind = parsedMetadata.data?.canvasOutputKind;
  const canvas = canvasSkillResultSchema.safeParse({
    instructions: body, outputTitles: parsedMetadata.data?.canvasOutputCards,
    ...(canvasOutputKind === undefined ? {} : { canvasOutputKind }),
  });
  return { name, description, canvas: canvas.data };
}

function document(content: string, item: Omit<LibraryDocument["item"], "name" | "description" | "canvasCompatible">): LibraryDocument {
  const { name, description, canvas } = skillContent(content);
  return { item: { ...item, name, description, canvasCompatible: Boolean(canvas) }, content, canvas };
}

function projectId(cwd: string, manifest: string) {
  return projectPrefix + digest(cwd + "\n" + relative(cwd, manifest));
}

async function projectDocument(cwd: string, path: string, archived = false) {
  const info = await lstat(path);
  if (!info.isFile() || info.size > 4 * maxSkillLength) return;
  const content = await readFile(path, "utf8");
  if (content.length > maxSkillLength) return;
  try {
    return {
      ...document(content, {
        id: projectId(cwd, path), scope: "project", version: digest(content), archived,
        editable: !archived, canArchive: !archived,
      }),
      path,
    };
  } catch (error) {
    if (error instanceof Error && "status" in error && error.status === 400) return;
    throw error;
  }
}

async function projectArchiveFolder(cwd: string) {
  const { path } = await resolveWorkspacePath(cwd, archiveRoot, true);
  if (path !== join(cwd, archiveRoot)) fail("项目 Skill 归档目录不可使用符号链接", 403);
  return path;
}

async function projectDocuments(cwd: string, id?: string) {
  const active = loadAgentSkills(cwd, "workspace").skills
    .map(skill => skill.filePath)
    .filter(path => isWithin(join(cwd, "skill"), path));
  const archive = await projectArchiveFolder(cwd);
  const archived = (await readdir(archive).catch(error => {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return [];
    throw error;
  })).filter(name => archiveName.test(name)).map(name => join(archive, name));
  const files = [...active, ...archived].filter(path => !id || projectId(cwd, path) === id);
  const documents = [];
  for (const file of files) {
    try {
      const { path } = await resolveWorkspacePath(cwd, relative(cwd, file));
      if (path !== file) continue;
      const skill = await projectDocument(cwd, path, isWithin(archive, path));
      if (skill) documents.push(skill);
    } catch (error) {
      if (error && typeof error === "object" && (("code" in error && error.code === "ENOENT") || ("status" in error && error.status === 403))) continue;
      throw error;
    }
  }
  return documents;
}

async function getProjectSkill(cwd: string, id: string) {
  const [skill] = await projectDocuments(cwd, id);
  return skill ?? missing();
}

async function changeProjectSkill(cwd: string, id: string, version: string, change: (skill: Awaited<ReturnType<typeof getProjectSkill>>) => Promise<LibraryDocument>) {
  const { path } = await getProjectSkill(cwd, id);
  const release = lockWorkspaceFiles([path]);
  try {
    const skill = await getProjectSkill(cwd, id);
    if (skill.item.archived) missing();
    checkVersion(skill.item.version, version);
    return await change(skill);
  } finally { release(); }
}

function scopeKey(target: z.infer<typeof targetSchema>) {
  return target.scope === "organization"
    ? `organization:${target.organizationId}`
    : `team:${target.organizationId}:${target.teamId}`;
}

function catalogSkill(record: SkillLibraryRecord, userId: string) {
  const payload = payloadSchema.parse(record.payload);
  const owner = payload.ownerId === userId;
  const skill = document(payload.content, {
    id: record.id, scope: payload.scope, version: String(record.revision), archived: payload.archived,
    editable: owner && !payload.archived && payload.scope === "personal",
    canArchive: owner && !payload.archived,
  });
  return { ...skill, record, payload };
}

export async function skillLibraryForWorkspace(cwd: string, userId: string, canManageProject: boolean) {
  const db = await accessSkillStorage(getDatabase);
  const memberships = await accessSkillStorage(() => listOrganizationSkillMemberships(db, userId));
  const targets: SharedTarget[] = [];
  const personalKey = `personal:${userId}`;
  const keys = [personalKey];
  for (const membership of memberships) {
    const organization: SharedTarget = { scope: "organization", organizationId: membership.id, label: membership.name };
    const accessible: SharedTarget[] = [
      organization,
      ...membership.teams.map((team): SharedTarget => ({
        scope: "team", organizationId: membership.id, teamId: team.id, label: `${membership.name} · ${team.name}`,
      })),
    ];
    keys.push(...accessible.map(scopeKey));
    if (membership.owner) targets.push(...accessible);
  }

  type ActionInput<A extends keyof typeof skillLibrarySchemas> = z.infer<(typeof skillLibrarySchemas)[A]>;

  async function readCatalogSkill(id: string) {
    const record = await accessSkillStorage(() => db.getLibrarySkill(id, keys));
    if (!record) missing();
    const skill = catalogSkill(record, userId);
    if (skill.item.archived && skill.payload.ownerId !== userId) missing();
    return skill;
  }

  async function readSkill(id: string): Promise<LibraryDocument> {
    if (!id.startsWith(projectPrefix)) return readCatalogSkill(id);
    const skill = await getProjectSkill(cwd, id);
    return applyProjectAccess(skill);
  }

  function applyProjectAccess(skill: LibraryDocument): LibraryDocument {
    return canManageProject ? skill : { ...skill, item: { ...skill.item, editable: false, canArchive: false } };
  }

  function requireProjectMutation() {
    if (!canManageProject) fail("当前账号尚未开放项目 Skill 管理", 403);
  }

  async function writeCatalogSkill(record: SkillLibraryRecord, payload: SkillPayload) {
    const row = { ...record, payload };
    if (!await accessSkillStorage(() => db.writeLibrarySkill(row))) fail("Skill 已更新，请重新打开后再试", 409);
    return { item: catalogSkill({ ...row, revision: row.revision + 1 }, userId).item };
  }

  return {
    async list() {
      const stored = await accessSkillStorage(() => db.listLibrarySkills(keys));
      const items = [
        ...(await projectDocuments(cwd)).map(skill => applyProjectAccess(skill).item),
        ...stored.map(row => catalogSkill(row, userId))
          .filter(skill => !skill.item.archived || skill.payload.ownerId === userId).map(skill => skill.item),
      ];
      return { items: items.sort((a, b) => a.name.localeCompare(b.name)), targets, canManageProject };
    },
    async read({ id }: ActionInput<"read">) {
      const { item, content } = await readSkill(id);
      return { item, content };
    },
    async save(input: ActionInput<"save">) {
      const { content } = input;
      const { name } = skillContent(content);
      if (input.id === undefined) {
        if (input.scope === "project") {
          requireProjectMutation();
          await createSkillContext(cwd).create({ scope: "workspace", name, content });
          const created = loadAgentSkills(cwd, "workspace").skills.find(skill => skill.name === name);
          if (!created) missing();
          return { item: (await getProjectSkill(cwd, projectId(cwd, created.filePath))).item };
        }
        return writeCatalogSkill({ id: randomUUID(), libraryKey: personalKey, revision: 0, payload: {} },
          { scope: "personal", ownerId: userId, content, archived: false });
      }
      if (input.id.startsWith(projectPrefix)) {
        requireProjectMutation();
        const { item } = await changeProjectSkill(cwd, input.id, input.version, async skill => {
          if (name !== skill.item.name) fail("编辑项目 Skill 时需要保留原 name", 400);
          await writeWorkspaceFile(skill.path, content, false);
          return document(content, { ...skill.item, version: digest(content) });
        });
        return { item };
      }
      const skill = await readCatalogSkill(input.id);
      if (!skill.item.editable) fail("只能编辑自己的个人 Skill。共享副本由发布更新", 403);
      checkVersion(skill.item.version, input.version);
      return writeCatalogSkill(skill.record, { ...skill.payload, content });
    },
    async publish(input: ActionInput<"publish">) {
      const libraryKey = scopeKey(input.target);
      if (!targets.some(target => scopeKey(target) === libraryKey)) fail("只有组织所有者可以发布到该组织或团队", 403);
      const source = await readCatalogSkill(input.id);
      if (!source.item.editable) fail("只能发布自己未归档的个人 Skill", 403);
      checkVersion(source.item.version, input.version);
      const id = digest(`${input.id}\n${libraryKey}`);
      const previous = await accessSkillStorage(() => db.getLibrarySkill(id, [libraryKey]));
      if (previous) {
        const published = catalogSkill(previous, userId);
        if (!published.item.archived && published.payload.sourceVersion === input.version) return { item: published.item };
        if (Number(published.payload.sourceVersion) > Number(input.version)) fail("共享 Skill 已有较新版本", 409);
      }
      return writeCatalogSkill(previous ?? { id, libraryKey, revision: 0, payload: {} }, {
        scope: input.target.scope, ownerId: userId, content: source.content, archived: false, sourceVersion: input.version,
      });
    },
    async archive({ id, version }: ActionInput<"archive">) {
      if (id.startsWith(projectPrefix)) {
        requireProjectMutation();
        const { item } = await changeProjectSkill(cwd, id, version, async skill => {
          const folder = await projectArchiveFolder(cwd);
          const target = join(folder, `${id.slice(projectPrefix.length)}.${randomUUID()}.md`);
          const release = lockWorkspaceFiles([target]);
          try {
            await mkdir(folder, { recursive: true });
            await rename(skill.path, target);
            return document(skill.content, {
              ...skill.item, id: projectId(cwd, target), archived: true, editable: false, canArchive: false,
            });
          } finally { release(); }
        });
        return { item };
      }
      const skill = await readCatalogSkill(id);
      if (!skill.item.canArchive) fail("当前账号没有此 Skill 的归档权限", 403);
      checkVersion(skill.item.version, version);
      return writeCatalogSkill(skill.record, { ...skill.payload, archived: true });
    },
    async load({ id, version }: ActionInput<"load">) {
      const { item, canvas } = await readSkill(id);
      if (item.archived) missing();
      if (version !== undefined) checkVersion(item.version, version);
      if (!canvas) fail("此 Skill 需要提供运行指令和有效的输出配置。自动编排无需标题，文本可声明 1 到 12 个不同标题，直接出图需要一个标题", 422);
      return { skill: { id, name: item.name, version: item.version, ...canvas } };
    },
  };
}
