import { createEphemeralCa, type EphemeralCa } from './ca'

const PREPUBLISH_MS = 20 * 60_000
const SWITCH_MS = 60_000
export const RENEWAL_POLL_MS = 30_000

/** Keep at most one prepared key. Publish public trust before selecting it. */
export class EgressCaRollover {
  private current: EphemeralCa
  private next: EphemeralCa | undefined
  private retired: Date | undefined
  private retryAt = 0

  constructor(
    private readonly label: string,
    private readonly publish: (pems: readonly string[]) => void,
    private readonly report: (outcome: 'prepared' | 'rotated' | 'failed') => void,
  ) {
    this.current = createEphemeralCa(label)
    this.publish([this.current.certPem])
  }

  refresh(): EphemeralCa | null {
    const now = Date.now()
    if (now >= this.retryAt) {
      try {
        if (this.retired && this.retired.getTime() <= now) {
          this.publish([this.current.certPem, ...(this.next ? [this.next.certPem] : [])])
          this.retired = undefined
        }
        if (this.current.notAfter.getTime() - now <= PREPUBLISH_MS) {
          if (!this.next || this.next.notAfter.getTime() - now <= PREPUBLISH_MS) {
            this.next = undefined
            const next = createEphemeralCa(this.label)
            this.publish([
              ...(this.current.notAfter.getTime() > now ? [this.current.certPem] : []),
              next.certPem,
            ])
            this.next = next
            this.report('prepared')
          }
          if (this.current.notAfter.getTime() - now <= SWITCH_MS) {
            this.retired = this.current.notAfter
            this.current = this.next
            this.next = undefined
            this.report('rotated')
          }
        }
      } catch {
        this.retryAt = now + RENEWAL_POLL_MS
        this.report('failed')
      }
    }
    return this.current.notAfter.getTime() > Date.now() ? this.current : null
  }
}
