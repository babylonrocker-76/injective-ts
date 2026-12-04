import { loadConfig } from './config.js'
import { readStrategyConfig, TakeProfitStopLossStrategy } from './strategy.js'
import { InjectiveTrader } from './trader.js'

const HELP = `Uso: npm run cli -- <comando> [argomenti]

Lettura (non inviano transazioni):
  info                                   rete, indirizzo e subaccount in uso
  markets [filtro]                       elenca i mercati spot attivi (es. markets USDT)
  market <ticker|marketId>               dettagli di un mercato (tick size, notional minimo)
  book <ticker|marketId> [profondità]    orderbook
  balances [ticker|marketId]             saldi wallet e subaccount
  orders <ticker|marketId>               ordini aperti del subaccount

Trading (inviano transazioni, o le simulano con DRY_RUN=true):
  buy-market  <mercato> <quantità> [slippage]
  sell-market <mercato> <quantità> [slippage]
  buy-limit   <mercato> <quantità> <prezzo> [--post-only]
  sell-limit  <mercato> <quantità> <prezzo> [--post-only]
  cancel      <mercato> <orderHash|cid>
  cancel-all  <mercato>

Strategia take profit / stop loss (parametri dal .env):
  strategy [mercato] [--once]            compra VALORE_USDT e vende a +GAIN_TARGET% / -STOP_LOSS%

Movimenti wallet <-> subaccount (importo human readable):
  deposit  <denom> <importo> <decimali>
  withdraw <denom> <importo> <decimali>

Esempi:
  npm run cli -- book INJ/USDT 5
  npm run cli -- buy-limit INJ/USDT 0.1 10
  npm run cli -- buy-market INJ/USDT 0.1 0.005`

const print = (value: unknown) => console.log(JSON.stringify(value, null, 2))

const requireArgs = (args: string[], count: number, usage: string) => {
  if (args.length < count) {
    throw new Error(`Argomenti mancanti. Uso: ${usage}`)
  }
}

const main = async () => {
  const [command, ...rest] = process.argv.slice(2)

  if (!command || command === 'help' || command === '--help') {
    console.log(HELP)

    return
  }

  const flags = rest.filter((a) => a.startsWith('--'))
  const args = rest.filter((a) => !a.startsWith('--'))
  const config = loadConfig()
  const trader = new InjectiveTrader(config)

  switch (command) {
    case 'info':
      return print({
        network: config.network,
        address: config.injectiveAddress,
        subaccountId: config.subaccountId,
        dryRun: config.dryRun,
        maxSlippage: config.maxSlippage,
        maxOrderNotional: config.maxOrderNotional ?? null,
      })

    case 'markets': {
      const filter = args[0]?.toLowerCase()
      const markets = await trader.listMarkets()

      return print(
        markets
          .filter((m) => !filter || m.ticker.toLowerCase().includes(filter))
          .map((m) => ({ ticker: m.ticker, marketId: m.marketId })),
      )
    }

    case 'market':
      requireArgs(args, 1, 'market <ticker|marketId>')

      return print(await trader.getMarket(args[0]))

    case 'book':
      requireArgs(args, 1, 'book <ticker|marketId> [profondità]')

      return print(await trader.getOrderbook(args[0], args[1] ? Number(args[1]) : 10))

    case 'balances':
      if (args[0]) {
        return print(await trader.getMarketBalances(args[0]))
      }

      return print({
        bank: await trader.getBankBalances(),
        subaccount: await trader.getSubaccountBalances(),
      })

    case 'orders':
      requireArgs(args, 1, 'orders <ticker|marketId>')

      return print(await trader.getOpenOrders(args[0]))

    case 'buy-market':
    case 'sell-market':
      requireArgs(args, 2, `${command} <mercato> <quantità> [slippage]`)

      return print(
        await trader.placeMarketOrder({
          market: args[0],
          side: command === 'buy-market' ? 'buy' : 'sell',
          quantity: args[1],
          slippage: args[2],
        }),
      )

    case 'buy-limit':
    case 'sell-limit':
      requireArgs(args, 3, `${command} <mercato> <quantità> <prezzo> [--post-only]`)

      return print(
        await trader.placeLimitOrder({
          market: args[0],
          side: command === 'buy-limit' ? 'buy' : 'sell',
          quantity: args[1],
          price: args[2],
          postOnly: flags.includes('--post-only'),
        }),
      )

    case 'cancel': {
      requireArgs(args, 2, 'cancel <mercato> <orderHash|cid>')
      const isHash = /^0x[0-9a-fA-F]{64}$/.test(args[1])

      return print(
        await trader.cancelOrder(args[0], isHash ? { orderHash: args[1] } : { cid: args[1] }),
      )
    }

    case 'cancel-all':
      requireArgs(args, 1, 'cancel-all <mercato>')

      return print(await trader.cancelAllOrders(args[0]))

    case 'deposit':
    case 'withdraw': {
      requireArgs(args, 3, `${command} <denom> <importo> <decimali>`)
      const decimals = Number(args[2])

      if (!Number.isInteger(decimals) || decimals < 0) {
        throw new Error('Decimali non validi')
      }

      return print(
        command === 'deposit'
          ? await trader.deposit(args[0], args[1], decimals)
          : await trader.withdraw(args[0], args[1], decimals),
      )
    }

    case 'strategy': {
      const strategyConfig = { ...readStrategyConfig(args[0]), once: flags.includes('--once') }

      return new TakeProfitStopLossStrategy(trader, strategyConfig).run()
    }

    default:
      throw new Error(`Comando sconosciuto: ${command}\n\n${HELP}`)
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)

  console.error(`Errore: ${message}`)
  process.exitCode = 1
})
