# PrepPRD：OpenRouter 全视频模型 — 形成香港 staging 发布候选

## 目标

在固定 master 基线 `efcf089b90c52ea55969581e45684462d2c20cf3` 上应用已提供的 15 文件无凭据补丁，让悦升画布通过既有媒体供应商、持久任务和多租户网关支持 OpenRouter 当前 32 项视频目录，并交付受保护 PR 候选。

## 范围

- 增加 OpenRouter 视频供应商目录解析、请求构造、任务提交、查询、恢复与安全下载。
- 接入服务端媒体目录、生成、持久任务、Agent 工具和多租户模型适配。
- 增加私有工作区素材的单素材 HTTPS 临时只读交付入口。
- 调整视频节点的参考素材数量、顺序、提示词引用与特殊模式校验。
- 保留既有万相、MiniMax H3、AutoDL 和原有供应商行为。

## Golden Path

1. 香港管理员通过现有私有 API 配置 OpenRouter key，系统刷新并展示 32 项视频目录，不暴露凭据。
2. 创作者选择模型并填写提示词、参数及该模型允许的参考素材，节点在提交前校验模式、数量与参数。
3. 系统经既有持久媒体任务提交 OpenRouter；参考视频或音频仅在供应商需要时转换为难猜、限时、只读的 HTTPS 单素材链接。
4. OpenRouter 接单后系统持久化任务 ID 并轮询；成功时安全下载视频，断线时仅恢复已接单任务，未知提交不自动重复。
5. 错误或超时时用户看到明确错误；可恢复任务沿原任务继续，不改派路由。

## 架构选择

- 以 `packages/providers/src/media/openRouterVideo.ts` 的类型化模型 registry 作为目录与能力单一所有者，服务端只做边界适配，不在路由、节点和任务层分别散落模型条件分支。
- 临时素材使用进程内 token 到单素材映射、HTTPS origin 白名单、30 分钟 TTL、只读 GET/Range 和容量上限；不写 OSS、不开放目录、不以不可猜 token 代替工作区授权。
- OpenRouter 与 MiniMax H3 共用持久任务入口；提交状态 unknown 保持可恢复或人工核对，不视为明确失败并重发。

## 约束

- 不修改生产、杭州、外部账号、现有模型路由或计价；master 合并后仅自动触发香港 staging，实际路由、计价和付费测试由父会话处理。
- OpenRouter key 只由香港管理员经现有私有 API 配置，仓库、补丁、提交和日志不得含凭据。
- 不删除线上 OSS 对象、数据库记录或用户数据；验证不连接真实业务数据。
- 遵守多租户边界：公开 DTO 不返回供应商配置或凭据，普通用户不获得管理入口，历史 execution 与任务快照不改派。
- 本仓库无 `product-map/generated/product-map.json`，GP-Anchor N/A。

## 前置工作

- 已提供基于 `ec2f580` 的 15 文件 gzip/base64 无凭据补丁，并从本任务 payload 成功解码。
- 不需要真实 OpenRouter key 即可完成类型检查、目录和模拟协议验收；真实付费上游不在本任务授权范围。
- 目标仓库、origin、固定基线、任务 owner 与 run_id 已核对。
- 本机 `bun` 当前不在 PATH；先完成不依赖 Bun 的补丁与静态核对，并继续寻找仓库既有 Bun 入口。若仍缺失，托管 CI 作为构建和类型检查执行面，但不把未执行的本地检查写成已通过。

## 吞吐检查点

- Blocking first steps：读取统一 Skill、多租户共识、任务与补丁，登记 PLAY 和 PrepPRD，核对固定基线与撞车 PR。
- Independent workstreams：补丁实现由单一 owner 落地；主代理并行核对安全边界、验证命令与交付凭证。
- Shared mutable state：同一工作树与 index 是真实共享写目标，只允许实现 owner 写入，主代理在其完成后串行评审和修复。
- Smallest safe decomposition：15 文件是一个代码耦合候选，单一实现 owner 最安全；拆分会同时改媒体模型、任务和类型契约。

## 可验证验收

- OpenRouter 视频目录精确为 32 项，既有万相、MiniMax H3、AutoDL 保留；26 个标准生成加 6 个数字人、编辑和超分模式。
- 各模型的提示词、参考图片、视频、音频、首尾帧、比例、分辨率、时长及特殊任务参数模拟验收通过。
- 私有素材只可通过难猜、限时、只读、HTTPS、单素材链接交付；入口不可列举，过期、无效 token 返回 404，并有内存与单素材大小上限。
- OpenRouter 接单后持久化并可恢复；提交结果 unknown 不自动重发，任务 ID、状态、下载来源均校验。
- server、providers、toolScaffold、videoGenerationNode 等受影响包类型检查通过；server build 通过；原有 MiniMax 回归通过。
- 仓库和日志不含 OpenRouter 凭据；公开模型或任务 DTO 不泄漏私有供应商配置或素材内容。
- 托管 CI 全绿，候选经独立签名和受保护合并服务交付；不擅自部署生产或杭州。

## 不包含

- 香港管理员真实 key 配置、生产模型路由、计价、真实付费测试、杭州发布、外部账号变更。
