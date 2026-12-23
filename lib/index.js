/**
 * Host half of dsh-water-check.
 *
 * Mounts the page's HTTP routes and owns the persistent job manager. Probes go
 * through `ctx.llm.prepareCall()` directly, so no command lifecycle or
 * model-visible message is created.
 *
 * @module dsh-water-check
 */

import os from 'node:os'
import path from 'node:path'
import { attachDshGo } from '../src/core/dshgo.mjs'
import { JobManager } from '../src/core/jobs.mjs'
import { createRoutes } from '../src/core/routes.mjs'

/** Stable Cordis plugin name; matches the package name. */
export const name = 'dsh-water-check'

/** Web transport and model calls. */
export const inject = ['webServer', 'llm']

/**
 * Mount routes and start loading persisted jobs.
 * @param ctx - host profile context carrying `webServer` and `llm`.
 */
export function apply(ctx) {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const storePath = path.join(home, 'dsh-water-check', 'jobs.json')
  const logger = ctx.logger?.(name)
  const manager = new JobManager({ llm: ctx.llm, storePath, logger })
  manager.ready = manager.load().catch((error) => {
    logger?.warn?.('water-check: failed to load persisted jobs', error)
    return manager
  })
  const routes = createRoutes(ctx, manager)

  ctx.effect(() => {
    const disposers = routes.map((route) => ctx.webServer.register(route))
    return () => {
      for (const dispose of disposers) {
        try {
          dispose?.()
        } catch {
          // The web server may already have torn the route down.
        }
      }
      return manager.dispose().catch(() => {})
    }
  }, 'dsh-water-check: host routes')

  if (typeof ctx.inject === 'function') {
    ctx.inject(['dshGo'], (scoped) => {
      const dispose = attachDshGo(scoped, manager)
      if (typeof scoped.effect === 'function') {
        scoped.effect(() => dispose, 'dsh-water-check: dsh-go native panel')
      }
    })
  }

  logger?.info?.('water-check: /api/dsh-water-check routes mounted')
}
