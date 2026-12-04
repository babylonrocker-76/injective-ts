import 'dotenv/config'
import { Network } from '@injectivelabs/networks'
import { getSubaccountId, PrivateKey } from '@injectivelabs/sdk-ts'

export interface BotConfig {
  network: Network
  isMainnet: boolean
  privateKey: PrivateKey
  injectiveAddress: string
  subaccountId: string
  maxSlippage: string
  maxOrderNotional?: string
  dryRun: boolean
}

const readEnv = (...names: string[]): string | undefined => {
  for (const name of names) {
    const value = process.env[name]?.trim()

    if (value) {
      return value
    }
  }

  return undefined
}

const parseBool = (value: string | undefined): boolean =>
  ['1', 'true', 'yes', 'si', 'sì'].includes((value ?? '').toLowerCase())

const SUBACCOUNT_ID_REGEX = /^0x[0-9a-fA-F]{64}$/

export const resolveNetwork = (name: string | undefined): Network => {
  switch ((name ?? 'testnet').toLowerCase()) {
    case 'testnet':
      return Network.Testnet
    case 'mainnet':
      return Network.Mainnet
    default:
      throw new Error(`INJECTIVE_NETWORK non supportata: ${name} (usa testnet o mainnet)`)
  }
}

const loadPrivateKey = (): PrivateKey => {
  // PRIVATE_KEY è accettata per compatibilità con il .env del bot precedente
  const hex = readEnv('INJECTIVE_PRIVATE_KEY', 'PRIVATE_KEY')
  const mnemonic = readEnv('INJECTIVE_MNEMONIC')

  if (hex && mnemonic) {
    throw new Error('Imposta solo una tra INJECTIVE_PRIVATE_KEY e INJECTIVE_MNEMONIC')
  }

  if (hex) {
    return PrivateKey.fromHex(hex.startsWith('0x') ? hex.slice(2) : hex)
  }

  if (mnemonic) {
    return PrivateKey.fromMnemonic(mnemonic)
  }

  throw new Error(
    'Credenziali mancanti: imposta INJECTIVE_PRIVATE_KEY oppure INJECTIVE_MNEMONIC nel file .env',
  )
}

export const resolveSubaccountId = (injectiveAddress: string): string => {
  const explicitId = readEnv('INJECTIVE_SUBACCOUNT_ID')

  if (explicitId) {
    if (!SUBACCOUNT_ID_REGEX.test(explicitId)) {
      throw new Error('INJECTIVE_SUBACCOUNT_ID deve essere 0x seguito da 64 caratteri esadecimali')
    }

    const expectedPrefix = getSubaccountId(injectiveAddress, 0).slice(0, 42).toLowerCase()

    if (!explicitId.toLowerCase().startsWith(expectedPrefix)) {
      throw new Error(
        'INJECTIVE_SUBACCOUNT_ID non appartiene all\'indirizzo della chiave configurata',
      )
    }

    return explicitId.toLowerCase()
  }

  const index = Number(readEnv('INJECTIVE_SUBACCOUNT_INDEX') ?? '0')

  if (!Number.isInteger(index) || index < 0) {
    throw new Error('INJECTIVE_SUBACCOUNT_INDEX deve essere un intero >= 0')
  }

  return getSubaccountId(injectiveAddress, index)
}

export const loadConfig = (): BotConfig => {
  // MODE ed EXECUTION sono accettate per compatibilità con il .env del bot precedente
  const network = resolveNetwork(readEnv('INJECTIVE_NETWORK', 'MODE'))
  const isMainnet = network === Network.Mainnet

  if (isMainnet && !parseBool(readEnv('INJECTIVE_ALLOW_MAINNET'))) {
    throw new Error(
      'Mainnet bloccata per sicurezza: imposta INJECTIVE_ALLOW_MAINNET=true per abilitarla',
    )
  }

  const privateKey = loadPrivateKey()
  const injectiveAddress = privateKey.toBech32()

  return {
    network,
    isMainnet,
    privateKey,
    injectiveAddress,
    subaccountId: resolveSubaccountId(injectiveAddress),
    maxSlippage: readEnv('MAX_SLIPPAGE') ?? '0.01',
    maxOrderNotional: readEnv('MAX_ORDER_NOTIONAL'),
    dryRun:
      parseBool(readEnv('DRY_RUN')) ||
      (readEnv('EXECUTION') ?? '').toLowerCase() === 'simulated',
  }
}
