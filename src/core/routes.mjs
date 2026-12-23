/**
 * Host HTTP route family for the water-check page.
 *
 * - GET  /api/dsh-water-check/catalog  — active providers, models, reasoning efforts
 * - GET  /api/dsh-water-check/jobs     — job list + active id
 * - GET  /api/dsh-water-check/job      — one full job (?id=...)
 * - POST /api/dsh-water-check/start    — start a TTL or audit job
 * - POST /api/dsh-water-check/cancel   — cancel a running job
 * - POST /api/dsh-water-check/delete   — delete a finished job
 *
 * Routes only start background jobs; the page polls `/job` for progress.
 *
 * @module dsh-water-check/routes
 */

import { HttpError, guard, readJson, writeJson } from './http.mjs'
import { JobError } from './jobs.mjs'
import { OptionError, pickReasoningEffort } from './options.mjs'

export const ROUTES = Object.freeze({
  catalog: '/api/dsh-water-check/catalog',
  jobs: '/api/dsh-water-check/jobs',
  job: '/api/dsh-water-check/job',
  start: '/api/dsh-water-check/start',
  cancel: '/api/dsh-water-check/cancel',
  remove: '/api/dsh-water-check/delete',
})

/**
 * Build the route list.
 * @param ctx - host context carrying `llm`.
 * @param manager - job manager.
 * @returns route objects for `ctx.webServer.register`.
 */
export function createRoutes(ctx, manager) {
  return [
    { kind: 'exact', path: ROUTES.catalog, handler: (req, res) => handleCatalog(ctx, req, res) },
    { kind: 'exact', path: ROUTES.jobs, handler: (req, res) => handleList(ctx, manager, req, res) },
    { kind: 'exact', path: ROUTES.job, handler: (req, res) => handleGet(ctx, manager, req, res) },
    { kind: 'exact', path: ROUTES.start, handler: (req, res) => handleStart(ctx, manager, req, res) },
    { kind: 'exact', path: ROUTES.cancel, handler: (req, res) => handleCancel(ctx, manager, req, res) },
    { kind: 'exact', path: ROUTES.remove, handler: (req, res) => handleDelete(ctx, manager, req, res) },
  ]
}

/**
 * Write an error response with a stable code.
 * @param res - outgoing response.
 * @param error - thrown value.
 */
function writeError(res, error) {
  let status = 500
  if (error instanceof HttpError || error instanceof JobError) status = error.status
  else if (error instanceof OptionError) status = 400
  const code = typeof error?.code === 'string' ? error.code : 'INTERNAL_ERROR'
  const message = error instanceof Error ? error.message : String(error)
  writeJson(res, status, { ok: false, error: { code, message } })
}

/**
 * Resolve declared reasoning effort ids for a model.
 * @param llm - host LLM runtime.
 * @param provider - provider route id.
 * @param model - model id.
 * @returns effort ids in model order.
 */
async function resolveEfforts(llm, provider, model) {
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
async function buildCatalog(ctx) {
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
 * Handle GET /catalog.
 * @param ctx - host context.
 * @param req - incoming request.
 * @param res - outgoing response.
 */
async function handleCatalog(ctx, req, res) {
  if (!guard(ctx, req, res, 'GET')) return
  try {
    const providers = await buildCatalog(ctx)
    let defaultRoute = null
    for (const provider of providers) {
      if (provider.models.length > 0) {
        defaultRoute = { provider: provider.id, model: provider.models[0].id }
        break
      }
    }
    writeJson(res, 200, { ok: true, providers, defaultRoute })
  } catch (error) {
    writeError(res, error)
  }
}

/**
 * Handle GET /jobs.
 * @param ctx - host context.
 * @param manager - job manager.
 * @param req - incoming request.
 * @param res - outgoing response.
 */
async function handleList(ctx, manager, req, res) {
  if (!guard(ctx, req, res, 'GET')) return
  try {
    await manager.ready
    writeJson(res, 200, { ok: true, jobs: manager.list(), activeId: manager.activeId })
  } catch (error) {
    writeError(res, error)
  }
}

/**
 * Handle GET /job?id=...
 * @param ctx - host context.
 * @param manager - job manager.
 * @param req - incoming request.
 * @param res - outgoing response.
 */
async function handleGet(ctx, manager, req, res) {
  if (!guard(ctx, req, res, 'GET')) return
  try {
    await manager.ready
    const id = new URL(req.url ?? '/', 'http://x').searchParams.get('id') ?? ''
    if (id.length === 0) throw new HttpError(400, 'MISSING_ID', '缺少 id 参数')
    const job = manager.get(id)
    if (job === undefined) throw new HttpError(404, 'NOT_FOUND', '任务不存在')
    writeJson(res, 200, { ok: true, job })
  } catch (error) {
    writeError(res, error)
  }
}

/**
 * Handle POST /start.
 * @param ctx - host context.
 * @param manager - job manager.
 * @param req - incoming request.
 * @param res - outgoing response.
 */
async function handleStart(ctx, manager, req, res) {
  if (!guard(ctx, req, res, 'POST', { requireHeader: true })) return
  try {
    await manager.ready
    const body = await readJson(req)
    const kind = body.kind
    if (kind !== 'ttl' && kind !== 'audit') throw new HttpError(400, 'INVALID_KIND', 'kind 必须是 ttl 或 audit')
    const provider = typeof body.provider === 'string' ? body.provider.trim() : ''
    const model = typeof body.model === 'string' ? body.model.trim() : ''
    if (provider.length === 0 || model.length === 0) throw new HttpError(400, 'INVALID_ROUTE', 'provider 与 model 不能为空')

    const providers = ctx.llm.listProviders()
    const providerEntry = providers.find((entry) => entry.id === provider)
    if (providerEntry === undefined) throw new HttpError(400, 'UNKNOWN_PROVIDER', `未找到渠道 ${provider}`)

    const reference = body.options?.reference
    if (reference !== null && reference !== undefined) {
      const refProvider = typeof reference.provider === 'string' ? reference.provider.trim() : ''
      if (refProvider.length > 0 && !providers.some((entry) => entry.id === refProvider)) {
        throw new HttpError(400, 'UNKNOWN_REFERENCE', `未找到参考渠道 ${refProvider}`)
      }
    }

    const efforts = await resolveEfforts(ctx.llm, provider, model)
    const reasoning = pickReasoningEffort(efforts.map((effort) => effort.id), body.reasoning)
    const job = await manager.start({
      kind,
      provider,
      model,
      providerName: providerEntry.name ?? provider,
      modelName: model,
      reasoning,
      options: body.options,
    })
    writeJson(res, 200, { ok: true, job })
  } catch (error) {
    writeError(res, error)
  }
}

/**
 * Handle POST /cancel.
 * @param ctx - host context.
 * @param manager - job manager.
 * @param req - incoming request.
 * @param res - outgoing response.
 */
async function handleCancel(ctx, manager, req, res) {
  if (!guard(ctx, req, res, 'POST', { requireHeader: true })) return
  try {
    await manager.ready
    const body = await readJson(req)
    const id = typeof body.id === 'string' ? body.id : ''
    if (id.length === 0) throw new HttpError(400, 'MISSING_ID', '缺少 id')
    writeJson(res, 200, { ok: true, job: manager.cancel(id) })
  } catch (error) {
    writeError(res, error)
  }
}

/**
 * Handle POST /delete.
 * @param ctx - host context.
 * @param manager - job manager.
 * @param req - incoming request.
 * @param res - outgoing response.
 */
async function handleDelete(ctx, manager, req, res) {
  if (!guard(ctx, req, res, 'POST', { requireHeader: true })) return
  try {
    await manager.ready
    const body = await readJson(req)
    const id = typeof body.id === 'string' ? body.id : ''
    if (id.length === 0) throw new HttpError(400, 'MISSING_ID', '缺少 id')
    writeJson(res, 200, { ok: true, ...(await manager.deleteJob(id)) })
  } catch (error) {
    writeError(res, error)
  }
}
