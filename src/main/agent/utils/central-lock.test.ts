import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CENTRAL_BUSY_ERROR } from '../../../shared/agent/agent.ts'
import { createCentralLock } from './central-lock.ts'

test('Central executes one command at a time and rejects concurrent commands until the active run completes', async () => {
  const lock = createCentralLock()
  assert.equal(lock.active(), false)

  let finishFirst!: (value: string) => void
  const first = lock.run(
    'ask-1',
    () =>
      new Promise<string>((resolve) => {
        finishFirst = resolve
      }),
  )

  assert.equal(lock.active(), true)
  await assert.rejects(() => lock.run('ask-2', async () => 'second'), new RegExp(CENTRAL_BUSY_ERROR))
  assert.equal(lock.active(), true)

  finishFirst('first-done')
  assert.equal(await first, 'first-done')
  assert.equal(lock.active(), false)

  const after = await lock.run('ask-3', async () => 'third-done')
  assert.equal(after, 'third-done')
  assert.equal(lock.active(), false)
})

test('Central releases its lock on failure or synchronous throw so later commands can run', async () => {
  const lock = createCentralLock()
  await assert.rejects(
    () =>
      lock.run('ask-1', async () => {
        throw new Error('boom')
      }),
    /boom/,
  )
  assert.equal(lock.active(), false)

  await assert.rejects(
    () =>
      lock.run('ask-2', () => {
        throw new Error('sync-boom')
      }),
    /sync-boom/,
  )
  assert.equal(lock.active(), false)

  assert.equal(await lock.run('ask-3', async () => 'recovered'), 'recovered')
})

test('markStopped signals an active Central run by ask id or wildcard and ignores non-matching asks', async () => {
  const lock = createCentralLock()
  assert.equal(lock.markStopped('ask-1'), false)
  assert.equal(lock.markStopped(), false)

  let release!: () => void
  let observedStop = false
  const pending = lock.run('ask-1', async (wasStopped) => {
    await new Promise<void>((resolve) => {
      release = resolve
    })
    observedStop = wasStopped()
    return observedStop ? '' : 'completed'
  })

  // Unrelated ask id does not stop Central's active run.
  assert.equal(lock.markStopped('room-ask-9'), false)
  assert.equal(lock.markStopped('ask-1'), true)

  release()
  assert.equal(await pending, '')
  assert.equal(observedStop, true)
  assert.equal(lock.active(), false)

  // Wildcard stop (no ask id) also stops the active Central run.
  let releaseSecond!: () => void
  let observedWildcard = false
  const second = lock.run('ask-2', async (wasStopped) => {
    await new Promise<void>((resolve) => {
      releaseSecond = resolve
    })
    observedWildcard = wasStopped()
    return ''
  })
  assert.equal(lock.markStopped(), true)
  releaseSecond()
  await second
  assert.equal(observedWildcard, true)
})
