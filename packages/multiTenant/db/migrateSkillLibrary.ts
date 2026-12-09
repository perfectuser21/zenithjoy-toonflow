import { isAbsolute, resolve } from "node:path";
import { lstat, realpath } from "@toonflow/file";
import { openDatabase } from "./index";

const [directory, confirmation, ...extra] = process.argv.slice(2);
if (!directory || !isAbsolute(directory) || confirmation !== "--confirm-skill-library-migration" || extra.length) {
  throw new Error("用法：bun migrateSkillLibrary.ts <绝对数据目录> --confirm-skill-library-migration");
}

const target = resolve(directory);
const info = await lstat(target);
if (!info.isDirectory() || info.isSymbolicLink() || await realpath(target) !== target) throw new Error("数据目录必须是规范的普通目录");

let db: Awaited<ReturnType<typeof openDatabase>>;
try {
  db = await openDatabase(target);
  if (!db || !await db.getAdmin()) throw new Error("多租户数据源尚未初始化");
  await db.initializeOrganizations();
  await db.initializeSkillLibrary();
  await db.listLibrarySkills(["migrationProbe"]);
  console.log("Skill 库存储迁移完成");
} catch {
  throw new Error("Skill 库存储迁移失败，请检查数据库和管理员配置");
} finally {
  if (db) await db.close().catch(() => {});
}
