import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { roundToTick, toBn, type Decimalish } from './math.js'
import type { InjectiveTrader } from './trader.js'

/**
 * Strategia long semplice ripresa dal bot precedente:
 * 1. se non c'è una posizione aperta, compra a mercato VALORE_USDT di base;
 * 2. ogni INTERVALLO_CONTROLLO secondi confronta il miglior bid con il prezzo di ingresso;
 * 3. vende a mercato al raggiungimento di GAIN_TARGET % (take profit) o -STOP_LOSS % (stop loss).
 *
 * Differenze rispetto al bot precedente:
 * - il prezzo viene dall'orderbook di Injective (miglior bid per l'uscita), non da CoinGecko;
 * - gli ordini a mercato hanno un margine di slippage, così vengono eseguiti davvero;
 * - lo stato è salvato in un file JSON dedicato, non ricostruito dal log.
 */

export interface StrategyConfig {
  market: string
  intervalSeconds: number
  gainTargetPct: number
  stopLossPct: number
  buyValueQuote: string
  stateFile: string
  /** se true esegue un solo ciclo e termina (utile per test e cron) */
  once?: boolean
}

export interface Position {
  marketId: string
  ticker: string
  entryPrice: string
  quantity: string
  openedAt: string
  buyTxHash?: string
  buyCid: string
}

export type Decision =
  | { action: 'hold'; changePct: number }
  | { action: 'take_profit'; changePct: number }
  | { action: 'stop_loss'; changePct: number }

/** Decisione pura: confronta il prezzo di uscita con quello di ingresso */
export const evaluatePosition = ({
  entryPrice,
  exitPrice,
  gainTargetPct,
  stopLossPct,
}: {
  entryPrice: Decimalish
  exitPrice: Decimalish
  gainTargetPct: number
  stopLossPct: number
}): Decision => {
  const entry = toBn(entryPrice)

  if (entry.lte(0)) {
    throw new Error('Prezzo di ingresso non valido')
  }

  const changePct = toBn(exitPrice).minus(entry).div(entry).times(100).toNumber()

  if (changePct >= gainTargetPct) {
    return { action: 'take_profit', changePct }
  }

  if (changePct <= -stopLossPct) {
    return { action: 'stop_loss', changePct }
  }

  return { action: 'hold', changePct }
}

export const loadPosition = (file: string): Position | undefined => {
  if (!existsSync(file)) {
    return undefined
  }

  const raw = readFileSync(file, 'utf-8').trim()

  return raw ? (JSON.parse(raw) as Position) : undefined
}

const savePosition = (file: string, position: Position | undefined) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, position ? JSON.stringify(position, null, 2) : '')
}

const log = (message: string, data?: unknown) => {
  const time = new Date().toLocaleString('it-IT', { timeZone: 'Europe/Rome' })

  console.log(`[${time}] ${message}${data === undefined ? '' : ' ' + JSON.stringify(data)}`)
}

export const readStrategyConfig = (market?: string): StrategyConfig => ({
  market: market ?? process.env.STRATEGY_MARKET ?? 'INJ/USDT',
  intervalSeconds: Number(process.env.INTERVALLO_CONTROLLO ?? 15),
  gainTargetPct: Number(process.env.GAIN_TARGET ?? 1),
  stopLossPct: Number(process.env.STOP_LOSS ?? 0.5),
  buyValueQuote: process.env.VALORE_USDT ?? '1',
  stateFile: process.env.STATE_FILE ?? 'state/position.json',
})

export class TakeProfitStopLossStrategy {
  constructor(
    private readonly trader: InjectiveTrader,
    private readonly config: StrategyConfig,
  ) {
    if (config.intervalSeconds < 5) {
      throw new Error('INTERVALLO_CONTROLLO deve essere almeno 5 secondi')
    }

    if (!(config.gainTargetPct > 0) || !(config.stopLossPct > 0)) {
      throw new Error('GAIN_TARGET e STOP_LOSS devono essere numeri positivi')
    }
  }

  /** Apre la posizione comprando `buyValueQuote` di base a mercato */
  async openPosition(): Promise<Position | undefined> {
    const market = await this.trader.getMarket(this.config.market)
    const book = await this.trader.getOrderbook(market.marketId, 1)

    if (!book.bestAsk) {
      log('Nessun ask nel book, acquisto rimandato')

      return undefined
    }

    // per eccesso, così il controvalore non scende sotto VALORE_USDT (e sotto il minimo del mercato)
    const quantity = roundToTick(
      toBn(this.config.buyValueQuote).div(book.bestAsk),
      market.minQuantityTickSize,
      'up',
    )

    log(`Apertura posizione: acquisto ${quantity.toFixed()} a ~${book.bestAsk}`)

    const result = await this.trader.buyMarket(market.marketId, quantity)

    if (result.dryRun) {
      log('DRY_RUN: acquisto solo simulato, nessuna posizione salvata', result)

      return undefined
    }

    const position: Position = {
      marketId: market.marketId,
      ticker: market.ticker,
      // stima: miglior ask al momento dell'ordine (il fill reale può differire entro lo slippage)
      entryPrice: book.bestAsk,
      quantity: result.quantity,
      openedAt: new Date().toISOString(),
      buyTxHash: result.txHash,
      buyCid: result.cid,
    }

    savePosition(this.config.stateFile, position)
    log('Posizione aperta', position)

    return position
  }

  /** Vende la posizione a mercato, limitando la quantità al saldo disponibile nel subaccount */
  async closePosition(position: Position, reason: string): Promise<boolean> {
    const market = await this.trader.getMarket(position.marketId)
    let quantity = toBn(position.quantity)

    try {
      const { base } = await this.trader.getMarketBalances(market.marketId)

      if (market.baseDecimals !== undefined && toBn(base.available).lt(quantity)) {
        quantity = roundToTick(base.available, market.minQuantityTickSize, 'down')
        log(`Saldo base inferiore alla posizione, vendo ${quantity.toFixed()}`)
      }
    } catch (error) {
      log('Impossibile leggere il saldo, uso la quantità della posizione', String(error))
    }

    const result = await this.trader.sellMarket(market.marketId, quantity)

    if (result.dryRun) {
      log(`DRY_RUN: vendita (${reason}) solo simulata`, result)

      return false
    }

    savePosition(this.config.stateFile, undefined)
    log(`Posizione chiusa (${reason})`, result)

    return true
  }

  /** Un ciclo: apre se non c'è posizione, altrimenti valuta TP/SL. Ritorna true se ha chiuso. */
  async tick(): Promise<boolean> {
    const position = loadPosition(this.config.stateFile)

    if (!position) {
      await this.openPosition()

      return false
    }

    const book = await this.trader.getOrderbook(position.marketId, 1)

    if (!book.bestBid) {
      log('Nessun bid nel book, attendo')

      return false
    }

    const decision = evaluatePosition({
      entryPrice: position.entryPrice,
      exitPrice: book.bestBid,
      gainTargetPct: this.config.gainTargetPct,
      stopLossPct: this.config.stopLossPct,
    })

    log(
      `Verifica ${position.ticker}: bid ${book.bestBid}, ingresso ${position.entryPrice}, ${decision.changePct.toFixed(2)}%`,
    )

    if (decision.action === 'hold') {
      return false
    }

    return this.closePosition(position, decision.action)
  }

  /** Ciclo continuo. Si ferma dopo la chiusura della posizione (un solo trade per avvio). */
  async run(): Promise<void> {
    log('Avvio strategia', this.config)

    for (;;) {
      try {
        const closed = await this.tick()

        if (closed || this.config.once) {
          return
        }
      } catch (error) {
        // errori temporanei (rete, nodo): non fermano il bot
        log('Errore nel ciclo', error instanceof Error ? error.message : String(error))

        if (this.config.once) {
          throw error
        }
      }

      await new Promise((resolve) => setTimeout(resolve, this.config.intervalSeconds * 1000))
    }
  }
}
