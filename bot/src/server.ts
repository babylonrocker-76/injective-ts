import { timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { extname, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from './config.js'
import { toBn } from './math.js'
import { AccessGuard, normalizeIp, parseAllowList } from './security.js'
import {
  loadClosedTrades,
  loadPosition,
  readStrategyConfig,
  TakeProfitStopLossStrategy,
  type LogFn,
  type StrategyConfig,
} from './strategy.js'
import type { OrderSideName } from './math.js'
import { InjectiveTrader } from './trader.js'

/**
 * Server della pagina di controllo: API JSON + file statici di public/.
 * Ogni chiamata /api richiede l'header "Authorization: Bearer <DASHBOARD_TOKEN>".
 */

const MAX_BODY_BYTES = 10_000
const MAX_LOG_LINES = 500
const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url))

const token = process.env.DASHBOARD_TOKEN?.trim() ?? ''

if (token.length < 16) {
  console.error(
    'DASHBOARD_TOKEN mancante o troppo corto (minimo 16 caratteri). ' +
      'Generane uno con: openssl rand -hex 24',
  )
  process.exit(1)
}

const port = Number(process.env.DASHBOARD_PORT ?? 8080)
const host = process.env.DASHBOARD_HOST ?? '0.0.0.0'
/** true quando davanti al server c'è un reverse proxy fidato (Caddy) che imposta X-Forwarded-For */
const trustProxy = ['1', 'true', 'yes'].includes((process.env.TRUST_PROXY ?? '').toLowerCase())
const allowList = parseAllowList(process.env.DASHBOARD_ALLOWED_IPS)
const guard = new AccessGuard()

setInterval(() => guard.prune(), 60_000).unref()

// --- log in memoria, mostrati nella pagina ------------------------------------

const logLines: string[] = []

const log: LogFn = (message, data) => {
  const time = new Date().toLocaleString('it-IT', { timeZone: 'Europe/Rome' })
  const line = `[${time}] ${message}${data === undefined ? '' : ' ' + JSON.stringify(data)}`

  console.log(line)
  logLines.push(line)

  if (logLines.length > MAX_LOG_LINES) {
    logLines.splice(0, logLines.length - MAX_LOG_LINES)
  }
}

// --- stato del bot -----------------------------------------------------------

const config = loadConfig()
const trader = new InjectiveTrader(config)
let strategy: TakeProfitStopLossStrategy | undefined
let strategyConfig: StrategyConfig = readStrategyConfig()

log('Pagina di controllo avviata', {
  network: config.network,
  address: config.injectiveAddress,
  subaccountId: config.subaccountId,
  dryRun: config.dryRun,
})

// --- utilità HTTP --------------------------------------------------------------

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

const sendJson = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

const clientIp = (req: IncomingMessage): string => {
  if (trustProxy) {
    const forwarded = String(req.headers['x-forwarded-for'] ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)

    // l'ultimo valore è quello aggiunto dal proxy fidato: gli altri li può falsificare il client
    if (forwarded.length) {
      return normalizeIp(forwarded[forwarded.length - 1])
    }
  }

  return normalizeIp(req.socket.remoteAddress ?? 'sconosciuto')
}

const isAuthorized = (req: IncomingMessage): boolean => {
  const header = req.headers.authorization ?? ''
  const provided = Buffer.from(header.startsWith('Bearer ') ? header.slice(7) : '')
  const expected = Buffer.from(token)

  return provided.length === expected.length && timingSafeEqual(provided, expected)
}

const readBody = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
  const chunks: Buffer[] = []
  let size = 0

  for await (const chunk of req) {
    size += (chunk as Buffer).length

    if (size > MAX_BODY_BYTES) {
      throw new HttpError(413, 'Richiesta troppo grande')
    }

    chunks.push(chunk as Buffer)
  }

  if (chunks.length === 0) {
    return {}
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf-8')) as Record<string, unknown>
  } catch {
    throw new HttpError(400, 'JSON non valido')
  }
}

const str = (value: unknown, name: string, required = true): string | undefined => {
  if (value === undefined || value === null || value === '') {
    if (required) {
      throw new HttpError(400, `Campo mancante: ${name}`)
    }

    return undefined
  }

  return String(value).trim()
}

const marketParam = (url: URL) => url.searchParams.get('market') || strategyConfig.market

// --- statistiche ----------------------------------------------------------------

const buildStats = () => {
  const trades = loadClosedTrades(strategyConfig.stateFile)
  const wins = trades.filter((t) => toBn(t.pnlQuote).gt(0)).length
  const totalPnl = trades.reduce((acc, t) => acc.plus(t.pnlQuote), toBn(0))

  return {
    closedTrades: trades.length,
    wins,
    losses: trades.length - wins,
    winRatePct: trades.length ? (wins / trades.length) * 100 : 0,
    totalPnlQuote: totalPnl.toFixed(),
    takeProfits: trades.filter((t) => t.reason === 'take_profit').length,
    stopLosses: trades.filter((t) => t.reason === 'stop_loss').length,
    recentTrades: trades.slice(-20).reverse(),
  }
}

const strategyStatus = () => ({
  running: strategy?.running ?? false,
  config: strategyConfig,
  position: loadPosition(strategyConfig.stateFile) ?? null,
  lastCheck: strategy?.lastCheck ?? null,
})

// --- API -------------------------------------------------------------------------

type Handler = (url: URL, body: Record<string, unknown>) => Promise<unknown>

const routes: Record<string, Handler> = {
  'GET /api/status': async () => ({
    network: config.network,
    address: config.injectiveAddress,
    subaccountId: config.subaccountId,
    dryRun: config.dryRun,
    maxSlippage: config.maxSlippage,
    maxOrderNotional: config.maxOrderNotional ?? null,
    strategy: strategyStatus(),
    stats: buildStats(),
  }),

  'GET /api/markets': async (url) => {
    const filter = (url.searchParams.get('q') ?? '').toLowerCase()
    const markets = await trader.listMarkets()

    return markets
      .filter((m) => !filter || m.ticker.toLowerCase().includes(filter))
      .map((m) => ({ ticker: m.ticker, marketId: m.marketId }))
  },

  /** Panoramica di un mercato: dettagli, book, saldi, ordini aperti, PnL non realizzato */
  'GET /api/overview': async (url) => {
    const market = await trader.getMarket(marketParam(url))
    const [book, balances, orders] = await Promise.all([
      trader.getOrderbook(market.marketId, Number(url.searchParams.get('depth') ?? 10)),
      trader.getMarketBalances(market.marketId).catch((e: Error) => ({ error: e.message })),
      trader.getOpenOrders(market.marketId),
    ])
    const mid =
      book.bestBid && book.bestAsk
        ? toBn(book.bestBid).plus(book.bestAsk).div(2).toFixed()
        : null
    const spreadPct =
      book.bestBid && book.bestAsk
        ? toBn(book.bestAsk).minus(book.bestBid).div(book.bestAsk).times(100).toNumber()
        : null
    const position = loadPosition(strategyConfig.stateFile)
    const unrealized =
      position && position.marketId === market.marketId && book.bestBid
        ? {
            pnlQuote: toBn(book.bestBid)
              .minus(position.entryPrice)
              .times(position.quantity)
              .toFixed(),
            pnlPct: toBn(book.bestBid)
              .minus(position.entryPrice)
              .div(position.entryPrice)
              .times(100)
              .toNumber(),
          }
        : null

    return { market, book, mid, spreadPct, balances, orders, unrealized }
  },

  'GET /api/balances': async () => ({
    bank: await trader.getBankBalances(),
    subaccount: await trader.getSubaccountBalances(),
  }),

  'GET /api/logs': async () => logLines.slice(-200),

  'POST /api/order': async (_url, body) => {
    const market = str(body.market, 'market')!
    const side = str(body.side, 'side') as OrderSideName
    const type = str(body.type, 'type')
    const quantity = str(body.quantity, 'quantity')!

    if (side !== 'buy' && side !== 'sell') {
      throw new HttpError(400, 'side deve essere buy o sell')
    }

    const result =
      type === 'limit'
        ? await trader.placeLimitOrder({
            market,
            side,
            quantity,
            price: str(body.price, 'price')!,
            postOnly: body.postOnly === true,
          })
        : type === 'market'
          ? await trader.placeMarketOrder({
              market,
              side,
              quantity,
              slippage: str(body.slippage, 'slippage', false),
            })
          : undefined

    if (!result) {
      throw new HttpError(400, 'type deve essere market o limit')
    }

    log(`Ordine ${type} ${side} inviato dalla pagina`, result)

    return result
  },

  'POST /api/cancel': async (_url, body) => {
    const market = str(body.market, 'market')!
    const result = await trader.cancelOrder(market, {
      orderHash: str(body.orderHash, 'orderHash', false),
      cid: str(body.cid, 'cid', false),
    })

    log('Ordine annullato dalla pagina', { ...result, orderHash: body.orderHash, cid: body.cid })

    return result
  },

  'POST /api/cancel-all': async (_url, body) => {
    const result = await trader.cancelAllOrders(str(body.market, 'market')!)

    log('Annullati tutti gli ordini dalla pagina', result)

    return result
  },

  'POST /api/strategy/start': async (_url, body) => {
    if (strategy?.running) {
      throw new HttpError(409, 'La strategia è già in esecuzione')
    }

    const num = (value: unknown, fallback: number) =>
      value === undefined || value === '' ? fallback : Number(value)

    strategyConfig = {
      ...strategyConfig,
      market: str(body.market, 'market', false) ?? strategyConfig.market,
      gainTargetPct: num(body.gainTargetPct, strategyConfig.gainTargetPct),
      stopLossPct: num(body.stopLossPct, strategyConfig.stopLossPct),
      intervalSeconds: num(body.intervalSeconds, strategyConfig.intervalSeconds),
      buyValueQuote: str(body.buyValueQuote, 'buyValueQuote', false) ?? strategyConfig.buyValueQuote,
      once: false,
    }

    strategy = new TakeProfitStopLossStrategy(trader, strategyConfig, log)
    strategy.run().catch((e: Error) => log('Strategia terminata con errore', e.message))

    return strategyStatus()
  },

  'POST /api/strategy/stop': async () => {
    strategy?.stop()

    return { stopping: true }
  },

  /** Vende subito la posizione aperta della strategia (chiusura manuale) */
  'POST /api/strategy/close': async () => {
    const position = loadPosition(strategyConfig.stateFile)

    if (!position) {
      throw new HttpError(404, 'Nessuna posizione aperta')
    }

    if (strategy?.running) {
      strategy.stop()
    }

    const runner = new TakeProfitStopLossStrategy(trader, strategyConfig, log)
    const book = await trader.getOrderbook(position.marketId, 1)
    const closed = await runner.closePosition(position, 'manuale', book.bestBid)

    return { closed }
  },

  'POST /api/deposit': async (_url, body) =>
    trader.deposit(
      str(body.denom, 'denom')!,
      str(body.amount, 'amount')!,
      Number(str(body.decimals, 'decimals')),
    ),

  'POST /api/withdraw': async (_url, body) =>
    trader.withdraw(
      str(body.denom, 'denom')!,
      str(body.amount, 'amount')!,
      Number(str(body.decimals, 'decimals')),
    ),
}

// --- file statici ----------------------------------------------------------------

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
}

const serveStatic = async (pathname: string, res: ServerResponse) => {
  const relative = normalize(pathname === '/' ? 'index.html' : pathname.slice(1))

  if (relative.startsWith('..') || relative.includes(`..${sep}`)) {
    throw new HttpError(404, 'Non trovato')
  }

  try {
    const content = await readFile(PUBLIC_DIR + relative)

    res.writeHead(200, {
      'content-type': CONTENT_TYPES[extname(relative)] ?? 'application/octet-stream',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
      'referrer-policy': 'no-referrer',
    })
    res.end(content)
  } catch {
    throw new HttpError(404, 'Non trovato')
  }
}

// --- server -----------------------------------------------------------------------

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const ip = clientIp(req)

  try {
    if (allowList && !allowList(ip)) {
      throw new HttpError(403, 'Accesso non consentito da questo indirizzo')
    }

    if (!url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET') {
        throw new HttpError(405, 'Metodo non consentito')
      }

      return await serveStatic(url.pathname, res)
    }

    const lockSeconds = guard.lockRemainingSeconds(ip)

    if (lockSeconds > 0) {
      throw new HttpError(
        429,
        `Troppi tentativi errati: accesso bloccato per ${Math.ceil(lockSeconds / 60)} minuti`,
      )
    }

    if (!guard.allowRequest(ip)) {
      throw new HttpError(429, 'Troppe richieste, riprova tra un minuto')
    }

    if (!isAuthorized(req)) {
      const locked = guard.recordFailure(ip)

      log(`Token errato da ${ip}${locked ? ': indirizzo bloccato temporaneamente' : ''}`)

      throw new HttpError(401, 'Token non valido')
    }

    guard.recordSuccess(ip)

    const handler = routes[`${req.method} ${url.pathname}`]

    if (!handler) {
      throw new HttpError(404, 'Endpoint non trovato')
    }

    const body = req.method === 'POST' ? await readBody(req) : {}

    sendJson(res, 200, await handler(url, body))
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500
    const message = error instanceof Error ? error.message : String(error)

    if (status === 500) {
      log('Errore API', { path: url.pathname, message })
    }

    sendJson(res, status, { error: message })
  }
})

server.listen(port, host, () => {
  log(`Pagina di controllo su http://${host}:${port}`, {
    trustProxy,
    allowList: process.env.DASHBOARD_ALLOWED_IPS || 'tutti',
  })
})

const shutdown = () => {
  log('Arresto in corso')
  strategy?.stop()
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 5000).unref()
}

process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
