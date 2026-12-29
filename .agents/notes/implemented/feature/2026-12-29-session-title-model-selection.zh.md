# Agent Note: 会话标题选模

Status: implemented

[English](2026-12-29-session-title-model-selection.md) | 中文

## 问题

会话标题由 [`session-title` 能力](2026-07-21-log-backed-session-titles.md)之上由模型支持的提供方生成，而其路由只是部署层面的事：共享辅助模块优先使用会话自身的模型策略目标，只有在没有策略路由时才查看组合中的 `provider`/`model` 对。想要更便宜或更快标题的用户——同一提供方上的小模型，或另一个提供方——只能去改组合，产品里没有任何地方暴露这一选择。这一对组合取值在设置页也无法触及，因为标题插件只在 `apply` 时读取一次 `Config`，之后再不读取。

## 决定

- **这一对取值就是固定模型，且优先。** 在 `@deepseek-ai/dsh-session-title-llm` 中，成对的 `provider`/`model` 就是固定标题模型：每个标题请求都以它为目标，不解析会话的逻辑目标。没有这一对取值时，路由完全像以前一样跟随会话——策略的第一个具体目标，否则是已记录的 `request/header` 路由。
- **先授权，拒绝时不换第二个模型。** 固定模型通过 `ModelPolicyService.profileOf()` 与 `allowsConcrete()` 对照会话当前生效的 Model Profile 检查。被拒绝的固定模型在 `session/title-llm-request` 记录之前、在任何分发之前就被拒绝；提供方没有适配器、提供方拒绝该模型，或调用失败的固定模型，走普通的失败路径。在所有情况下，会话都保留标题服务已经记录的回退标题，且不尝试其他模型。检查在辅助模块内执行，因此无论是否挂载 `model-policy-fallback` 都成立。
- **settings 命名空间是组合条目的用户层。** `registerSessionTitleLlmProvider()` 为 `session-title-llm` 命名空间安装 `installSettingsSection()`，以已校验的条目作为基线层、以 `resolveSessionTitleLlmConfig` 作为 `validate` 钩子，因此已存储的分节与条目遵守同样的限制、未知键拒绝和成对规则，且每个请求都读取实时分节。会话标题服务只接受一个提供方，因此两个提供方插件共用该命名空间而不会重复注册。没有 settings 服务时，条目就是配置。
- **插件配置卡片中的一个选择器。** `@deepseek-ai/dsh-client-ui-settings-plugins` 在该命名空间之上提供第六张卡片：跟随会话模型（默认），或从 `llm.models` 中固定一个模型，按提供方分组，并在 `llm/adapters-updated` 与 `settings/document-updated` 时重读。目录不再列出的已存储模型以自己的名称保留为可选项。
- **整体单元控件。** `CardForm` 新增一种单元 spec，用于取值横跨多个存储字段的控件：其草稿文本就是整个取值，留空即清除，保存时只执行一次写入。标题选择器在一次 `settings.mutate` 中写入或清除 `provider` 与 `model`，因为 Host 拒绝半对取值；被接受的视图会折叠回共享的 settings 描述。恢复默认通过卡片普通的重置清除这两个字段。
- **跨提供方提示读取默认会话模型。** 设置页是根级作用域，没有任何 settings 命名空间携带某个打开的会话当前使用的模型，因此该提示比较固定模型的提供方与 Model Policy 默认 Profile 默认目标的提供方（Route 取其第一个目标）。unrestricted 的默认 Profile 不指明任何提供方，也就不显示提示。
- **有意保持不变。** 独立的标题系统提示词、首条有效用户文本的取材方式、适配器支持时关闭思考、256 token 的输出上限以及 60 秒超时都保持原样；没有推理强度控件，没有按会话的标题模型，没有批量重算，也没有共享的辅助模型服务——压缩与子代理保留各自的选模。`session/title-llm-request` 事件不需要新字段：其 `route` 就是所使用的确切路由，settings 文档或组合条目说明了该路由是否为固定。

## 考虑过的替代方案

- **让会话目标继续优先于这一对取值，再加一个新键**——否决：这会留下两种都表示“用这个模型”的写法且优先级不同，而产品决定要求用户的明确选择胜出。
- **把固定模型存成一个新键**——否决：现有的 `provider`/`model` 对本来就是组合中的写法，再加一个并行键就需要一套相对于这一对取值的优先级规则。
- **让客户端用两次 `scope.set` 写这两个字段**——否决：Host 在每次写入时都校验成对规则，第一次调用就会被拒绝；而放宽 Host 规则又会让手工编辑的文档以半对取值把拥有方困住。
- **给 `SettingsScope` 扩展多操作写入**——否决：为一个消费者改动跨包契约；Model Policy 页面已经通过 `api.settings` 配合共享描述面写入，标题卡片沿用这一做法。
- **标题、压缩与子代理共用的通用辅助模型服务**——产品决定否决：三者的选模语义、授权与失败处理各不相同，而且目前只有标题有面向用户的控件。
- **在记录请求之前预检适配器可用性**——否决：目录成员资格只是建议性的，提供方可能接受未列出的模型；记录下来的分发尝试才是诚实的审计，而失败路径已经保留回退。

## 后果

- 用户从目录中一次性、全局地选择标题模型；该选择只影响之后的标题请求，绝不会重命名过去的会话。
- 固定了推理强度的 Profile 条目不会放行不带推理强度的标题请求，因此这样的固定模型会被拒绝，回退标题继续保留；辅助模块不提供推理强度控件，README 写明了这一点。
- `session-title-llm` 包依赖 `@deepseek-ai/dsh-settings`，且 `session-title-llm` 命名空间必须列入 api-proxy 的 Web 白名单卡片才会渲染；命名空间未被暴露时卡片不渲染任何内容。
- `CardForm` 带有第三种 spec；未来某个横跨多个字段并受 Host 跨字段规则约束的控件可以复用单元 spec，而不必手工拼一张表单。

## 验证

- `packages/session/session-title-llm/tests/llm.spec.ts`——固定的一对取值以它的模型为目标而不咨询会话目标；会话 profile 之外的固定模型在分发前被拒绝，没有请求记录也没有其他请求；profile 允许的固定模型正常分发。前两项相对旧优先级确认过 RED。
- `packages/session/session-title-llm/tests/settings.spec.ts`——命名空间把条目暴露为基线层；已存储的一对取值路由下一个请求；半对取值、空路由字符串和低于下限的限制都被拒绝且最后一次有效的分节继续生效；没有 settings 服务、提供方 detach 以及提供方卸载分别保留或释放条目与命名空间。移除分节接线后确认过 RED。
- `packages/client/ui-settings-plugins/tests/stores.client.spec.ts`——单元控件从已解析分节播种、标记用户层、执行一次 set 或一次 clear，并保留被拒绝的草稿；控制器编码与解码取值对，在一次带 revision 栅的 mutation 中写入两个字段，折叠被接受的视图，保留最后一次有效的目录，并从策略文档推导跨提供方提示。
- `packages/client/ui-settings-plugins/tests/section.client.spec.tsx` 与 `fields.client.spec.tsx`——卡片渲染跟随选项、提供方分组、未列出的已存储模型、提示以及目录失败提示；`SelectField` 渲染 `<optgroup>` 分组。
- 无密钥 ACP 场景 `session-title-after-turn` 记录的 `session/title-llm-request` 的路由就是组合中的固定取值对；协调者在集成后重跑该 lane。
