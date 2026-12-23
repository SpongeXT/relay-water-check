/**
 * Persistent background job manager for TTL and audit runs.
 *
 * Only one job runs at a time. State is persisted after every transition so a
 * long TTL schedule survives page reloads and host restarts: on load, a job
 * left `running` is repaired and resumed from its pending items.
 *
 * @module dsh-water-check/jobs
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { analyzeAuditJob, buildAuditProbeItems, executeAuditJob } from './audit.mjs'
import { analyzeFingerprintJob, buildFingerprintProbeItems, executeFingerprintJob } from './fingerprint.mjs'
import { normalizeAuditOptions, normalizeFingerprintOptions, normalizeTtlOptions } from './options.mjs'
import { randomToken } from './payload.mjs'
import { callModel } from './probe-call.mjs'
import { buildAuditReport, buildFingerprintReport, buildTtlReport } from './report.mjs'
import { buildTtlPlanItems, executeTtlJob, inferTtlSummary } from './ttl.mjs'

const STORE_VERSION = 1
const MAX_JOBS = 20

/** Stable job-layer error with an HTTP-friendly status. */
export class JobError extends Error {
  constructor(code, message, status = 400) {
    super(message)
    this.name = 'JobError'
    this.code = code
    this.status = status
  }
}

/**
 * Abort-aware sleep that resolves early when the signal fires.
 * @param ms - milliseconds.
 * @param signal - optional abort signal.
 * @returns promise resolved after the delay or abort.
 */
export function defaultSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/**
 * Put an interrupted job back into a resumable shape.
 * @param job - persisted job.
 */
export function repairForResume(job) {
  if (job.kind === 'ttl') {
    for (const item of job.items ?? []) {
      if (item.phase === 'warming' || item.phase === 'probing' || item.phase === 'cancelled') {
        if (!item.warmSummary) item.phase = 'pending'
        else item.phase = item.probes.length >= item.probeTimes.length ? 'done' : 'waiting'
      }
      if (item.phase !== 'waiting') item.probeAt = null
    }
  } else {
    for (const probe of job.probes ?? []) {
      if (probe.phase === 'probing' || probe.phase === 'cancelled') probe.phase = 'pending'
    }
  }
}

/**
 * Clone a plain job object for outer callers.
 * @param job - job object.
 * @returns deep clone.
 */
function clone(job) {
  return structuredClone(job)
}

export class JobManager {
  /**
   * @param input - `{ llm, storePath, now, sleep, logger }`.
   */
  constructor({ llm, storePath, now = Date.now, sleep = defaultSleep, logger } = {}) {
    this.llm = llm
    this.storePath = storePath
    this.now = now
    this.sleep = sleep
    this.logger = logger
    this.jobs = []
    this.activeId = null
    this.controllers = new Map()
    this.runs = new Map()
    this.listeners = new Set()
    this.saveChain = Promise.resolve()
    this.disposed = false
    this.loaded = false
    this.ready = Promise.resolve()
  }

  /**
   * Load persisted jobs and resume a job left running.
   * @returns this manager.
   */
  async load() {
    try {
      const text = await readFile(this.storePath, 'utf8')
      const parsed = JSON.parse(text)
      if (parsed?.version !== STORE_VERSION) {
        this.logger?.warn?.(`dsh-water-check: ignoring job store with unsupported version ${String(parsed?.version)}`)
        this.jobs = []
      } else {
        const stored = Array.isArray(parsed.jobs) ? parsed.jobs : []
        this.jobs = stored.filter((job) => job !== null && typeof job === 'object'
          && typeof job.id === 'string'
          && (job.kind === 'ttl' || job.kind === 'audit' || job.kind === 'fingerprint')
          && typeof job.status === 'string')
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') this.logger?.warn?.('dsh-water-check: failed to read job store', error)
      this.jobs = []
    }
    this.loaded = true

    const running = this.jobs.filter((job) => job.status === 'running')
    if (running.length > 0) {
      const [first, ...rest] = running
      for (const job of rest) {
        job.status = 'interrupted'
        job.finishedAt = this.now()
        job.error = { code: 'INTERRUPTED', message: '同时存在多个运行中任务，仅恢复最早的一个' }
      }
      repairForResume(first)
      this.activeId = first.id
      queueMicrotask(() => {
        if (!this.disposed) void this.runJob(first)
      })
    }
    return this
  }

  /**
   * Subscribe to job state changes.
   * @param listener - called synchronously after a state change.
   * @returns unsubscribe function.
   */
  subscribe(listener) {
    if (typeof listener !== 'function') return () => {}
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * Notify subscribers without letting one failure break the rest.
   */
  notify() {
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch (error) {
        this.logger?.warn?.('dsh-water-check: job listener failed', error)
      }
    }
  }

  /**
   * List lightweight job entries, newest first.
   * @returns summaries.
   */
  list() {
    return this.jobs.map((job) => ({
      id: job.id,
      kind: job.kind,
      provider: job.provider,
      model: job.model,
      providerName: job.providerName,
      modelName: job.modelName,
      status: job.status,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      error: job.error ?? null,
      headline: job.summary === null || job.summary === undefined
        ? null
        : job.kind === 'ttl' ? job.summary.conclusion?.headline ?? null : job.summary.headline ?? null,
      tag: job.summary === null || job.summary === undefined
        ? null
        : job.kind === 'ttl' ? job.summary.conclusion?.code ?? null : job.summary.verdict ?? null,
      options: job.kind === 'ttl'
        ? {
            points: job.options?.points,
            payloadChars: job.options?.payloadChars,
            baseline: job.options?.baseline,
            renewal: job.options?.renewal,
          }
        : job.kind === 'audit'
          ? {
              inputTypes: job.options?.inputTypes,
              sizes: job.options?.sizes,
              includeOutput: job.options?.includeOutput,
              includeCache: job.options?.includeCache,
              claimedMultiplier: job.options?.claimedMultiplier,
              reference: job.options?.reference ?? null,
            }
          : {
              includeIdentity: job.options?.includeIdentity,
              includeTokenizer: job.options?.includeTokenizer,
              tokenizerSamples: job.options?.tokenizerSamples,
              reference: job.options?.reference ?? null,
            },
    }))
  }

  /**
   * Get one full job.
   * @param id - job id.
   * @returns cloned job or undefined.
   */
  get(id) {
    const job = this.jobs.find((entry) => entry.id === id)
    return job === undefined ? undefined : clone(job)
  }

  /**
   * Start one TTL or audit job.
   * @param input - `{ kind, provider, model, providerName, modelName, reasoning, options }`.
   * @returns cloned running job.
   */
  async start(input) {
    if (this.activeId !== null) {
      const active = this.jobs.find((job) => job.id === this.activeId)
      if (active?.status === 'running') {
        throw new JobError('BUSY', '已有检测任务正在进行，请等待完成或先取消', 409)
      }
      this.activeId = null
    }
    const kind = input?.kind
    if (kind !== 'ttl' && kind !== 'audit' && kind !== 'fingerprint') {
      throw new JobError('INVALID_KIND', 'kind 必须是 ttl、audit 或 fingerprint', 400)
    }
    const provider = typeof input?.provider === 'string' ? input.provider.trim() : ''
    const model = typeof input?.model === 'string' ? input.model.trim() : ''
    if (provider.length === 0 || model.length === 0) throw new JobError('INVALID_ROUTE', 'provider 与 model 不能为空', 400)

    const options = kind === 'ttl'
      ? normalizeTtlOptions(input.options)
      : kind === 'audit'
        ? normalizeAuditOptions(input.options)
        : normalizeFingerprintOptions(input.options)
    const seed = randomToken(6)
    const createdAt = this.now()
    const job = {
      id: `wc-${createdAt.toString(36)}-${randomToken(3)}`,
      kind,
      provider,
      model,
      providerName: typeof input.providerName === 'string' && input.providerName.length > 0 ? input.providerName : provider,
      modelName: typeof input.modelName === 'string' && input.modelName.length > 0 ? input.modelName : model,
      reasoning: typeof input.reasoning === 'string' && input.reasoning.length > 0 ? input.reasoning : undefined,
      options,
      seed,
      status: 'running',
      createdAt,
      startedAt: createdAt,
      finishedAt: null,
      error: null,
      summary: null,
      report: null,
      ...(kind === 'ttl'
        ? { items: buildTtlPlanItems(options) }
        : kind === 'audit'
          ? { probes: buildAuditProbeItems(options, seed) }
          : { probes: buildFingerprintProbeItems(options, seed) }),
    }

    this.jobs.unshift(job)
    this.trim()
    this.activeId = job.id
    await this.persist()
    void this.runJob(job)
    return clone(job)
  }

  /**
   * Run one job to completion, or park it resumable when the host disposes.
   * @param job - job object.
   * @returns run promise.
   */
  runJob(job) {
    const controller = new AbortController()
    this.controllers.set(job.id, controller)
    const call = (request) => callModel({
      llm: this.llm,
      route: request.route ?? { provider: job.provider, model: job.model },
      prompt: request.prompt,
      maxTokens: request.maxTokens,
      reasoningEffort: request.reasoningEffort,
      signal: request.signal,
      timeoutMs: request.timeoutMs,
      now: this.now,
    })
    const deps = {
      call,
      now: this.now,
      sleep: this.sleep,
      signal: controller.signal,
      onUpdate: () => this.persist(),
    }
    const run = (async () => {
      try {
        if (job.kind === 'ttl') await executeTtlJob(job, deps)
        else if (job.kind === 'audit') await executeAuditJob(job, deps)
        else await executeFingerprintJob(job, deps)
        if (controller.signal.aborted) {
          if (controller.signal.reason === 'dispose' || this.disposed) {
            repairForResume(job)
            return
          }
          job.status = 'cancelled'
          job.finishedAt = this.now()
          job.error = { code: 'CANCELLED', message: '任务已取消' }
        } else {
          job.status = 'done'
          job.finishedAt = this.now()
          job.error = null
          if (job.kind === 'ttl') {
            job.summary = inferTtlSummary(job)
            job.report = buildTtlReport(job, job.summary)
          } else if (job.kind === 'audit') {
            job.summary = analyzeAuditJob(job)
            job.report = buildAuditReport(job, job.summary)
          } else {
            job.summary = analyzeFingerprintJob(job)
            job.report = buildFingerprintReport(job, job.summary)
          }
        }
      } catch (error) {
        if (controller.signal.reason === 'dispose' || this.disposed) {
          repairForResume(job)
        } else if (controller.signal.aborted || error?.code === 'ABORTED') {
          job.status = 'cancelled'
          job.finishedAt = this.now()
          job.error = { code: 'CANCELLED', message: '任务已取消' }
        } else {
          job.status = 'error'
          job.finishedAt = this.now()
          job.error = {
            code: typeof error?.code === 'string' ? error.code : 'JOB_FAILED',
            message: error instanceof Error ? error.message : String(error),
          }
        }
      } finally {
        this.controllers.delete(job.id)
        if (this.activeId === job.id) this.activeId = null
        this.runs.delete(job.id)
        await this.persist()
      }
    })()
    this.runs.set(job.id, run)
    return run
  }

  /**
   * Request cancellation of a running job.
   * @param id - job id.
   * @returns cloned job.
   */
  cancel(id) {
    const job = this.jobs.find((entry) => entry.id === id)
    if (job === undefined) throw new JobError('NOT_FOUND', '任务不存在', 404)
    if (job.status === 'running') {
      this.controllers.get(id)?.abort('cancel')
      this.notify()
    }
    return clone(job)
  }

  /**
   * Delete a finished job.
   * @param id - job id.
   * @returns `{ id }`.
   */
  async deleteJob(id) {
    const index = this.jobs.findIndex((entry) => entry.id === id)
    if (index < 0) throw new JobError('NOT_FOUND', '任务不存在', 404)
    if (this.jobs[index].status === 'running') throw new JobError('BUSY', '任务进行中，请先取消', 409)
    this.jobs.splice(index, 1)
    await this.persist()
    return { id }
  }

  /**
   * Drop the oldest finished jobs beyond the retention limit.
   */
  trim() {
    while (this.jobs.length > MAX_JOBS) {
      let index = -1
      for (let cursor = this.jobs.length - 1; cursor >= 0; cursor -= 1) {
        if (this.jobs[cursor].status !== 'running') {
          index = cursor
          break
        }
      }
      if (index < 0) break
      this.jobs.splice(index, 1)
    }
  }

  /**
   * Persist jobs atomically through a serialized write chain.
   * @returns promise resolved when this snapshot is written.
   */
  persist() {
    this.saveChain = this.saveChain.then(async () => {
      if (!this.storePath) return
      const payload = JSON.stringify({ version: STORE_VERSION, savedAt: this.now(), jobs: this.jobs }, null, 2)
      await mkdir(path.dirname(this.storePath), { recursive: true })
      const temp = `${this.storePath}.${process.pid}.${randomToken(4)}.tmp`
      await writeFile(temp, payload, 'utf8')
      await rename(temp, this.storePath)
    }).catch((error) => {
      this.logger?.warn?.('dsh-water-check: persist failed', error)
    })
    this.notify()
    return this.saveChain
  }

  /**
   * Stop without cancelling: in-flight jobs stay `running` and resume on the
   * next load.
   * @returns promise resolved after the run loop settles.
   */
  async dispose() {
    this.disposed = true
    for (const controller of this.controllers.values()) controller.abort('dispose')
    await Promise.allSettled([...this.runs.values()])
    await this.saveChain
  }
}
