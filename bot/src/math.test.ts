import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  formatToTick,
  fromBaseUnits,
  fromExtended,
  roundToTick,
  toBaseUnits,
  toBn,
  validateOrder,
  worstPriceWithSlippage,
} from './math.js'

test('fromExtended converte LegacyDec (×1e18) in human readable', () => {
  assert.equal(fromExtended('1000000000000000').toFixed(), '0.001')
  assert.equal(fromExtended('25310000000000000000').toFixed(), '25.31')
})

test('conversioni unità minime', () => {
  assert.equal(fromBaseUnits('1500000', 6).toFixed(), '1.5')
  assert.equal(toBaseUnits('0.083', 18), '83000000000000000')
  assert.equal(toBaseUnits('1.2345678', 6), '1234567')
})

test('roundToTick per difetto e per eccesso', () => {
  assert.equal(roundToTick('0.0837', '0.001', 'down').toFixed(), '0.083')
  assert.equal(roundToTick('0.0831', '0.001', 'up').toFixed(), '0.084')
  assert.equal(roundToTick('12.06', '0.01', 'down').toFixed(), '12.06')
  assert.throws(() => roundToTick('1', '0'))
})

test('formatToTick usa i decimali del tick', () => {
  assert.equal(formatToTick(toBn('12.1'), '0.001'), '12.100')
  assert.equal(formatToTick(toBn('3'), '1'), '3')
})

test('worstPriceWithSlippage', () => {
  const buy = worstPriceWithSlippage({
    side: 'buy',
    bestPrice: '12.00',
    slippage: '0.01',
    priceTick: '0.001',
  })
  const sell = worstPriceWithSlippage({
    side: 'sell',
    bestPrice: '12.00',
    slippage: '0.01',
    priceTick: '0.001',
  })

  assert.equal(buy.toFixed(), '12.12')
  assert.equal(sell.toFixed(), '11.88')
  assert.throws(() =>
    worstPriceWithSlippage({ side: 'buy', bestPrice: '1', slippage: '1', priceTick: '0.1' }),
  )
})

test('validateOrder', () => {
  assert.doesNotThrow(() =>
    validateOrder({ price: toBn('12'), quantity: toBn('0.1'), minNotional: '1' }),
  )
  assert.throws(
    () => validateOrder({ price: toBn('12'), quantity: toBn('0'), minNotional: '1' }),
    /Quantità nulla/,
  )
  assert.throws(
    () => validateOrder({ price: toBn('12'), quantity: toBn('0.05'), minNotional: '1' }),
    /inferiore al minimo/,
  )
  assert.throws(
    () =>
      validateOrder({
        price: toBn('12'),
        quantity: toBn('10'),
        minNotional: '1',
        maxNotional: '50',
      }),
    /MAX_ORDER_NOTIONAL/,
  )
})
