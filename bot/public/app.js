'use strict'

const REFRESH_MS = 5000
const TOKEN_KEY = 'injective-bot-token'
const MARKET_KEY = 'injective-bot-market'

const $ = (id) => document.getElementById(id)

const state = {
  token: sessionStorage.getItem(TOKEN_KEY) || '',
  market: localStorage.getItem(MARKET_KEY) || '',
  status: null,
  overview: null,
  timer: null,
}

// --- API ----------------------------------------------------------------------

class AuthError extends Error {}

const api = async (path, body) => {
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: {
      authorization: `Bearer ${state.token}`,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })

  if (res.status === 401) {
    throw new AuthError('Token non valido')
  }

  const data = await res.json().catch(() => ({}))

  if (!res.ok) {
    throw new Error(data.error || `Errore ${res.status}`)
  }

  return data
}

// --- utilità di visualizzazione -------------------------------------------------

const fmt = (value, digits = 6) => {
  if (value === null || value === undefined || value === '') return '–'

  const n = Number(value)

  if (!Number.isFinite(n)) return String(value)

  return n.toLocaleString('it-IT', { maximumFractionDigits: digits })
}

const fmtPct = (value) =>
  value === null || value === undefined ? '–' : `${value >= 0 ? '+' : ''}${fmt(value, 2)}%`

const setSigned = (el, text, value) => {
  el.textContent = text
  el.classList.toggle('pos', Number(value) > 0)
  el.classList.toggle('neg', Number(value) < 0)
}

const fmtTime = (iso) =>
  iso ? new Date(iso).toLocaleString('it-IT', { timeZone: 'Europe/Rome' }) : '–'

const cell = (text, className) => {
  const td = document.createElement('td')

  td.textContent = text

  if (className) td.className = className

  return td
}

const fillRows = (tbody, rows, emptyText, columns) => {
  tbody.replaceChildren()

  if (!rows.length) {
    const tr = document.createElement('tr')
    const td = cell(emptyText, 'muted')

    td.colSpan = columns
    tr.append(td)
    tbody.append(tr)

    return
  }

  for (const row of rows) tbody.append(row)
}

let messageTimer

const showMessage = (text, ok = false) => {
  const okEl = $('global-ok')
  const errEl = $('global-error')

  okEl.classList.add('hidden')
  errEl.classList.add('hidden')

  const el = ok ? okEl : errEl

  el.textContent = text
  el.classList.remove('hidden')
  clearTimeout(messageTimer)
  messageTimer = setTimeout(() => el.classList.add('hidden'), ok ? 6000 : 12000)
}

const txText = (result) => {
  if (result.dryRun) return `simulato (gas ${result.gasUsed ?? '?'})`

  return result.txHash ? `tx ${result.txHash}` : 'ok'
}

/** Esegue un'azione disabilitando il pulsante e mostrando esito o errore */
const run = async (button, action) => {
  if (button) button.disabled = true

  try {
    await action()
  } catch (error) {
    if (error instanceof AuthError) return logout()

    showMessage(error.message)
  } finally {
    if (button) button.disabled = false
  }
}

// --- rendering --------------------------------------------------------------------

const renderStatus = (s) => {
  $('badge-network').textContent = s.network
  $('badge-network').classList.toggle('mainnet', s.network === 'mainnet')
  $('badge-dryrun').classList.toggle('hidden', !s.dryRun)
  $('address').textContent = s.address
  $('subaccount').textContent = s.subaccountId

  const strategy = s.strategy
  const stats = s.stats

  $('t-strategy').textContent = strategy.running ? '▶ in esecuzione' : '■ ferma'
  setSigned($('t-realized'), fmt(stats.totalPnlQuote, 4), stats.totalPnlQuote)
  $('t-trades').textContent = `${stats.closedTrades} / ${stats.wins} (${fmt(stats.winRatePct, 0)}%)`

  // valori del form strategia: solo se l'utente non li sta modificando
  const form = $('strategy-form')

  if (!form.contains(document.activeElement)) {
    form.gainTargetPct.value = strategy.config.gainTargetPct
    form.stopLossPct.value = strategy.config.stopLossPct
    form.buyValueQuote.value = strategy.config.buyValueQuote
    form.intervalSeconds.value = strategy.config.intervalSeconds
  }

  $('strategy-start').disabled = strategy.running
  $('strategy-stop').disabled = !strategy.running

  const box = $('position-box')
  const p = strategy.position

  if (p) {
    const check = strategy.lastCheck
      ? ` · ultimo controllo ${fmtTime(strategy.lastCheck.at)}: bid ${fmt(strategy.lastCheck.bid)} (${fmtPct(strategy.lastCheck.changePct)})`
      : ''

    box.textContent = `Posizione aperta su ${p.ticker}: ${fmt(p.quantity)} a ${fmt(p.entryPrice)} dal ${fmtTime(p.openedAt)}${check}`
    box.classList.remove('muted')
  } else {
    box.textContent = 'Nessuna posizione aperta.'
    box.classList.add('muted')
  }

  $('strategy-close').disabled = !p

  const rows = stats.recentTrades.map((t) => {
    const tr = document.createElement('tr')
    const pnlClass = Number(t.pnlQuote) >= 0 ? 'pos' : 'neg'

    tr.append(
      cell(fmtTime(t.closedAt)),
      cell(t.ticker),
      cell(t.reason === 'take_profit' ? 'take profit' : t.reason === 'stop_loss' ? 'stop loss' : t.reason),
      cell(fmt(t.entryPrice)),
      cell(fmt(t.exitPrice)),
      cell(fmt(t.quantity)),
      cell(fmt(t.pnlQuote, 4), pnlClass),
      cell(fmtPct(t.pnlPct), pnlClass),
    )

    return tr
  })

  fillRows($('trades'), rows, 'Nessun trade chiuso.', 8)
}

const renderOverview = (o) => {
  const { market, book, balances } = o

  $('market-input').placeholder = market.ticker
  $('t-bid').textContent = fmt(book.bestBid)
  $('t-ask').textContent = fmt(book.bestAsk)
  $('t-spread').textContent = o.spreadPct === null ? '–' : `${fmt(o.spreadPct, 3)}%`

  const [baseSymbol, quoteSymbol] = market.ticker.split('/')

  $('t-base-label').textContent = `${baseSymbol} nel subaccount`
  $('t-quote-label').textContent = `${quoteSymbol || 'quote'} nel subaccount`
  $('qty-unit').textContent = `(${baseSymbol})`

  if (balances.error) {
    $('t-base').textContent = '?'
    $('t-quote').textContent = '?'
  } else {
    $('t-base').textContent = fmt(balances.base.available)
    $('t-quote').textContent = fmt(balances.quote.available, 4)
  }

  if (o.unrealized) {
    setSigned(
      $('t-unrealized'),
      `${fmt(o.unrealized.pnlQuote, 4)} (${fmtPct(o.unrealized.pnlPct)})`,
      o.unrealized.pnlQuote,
    )
  } else {
    setSigned($('t-unrealized'), '–', 0)
  }

  const levelRows = (levels) =>
    levels.map((l) => {
      const tr = document.createElement('tr')

      tr.append(cell(fmt(l.price, 8)), cell(fmt(l.quantity, 4)))

      return tr
    })

  fillRows($('book-bids'), levelRows(book.buys), 'Vuoto', 2)
  fillRows($('book-asks'), levelRows(book.sells), 'Vuoto', 2)

  const orderRows = o.orders.map((order) => {
    const tr = document.createElement('tr')
    const button = document.createElement('button')

    button.textContent = 'Annulla'
    button.className = 'small danger'
    button.addEventListener('click', () =>
      run(button, async () => {
        const result = await api('/api/cancel', { market: market.marketId, orderHash: order.orderHash })

        showMessage(`Ordine annullato: ${txText(result)}`, true)
        await refresh()
      }),
    )

    const actionCell = document.createElement('td')

    actionCell.append(button)
    tr.append(
      cell(order.side === 'buy' ? 'Compra' : 'Vendi', order.side === 'buy' ? 'pos' : 'neg'),
      cell(fmt(order.price, 8)),
      cell(fmt(order.quantity)),
      cell(fmt(order.fillable)),
      actionCell,
    )

    return tr
  })

  fillRows($('orders'), orderRows, 'Nessun ordine aperto.', 5)
  updatePreview()
}

const renderLogs = (lines) => {
  const el = $('logs')
  const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 20

  el.textContent = lines.join('\n')

  if (atBottom) el.scrollTop = el.scrollHeight
}

// --- ciclo di aggiornamento ------------------------------------------------------

const currentMarket = () => state.market || state.status?.strategy.config.market || 'INJ/USDT'

const refresh = async () => {
  try {
    state.status = await api('/api/status')
    renderStatus(state.status)

    const [overview, logs] = await Promise.all([
      api(`/api/overview?market=${encodeURIComponent(currentMarket())}`).catch((e) => {
        if (e instanceof AuthError) throw e

        showMessage(`Mercato ${currentMarket()}: ${e.message}`)

        return null
      }),
      api('/api/logs'),
    ])

    if (overview) {
      state.overview = overview
      renderOverview(overview)
    }

    renderLogs(logs)
  } catch (error) {
    if (error instanceof AuthError) return logout()

    showMessage(error.message)
  }
}

const start = async () => {
  $('login').classList.add('hidden')
  $('app').classList.remove('hidden')
  await refresh()
  clearInterval(state.timer)
  state.timer = setInterval(refresh, REFRESH_MS)

  api('/api/markets')
    .then((markets) => {
      const list = $('market-list')

      list.replaceChildren(
        ...markets.map((m) => {
          const option = document.createElement('option')

          option.value = m.ticker

          return option
        }),
      )
    })
    .catch(() => {})
}

const logout = () => {
  clearInterval(state.timer)
  sessionStorage.removeItem(TOKEN_KEY)
  state.token = ''
  $('app').classList.add('hidden')
  $('login').classList.remove('hidden')
}

// --- form ordine ------------------------------------------------------------------

const orderForm = $('order-form')

const selected = (name) => orderForm.querySelector(`input[name="${name}"]:checked`).value

const updateOrderFields = () => {
  const isLimit = selected('type') === 'limit'

  for (const el of document.querySelectorAll('.limit-only')) el.classList.toggle('hidden', !isLimit)
  for (const el of document.querySelectorAll('.market-only')) el.classList.toggle('hidden', isLimit)

  updatePreview()
}

const updatePreview = () => {
  const o = state.overview
  const qty = Number(orderForm.quantity.value.replace(',', '.'))
  const preview = $('order-preview')

  if (!o || !qty) {
    preview.textContent = ''

    return
  }

  const side = selected('side')
  const price =
    selected('type') === 'limit'
      ? Number(orderForm.price.value.replace(',', '.'))
      : Number(side === 'buy' ? o.book.bestAsk : o.book.bestBid)

  preview.textContent = price
    ? `Controvalore stimato: ${fmt(qty * price, 4)} · minimo mercato ${fmt(o.market.minNotional)} · tick quantità ${o.market.minQuantityTickSize}, prezzo ${o.market.minPriceTickSize}`
    : ''
}

orderForm.addEventListener('change', updateOrderFields)
orderForm.addEventListener('input', updatePreview)

orderForm.addEventListener('submit', (event) => {
  event.preventDefault()

  const button = orderForm.querySelector('button[type="submit"]')
  const side = selected('side')
  const type = selected('type')
  const body = {
    market: state.overview?.market.marketId || currentMarket(),
    side,
    type,
    quantity: orderForm.quantity.value.replace(',', '.'),
    price: orderForm.price.value.replace(',', '.') || undefined,
    slippage: orderForm.slippage.value.replace(',', '.') || undefined,
    postOnly: orderForm.postOnly.checked,
  }
  const ticker = state.overview?.market.ticker || currentMarket()
  const description = `${side === 'buy' ? 'COMPRA' : 'VENDI'} ${body.quantity} ${ticker} ${type === 'limit' ? `a ${body.price}` : 'a mercato'}`

  if (!confirm(`Confermi l'ordine?\n\n${description}\nRete: ${state.status?.network}${state.status?.dryRun ? ' (DRY RUN)' : ''}`)) return

  run(button, async () => {
    const result = await api('/api/order', body)

    showMessage(`Ordine inviato: ${description} (prezzo ${result.price}) · ${txText(result)}`, true)
    orderForm.quantity.value = ''
    await refresh()
  })
})

// --- strategia ------------------------------------------------------------------------

$('strategy-start').addEventListener('click', (event) => {
  const form = $('strategy-form')
  const body = {
    market: state.overview?.market.ticker || currentMarket(),
    gainTargetPct: form.gainTargetPct.value.replace(',', '.'),
    stopLossPct: form.stopLossPct.value.replace(',', '.'),
    buyValueQuote: form.buyValueQuote.value.replace(',', '.'),
    intervalSeconds: form.intervalSeconds.value,
  }

  if (!confirm(`Avviare la strategia su ${body.market}?\nTake profit +${body.gainTargetPct}%, stop loss -${body.stopLossPct}%, acquisto ${body.buyValueQuote}.`)) return

  run(event.currentTarget, async () => {
    await api('/api/strategy/start', body)
    showMessage('Strategia avviata', true)
    await refresh()
  })
})

$('strategy-stop').addEventListener('click', (event) =>
  run(event.currentTarget, async () => {
    await api('/api/strategy/stop', {})
    showMessage('Arresto della strategia richiesto', true)
    await refresh()
  }),
)

$('strategy-close').addEventListener('click', (event) => {
  if (!confirm('Vendere subito a mercato la posizione aperta della strategia?')) return

  run(event.currentTarget, async () => {
    const result = await api('/api/strategy/close', {})

    showMessage(result.closed ? 'Posizione venduta' : 'Vendita simulata (DRY RUN)', true)
    await refresh()
  })
})

// --- altri comandi -------------------------------------------------------------------------

$('cancel-all').addEventListener('click', (event) => {
  if (!confirm(`Annullare tutti gli ordini aperti su ${currentMarket()}?`)) return

  run(event.currentTarget, async () => {
    const result = await api('/api/cancel-all', { market: state.overview?.market.marketId || currentMarket() })

    showMessage(`Annullati ${result.cancelled} ordini · ${txText(result)}`, true)
    await refresh()
  })
})

$('load-balances').addEventListener('click', (event) =>
  run(event.currentTarget, async () => {
    const data = await api('/api/balances')
    const lines = [
      'Wallet (unità minime):',
      ...data.bank.map((b) => `  ${b.denom}: ${b.amount}`),
      '',
      'Subaccount (unità minime, disponibile / totale):',
      ...data.subaccount.map((b) => `  ${b.denom}: ${b.available} / ${b.total}`),
    ]

    $('balances').textContent = lines.join('\n')
  }),
)

$('transfer-form').addEventListener('submit', (event) => {
  event.preventDefault()

  const form = event.currentTarget
  const op = event.submitter?.value === 'withdraw' ? 'withdraw' : 'deposit'
  const body = {
    denom: form.denom.value.trim(),
    amount: form.amount.value.replace(',', '.'),
    decimals: form.decimals.value || '18',
  }

  if (!confirm(`${op === 'deposit' ? 'Depositare nel subaccount' : 'Prelevare dal subaccount'} ${body.amount} ${body.denom} (decimali ${body.decimals})?`)) return

  run(event.submitter, async () => {
    const result = await api(`/api/${op}`, body)

    showMessage(`${op === 'deposit' ? 'Deposito' : 'Prelievo'} eseguito · ${txText(result)}`, true)
    await refresh()
  })
})

$('market-apply').addEventListener('click', () => {
  state.market = $('market-input').value.trim()
  localStorage.setItem(MARKET_KEY, state.market)
  $('market-input').value = ''
  refresh()
})

$('logout').addEventListener('click', logout)

$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault()
  state.token = $('token-input').value.trim()

  try {
    await api('/api/status')
    sessionStorage.setItem(TOKEN_KEY, state.token)
    $('login-error').textContent = ''
    $('token-input').value = ''
    start()
  } catch (error) {
    $('login-error').textContent = error.message
  }
})

if (state.token) {
  start()
} else {
  $('login').classList.remove('hidden')
}
