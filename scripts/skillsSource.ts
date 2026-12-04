import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const files: typeof import("@toonflow/file") = await import(Bun.resolveSync("@toonflow/file", join(repoRoot, "packages/file")));
const skillRoot = join(repoRoot, ".claude", "skills");
const lockName = "skillsSource.json";
const stateName = "skillsSourceState.json";
const legacyStateName = ".skills-source-state.json";
const installLockName = "skillsSourceInstallLock";
const digestPattern = /^[a-f0-9]{64}$/;
const revisionPattern = /^[a-f0-9]{40}$/;

type Snapshot = { lock: Lock; state_base64: string | null };
type Lock = { version: 1; repository: string; profile: string; revision: string; loader_sha256: string };
type Operation = {
  action: "write" | "remove";
  path: string;
  old_sha256: string | null;
  sha256: string | null;
  mode: "100644" | "100755" | null;
  content_base64: string | null;
};
type Manifest = { version: number; revision: string; profile: string; paths: string[]; state_path: string };
type Plan = Omit<Manifest, "paths" | "state_path"> & { operations: Operation[]; state: Operation };
type Observed = { bytes: Buffer; mode: number };
type Planned = { operation: Operation; current: Observed | null; content: Buffer | null; mode: number | null };

function hash(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

function errorCode(error: unknown) {
  return (error as NodeJS.ErrnoException | null)?.code;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function components(path: string) {
  assert(typeof path === "string" && !path.includes("\\") && !path.includes(":") && !path.includes("\0"), "生成路径无效");
  const parts = path.split("/");
  assert(parts.every(part => part && part !== "." && part !== ".."), `生成路径无效 ${path}`);
  return parts;
}

async function safePath(root: string, path: string) {
  const parts = components(path);
  let directory = root;
  assert((await files.lstat(directory)).isDirectory(), "文件根目录无效");
  for (const part of parts.slice(0, -1)) {
    directory = join(directory, part);
    try {
      assert((await files.lstat(directory)).isDirectory(), `目标父路径须为真实目录 ${path}`);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
      break;
    }
  }
  return join(root, ...parts);
}

async function read(root: string, path: string): Promise<Observed | null> {
  const target = await safePath(root, path);
  try {
    const info = await files.lstat(target);
    assert(info.isFile(), `目标须为普通文件 ${path}`);
    return { bytes: await files.readFile(target), mode: info.mode & 0o777 };
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

const currentHash = (entry: Observed | null) => entry ? hash(entry.bytes) : null;

function output(command: string[], cwd: string, input?: unknown, failure?: string) {
  const result = Bun.spawnSync({
    cmd: command, cwd, stdout: "pipe", stderr: "pipe", timeout: 30_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdin: input === undefined ? "ignore" : Buffer.from(JSON.stringify(input)),
  });
  assert(result.exitCode === 0, failure ?? (result.stderr.toString().trim() || "固定中央分发命令失败"));
  return Buffer.from(result.stdout);
}

async function readState() {
  return await read(skillRoot, stateName) ?? await read(skillRoot, legacyStateName);
}

function prepare(operation: Operation, current: Observed | null, stateHash = currentHash(current)): Planned {
  assert(operation.old_sha256 === stateHash, `旧摘要不匹配 ${operation.path}`);
  if (operation.action === "remove") {
    assert(current && operation.sha256 === null && operation.content_base64 === null && operation.mode === null,
      `移除计划无效 ${operation.path}`);
    return { operation, current, content: null, mode: null };
  }
  assert(operation.action === "write" && (operation.mode === "100644" || operation.mode === "100755")
    && typeof operation.content_base64 === "string" && typeof operation.sha256 === "string", `写入计划无效 ${operation.path}`);
  const content = Buffer.from(operation.content_base64, "base64");
  assert(content.toString("base64") === operation.content_base64 && hash(content) === operation.sha256,
    `内容摘要不匹配 ${operation.path}`);
  return { operation, current, content, mode: Number.parseInt(operation.mode.slice(-3), 8) };
}

function shouldChange(planned: Planned) {
  return planned.operation.action === "remove"
    || currentHash(planned.current) !== planned.operation.sha256
    || planned.current?.mode !== planned.mode;
}

async function apply(planned: Planned) {
  const { operation, content, mode } = planned;
  const observed = await read(skillRoot, operation.path);
  assert(currentHash(observed) === currentHash(planned.current), `安装期间目标变化 ${operation.path}`);
  if (!shouldChange({ ...planned, current: observed })) return false;
  const target = await safePath(skillRoot, operation.path);
  if (content === null) {
    await files.unlink(target);
    return true;
  }
  assert(mode !== null, "缺少目标模式");
  await files.mkdir(dirname(target), { recursive: true });
  if (currentHash(observed) !== operation.sha256) {
    await files.writeAtomic(target, content, observed ? { mode } : { exclusive: true, mode });
  }
  if (((await files.lstat(target)).mode & 0o777) !== mode) await files.chmod(target, mode);
  const actual = await read(skillRoot, operation.path);
  assert(actual?.mode === mode && currentHash(actual) === operation.sha256, `安装读回失败 ${operation.path}`);
  return true;
}

function assertOutsideProduct(product: string, location: string) {
  const fromProduct = relative(product, location);
  assert(fromProduct === ".." || fromProduct.startsWith(".." + sep) || isAbsolute(fromProduct),
    "中央技能源须位于产品目录外");
}

async function main() {
  assert((await files.lstat(join(repoRoot, ".claude"))).isDirectory(), "Claude 目录须为真实目录");
  const lockFile = await read(skillRoot, lockName);
  assert(lockFile, "缺少固定技能锁");
  const lock = JSON.parse(lockFile.bytes.toString()) as Lock;
  assert(lock?.version === 1 && lock.repository === "perfectuser21/zenithjoy-skills" && lock.profile === "coding"
    && typeof lock.revision === "string" && revisionPattern.test(lock.revision)
    && typeof lock.loader_sha256 === "string" && digestPattern.test(lock.loader_sha256), "固定技能锁格式无效");

  const product = await files.realpath(repoRoot);
  const sourceInput = process.env.CODING_SKILLS_SOURCE_DIR;
  if (sourceInput) {
    assert(isAbsolute(sourceInput), "请提供中央技能检出的绝对路径");
    const source = await files.realpath(sourceInput);
    assertOutsideProduct(product, source);
    await installFrom(source, lock, lockFile);
    return;
  }
  const temporaryRoot = await files.realpath(tmpdir());
  assertOutsideProduct(product, temporaryRoot);
  const source = await files.mkdtemp(join(temporaryRoot, "toonflowSkillsSource"));
  try {
    output(["git", "init", "--quiet"], source);
    output(["git", "-c", "protocol.file.allow=never", "-c", "protocol.ext.allow=never",
      "fetch", "--quiet", "--no-tags", "--depth=1", "https://github.com/perfectuser21/zenithjoy-skills.git", lock.revision],
      source, undefined, "无法从中央技能仓取回锁定提交");
    output(["git", "-c", "core.hooksPath=/dev/null", "-c", "core.autocrlf=false", "checkout", "--quiet",
      "--detach", lock.revision, "--"], source);
    await installFrom(source, lock, lockFile);
  } finally {
    await files.rm(source, { recursive: true, force: true });
  }
}

async function installFrom(source: string, lock: Lock, lockFile: Observed) {
  assert(output(["git", "rev-parse", "HEAD"], source).toString().trim() === lock.revision, "中央技能提交与锁不一致");
  const loaderPath = "distribution/skills_source.py";
  const loader = await read(source, loaderPath);
  const pinnedLoader = output(["git", "show", `${lock.revision}:${loaderPath}`], source);
  assert(loader && loader.bytes.equals(pinnedLoader) && hash(loader.bytes) === lock.loader_sha256, "中央加载器摘要不一致");

  function run(kind: "manifest" | "plan", snapshot: Snapshot) {
    return JSON.parse(output(["python3", join(source, loaderPath), kind, "--source", source, "--lock-name", lockName],
      source, snapshot).toString());
  }

  async function makePlan() {
    const previous = await readState();
    const snapshot = { lock, state_base64: previous?.bytes.toString("base64") ?? null };
    const list = run("manifest", snapshot) as Manifest;
    assert(list.version === 1 && list.profile === lock.profile && list.revision === lock.revision
      && list.state_path === stateName && Array.isArray(list.paths), "中央清单身份无效");
    const reserved = new Set([lockName, stateName, legacyStateName, installLockName, ".skills-source.json"]);
    const observed = new Map<string, Observed | null>();
    for (const path of list.paths) {
      assert(!reserved.has(components(path)[0]) && !observed.has(path), `计划路径冲突 ${path}`);
      observed.set(path, await read(skillRoot, path));
    }
    const request = { ...snapshot, current: Object.fromEntries([...observed].map(([path, item]) => [path, currentHash(item)])) };
    const plan = run("plan", request) as Plan;
    assert(plan.version === 1 && plan.profile === lock.profile && plan.revision === lock.revision
      && plan.state?.path === stateName && plan.state.action === "write" && Array.isArray(plan.operations), "中央计划身份无效");
    const seen = new Set<string>();
    const operations = plan.operations.map(operation => {
      assert(observed.has(operation.path) && !seen.has(operation.path), `未核实的计划路径 ${operation.path}`);
      seen.add(operation.path);
      return prepare(operation, observed.get(operation.path) ?? null);
    });
    const state = prepare(plan.state, await read(skillRoot, stateName), currentHash(previous));
    return { previous, operations, state };
  }

  const emit = (changes: number, stateChanged: boolean) => console.log(JSON.stringify({ revision: lock.revision, changes, stateChanged }));
  const initial = await makePlan();
  if (![...initial.operations, initial.state].some(shouldChange)) {
    emit(0, false);
    return;
  }

  const installLock = await safePath(skillRoot, installLockName);
  for (let retry = 0;; retry++) {
    try {
      await files.mkdir(installLock);
      break;
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
      assert((await files.lstat(installLock)).isDirectory(), "安装锁不是普通目录");
      assert(retry < 39, "另一次技能安装尚未释放锁");
      await Bun.sleep(125);
    }
  }
  try {
    const updatedLock = await read(skillRoot, lockName);
    assert(currentHash(updatedLock) === currentHash(lockFile), "安装期间固定技能锁变化");
    const plan = await makePlan();
    let changes = 0;
    for (const operation of plan.operations) if (await apply(operation)) changes++;
    assert(currentHash(await readState()) === currentHash(plan.previous), "安装期间生成状态变化");
    const stateChanged = await apply(plan.state);
    emit(changes, stateChanged);
  } finally {
    await files.rmdir(installLock);
  }
}

await main();
