import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AccessGuard, parseAllowList } from './security.js'

test('lista IP: vuota = nessun filtro', () => {
  assert.equal(parseAllowList(''), undefined)
  assert.equal(parseAllowList(undefined), undefined)
})

test('lista IP: indirizzi esatti, CIDR e IPv4-mapped', () => {
  const allow = parseAllowList('93.44.10.5, 10.0.0.0/8, 192.168.1.0/24, 2001:db8::1')!

  assert.ok(allow('93.44.10.5'))
  assert.ok(allow('::ffff:93.44.10.5'))
  assert.ok(allow('10.200.3.4'))
  assert.ok(allow('192.168.1.77'))
  assert.ok(allow('2001:DB8::1'))
  assert.ok(!allow('192.168.2.1'))
  assert.ok(!allow('93.44.10.6'))
  assert.ok(!allow('2001:db8::2'))
  assert.throws(() => parseAllowList('10.0.0.0/40'))
})

test('blocco dopo troppi token errati e sblocco a scadenza', () => {
  let now = 0
  const guard = new AccessGuard(
    { maxFailedLogins: 3, failedLoginWindowMs: 60_000, lockoutMs: 120_000, maxRequestsPerMinute: 100 },
    () => now,
  )

  assert.equal(guard.recordFailure('1.1.1.1'), false)
  assert.equal(guard.recordFailure('1.1.1.1'), false)
  assert.equal(guard.recordFailure('1.1.1.1'), true)
  assert.ok(guard.lockRemainingSeconds('1.1.1.1') > 0)
  assert.equal(guard.lockRemainingSeconds('2.2.2.2'), 0)

  now = 121_000
  assert.equal(guard.lockRemainingSeconds('1.1.1.1'), 0)
})

test('un accesso riuscito azzera i tentativi errati', () => {
  const guard = new AccessGuard({ maxFailedLogins: 2, failedLoginWindowMs: 60_000, lockoutMs: 60_000, maxRequestsPerMinute: 100 })

  guard.recordFailure('1.1.1.1')
  guard.recordSuccess('1.1.1.1')
  assert.equal(guard.recordFailure('1.1.1.1'), false)
})

test('limite di richieste al minuto', () => {
  let now = 0
  const guard = new AccessGuard(
    { maxFailedLogins: 5, failedLoginWindowMs: 60_000, lockoutMs: 60_000, maxRequestsPerMinute: 3 },
    () => now,
  )

  assert.ok(guard.allowRequest('1.1.1.1'))
  assert.ok(guard.allowRequest('1.1.1.1'))
  assert.ok(guard.allowRequest('1.1.1.1'))
  assert.ok(!guard.allowRequest('1.1.1.1'))
  now = 61_000
  assert.ok(guard.allowRequest('1.1.1.1'))
})
