import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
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

export interface ClosedTrade {
  ticker: string
  marketId: string
  reason: string
  entryPrice: string
  /** stima: miglior bid al momento della decisione */
  exitPrice: string
  quantity: string
  pnlQuote: string
  pnlPct: number
  openedAt: string
  closedAt: string
  buyTxHash?: string
  sellTxHash?: string
}

export type LogFn = (message: string, data?: unknown) => void

export const defaultLog: LogFn = (message, data) => {
  const time = new Date().toLocaleString('it-IT', { timeZone: 'Europe/Rome' })

  console.log(`[${time}] ${message}${data === undefined ? '' : ' ' + JSON.stringify(data)}`)
}

/** Storico dei trade chiusi dalla strategia (un JSON per riga) */
export const tradesFileFor = (stateFile: string) => `${dirname(stateFile)}/trades.jsonl`

export const loadClosedTrades = (stateFile: string): ClosedTrade[] => {
  const file = tradesFileFor(stateFile)

  if (!existsSync(file)) {
    return []
  }

  return readFileSync(file, 'utf-8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as ClosedTrade)
}

const appendClosedTrade = (stateFile: string, trade: ClosedTrade) => {
  mkdirSync(dirname(stateFile), { recursive: true })
  appendFileSync(tradesFileFor(stateFile), JSON.stringify(trade) + '\n')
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
  private stopRequested = false
  private wake?: () => void
  running = false
  lastCheck?: { at: string; bid: string; changePct: number }

  constructor(
    private readonly trader: InjectiveTrader,
    readonly config: StrategyConfig,
    private readonly log: LogFn = defaultLog,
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
      this.log('Nessun ask nel book, acquisto rimandato')

      return undefined
    }

    // per eccesso, così il controvalore non scende sotto VALORE_USDT (e sotto il minimo del mercato)
    const quantity = roundToTick(
      toBn(this.config.buyValueQuote).div(book.bestAsk),
      market.minQuantityTickSize,
      'up',
    )

    this.log(`Apertura posizione: acquisto ${quantity.toFixed()} a ~${book.bestAsk}`)

    const result = await this.trader.buyMarket(market.marketId, quantity)

    if (result.dryRun) {
      this.log('DRY_RUN: acquisto solo simulato, nessuna posizione salvata', result)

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
    this.log('Posizione aperta', position)

    return position
  }

  /** Vende la posizione a mercato, limitando la quantità al saldo disponibile nel subaccount */
  async closePosition(position: Position, reason: string, exitPrice?: string): Promise<boolean> {
    const market = await this.trader.getMarket(position.marketId)
    let quantity = toBn(position.quantity)

    try {
      const { base } = await this.trader.getMarketBalances(market.marketId)

      if (market.baseDecimals !== undefined && toBn(base.available).lt(quantity)) {
        quantity = roundToTick(base.available, market.minQuantityTickSize, 'down')
        this.log(`Saldo base inferiore alla posizione, vendo ${quantity.toFixed()}`)
      }
    } catch (error) {
      this.log('Impossibile leggere il saldo, uso la quantità della posizione', String(error))
    }

    const result = await this.trader.sellMarket(market.marketId, quantity)

    if (result.dryRun) {
      this.log(`DRY_RUN: vendita (${reason}) solo simulata`, result)

      return false
    }

    savePosition(this.config.stateFile, undefined)

    const exit = toBn(exitPrice ?? result.price)
    const entry = toBn(position.entryPrice)
    const trade: ClosedTrade = {
      ticker: position.ticker,
      marketId: position.marketId,
      reason,
      entryPrice: position.entryPrice,
      exitPrice: exit.toFixed(),
      quantity: result.quantity,
      pnlQuote: exit.minus(entry).times(result.quantity).toFixed(),
      pnlPct: exit.minus(entry).div(entry).times(100).toNumber(),
      openedAt: position.openedAt,
      closedAt: new Date().toISOString(),
      buyTxHash: position.buyTxHash,
      sellTxHash: result.txHash,
    }

    appendClosedTrade(this.config.stateFile, trade)
    this.log(`Posizione chiusa (${reason})`, trade)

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
      this.log('Nessun bid nel book, attendo')

      return false
    }

    const decision = evaluatePosition({
      entryPrice: position.entryPrice,
      exitPrice: book.bestBid,
      gainTargetPct: this.config.gainTargetPct,
      stopLossPct: this.config.stopLossPct,
    })

    this.lastCheck = {
      at: new Date().toISOString(),
      bid: book.bestBid,
      changePct: decision.changePct,
    }

    this.log(
      `Verifica ${position.ticker}: bid ${book.bestBid}, ingresso ${position.entryPrice}, ${decision.changePct.toFixed(2)}%`,
    )

    if (decision.action === 'hold') {
      return false
    }

    return this.closePosition(position, decision.action, book.bestBid)
  }

  /** Chiede l'arresto del ciclo: termina dopo il controllo in corso */
  stop(): void {
    this.stopRequested = true
    this.wake?.()
  }

  /** Ciclo continuo. Si ferma dopo la chiusura della posizione o con stop(). */
  async run(): Promise<void> {
    if (this.running) {
      throw new Error('Strategia già in esecuzione')
    }

    this.running = true
    this.stopRequested = false
    this.log('Avvio strategia', this.config)

    try {
      while (!this.stopRequested) {
        try {
          const closed = await this.tick()

          if (closed || this.config.once) {
            return
          }
        } catch (error) {
          // errori temporanei (rete, nodo): non fermano il bot
          this.log('Errore nel ciclo', error instanceof Error ? error.message : String(error))

          if (this.config.once) {
            throw error
          }
        }

        if (this.stopRequested) {
          break
        }

        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, this.config.intervalSeconds * 1000)

          this.wake = () => {
            clearTimeout(timer)
            resolve()
          }
        })
      }

      this.log('Strategia fermata')
    } finally {
      this.running = false
      this.wake = undefined
    }
  }
}
