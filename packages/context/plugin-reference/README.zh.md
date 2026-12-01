# @deepseek-ai/dsh-plugin-reference

[English](README.md) | 中文

输入框 `@` 菜单的插件引用，并展开为不可信的模型上下文。Web `@` 来源通过 `ctx.pluginReferenceResolver.candidates` 列出本组合加载的每个包；选中一项插入 `@[label](dsh-plugin:<package>)`，`agent/pre-step` 监听器把用户消息里的每处引用变成排在它前面的一条只读上下文消息。官方 plugin-manager 的管理半边（安装、启用、配置）不在此处：花名册从 Loader 读取，不写入任何内容。

## 引用

引用以裸包名指定一个 npm 包；载荷不是包名的提及只是普通文本。`maxReferences`（8）限定一条消息展开的引用数——其余在上下文中计数——`candidateLimit`（20）限定一次菜单查询。上下文按被引用的包列出挂载它的 Loader 行（`entryId` 与插件清单的口径一致，另有 `enabled`、`fiberPhase`；最多 12 行，其余计数），或给出 `not loaded in this composition`。配置值与包文件从不读取。用户文本保留可读的 `@label` 片段，持久化的 `plugin-reference` 来源记录引用。

## Model Experience

### Cited plugin context

#### What the model sees

在被引用消息之前的一条 user 角色消息：`## Referenced plugins` 标题、不可信数据声明，以及 `<referenced-plugins>` 内被引用包的标签安全 JSON；随后是提及已替换为 `@label` 片段的用户文本。

#### Token effect

约 40 token 的框架，加上每行列出的约 30 token；引用一个没有任何行加载的包约 25 token。

#### KV Cache effect

上下文只在被引用步骤的 agent pre-step 前置；该步骤之前的内容不变。

## Known Limitations and Deferred Work

- **没有包路径与文档** —— Loader 暴露的是条目 id 与阶段而非包目录，因此上下文无法把模型指向被引用包的 README；待主机侧出现包解析接缝后再做。
- **条目 id 带 include 路径** —— id 与插件清单的口径一致（`include:<行 id>`），行被移到组下会改变其 id。
