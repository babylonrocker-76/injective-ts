import { randomUUID } from 'node:crypto'
import { getNetworkEndpoints, type NetworkEndpoints } from '@injectivelabs/networks'
import {
  ChainGrpcBankApi,
  ChainGrpcExchangeApiV2,
  IndexerGrpcAccountApi,
  IndexerGrpcSpotApi,
  MsgBatchCancelSpotOrdersV2,
  MsgBroadcasterWithPk,
  MsgCancelSpotOrderV2,
  MsgCreateSpotLimitOrderV2,
  MsgCreateSpotMarketOrderV2,
  MsgDepositV2,
  MsgWithdrawV2,
  OrderTypeMap,
  type Msgs,
} from '@injectivelabs/sdk-ts'
import type { BotConfig } from './config.js'
import {
  formatToTick,
  fromBaseUnits,
  fromExtended,
  roundToTick,
  toBaseUnits,
  toBn,
  validateOrder,
  worstPriceWithSlippage,
  type Decimalish,
  type OrderSideName,
} from './math.js'

/** Mercato spot con tutti i valori già in formato human readable */
export interface MarketInfo {
  marketId: string
  ticker: string
  baseDenom: string
  quoteDenom: string
  /** decimali dei token (servono solo per i saldi); undefined se l'indexer non li fornisce */
  baseDecimals?: number
  quoteDecimals?: number
  minPriceTickSize: string
  minQuantityTickSize: string
  minNotional: string
  makerFeeRate: string
  takerFeeRate: string
}

export interface OrderbookLevel {
  price: string
  quantity: string
}

export interface Orderbook {
  marketId: string
  buys: OrderbookLevel[]
  sells: OrderbookLevel[]
  bestBid?: string
  bestAsk?: string
}

export interface OpenOrder {
  orderHash: string
  cid: string
  side: OrderSideName
  price: string
  quantity: string
  fillable: string
}

export interface OrderResult {
  marketId: string
  ticker: string
  side: OrderSideName
  type: 'market' | 'limit'
  price: string
  quantity: string
  cid: string
  txHash?: string
  dryRun: boolean
  gasUsed?: number
}

export interface TxResult {
  txHash?: string
  dryRun: boolean
  gasUsed?: number
}

export interface LimitOrderParams {
  market: string
  side: OrderSideName
  quantity: Decimalish
  price: Decimalish
  /** true = ordine post-only (solo maker): viene rifiutato se eseguirebbe subito */
  postOnly?: boolean
  cid?: string
}

export interface MarketOrderParams {
  market: string
  side: OrderSideName
  quantity: Decimalish
  /** slippage massimo, es. 0.01 = 1%. Default: MAX_SLIPPAGE dalla config */
  slippage?: Decimalish
  cid?: string
}

/** Enum OrderType del proto exchange v2 (non esportato dall'SDK, stessi valori numerici) */
type V2OrderType = MsgCreateSpotLimitOrderV2.Params['orderType']

const toV2OrderType = (side: OrderSideName, postOnly = false): V2OrderType => {
  if (postOnly) {
    return (side === 'buy' ? OrderTypeMap.BUY_PO : OrderTypeMap.SELL_PO) as number as V2OrderType
  }

  return (side === 'buy' ? OrderTypeMap.BUY : OrderTypeMap.SELL) as number as V2OrderType
}

const MARKET_ID_REGEX = /^0x[0-9a-fA-F]{64}$/

/**
 * Client di trading spot su Injective che opera da un subaccount.
 * Tutti i prezzi e le quantità in ingresso e in uscita sono human readable
 * (es. "25.3" USDT per INJ, "0.5" INJ).
 */
export class InjectiveTrader {
  readonly endpoints: NetworkEndpoints
  readonly chainExchange: ChainGrpcExchangeApiV2
  readonly chainBank: ChainGrpcBankApi
  readonly indexerSpot: IndexerGrpcSpotApi
  readonly indexerAccount: IndexerGrpcAccountApi
  readonly broadcaster: MsgBroadcasterWithPk

  private marketsCache?: MarketInfo[]

  constructor(readonly config: BotConfig) {
    this.endpoints = getNetworkEndpoints(config.network)
    this.chainExchange = new ChainGrpcExchangeApiV2(this.endpoints.grpc)
    this.chainBank = new ChainGrpcBankApi(this.endpoints.grpc)
    this.indexerSpot = new IndexerGrpcSpotApi(this.endpoints.indexer)
    this.indexerAccount = new IndexerGrpcAccountApi(this.endpoints.indexer)
    this.broadcaster = new MsgBroadcasterWithPk({
      network: config.network,
      privateKey: config.privateKey,
      simulateTx: true,
    })
  }

  get address(): string {
    return this.config.injectiveAddress
  }

  get subaccountId(): string {
    return this.config.subaccountId
  }

  // ---------------------------------------------------------------------------
  // Mercati e orderbook
  // ---------------------------------------------------------------------------

  /** Elenco dei mercati spot attivi (valori human readable) */
  async listMarkets(forceRefresh = false): Promise<MarketInfo[]> {
    if (this.marketsCache && !forceRefresh) {
      return this.marketsCache
    }

    const markets = await this.chainExchange.fetchSpotMarkets('Active')

    this.marketsCache = markets.map((m) => ({
      marketId: m.marketId,
      ticker: m.ticker,
      baseDenom: m.baseDenom,
      quoteDenom: m.quoteDenom,
      // il chain v2 restituisce LegacyDec (×1e18): li riportiamo in human readable
      minPriceTickSize: fromExtended(m.minPriceTickSize.toString()).toFixed(),
      minQuantityTickSize: fromExtended(m.minQuantityTickSize.toString()).toFixed(),
      minNotional: fromExtended(m.minNotional.toString()).toFixed(),
      makerFeeRate: fromExtended(m.makerFeeRate).toFixed(),
      takerFeeRate: fromExtended(m.takerFeeRate).toFixed(),
    }))

    return this.marketsCache
  }

  /**
   * Trova un mercato per ticker (es. "INJ/USDT") o per market ID (0x...).
   * Prova anche ad arricchirlo con i decimali dei token presi dall'indexer.
   */
  async getMarket(marketRef: string): Promise<MarketInfo> {
    const markets = await this.listMarkets()
    const ref = marketRef.trim()
    const isId = MARKET_ID_REGEX.test(ref)
    const matches = markets.filter((m) =>
      isId
        ? m.marketId.toLowerCase() === ref.toLowerCase()
        : m.ticker.toLowerCase() === ref.toLowerCase(),
    )

    if (matches.length === 0) {
      throw new Error(`Mercato spot non trovato o non attivo: ${marketRef}`)
    }

    if (matches.length > 1) {
      const ids = matches.map((m) => m.marketId).join(', ')

      throw new Error(`Ticker ambiguo "${marketRef}", usa il market ID: ${ids}`)
    }

    const market = matches[0]

    if (market.baseDecimals === undefined || market.quoteDecimals === undefined) {
      try {
        const indexerMarket = await this.indexerSpot.fetchMarket(market.marketId)

        market.baseDecimals = indexerMarket.baseToken?.decimals
        market.quoteDecimals = indexerMarket.quoteToken?.decimals
      } catch {
        // i decimali servono solo per mostrare i saldi: non blocchiamo il trading
      }
    }

    return market
  }

  /** Orderbook dal chain (valori human readable). `depth` = livelli per lato */
  async getOrderbook(marketRef: string, depth = 10): Promise<Orderbook> {
    const market = await this.getMarket(marketRef)
    const book = await this.chainExchange.fetchSpotOrderbook({
      marketId: market.marketId,
      limit: depth,
    })

    const toLevel = (level: { price: string; quantity: string }): OrderbookLevel => ({
      price: fromExtended(level.price).toFixed(),
      quantity: fromExtended(level.quantity).toFixed(),
    })

    const buys = book.buys.map(toLevel)
    const sells = book.sells.map(toLevel)

    return {
      marketId: market.marketId,
      buys,
      sells,
      bestBid: buys[0]?.price,
      bestAsk: sells[0]?.price,
    }
  }

  // ---------------------------------------------------------------------------
  // Saldi
  // ---------------------------------------------------------------------------

  /** Saldi del wallet (modulo bank), in unità minime */
  async getBankBalances(): Promise<{ denom: string; amount: string }[]> {
    const { balances } = await this.chainBank.fetchBalances(this.address)

    return balances.map((c) => ({ denom: c.denom, amount: c.amount }))
  }

  /** Saldi del subaccount (dall'indexer), in unità minime */
  async getSubaccountBalances(): Promise<
    { denom: string; available: string; total: string }[]
  > {
    const balances = await this.indexerAccount.fetchSubaccountBalancesList(this.subaccountId)

    return balances.map((b) => ({
      denom: b.denom,
      available: b.deposit?.availableBalance ?? '0',
      total: b.deposit?.totalBalance ?? '0',
    }))
  }

  /** Saldi disponibili nel subaccount per base e quote di un mercato, human readable */
  async getMarketBalances(marketRef: string): Promise<{
    base: { denom: string; available: string; total: string }
    quote: { denom: string; available: string; total: string }
  }> {
    const market = await this.getMarket(marketRef)
    const balances = await this.getSubaccountBalances()

    const pick = (denom: string, decimals?: number) => {
      const b = balances.find((x) => x.denom === denom)
      const convert = (v: string) =>
        decimals === undefined ? v : fromBaseUnits(v, decimals).toFixed()

      return {
        denom,
        available: convert(b?.available ?? '0'),
        total: convert(b?.total ?? '0'),
      }
    }

    return {
      base: pick(market.baseDenom, market.baseDecimals),
      quote: pick(market.quoteDenom, market.quoteDecimals),
    }
  }

  // ---------------------------------------------------------------------------
  // Ordini
  // ---------------------------------------------------------------------------

  /** Ordine limite di acquisto o vendita */
  async placeLimitOrder(params: LimitOrderParams): Promise<OrderResult> {
    const market = await this.getMarket(params.market)
    const price = roundToTick(
      params.price,
      market.minPriceTickSize,
      params.side === 'buy' ? 'down' : 'up',
    )
    const quantity = roundToTick(params.quantity, market.minQuantityTickSize, 'down')

    validateOrder({
      price,
      quantity,
      minNotional: market.minNotional,
      maxNotional: this.config.maxOrderNotional,
    })

    const orderType = toV2OrderType(params.side, params.postOnly)
    const cid = params.cid ?? randomUUID()

    const msg = MsgCreateSpotLimitOrderV2.fromJSON({
      marketId: market.marketId,
      subaccountId: this.subaccountId,
      injectiveAddress: this.address,
      feeRecipient: this.address,
      orderType,
      price: formatToTick(price, market.minPriceTickSize),
      quantity: formatToTick(quantity, market.minQuantityTickSize),
      cid,
    })

    const tx = await this.send(msg)

    return {
      marketId: market.marketId,
      ticker: market.ticker,
      side: params.side,
      type: 'limit',
      price: formatToTick(price, market.minPriceTickSize),
      quantity: formatToTick(quantity, market.minQuantityTickSize),
      cid,
      ...tx,
    }
  }

  /**
   * Ordine a mercato. Il prezzo inviato è il prezzo peggiore accettato,
   * calcolato dal miglior prezzo del book +/- slippage.
   */
  async placeMarketOrder(params: MarketOrderParams): Promise<OrderResult> {
    const market = await this.getMarket(params.market)
    const book = await this.getOrderbook(market.marketId, 1)
    const bestPrice = params.side === 'buy' ? book.bestAsk : book.bestBid

    if (!bestPrice) {
      throw new Error(
        `Nessuna liquidità sul lato ${params.side === 'buy' ? 'ask' : 'bid'} di ${market.ticker}`,
      )
    }

    const price = worstPriceWithSlippage({
      side: params.side,
      bestPrice,
      slippage: params.slippage ?? this.config.maxSlippage,
      priceTick: market.minPriceTickSize,
    })
    const quantity = roundToTick(params.quantity, market.minQuantityTickSize, 'down')

    validateOrder({
      price,
      quantity,
      minNotional: market.minNotional,
      maxNotional: this.config.maxOrderNotional,
    })

    const cid = params.cid ?? randomUUID()

    const msg = MsgCreateSpotMarketOrderV2.fromJSON({
      marketId: market.marketId,
      subaccountId: this.subaccountId,
      injectiveAddress: this.address,
      feeRecipient: this.address,
      orderType: toV2OrderType(params.side),
      price: formatToTick(price, market.minPriceTickSize),
      quantity: formatToTick(quantity, market.minQuantityTickSize),
      cid,
    })

    const tx = await this.send(msg)

    return {
      marketId: market.marketId,
      ticker: market.ticker,
      side: params.side,
      type: 'market',
      price: formatToTick(price, market.minPriceTickSize),
      quantity: formatToTick(quantity, market.minQuantityTickSize),
      cid,
      ...tx,
    }
  }

  /** Scorciatoie */
  buyMarket(market: string, quantity: Decimalish, slippage?: Decimalish) {
    return this.placeMarketOrder({ market, side: 'buy', quantity, slippage })
  }

  sellMarket(market: string, quantity: Decimalish, slippage?: Decimalish) {
    return this.placeMarketOrder({ market, side: 'sell', quantity, slippage })
  }

  buyLimit(market: string, quantity: Decimalish, price: Decimalish, postOnly = false) {
    return this.placeLimitOrder({ market, side: 'buy', quantity, price, postOnly })
  }

  sellLimit(market: string, quantity: Decimalish, price: Decimalish, postOnly = false) {
    return this.placeLimitOrder({ market, side: 'sell', quantity, price, postOnly })
  }

  /** Ordini limite aperti del subaccount su un mercato (human readable) */
  async getOpenOrders(marketRef: string): Promise<OpenOrder[]> {
    const market = await this.getMarket(marketRef)
    const { orders } = await this.chainExchange.fetchTraderSpotOrders({
      marketId: market.marketId,
      subaccountId: this.subaccountId,
    })

    return orders.map((o) => ({
      orderHash: o.orderHash,
      cid: o.cid,
      side: o.isBuy ? 'buy' : 'sell',
      price: fromExtended(o.price).toFixed(),
      quantity: fromExtended(o.quantity).toFixed(),
      fillable: fromExtended(o.fillable).toFixed(),
    }))
  }

  /** Annulla un ordine tramite order hash oppure cid */
  async cancelOrder(
    marketRef: string,
    ref: { orderHash?: string; cid?: string },
  ): Promise<TxResult> {
    if (!ref.orderHash && !ref.cid) {
      throw new Error('Serve orderHash oppure cid per annullare un ordine')
    }

    const market = await this.getMarket(marketRef)
    const msg = MsgCancelSpotOrderV2.fromJSON({
      marketId: market.marketId,
      subaccountId: this.subaccountId,
      injectiveAddress: this.address,
      orderHash: ref.orderHash,
      cid: ref.cid,
    })

    return this.send(msg)
  }

  /** Annulla tutti gli ordini aperti del subaccount sul mercato */
  async cancelAllOrders(marketRef: string): Promise<TxResult & { cancelled: number }> {
    const market = await this.getMarket(marketRef)
    const orders = await this.getOpenOrders(market.marketId)

    if (orders.length === 0) {
      return { dryRun: this.config.dryRun, cancelled: 0 }
    }

    const msg = MsgBatchCancelSpotOrdersV2.fromJSON({
      injectiveAddress: this.address,
      orders: orders.map((o) => ({
        marketId: market.marketId,
        subaccountId: this.subaccountId,
        orderHash: o.orderHash,
      })),
    })

    const tx = await this.send(msg)

    return { ...tx, cancelled: orders.length }
  }

  // ---------------------------------------------------------------------------
  // Movimenti wallet <-> subaccount
  // ---------------------------------------------------------------------------

  /** Deposita dal wallet al subaccount. `amount` human readable, servono i decimali del token */
  async deposit(denom: string, amount: Decimalish, decimals: number): Promise<TxResult> {
    const msg = MsgDepositV2.fromJSON({
      subaccountId: this.subaccountId,
      injectiveAddress: this.address,
      amount: { denom, amount: this.toPositiveBaseUnits(amount, decimals) },
    })

    return this.send(msg)
  }

  /** Preleva dal subaccount al wallet. `amount` human readable */
  async withdraw(denom: string, amount: Decimalish, decimals: number): Promise<TxResult> {
    const msg = MsgWithdrawV2.fromJSON({
      subaccountId: this.subaccountId,
      injectiveAddress: this.address,
      amount: { denom, amount: this.toPositiveBaseUnits(amount, decimals) },
    })

    return this.send(msg)
  }

  // ---------------------------------------------------------------------------
  // Invio transazioni
  // ---------------------------------------------------------------------------

  private toPositiveBaseUnits(amount: Decimalish, decimals: number): string {
    const value = toBaseUnits(amount, decimals)

    if (toBn(value).lte(0)) {
      throw new Error(`Importo non valido: ${toBn(amount).toFixed()}`)
    }

    return value
  }

  /** Invia (o simula, se DRY_RUN) uno o più messaggi e solleva errore se la tx fallisce */
  async send(msgs: Msgs | Msgs[]): Promise<TxResult> {
    if (this.config.dryRun) {
      const sim = await this.broadcaster.simulate({ msgs })

      return { dryRun: true, gasUsed: sim.gasInfo.gasUsed }
    }

    const response = await this.broadcaster.broadcast({ msgs })

    if (response.code !== 0) {
      throw new Error(
        `Transazione fallita (code ${response.code}, ${response.codespace}): ${response.rawLog}`,
      )
    }

    return { txHash: response.txHash, dryRun: false, gasUsed: response.gasUsed }
  }
}

