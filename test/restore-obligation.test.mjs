import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEngine } from '../lib/engine.js'
import { createStore } from '../lib/snapshot.js'
import { failureStatus, failureDetail } from '../lib/probe.js'

/**
 * What a plan still owes after a boot that could not finish it. Two kinds of debt lived in the same
 * record and were written by two different tails: rows held back for memory, and rows owed to a
 * person whose command the pause stopped. Each tail knew only its own, so a boot with both wrote one
 * and dropped the other, and every boot that found the same undelivered handoff counted itself as an
 * attempt until the plan was out of attempts for doing nothing.
 */

function host({ live = { sessions: [], goals: [], jobs: [], readable: true }, restoreSession = null } = {}) {
  const calls = []
  return {
    calls,
    live: () => live,
    sessionWeight: async () => ({ bytes: 1024 * 1024, file: null }),
    stop: async (current) => ({
      canceled: (current.sessions ?? []).map((row) => row.sessionId), unknown: [], pausedGoals: [], goalErrors: [], killedJobs: [], jobErrors: [], stillRunning: [],
      sessions: (current.sessions ?? []).map((row) => ({ sessionId: row.sessionId, lastTurn: (row.lastTurn ?? 0) + 1 })),
    }),
    restoreSession: async (session) => {
      calls.push(['session', session.sessionId])
      if (restoreSession !== null) return restoreSession(session)
      return { status: 'restored', detail: 'attached' }
    },
    assessSession: async () => ({ action: 'continue', end: 'open', turn: 1 }),
    prepareGoal: async () => ({ status: 'ready', revision: 0 }),
    restoreGoal: async () => ({ status: 'restored', revision: 9 }),
    crashPlan: () => null,
  }
}

function boot(dir, probe, { heap = { usedMB: 200, limitMB: 8000 }, settleMs = 90000, attempts } = {}) {
  const store = createStore(dir, { log: () => {} })
  const engine = createEngine({
    store,
    probe,
    now: () => 1700000000000,
    bootId: 'boot-1',
    heapStats: () => heap,
    restoreHeapReserveMB: 500,
    restoreSettleMs: settleMs,
    maxRestoreAttempts: attempts,
    log: () => {},
  })
  return { store, engine }
}

/** A pending handoff row plus one row the heap cannot admit. */
function planWithBoth() {
  return {
    version: 3,
    planId: 'pause-both-1',
    status: 'paused',
    source: 'pause',
    createdAt: '1970-01-01T00:00:00.000Z',
    sessions: [
      { sessionId: 's1', intent: 'mount', epoch: 0, running: false, lastTurn: 2 },
      { sessionId: 'owner', intent: 'continue', epoch: 1, running: false, lastTurn: null, handoff: 'job', handoffPhase: 'pending', job: { id: 'j1' } },
    ],
    goals: [],
    jobs: [{ id: 'j1', owner: 'owner', command: 'build', stop: { status: 'stopped' } }],
    attention: [],
  }
}

test('a boot that finds the same undelivered handoff does not count itself as an attempt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pause-resume-ob-'))
  // No room for anything, so both debts are written by one boot: the hold the gate took and the
  // handoff nobody has been told about yet.
  const heap = { usedMB: 3600, limitMB: 4000 }
  const skipped = () => ({ status: 'skipped', turn: 4, detail: 'handoff turn completed at 4', continued: false })
  const { store, engine } = boot(dir, host({ restoreSession: skipped }), { heap })
  store.write(planWithBoth())

  const first = await engine.resume()
  assert.equal(first.status, 'partial')
  assert.deepEqual(store.read().restore.handoff, ['owner'], 'the obligation is written')
  assert.equal(store.read().restore.attempts, 1, 'the first boot found a new obligation')
  assert.equal(store.read().restore.deferred.length, 2, 'the held rows are written beside it')

  // A second process finds the same undelivered row and the same hold. Nothing was delivered, so the
  // plan is where it was: counting this boot is what retired a plan after three restarts of no work.
  const again = boot(dir, host({ restoreSession: skipped }), { heap })
  await again.engine.hydrate()
  await again.engine.resume()
  assert.equal(again.store.read().restore.attempts, 1, 'an unchanged obligation is not a new attempt')
  assert.deepEqual(again.store.read().restore.handoff, ['owner'])
  assert.equal(again.store.read().restore.deferred.length, 2, 'and the hold is still on disk')
})

test('a handoff that was delivered is still owed, and its record is not the hold record', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pause-resume-ob-'))
  const { store, engine } = boot(dir, host({
    restoreSession: (session) => (session.handoff === 'job'
      ? { status: 'restored', continued: true, turn: 5, requestId: 'r1' }
      : { status: 'restored', detail: 'attached' }),
  }))
  store.write(planWithBoth())

  const outcome = await engine.resume()
  assert.equal(outcome.status, 'partial', 'a delivered handoff is not a finished restore')
  const plan = store.read()
  assert.deepEqual(plan.restore.handoff, ['owner'], 'the debt survives the boot that delivered it')
  assert.equal(plan.restore.deferred, undefined, 'nothing was held, so no hold is invented')
  assert.equal(plan.sessions.find((row) => row.sessionId === 'owner').handoffPhase, 'delivered')
})

test('a log the host cannot read is an answer, not a retry', () => {
  // The message is the whole point: truncated at one sentence it read as a parse error, and the row
  // was retried on every boot against a build that could never mount it.
  const projection = new Error('invalid seed event at index 3389: session event "image/offload" requires a message projection; load its owning plugin or supply its projection definition')
  assert.equal(failureStatus(projection), 'attention')
  assert.equal(failureDetail(projection).includes('index 3389'), true, 'the index survives')

  const missing = Object.assign(new Error('session not found'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
  assert.equal(failureStatus(missing), 'attention')
  const aborted = Object.assign(new Error('aborted'), { code: 'SESSION_QUERY_ABORTED' })
  assert.equal(failureStatus(aborted), 'failed', 'a cancelled call can change next boot')
  assert.equal(failureStatus(new Error('socket closed')), 'failed')
  assert.equal(failureDetail('plain text'), 'plain text')
  assert.equal(failureDetail(undefined), 'unknown failure')
})
