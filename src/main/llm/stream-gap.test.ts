import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runStreamProbeReplayMatrix } from '../../../tests/coding-agent/stream-probe.ts'

test('TSK-378 replay matrix distinguishes complete, buffered, cut, malformed, cancelled, disconnected, and gateway-524 streams across all three wire adapters', async () => {
  const results = await runStreamProbeReplayMatrix()
  // 3 wire adapters (anthropic, openai-responses, openai) x 11 replay scenarios = 33 cases.
  assert.equal(results.length, 33)

  for (const api of ['anthropic', 'openai-responses', 'openai'] as const) {
    const byScenario = (name: string) => {
      const found = results.find((r) => r.api === api && r.scenario === name)
      assert.ok(found, `missing ${api}/${name}`)
      return found
    }

    // Complete grouped and oversized multi-file responses succeed with all tool arguments intact.
    for (const okCase of ['eager-small-1file', 'eager-grouped-4file', 'eager-oversized-4file']) {
      const r = byScenario(okCase)
      assert.equal(r.ok, true, `${api}/${okCase} failed: ${r.errorMessage}`)
      assert.equal(r.parsedToolArgsValid, true, `${api}/${okCase} invalid args`)
      assert.equal(r.failureOrigin, 'none')
      assert.ok(r.stats.toolArgBytes >= r.expectedArgBytes, `${api}/${okCase} missing arg bytes`)
    }

    // Buffered tool calls behind keep-alive comments show small transport gaps but large data-frame gaps.
    const bufferedOk = byScenario('buffered-keepalive-within-limit')
    assert.equal(bufferedOk.ok, true, `${api}/buffered-keepalive-within-limit failed: ${bufferedOk.errorMessage}`)
    assert.ok(bufferedOk.stats.keepAliveComments > 0, `${api} should record keep-alive comments`)
    assert.ok(
      bufferedOk.stats.maxDataFrameGapMs >= 65,
      `${api} expected buffered data-frame gap >= 65 ms, got ${bufferedOk.stats.maxDataFrameGapMs}`,
    )

    // When buffered silence exceeds the local quiet limit despite keep-alive comments, local_quiet_timeout fires.
    const bufferedTimeout = byScenario('buffered-keepalive-exceeds-quiet')
    assert.equal(bufferedTimeout.ok, false)
    assert.equal(bufferedTimeout.failureOrigin, 'local_quiet_timeout')
    assert.ok(bufferedTimeout.stats.keepAliveComments > 0)

    // Truncated length stop reasons are surfaced so the loop drops partial calls without executing them.
    const cut = byScenario('truncated-length-mid-call')
    assert.equal(cut.ok, false)
    assert.equal(cut.failureOrigin, 'truncated_length')

    // Malformed JSON with a normal stop reason is detected by argument validation (parseArguments returns {}).
    const malformed = byScenario('malformed-json-normal-stop')
    assert.equal(malformed.ok, false)
    assert.equal(malformed.parsedToolArgsValid, false)
    assert.equal(malformed.failureOrigin, 'malformed_args')

    // Gateway 524 HTML timeout is classified as gateway_timeout (distinct from local_quiet_timeout).
    const gw524 = byScenario('gateway-524-timeout')
    assert.equal(gw524.ok, false)
    assert.equal(gw524.failureOrigin, 'gateway_timeout')
    assert.equal(gw524.stats.httpStatus, 524)

    // Mid-stream disconnect fails cleanly without silently repeating the full generation 3x;
    // disconnect after terminal event salvages the completed reply.
    const dropMid = byScenario('disconnect-mid-stream')
    assert.equal(dropMid.ok, false)
    assert.equal(dropMid.failureOrigin, 'stream_disconnect')
    assert.ok(
      dropMid.stats.toolArgBytes <= dropMid.expectedArgBytes,
      `${api} mid-stream drop should not repeat tool generation (got ${dropMid.stats.toolArgBytes} > ${dropMid.expectedArgBytes})`,
    )

    const dropAfter = byScenario('disconnect-after-finish-salvage')
    assert.equal(dropAfter.ok, true, `${api}/disconnect-after-finish-salvage failed: ${dropAfter.errorMessage}`)
    assert.equal(dropAfter.parsedToolArgsValid, true)

    // User cancellation aborts cleanly and reports user_cancel.
    const cancelled = byScenario('user-cancel-mid-stream')
    assert.equal(cancelled.ok, false)
    assert.equal(cancelled.failureOrigin, 'user_cancel')
  }
})
