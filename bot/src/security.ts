import { isIPv4 } from 'node:net'

/**
 * Protezioni per l'esposizione remota della pagina di controllo:
 * - blocco temporaneo di un IP dopo troppi token errati;
 * - limite di richieste al minuto per IP;
 * - lista opzionale di IP / reti consentiti (IPv4 con CIDR, IPv6 esatti).
 */

// --- lista IP consentiti -------------------------------------------------------

const ipv4ToInt = (ip: string): number =>
  ip.split('.').reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0

/** Toglie il prefisso IPv4-mapped (::ffff:1.2.3.4) */
export const normalizeIp = (ip: string): string =>
  ip.startsWith('::ffff:') && isIPv4(ip.slice(7)) ? ip.slice(7) : ip

export type IpMatcher = (ip: string) => boolean

/** Crea il controllo da una lista separata da virgole, es. "1.2.3.4, 10.0.0.0/8". Vuota = tutti */
export const parseAllowList = (value: string | undefined): IpMatcher | undefined => {
  const entries = (value ?? '')
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean)

  if (entries.length === 0) {
    return undefined
  }

  const rules = entries.map((entry) => {
    const [address, bitsText] = entry.split('/')

    if (isIPv4(address)) {
      const bits = bitsText === undefined ? 32 : Number(bitsText)

      if (!Number.isInteger(bits) || bits < 0 || bits > 32) {
        throw new Error(`DASHBOARD_ALLOWED_IPS: rete non valida "${entry}"`)
      }

      const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0
      const network = ipv4ToInt(address) & mask

      return (ip: string) => isIPv4(ip) && (ipv4ToInt(ip) & mask) >>> 0 === network >>> 0
    }

    if (bitsText !== undefined) {
      throw new Error(`DASHBOARD_ALLOWED_IPS: per IPv6 sono supportati solo indirizzi esatti ("${entry}")`)
    }

    const exact = address.toLowerCase()

    return (ip: string) => ip.toLowerCase() === exact
  })

  return (ip) => {
    const normalized = normalizeIp(ip)

    return rules.some((rule) => rule(normalized))
  }
}

// --- limiti di frequenza e blocco -------------------------------------------------

interface Window {
  count: number
  resetAt: number
}

export interface GuardOptions {
  /** tentativi di token errati consentiti nella finestra */
  maxFailedLogins: number
  failedLoginWindowMs: number
  /** durata del blocco dopo troppi tentativi errati */
  lockoutMs: number
  /** richieste API consentite per IP al minuto */
  maxRequestsPerMinute: number
}

export const DEFAULT_GUARD_OPTIONS: GuardOptions = {
  maxFailedLogins: 5,
  failedLoginWindowMs: 15 * 60_000,
  lockoutMs: 15 * 60_000,
  maxRequestsPerMinute: 120,
}

export class AccessGuard {
  private readonly failures = new Map<string, Window>()
  private readonly lockedUntil = new Map<string, number>()
  private readonly requests = new Map<string, Window>()

  constructor(
    private readonly options: GuardOptions = DEFAULT_GUARD_OPTIONS,
    private readonly now: () => number = Date.now,
  ) {}

  /** Secondi di blocco rimanenti per l'IP (0 = non bloccato) */
  lockRemainingSeconds(ip: string): number {
    const until = this.lockedUntil.get(ip)

    if (!until) {
      return 0
    }

    const remaining = until - this.now()

    if (remaining <= 0) {
      this.lockedUntil.delete(ip)

      return 0
    }

    return Math.ceil(remaining / 1000)
  }

  /** Conta una richiesta; false se l'IP ha superato il limite al minuto */
  allowRequest(ip: string): boolean {
    return this.bump(this.requests, ip, 60_000) <= this.options.maxRequestsPerMinute
  }

  /** Registra un token errato; true se l'IP viene bloccato ora */
  recordFailure(ip: string): boolean {
    const count = this.bump(this.failures, ip, this.options.failedLoginWindowMs)

    if (count >= this.options.maxFailedLogins) {
      this.failures.delete(ip)
      this.lockedUntil.set(ip, this.now() + this.options.lockoutMs)

      return true
    }

    return false
  }

  recordSuccess(ip: string): void {
    this.failures.delete(ip)
  }

  /** Pulizia periodica delle voci scadute */
  prune(): void {
    const now = this.now()

    for (const map of [this.failures, this.requests]) {
      for (const [key, window] of map) {
        if (window.resetAt <= now) map.delete(key)
      }
    }

    for (const [key, until] of this.lockedUntil) {
      if (until <= now) this.lockedUntil.delete(key)
    }
  }

  private bump(map: Map<string, Window>, key: string, windowMs: number): number {
    const now = this.now()
    const current = map.get(key)

    if (!current || current.resetAt <= now) {
      map.set(key, { count: 1, resetAt: now + windowMs })

      return 1
    }

    current.count += 1

    return current.count
  }
}
