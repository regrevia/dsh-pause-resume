import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../lib/snapshot.js'
import { createEngine } from '../lib/engine.js'

/**
 * Restore end to end: the real atomic writer on a temp directory, the real engine, and one fake
 * host. The unit tests assert what a single function decides; these run whole cycles, because the
 * failures that hurt were never inside one function. A pause was written, a host restarted, the heap
 * was too full, and the plan then sat there: nothing retried, the page kept asking for a restart, and
 * an unfinished plan was reported as restored. Each test below pins one of those outcomes, and the
 * last one pins the same plan across a second restart so the durable record is what carries it.
 */

const SECOND = 1000

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'pause-resume-sc-'))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/** One fake host: small transcripts (so only the heap gate can hold a row), turns that keep running
 *  (`continue`/`open`) and a stop that really reports the sessions cancelled. */
function host({ live = { readable: true, sessions: [], goals: [], jobs: [] } } = {}) {
  const calls = []
  return {
    calls,
    live: () => live,
    sessionWeight: async () => ({ bytes: 1024 * 1024, file: null }),
    assessSession: async () => ({ action: 'continue', end: 'open', turn: 1 }),
    stop: async (current) => {
      const canceled = (current.sessions ?? []).map((row) => row.sessionId)
      calls.push(['stop', canceled])
      live.sessions = (live.sessions ?? []).map((row) => (canceled.includes(row?.sessionId) ? { ...row, running: false } : row))
      return {
        canceled, unknown: [], pausedGoals: [], goalErrors: [], killedJobs: [], jobErrors: [], stillRunning: [],
        sessions: (current.sessions ?? []).map((row) => ({ sessionId: row.sessionId, lastTurn: (row.lastTurn ?? 0) + 1 })),
      }
    },
    restoreSession: async (session) => {
      calls.push(['session', session.sessionId, session.intent])
      return { status: 'restored', detail: 'attached' }
    },
    prepareGoal: async () => ({ status: 'ready', revision: 0 }),
    restoreGoal: async () => ({ status: 'restored', revision: 9 }),
    crashPlan: (residue, options) => (residue === null ? null : {
      version: 2,
      planId: options.planId,
      status: 'paused',
      source: 'crash',
      createdAt: new Date().toISOString(),
      sessions: residue.sessions.map((row) => ({ sessionId: row.sessionId, running: false, lastTurn: null, crash: true, intent: 'continue' })),
      goals: [],
      jobs: [],
    }),
  }
}

/** A host whose V8 cap is readable and drivable: the whole point of the heap gate is that the plugin
 *  measures the process it lives in, so the test has to be able to move that number. */
function boot(dir, probe, { heap, settleMs = 90000, reserveMB = 500 } = {}) {
  const store = createStore(dir, { log: () => {} })
  const engine = createEngine({
    store,
    probe,
    now: () => 1700000000000,
    bootId: 'boot-1',
    heapStats: () => heap,
    restoreHeapReserveMB: reserveMB,
    restoreSettleMs: settleMs,
    log: () => {},
  })
  return { store, probe, engine }
}

/** A pause that left one continuation owed, written by a process that then went away. */
async function pausedPlanOnDisk({ dir, sessions = [{ sessionId: 's1', running: true, lastTurn: 3 }] }) {
  const first = boot(dir, host({ live: { readable: true, sessions, goals: [], jobs: [] } }))
  const paused = await first.engine.pause()
  assert.equal(paused.status, 'paused')
  return first
}

function stateOf(engine) {
  return engine.describe()
}

test('a row held for memory comes back through the drain once the heap has room', async () => {
  const { dir, cleanup } = tempDir()
  try {
    await pausedPlanOnDisk({ dir })
    // 3500 of 4000 MB used, 500 MB of reserve: nothing at all can be admitted.
    const heap = { usedMB: 3600, limitMB: 4000 }
    const next = boot(dir, host(), { heap, settleMs: 80 })
    await next.engine.hydrate()

    const first = await next.engine.resume()
    assert.equal(first.status, 'blocked', 'a heap with no room must be reported as blocked, not restored')
    assert.equal(first.reason, 'heap')
    // The row is not mounted and the plan is still on disk with the work still owed.
    assert.deepEqual(next.probe.calls.filter((call) => call[0] === 'session'), [])
    assert.equal(fs.existsSync(join(dir, 'snapshot.json')), true)
    const held = stateOf(next.engine)
    assert.equal(held.error, 'restore-blocked-heap')
    assert.equal(held.scheduling.needsHand, 0, 'memory is not something a person can open by hand')
    assert.equal(held.scheduling.deferred.length, 1)
    assert.equal(held.outstanding, 1)

    // The host frees the room; nothing else happens. No press, no restart: the drain must come back.
    heap.usedMB = 200
    const mounted = []
    for (let index = 0; index < 30; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      mounted.push(...next.probe.calls.filter((call) => call[0] === 'session').map((call) => call[1]))
      if (mounted.length > 0) break
    }
    assert.deepEqual(mounted, ['s1'], 'the row must be retried by the drain, not left for a restart')

    // Wait for the round to finish closing the plan, then check what the page would now say.
    for (let index = 0; index < 40; index += 1) {
      if (fs.existsSync(join(dir, 'snapshot.json')) === false) break
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.equal(fs.existsSync(join(dir, 'snapshot.json')), false, 'the plan must be spent once the row landed')
    const after = stateOf(next.engine)
    assert.equal(after.phase, 'idle')
    assert.equal(after.error, null)
    assert.equal(after.outstanding, 0)
    assert.equal(after.scheduling.deferred.length, 0)
    assert.equal(after.scheduling.needsHand, 0)
    assert.equal(after.scheduling.restartRecommended, null, 'a finished page must not keep asking for a restart')
  } finally {
    cleanup()
  }
})

test('a plan with work still owed is closed as partial, never as restored', async () => {
  const { dir, cleanup } = tempDir()
  try {
    await pausedPlanOnDisk({ dir })
    const heap = { usedMB: 3600, limitMB: 4000 }
    // A long settle: this test is about the close, so the drain must not fire during it.
    const next = boot(dir, host(), { heap, settleMs: 90 * SECOND })
    await next.engine.hydrate()

    const resumed = await next.engine.resume()
    assert.equal(resumed.status, 'blocked')
    assert.equal(resumed.outstanding, 1)
    // The durable record is the point: the row is still there and the plan is not called restored.
    const plan = next.store.read()
    assert.notEqual(plan, null, 'the plan must stay on disk while work is owed')
    assert.equal(plan.status, 'partial')
    assert.equal(plan.restore.deferred.length, 1)
    assert.equal(plan.restore.deferred[0].reason.startsWith('host heap is near its limit'), true)
    assert.equal(Array.isArray(plan.restore.deferred[0].needMB), false)
    assert.equal(plan.restore.deferred[0].needMB, 64, 'a held row must carry the room it asked for')
    assert.equal(fs.existsSync(join(dir, 'restores')), false, 'nothing may be archived as a finished restore')

    const state = stateOf(next.engine)
    assert.equal(state.phase, 'paused')
    assert.equal(state.complete, false, 'an unfinished plan is not a completed stop')
    assert.equal(state.action, 'resume')
  } finally {
    cleanup()
  }
})

test('the same partial plan survives another restart and restores once there is room', async () => {
  const { dir, cleanup } = tempDir()
  try {
    await pausedPlanOnDisk({ dir })
    const heap = { usedMB: 3600, limitMB: 4000 }
    const tight = boot(dir, host(), { heap, settleMs: 90 * SECOND })
    await tight.engine.hydrate()
    assert.equal((await tight.engine.resume()).status, 'blocked')

    // Second process: new store, new engine, same directory. This is the restart that used to lose
    // the row, because the hold was only ever reported from memory.
    const fresh = boot(dir, host(), { heap, settleMs: 90 * SECOND })
    const hydrated = await fresh.engine.hydrate()
    assert.equal(hydrated.phase, 'paused')
    const carried = stateOf(fresh.engine)
    assert.equal(carried.error, 'restore-blocked-heap')
    assert.equal(carried.outstanding, 1, 'the owed row must be read back from disk')
    assert.equal(carried.scheduling.deferred.length, 1)
    assert.equal(carried.scheduling.restartRecommended === null || carried.scheduling.restartRecommended.reason === 'host heap is near its limit', true)

    heap.usedMB = 200
    const resumed = await fresh.engine.resume()
    assert.equal(resumed.status, 'resumed')
    assert.deepEqual(fresh.probe.calls.filter((call) => call[0] === 'session').map((call) => call[1]), ['s1'])
    assert.equal(fs.existsSync(join(dir, 'snapshot.json')), false)
    const record = JSON.parse(fs.readFileSync(join(dir, 'restores', `${resumed.summary.planId}.json`), 'utf8'))
    assert.equal(record.status, 'restored')
    assert.equal(record.summary.restored.length, 1)

    // A third process finds nothing left to do and says so, without a leftover dot or restart advice.
    const later = boot(dir, host(), { heap })
    await later.engine.hydrate()
    const idle = stateOf(later.engine)
    assert.equal(idle.phase, 'idle')
    assert.equal(idle.action, 'none')
    assert.equal(idle.error, null)
    assert.equal(idle.attention, 0)
    assert.equal(idle.outstanding, 0)
    assert.equal(idle.scheduling.needsHand, 0)
    assert.equal(idle.scheduling.deferred.length, 0)
    assert.equal(idle.scheduling.restartRecommended, null)
  } finally {
    cleanup()
  }
})
