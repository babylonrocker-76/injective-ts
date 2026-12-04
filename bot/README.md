# Injective trading bot: funzioni di base

Funzioni per comprare e vendere coppie spot su Injective operando da un **subaccount**,
costruite sull'SDK ufficiale `@injectivelabs/sdk-ts` (messaggi e query del modulo exchange **v2**).

Questa cartella è un progetto Node autonomo: usa i pacchetti pubblicati su npm
e non richiede la build del monorepo.

## Avvio rapido

```bash
cd bot
npm install
cp .env.example .env     # poi inserisci chiave/mnemonic e subaccount
npm run cli -- info      # verifica indirizzo e subaccount
npm run cli -- book INJ/USDT 5
```

La rete di default è **testnet**. Per la mainnet servono `INJECTIVE_NETWORK=mainnet`
**e** `INJECTIVE_ALLOW_MAINNET=true`.

## Docker e pagina di controllo

```bash
cd bot
cp .env.example .env    # chiave, subaccount e DASHBOARD_TOKEN (openssl rand -hex 24)
docker compose up -d --build
```

Poi apri `http://<ip-del-server>:8080` (o <http://localhost:8080> dalla stessa macchina) e inserisci il token.
La pagina mostra prezzi, spread, saldi del subaccount, orderbook, ordini aperti, stato della strategia con PnL
aperto e realizzato, storico dei trade e log, e permette di: comprare e vendere (a mercato o limite, con conferma),
annullare uno o tutti gli ordini, avviare e fermare la strategia cambiando i parametri, vendere subito la posizione
aperta, depositare e prelevare dal subaccount.

Accesso da remoto e sicurezza:
- il container risponde in **HTTP** su tutte le interfacce, porta `DASHBOARD_HOST_PORT` (default 8080):
  ricordati di aprirla nel firewall del server;
- in HTTP il token viaggia in chiaro: va bene per una prima fase, poi metti il bot dietro Traefik con HTTPS
  e imposta `TRUST_PROXY=true`, così i controlli usano l'IP reale del client;
- ogni chiamata API richiede `DASHBOARD_TOKEN` (almeno 16 caratteri, il server non parte senza);
- dopo 5 token errati in 15 minuti l'IP viene bloccato per 15 minuti; massimo 120 richieste al minuto per IP;
- `DASHBOARD_ALLOWED_IPS` (opzionale) limita l'accesso a IP o reti precise, es. `93.44.10.5,192.168.1.0/24`;
- la chiave privata arriva solo dal file `.env` (`env_file`) e non viene mai copiata nell'immagine;
- il container gira come utente non root; la posizione e lo storico dei trade stanno in `./state`.

Comandi utili: `docker compose logs -f`, `docker compose restart`, `docker compose down`.
Senza Docker: `npm run dashboard`.

## Configurazione (`.env`)

| Variabile | Descrizione |
| --- | --- |
| `INJECTIVE_NETWORK` | `testnet` (default) o `mainnet` |
| `INJECTIVE_ALLOW_MAINNET` | deve essere `true` per operare su mainnet |
| `INJECTIVE_PRIVATE_KEY` / `INJECTIVE_MNEMONIC` | credenziali (una sola delle due) |
| `INJECTIVE_SUBACCOUNT_INDEX` | indice del subaccount (0 = default) |
| `INJECTIVE_SUBACCOUNT_ID` | in alternativa, l'ID completo `0x…` (deve appartenere alla chiave) |
| `MAX_SLIPPAGE` | slippage massimo degli ordini a mercato (default `0.01` = 1%) |
| `MAX_ORDER_NOTIONAL` | limite di sicurezza sul controvalore di un ordine (in moneta quote) |
| `DRY_RUN` | `true` = simula le transazioni senza inviarle |
| `DASHBOARD_TOKEN` | token di accesso alla pagina di controllo (obbligatorio per il server) |
| `DASHBOARD_HOST_PORT` | porta pubblicata dal container, raggiungibile da remoto (default 8080) |
| `DASHBOARD_ALLOWED_IPS` | opzionale: IP/reti consentiti, separati da virgola |
| `TRUST_PROXY` | `true` solo dietro un reverse proxy (Traefik) |

Il file `.env` è escluso da git. Non committare mai chiavi private.

## Comandi CLI

```bash
npm run cli -- markets USDT                 # mercati spot attivi
npm run cli -- market INJ/USDT              # tick size e notional minimo
npm run cli -- balances INJ/USDT            # saldi base/quote nel subaccount
npm run cli -- orders INJ/USDT              # ordini aperti
npm run cli -- buy-market INJ/USDT 0.1      # acquisto a mercato (slippage da MAX_SLIPPAGE)
npm run cli -- sell-market INJ/USDT 0.1 0.005
npm run cli -- buy-limit INJ/USDT 0.1 10 --post-only
npm run cli -- sell-limit INJ/USDT 0.1 40
npm run cli -- cancel INJ/USDT <orderHash|cid>
npm run cli -- cancel-all INJ/USDT
npm run cli -- deposit <denom> <importo> <decimali>    # wallet -> subaccount
npm run cli -- withdraw <denom> <importo> <decimali>   # subaccount -> wallet
```

## Strategia take profit / stop loss

Ripresa dal bot precedente, ora costruita sulle funzioni sopra:

```bash
npm run cli -- strategy INJ/USDT          # ciclo continuo, si ferma dopo la vendita
npm run cli -- strategy INJ/USDT --once   # un solo controllo
```

1. Senza posizione aperta compra a mercato `VALORE_USDT` di base (quantità arrotondata per eccesso al tick).
2. Ogni `INTERVALLO_CONTROLLO` secondi confronta il **miglior bid** (il prezzo a cui si venderebbe davvero)
   con il prezzo di ingresso.
3. Vende a mercato a `+GAIN_TARGET%` (take profit) o `-STOP_LOSS%` (stop loss), senza superare il saldo
   disponibile nel subaccount.

La posizione aperta è salvata in `STATE_FILE` (default `state/position.json`), così un riavvio riprende il
monitoraggio. Il prezzo di ingresso è il miglior ask al momento dell'acquisto (stima: il fill reale può
differire entro lo slippage). Con `DRY_RUN=true` gli ordini sono solo simulati e nessuna posizione viene salvata.

Rispetto al bot precedente: prezzi dall'orderbook di Injective invece che da CoinGecko, ordini a mercato con
margine di slippage (prima il prezzo limite era il prezzo corrente, quindi l'ordine poteva non essere
eseguito), niente fallback su swap Astroport, cancellazione ordini sulla rete giusta.

## Uso da codice

```ts
import { loadConfig } from './src/config.js'
import { InjectiveTrader } from './src/trader.js'

const trader = new InjectiveTrader(loadConfig())
const book = await trader.getOrderbook('INJ/USDT', 5)
const order = await trader.buyLimit('INJ/USDT', '0.1', '10')
await trader.cancelOrder('INJ/USDT', { cid: order.cid })
```

## Note sui formati numerici

- Prezzi e quantità in ingresso e in uscita sono **human readable** (es. `12.06` USDT, `0.083` INJ).
- Prezzo e quantità vengono arrotondati ai tick del mercato (acquisto: prezzo per difetto,
  vendita: per eccesso, quantità sempre per difetto) e validati contro il notional minimo.
- Un ordine a mercato invia come prezzo il **peggiore accettabile**: miglior ask (acquisto)
  o miglior bid (vendita) ± slippage.
- Le query del chain v2 restituiscono valori LegacyDec (×1e18) che vengono riconvertiti.
- I saldi del subaccount vengono letti dall'indexer in unità minime e convertiti con i decimali del token.

## Test

```bash
npm test          # test unitari della parte numerica (nessuna rete)
npm run typecheck
```
