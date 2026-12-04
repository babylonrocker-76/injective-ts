import { test } from 'node:test'
import assert from 'node:assert/strict'
import { evaluatePosition } from './strategy.js'

const base = { entryPrice: '12', gainTargetPct: 1, stopLossPct: 0.5 }

test('take profit al raggiungimento del target', () => {
  assert.equal(evaluatePosition({ ...base, exitPrice: '12.12' }).action, 'take_profit')
  assert.equal(evaluatePosition({ ...base, exitPrice: '12.2' }).action, 'take_profit')
})

test('stop loss sotto la soglia', () => {
  assert.equal(evaluatePosition({ ...base, exitPrice: '11.94' }).action, 'stop_loss')
  assert.equal(evaluatePosition({ ...base, exitPrice: '11' }).action, 'stop_loss')
})

test('hold tra le due soglie', () => {
  const d = evaluatePosition({ ...base, exitPrice: '12.06' })

  assert.equal(d.action, 'hold')
  assert.ok(Math.abs(d.changePct - 0.5) < 1e-9)
})

test('prezzo di ingresso non valido', () => {
  assert.throws(() => evaluatePosition({ ...base, entryPrice: '0', exitPrice: '1' }))
})
