import { BigNumber } from '@injectivelabs/utils'

/**
 * Funzioni numeriche pure (senza rete) usate dal bot.
 *
 * Formati dei valori su Injective (modulo exchange v2):
 * - "human readable": il valore come lo legge una persona (es. prezzo 25.31 USDT, quantità 0.5 INJ).
 * - "extended" (LegacyDec): human readable moltiplicato per 1e18. È il formato con cui
 *   le query gRPC del chain v2 restituiscono prezzi, quantità e tick size.
 * - "base units": quantità di token in unità minime (es. INJ ha 18 decimali, USDT 6).
 *   È il formato dei saldi bank e dei MsgDeposit/MsgWithdraw.
 *
 * I messaggi MsgCreateSpot*OrderV2 dell'SDK si aspettano prezzo e quantità human readable
 * (la conversione in LegacyDec la fa l'SDK).
 */

export const EXTENDED_DECIMALS = 18

export type Decimalish = string | number | BigNumber

export const toBn = (value: Decimalish): BigNumber => new BigNumber(value)

/** Valore LegacyDec del chain v2 (×1e18) -> human readable */
export const fromExtended = (value: Decimalish): BigNumber =>
  toBn(value).shiftedBy(-EXTENDED_DECIMALS)

/** Unità minime del token -> human readable */
export const fromBaseUnits = (value: Decimalish, decimals: number): BigNumber =>
  toBn(value).shiftedBy(-decimals)

/** Human readable -> unità minime del token (intero, arrotondato per difetto) */
export const toBaseUnits = (value: Decimalish, decimals: number): string =>
  toBn(value).shiftedBy(decimals).integerValue(BigNumber.ROUND_DOWN).toFixed(0)

/**
 * Arrotonda un valore a un multiplo del tick.
 * `mode` = 'down' per difetto, 'up' per eccesso.
 */
export const roundToTick = (
  value: Decimalish,
  tick: Decimalish,
  mode: 'down' | 'up' = 'down',
): BigNumber => {
  const tickBn = toBn(tick)

  if (tickBn.lte(0)) {
    throw new Error(`Tick size non valido: ${tickBn.toFixed()}`)
  }

  const steps = toBn(value).div(tickBn)
  const rounded = steps.integerValue(
    mode === 'down' ? BigNumber.ROUND_FLOOR : BigNumber.ROUND_CEIL,
  )

  return rounded.times(tickBn)
}

/** Restituisce il numero di decimali del tick (utile per formattare senza rumore) */
export const tickDecimals = (tick: Decimalish): number => toBn(tick).decimalPlaces() ?? 0

export const formatToTick = (value: BigNumber, tick: Decimalish): string =>
  value.toFixed(tickDecimals(tick))

export type OrderSideName = 'buy' | 'sell'

/**
 * Prezzo limite peggiore accettabile per un ordine a mercato, partendo dal miglior
 * prezzo del book e dallo slippage massimo. Per un acquisto si arrotonda per eccesso,
 * per una vendita per difetto, così lo slippage non viene mai superato verso il basso.
 */
export const worstPriceWithSlippage = ({
  side,
  bestPrice,
  slippage,
  priceTick,
}: {
  side: OrderSideName
  bestPrice: Decimalish
  slippage: Decimalish
  priceTick: Decimalish
}): BigNumber => {
  const best = toBn(bestPrice)
  const slip = toBn(slippage)

  if (slip.lt(0) || slip.gte(1)) {
    throw new Error(`Slippage non valido: ${slip.toFixed()} (deve essere tra 0 e 1)`)
  }

  if (side === 'buy') {
    return roundToTick(best.times(slip.plus(1)), priceTick, 'up')
  }

  const price = roundToTick(best.times(toBn(1).minus(slip)), priceTick, 'down')

  if (price.lte(0)) {
    throw new Error('Prezzo di vendita calcolato <= 0: slippage troppo alto o book vuoto')
  }

  return price
}

export interface OrderValidationInput {
  price: BigNumber
  quantity: BigNumber
  minNotional: Decimalish
  maxNotional?: Decimalish
}

/** Controlli prima dell'invio: quantità > 0, notional minimo del mercato e limite di sicurezza */
export const validateOrder = ({
  price,
  quantity,
  minNotional,
  maxNotional,
}: OrderValidationInput): void => {
  if (price.lte(0)) {
    throw new Error(`Prezzo non valido: ${price.toFixed()}`)
  }

  if (quantity.lte(0)) {
    throw new Error(
      'Quantità nulla dopo l\'arrotondamento al tick del mercato: aumentare la quantità',
    )
  }

  const notional = price.times(quantity)

  if (notional.lt(toBn(minNotional))) {
    throw new Error(
      `Controvalore ${notional.toFixed()} inferiore al minimo del mercato (${toBn(minNotional).toFixed()})`,
    )
  }

  if (maxNotional !== undefined && notional.gt(toBn(maxNotional))) {
    throw new Error(
      `Controvalore ${notional.toFixed()} oltre il limite di sicurezza MAX_ORDER_NOTIONAL (${toBn(maxNotional).toFixed()})`,
    )
  }
}
