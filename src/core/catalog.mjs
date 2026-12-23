/**
 * Provider/model catalog helpers shared by the web routes and the dsh-go panel.
 *
 * @module dsh-water-check/catalog
 */

/**
 * Resolve declared reasoning effort ids for a model.
 * @param llm - host LLM runtime.
 * @param provider - provider route id.
 * @param model - model id.
 * @returns effort ids in model order.
 */
export async function resolveEfforts(llm, provider, model) {
  try {
    if (typeof llm.resolveModelInfo !== 'function') return []
    const info = await llm.resolveModelInfo(provider, model)
    const efforts = Array.isArray(info?.reasoning?.efforts) ? info.reasoning.efforts : []
    return efforts
      .map((effort) => (typeof effort === 'string'
        ? { id: effort, name: effort }
        : { id: effort?.id, name: effort?.name ?? effort?.id }))
      .filter((effort) => typeof effort.id === 'string' && effort.id.length > 0)
  } catch {
    return []
  }
}

/**
 * Build the provider/model catalog.
 * @param ctx - host context.
 * @returns provider entries.
 */
export async function buildCatalog(ctx) {
  const providers = []
  for (const entry of ctx.llm.listProviders()) {
    try {
      const models = await ctx.llm.listModels(entry.id)
      const described = []
      for (const model of models) {
        const efforts = await resolveEfforts(ctx.llm, entry.id, model.id)
        described.push({
          id: model.id,
          name: model.name ?? model.id,
          ...(efforts.length === 0 ? {} : { reasoning: { efforts } }),
        })
      }
      providers.push({ id: entry.id, name: entry.name ?? entry.id, models: described })
    } catch (error) {
      providers.push({
        id: entry.id,
        name: entry.name ?? entry.id,
        models: [],
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return providers
}

/**
 * Pick the first available provider/model route from a catalog.
 * @param providers - catalog entries.
 * @returns route or null.
 */
export function firstRoute(providers) {
  for (const provider of providers ?? []) {
    if (Array.isArray(provider.models) && provider.models.length > 0) {
      return { provider: provider.id, model: provider.models[0].id }
    }
  }
  return null
}
