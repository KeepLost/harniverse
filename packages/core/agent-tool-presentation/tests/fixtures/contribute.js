// A preset row for the `future` composition test: registers one tool named
// from config. Import-free so the Loader resolves it through Node's ESM
// resolver, which cannot see this workspace's TypeScript sources.
export const name = 'contribute'
export const inject = ['tools']

export function apply(ctx, config) {
  ctx.effect(() => ctx.tools.register({
    name: config.tool,
    description: `fixture tool ${config.tool}`,
    sdk: { module: 'files' },
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    execute: () => Promise.resolve(config.tool),
  }))
}
