// Sends what happens here to a log collector, such as LogBook: what this manager does, and what the
// cloudflared pods in its namespace write to their logs. Off until somebody fills it in on the page.
//
// The collector is one HTTPS address that takes a JSON list with an API key. Each event has a stable
// id, so sending one again is safe. What cannot be sent waits here (the newest 5,000) and is tried
// again; the lines of cloudflared wait in their pods' logs instead. Nothing here can hold up a pass.
//
// Never sent: tokens (no message contains one), cloudflared's debug lines (they hold request headers)
// and the query strings of addresses in the others.

import { createHash, randomUUID } from 'node:crypto'
import type { Fetch } from './cloudflare.ts'
import type { Kube } from './kube.ts'
import type { CloudflaredLines, LogState } from './settings.ts'

/** What a line of the manager's own log is about. */
export interface LogEvent {
  /** e.g. dns.created */
  action: string
  outcome?: 'success' | 'failure'
  severity?: 'info' | 'warning' | 'error'
  resource_type?: string
  resource_id?: string
  /** True on every pass until it is settled: sent when it starts, changes and ends. */
  ongoing?: boolean
}
export type Log = (message: string, event?: LogEvent) => void

/** An event as it is sent. */
export interface Sent extends Omit<LogEvent, 'ongoing'> {
  id: string
  timestamp: string
  actor_id: string
  message: string
}

export interface LogTarget {
  url: string
  key: string
  cloudflared: CloudflaredLines
}
const MAX_WAITING = 5_000
const MAX_BATCH = 1_000
const MAX_TEXT = 1_000
const BYTES_PER_READ = 512 * 1024

const LEVELS: Record<string, Sent['severity'] | null> = {
  DBG: null, TRC: null, INF: 'info', WRN: 'warning', ERR: 'error', FTL: 'error', PNC: 'error',
  debug: null, trace: null, info: 'info', warn: 'warning', error: 'error', fatal: 'error', panic: 'error',
}
const noQuery = (s: string) => s.replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s"?]*)\?[^\s"]*/gi, '$1?…')

/** One line of cloudflared's log, in either of its formats: null if it is not to be sent. */
export function parseLine(line: string): { severity: Sent['severity']; action: string; message: string } | null {
  let level = ''
  let text = line
  let title = ''
  if (line.startsWith('{')) {
    try {
      const { level: l, time: _, message, ...rest } = JSON.parse(line) as Record<string, unknown>
      level = String(l)
      title = String(message ?? rest.error ?? '')
      text = [message ?? '', ...Object.entries(rest).map(([k, v]) => `${k}=${typeof v === 'string' && /\s/.test(v) ? JSON.stringify(v) : typeof v === 'object' ? JSON.stringify(v) : String(v)}`)].join(' ').trim()
    } catch {
      // not JSON after all
    }
  } else {
    const m = /^\S+ (DBG|TRC|INF|WRN|ERR|FTL|PNC) (.*)$/s.exec(line)
    if (m) {
      level = m[1]!
      text = m[2]!.trim()
      title = text.replace(/(^|\s)[A-Za-z_]+=.*$/s, '').trim() || /\berror="((?:\\.|[^"\\])*)"/.exec(text)?.[1] || ''
    }
  }
  const severity = level in LEVELS ? LEVELS[level]! : 'info' // a line without a level, such as a crash
  if (severity === null || !text.trim()) return null
  // The fixed part is the action, so that it can be read and matched where the message is not kept.
  return { severity, action: `cloudflared: ${noQuery(title || text)}`.slice(0, 160), message: noQuery(text).slice(0, MAX_TEXT) }
}

export function makeShipper(kube: Pick<Kube, 'readLogTarget' | 'listPods' | 'podLog'>, doFetch: Fetch = (u, i) => fetch(u, i), now: () => number = Date.now) {
  let waiting: Sent[] = []
  let lost = 0
  let target: LogTarget | null = null
  let lastSentAt: string | null = null
  let sendError = ''
  let readError = ''
  let failures = 0
  let notBefore = 0
  /** Ongoing events of the last pass and of this one. */
  let ongoing = new Map<string, { message: string; event: LogEvent }>()
  let thisPass = new Map<string, { message: string; event: LogEvent }>()
  /** How far each container's log has been read. */
  let read = new Map<string, { at: string; restarts: number }>()

  function add(events: Sent[]): void {
    waiting.push(...events)
    if (waiting.length > MAX_WAITING) {
      lost += waiting.length - MAX_WAITING
      waiting = waiting.slice(-MAX_WAITING)
    }
  }
  const own = (message: string, { ongoing: _, ...event }: LogEvent): Sent => ({
    id: randomUUID(), timestamp: new Date(now()).toISOString(), actor_id: 'cloudflare-tunnel-manager', severity: 'info', outcome: 'success', ...event, message: message.slice(0, MAX_TEXT),
  })

  async function post(to: LogTarget, events: Sent[]): Promise<{ accepted?: number; duplicates?: number; rejected?: { reason?: string }[]; dropped_fields?: string[] }> {
    const res = await doFetch(to.url, {
      method: 'POST',
      headers: { authorization: `Bearer ${to.key}`, 'content-type': 'application/json' },
      body: JSON.stringify(events),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    }).catch((e: unknown) => {
      const cause = (e as { cause?: { code?: string; message?: string } }).cause
      throw new Error(`${new URL(to.url).host} could not be reached: ${cause?.code ?? cause?.message ?? (e as Error).message}`)
    })
    const body = (await res.json().catch(() => null)) as Record<string, any> | null
    if (!res.ok) {
      const why = body?.error?.message ?? body?.message ?? body?.error
      throw new Error(`${new URL(to.url).host} answered ${res.status}${typeof why === 'string' ? `: ${why.slice(0, 200)}` : ''}`)
    }
    return body ?? {}
  }

  /** New lines of every cloudflared pod in the namespace. */
  async function readPods(lines: CloudflaredLines): Promise<void> {
    const seen: typeof read = new Map()
    const problems: string[] = []
    for (const pod of await kube.listPods()) {
      for (const c of pod.containers.filter((x) => /(^|\/)cloudflared([:@]|$)/.test(x.image))) {
        const id = `${pod.uid}/${c.name}`
        const was = read.get(id)
        // Ten minutes back for one not seen before; what was sent already is recognised by its id.
        const from = was?.at ?? new Date(now() - 600_000).toISOString()
        let at = from
        try {
          for (const previous of was && c.restarts > was.restarts ? [true, false] : [false]) {
            // The run before may be gone already; the present one still counts.
            const text = await kube.podLog(pod.name, c.name, from, BYTES_PER_READ, previous).catch((e: unknown) => {
              if (previous) return ''
              throw e
            })
            const rows = text.split('\n')
            rows.pop() // empty, or cut off by the limit
            const events: Sent[] = []
            for (const row of rows) {
              const space = row.indexOf(' ')
              const time = row.slice(0, space)
              if (space < 0 || Number.isNaN(Date.parse(time)) || (was && time <= from)) continue
              if (time > at) at = time
              const p = parseLine(row.slice(space + 1))
              if (!p || (lines === 'problems' && p.severity === 'info')) continue
              events.push({
                id: createHash('sha256').update(`${id} ${row}`).digest('hex').slice(0, 32),
                timestamp: time, actor_id: 'cloudflared', resource_type: 'pod', resource_id: pod.name, outcome: p.severity === 'error' ? 'failure' : undefined, ...p,
              })
            }
            add(events)
          }
          seen.set(id, { at, restarts: c.restarts })
        } catch (e) {
          // Not started yet: nothing to read.
          if (was) seen.set(id, was)
          if (!/\(400\)/.test((e as Error).message)) problems.push((e as Error).message)
        }
      }
    }
    read = seen
    if (problems.length) throw new Error(problems[0])
  }

  let running: Promise<void> | null = null
  async function flush(): Promise<void> {
    const next = await kube.readLogTarget()
    // What the old address answered says nothing about a new one.
    if (next?.url !== target?.url || next?.key !== target?.key) failures = notBefore = 0
    target = next
    if (!target) {
      waiting = []
      lost = failures = notBefore = 0
      read = new Map()
      sendError = readError = ''
      return
    }
    if (target.cloudflared !== 'off' && waiting.length < MAX_WAITING / 2) {
      readError = await readPods(target.cloudflared).then(() => '', (e: Error) =>
        /\(403\)/.test(e.message) ? "the manager may not read cloudflared's log yet: run Stack upgrade" : `cloudflared's log could not be read: ${e.message}`)
    } else if (target.cloudflared === 'off') readError = ''
    if (now() < notBefore) return
    try {
      if (lost) {
        const n = lost
        lost = 0
        add([own(`${n} event(s) were lost while the log collector could not be reached`, { action: 'logs.lost', outcome: 'failure', severity: 'warning' })])
      }
      while (waiting.length) {
        const batch = waiting.slice(0, MAX_BATCH)
        await post(target, batch)
        const sent = new Set(batch.map((e) => e.id))
        waiting = waiting.filter((e) => !sent.has(e.id))
        lastSentAt = new Date(now()).toISOString()
      }
      sendError = ''
      failures = 0
    } catch (e) {
      sendError = (e as Error).message
      notBefore = now() + Math.min(300_000, 15_000 * 2 ** failures++)
    }
  }

  return {
    /** Keep an event for sending. Before the first read of the settings too: it is dropped if they say off. */
    note(message: string, event: LogEvent): void {
      if (event.ongoing) {
        const key = `${event.action} ${event.resource_id ?? ''}`
        thisPass.set(key, { message, event })
        if (ongoing.get(key)?.message === message) return
      }
      add([own(message, event)])
    },
    /** A pass is over: what went on before it and did not come up in it has ended. */
    passEnded(): void {
      // One that stopped halfway says nothing about the rest.
      if ([...thisPass.values()].some((x) => x.event.action === 'pass.failed')) thisPass = new Map([...ongoing, ...thisPass])
      for (const [key, { event, message }] of ongoing) {
        if (!thisPass.has(key)) add([own(`No longer: ${message}`, { ...event, action: `${event.action}.resolved`, outcome: 'success', severity: 'info' })])
      }
      ongoing = thisPass
      thisPass = new Map()
    },
    /** Read, and send what waits. One at a time; never throws. */
    flush(): Promise<void> {
      running ??= flush()
        .catch((e: unknown) => void (sendError = (e as Error).message))
        .finally(() => void (running = null))
      return running
    },
    /** Send one event now and say what became of it. */
    async test(): Promise<{ ok: boolean; message: string; dropped: string[] }> {
      try {
        const to = await kube.readLogTarget()
        if (!to) throw new Error('Save the address and the key first.')
        const r = await post(to, [own('Test from the Cloudflare Tunnel page', { action: 'logs.test' })])
        if (r.accepted === 0 && !r.duplicates) throw new Error(`The collector refused the event${r.rejected?.[0]?.reason ? `: ${r.rejected[0].reason}` : ''}`)
        lastSentAt = new Date(now()).toISOString()
        sendError = ''
        failures = notBefore = 0
        return { ok: true, message: '', dropped: r.dropped_fields ?? [] }
      } catch (e) {
        return { ok: false, message: (e as Error).message, dropped: [] }
      }
    },
    async state(): Promise<LogState> {
      // As it is saved now, not as of the last pass.
      let bad = ''
      const t = await kube.readLogTarget().catch((e: Error) => void (bad = e.message))
      return { url: t?.url ?? null, cloudflared: t?.cloudflared ?? 'all', lastSentAt, error: bad || (t ? [sendError, readError].filter(Boolean).join('; ') : ''), waiting: waiting.length }
    },
  }
}

export type Shipper = ReturnType<typeof makeShipper>
