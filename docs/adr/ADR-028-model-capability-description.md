# ADR-028：Model Capability Description

- 状态：Accepted（Phase 6.0 冻结）
- 背景：需要让 Model Client 与 Context Engine 判断模型能做什么，而现有能力散落在 models.json / models-live.json / provider 配置。
- 决定：能力描述对象必须从已有配置派生（text/image 输入输出、tool calling、streaming、reasoning、reasoning summary、usage reporting、context window、max output tokens），不允许臆测某模型必具某能力。
- 结果：Model Client 暴露 `capabilities`；Context Budget 用 context window/max tokens，Trace 记录请求所用能力指纹。
- 边界：不改变单一 Gateway 策略；能力缺失时按配置缺失处理，不静默 fallback。

## 实施状态（Phase 6.1）
- 能力值为三态：`true`（配置声明支持）/ `false`（配置声明不支持）/ `'unknown'`（配置未声明，绝不按模型名臆测）。contextWindow/maxOutputTokens 为数字或 null。
- 错误对象同样过安全白名单（kind/message/requestId/provider/model/cause/status）；已分类错误不无条件原样返回，apiKey/headers 等字段被剥离。
- 验证：能力三态与错误白名单均有 model-client.test 覆盖。
