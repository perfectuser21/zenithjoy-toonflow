# Bug PrepPRD：香港画布 H3 首尾帧与参考图混用报错

## 症状

OpenRouter MiniMax H3 同一请求包含 `frame_images` 与 `input_references` 时返回 HTTP 400。画布需要在用户连接素材时明确两种独立模式的角色和接法，并在提交前阻止混用。

## 根因

H3 的首尾帧生成与参考图生成是两个互斥模式。服务端已有最终校验，但画布当前提示仍以通用数量说明为主，单首帧或单尾帧模式还显示“两张”目标，未明确素材只会按当前模式解释，用户容易把额外图片当作可混用参考图。

## 关联上下文

- 上游实测：OpenRouter 返回 400，消息为 `MiniMax Hailuo video generations do not support frame_images and input_references in the same request`。
- 现有服务端守卫：`packages/providers/src/media/openRouterVideo.ts` 在请求发送前拒绝首尾帧和参考素材混用。
- 现有回归守卫：`packages/providers/src/media/openRouterVideo.test.ts` 已覆盖参考图独立提交、首尾帧角色保留以及混合输入不发送。

## 修法

只调整视频生成画布的模式提示：首帧、尾帧和首尾帧模式显示准确的目标图片数与素材角色；可切换参考模式时明确提示参考图模式不会把图片作为首尾帧。保留现有提交前阻止混用和服务端最终校验。

## Regression Test 计划

仓库规则禁止新增测试模块。本任务复用现有 OpenRouter H3 回归守卫，并以类型检查、构建、现有回归入口和候选 CI 验证。现有守卫已包含会因混合请求被发送而失败的 `requests` 数量断言。

## 验收标准

- [ ] H3 首帧、尾帧及首尾帧模式显示准确素材角色和数量，不暗示参考图可以混入。
- [ ] H3 参考图模式明确图片按参考图提交，不作为首尾帧。
- [ ] 混合输入在画布与供应商适配器两层均不能发送到 OpenRouter。
- [ ] 两种独立请求模式保持现有请求契约。
- [ ] `Toonflow PR regression` 通过，候选可供香港测试环境验收。

## 约束

- 不改 OpenRouter 上游能力定义，不静默丢弃任何素材。
- 不部署环境，不删除线上 OSS 或数据库数据。
- 不新增测试文件或测试框架。
