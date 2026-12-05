import { isAbsolute } from "node:path";
import { openDatabase } from "./index";

const [directory, confirmation, ...extra] = process.argv.slice(2);

if (!directory || !isAbsolute(directory) || confirmation !== "--confirm-mashup-materials-migration" || extra.length) {
  throw new Error("用法：bun migrateMashupMaterials.ts <绝对数据目录> --confirm-mashup-materials-migration");
}

const database = await openDatabase(directory, false);
if (!database) throw new Error("多租户数据源尚未初始化");

try {
  await database.initializeMashupMaterials();
} finally {
  await database.close();
}
