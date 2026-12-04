// A preset row that asks one more question before a session starts: it
// declares a creation choice through the roster and records the person's pick
// on the session log, where it reads the session's state back. Import-free on
// purpose — the Loader resolves entry modules through Node's ESM resolver,
// which cannot see this workspace's TypeScript sources.
export const name = 'choice'
export const inject = ['agentPresets']

export function apply(ctx, config) {
  ctx.effect(() => ctx.agentPresets.declareChoice({
    id: config.choice,
    label: `fixture choice ${config.choice}`,
    ...config.default === undefined ? {} : { default: config.default },
    values: () => [
      { id: 'one', label: 'One', available: true },
      { id: 'two', label: 'Two', available: false, unavailableReason: 'fixture refuses two' },
    ],
    apply: (agent, value) => { agent.session.append(`fixture/${config.choice}`, { value }) },
  }))
}
