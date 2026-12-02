import axios, { AxiosInstance } from 'axios'
import https from 'https'
import AdmZip from 'adm-zip'
import { config } from '../config'
import { Project, SimpleForms_Form } from '../types'
import { annotateHttpErrors, retryAfterMs } from '../utils/httpErrors'

export function normalizePhone(raw: string): string {
  const digits = raw.replace(/\D/g, '')
  if (digits.startsWith('8') && digits.length === 11) return '7' + digits.slice(1)
  if (digits.startsWith('7') && digits.length === 11) return digits
  return digits // fallback
}

// Отчёты SimpleForms по крупным заказам формируются десятки минут. Чтобы повторные запросы не
// создавали новые отчёты (и не удлиняли очередь), запоминаем отчёт по заказу и переиспользуем его:
// пока не готов — до 60 мин; после готовности — 5 мин (чтобы не отдавать устаревшие данные).
const PENDING_REUSE_MS = 60 * 60_000
const DONE_REUSE_MS = 5 * 60_000
const reportCache = new Map<string, { reportId: string; createdAt: number; completedAt?: number }>()

export function seedReport(globalOrderId: string, reportId: string) {
  reportCache.set(globalOrderId, { reportId, createdAt: Date.now(), completedAt: Date.now() })
}

export class SimpleformsClient {
  private http: AxiosInstance

  constructor() {
    this.http = axios.create({
      baseURL: config.simpleforms.apiBase,
      headers: {
        'X-API-Key': config.simpleforms.apiKey,
        'Content-Type': 'application/json',
      },
      timeout: 60_000,
      // SF API возвращает неполную цепочку SSL
      httpsAgent: new https.Agent({ rejectUnauthorized: false }),
    })
    annotateHttpErrors(this.http, 'SimpleForms')
  }

  private params(extra?: Record<string, unknown>): Record<string, unknown> {
    const p: Record<string, unknown> = { 'api-version': config.simpleforms.apiVersion }
    if (extra) {
      for (const [k, v] of Object.entries(extra)) {
        if (v !== undefined && v !== null) p[k] = v
      }
    }
    return p
  }

  private async get<T>(path: string, params?: Record<string, unknown>): Promise<T> {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const res = await this.http.get<T>(path, { params: this.params(params) })
        return res.data
      } catch (err: any) {
        const status = err?.response?.status
        if ((status === 503 || status === 429) && attempt < 4) {
          // 429: уважаем Retry-After; иначе пауза 3, 6, 9, 12 сек
          await sleep((status === 429 ? retryAfterMs(err) : null) ?? 3000 * (attempt + 1))
          continue
        }
        throw err
      }
    }
    throw new Error(`GET ${path} failed after 5 attempts`)
  }

  private async post<T>(path: string, body: object): Promise<T> {
    // Создание отчёта безопасно повторять (худший случай — лишний отчёт). Шлюз SimpleForms иногда отдаёт 502/503/504.
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        const res = await this.http.post<T>(path, body, { params: this.params() })
        return res.data
      } catch (err: any) {
        const status = err?.response?.status
        if ([429, 502, 503, 504].includes(status) && attempt < 5) {
          await sleep((status === 429 ? retryAfterMs(err) : null) ?? 5000 * (attempt + 1))
          continue
        }
        throw err
      }
    }
    throw new Error(`POST ${path} failed after 6 attempts`)
  }

  private async getAllPages<T>(path: string, params?: Record<string, unknown>, pageSize = 50): Promise<T[]> {
    const all: T[] = []
    let pageIndex = 0
    while (true) {
      const result = await this.get<{ data: T[]; totalPages: number }>(path, {
        ...params,
        pageSize,
        pageIndex,
      })
      all.push(...(result.data ?? []))
      if (pageIndex + 1 >= (result.totalPages ?? 1)) break
      pageIndex++
      await sleep(300)
    }
    return all
  }

  // ── Projects ──────────────────────────────────────────────────

  async getProjects(status?: number): Promise<Project[]> {
    return this.getAllPages<Project>('/api/projects', status !== undefined ? { status } : undefined)
  }

  async getProject(projectId: string): Promise<Project> {
    return this.get<Project>(`/api/projects/${projectId}`)
  }

  // ── Global Orders ─────────────────────────────────────────────

  async getGlobalOrders(projectId: string): Promise<any[]> {
    return this.getAllPages('/api/globalorders', { projectId })
  }

  // ── Reports (ZIP → columnar JSON) ─────────────────────────────

  /**
   * Создать отчёт по globalOrder.
   * entityType=1 (globalOrder) — единственный рабочий вариант.
   * timeZone НЕ передаём — вызывает 400.
   */
  async createReport(globalOrderId: string): Promise<string> {
    const result = await this.post<{ id: string }>('/api/reports/surveyReport/toJson', {
      objectId: globalOrderId,
      entityType: 1,
      includeServiceData: true,
      includeQuestionDuration: false,
      includeIncompleteSurveys: true,
      includeScreenerSurveys: true,
      includeDeclinedSurveys: true,
    })
    return result.id
  }

  async getReport(reportId: string): Promise<any> {
    return this.get(`/api/reports/${reportId}`)
  }

  async waitForReport(reportId: string, timeoutMs = config.simpleforms.reportTimeoutMs, pollMs = 5_000): Promise<any> {
    const deadline = Date.now() + timeoutMs
    let errors = 0
    while (Date.now() < deadline) {
      let report: any
      try {
        report = await this.getReport(reportId)
        errors = 0
      } catch (err: any) {
        // Временный сбой шлюза во время долгого ожидания — не повод бросать отчёт
        if (++errors >= 6) throw err
        await sleep(pollMs * 2)
        continue
      }
      if (report.isCompleted) return report
      if (report.isFailed) throw new Error(`Report ${reportId} failed`)
      await sleep(pollMs)
    }
    throw new Error(`Report ${reportId} not ready within ${timeoutMs}ms`)
  }

  /**
   * Скачать ZIP отчёта и вернуть распарсенный JSON.
   * Формат: { columns: [{name}], data: [[...], ...] }
   */
  async downloadReportZip(zipUrl: string): Promise<{ columns: string[]; rows: any[][] }> {
    const res = await axios.get<ArrayBuffer>(zipUrl, {
      responseType: 'arraybuffer',
      httpsAgent: new https.Agent({ rejectUnauthorized: false }),
      timeout: 120_000,
    })

    const zip = new AdmZip(Buffer.from(res.data))
    const entry = zip.getEntries().find(e => e.entryName.endsWith('.json'))
    if (!entry) throw new Error('JSON not found in report ZIP')

    const raw = entry.getData().toString('utf-8').replace(/^\uFEFF/, '') // strip BOM
    const parsed = JSON.parse(raw)

    const columns: string[] = (parsed.columns ?? []).map((c: any) => c.name ?? c)
    const rows: any[][] = parsed.data ?? []
    return { columns, rows }
  }

  /**
   * Получить анкеты проекта как нормализованные SimpleForms_Form.
   * Итерирует по всем globalOrders проекта.
   */
  async getForms(projectId: string, projectName: string): Promise<SimpleForms_Form[]> {
    const globalOrders = await this.getGlobalOrders(projectId)
    const allForms: SimpleForms_Form[] = []

    for (const go of globalOrders) {
      // Ошибки НЕ глотаем: молчаливый пропуск отчёта давал неполный (или пустой) список анкет,
      // а значит — неполные архивы без какого-либо предупреждения.
      try {
        const cached = reportCache.get(go.id)
        const fresh = cached && (cached.completedAt ? Date.now() - cached.completedAt < DONE_REUSE_MS : Date.now() - cached.createdAt < PENDING_REUSE_MS)
        let reportId: string
        if (cached && fresh) {
          reportId = cached.reportId
        } else {
          reportId = await this.createReport(go.id)
          reportCache.set(go.id, { reportId, createdAt: Date.now() })
        }
        let report: any
        try {
          report = await this.waitForReport(reportId)
        } catch (e: any) {
          if (/failed/.test(e.message)) reportCache.delete(go.id) // упавший отчёт не переиспользуем
          throw e
        }
        const entry = reportCache.get(go.id)
        if (entry && !entry.completedAt) entry.completedAt = Date.now()
        const zipUrl: string = report.links?.[0]
        if (!zipUrl) throw new Error('отчёт готов, но без ссылки на файл')

        const { columns, rows } = await this.downloadReportZip(zipUrl)
        const forms = parseColumnarForms(rows, columns, projectId, projectName)
        allForms.push(...forms)
      } catch (err: any) {
        console.error(`Report error for globalOrder ${go.id}:`, err.message)
        throw new Error(`SimpleForms: не удалось получить отчёт по проекту «${projectName}» (заказ ${go.id}): ${err.message}`)
      }
    }

    return allForms
  }
}

// ── Парсинг колончатого формата ───────────────────────────────────────────────

function parseColumnarForms(
  rows: any[][],
  columns: string[],
  projectId: string,
  projectName: string
): SimpleForms_Form[] {
  const idx = (name: string) => columns.findIndex(c => c === name)

  const idxFormId     = 0                              // "ID Анкеты"
  // Case-insensitive поиск — SF может возвращать "Номер Анкеты" или "Номер анкеты"
  const idxFormNumber = columns.findIndex(c => c.toLowerCase() === 'номер анкеты')
  const idxTargeted   = idx('Целевая')                 // Да / Нет / Незавершённая
  const idxCheck      = idx('Проверка')                // Забракована / Принята / Не проверена
  const idxDate       = idx('Дата-время поступления на сервер (UTC)')
  const idxDateStart  = idx('Время начала')
  const idxPhone      = idx('Телефон')
  const idxId         = idx('ID')                      // для CAWI: содержит телефон
  const idxLink       = idx('Ссылка на заполнение')

  return rows.map(row => {
    const link = parseFillLink(idxLink >= 0 ? row[idxLink] : '')
    const rawPhone = extractPhone(row, idxPhone, idxId, link)
    const rawDate  = row[idxDate] || row[idxDateStart] || ''

    return {
      id:          String(row[idxFormId] ?? ''),
      formNumber:  idxFormNumber >= 0 ? String(row[idxFormNumber] ?? '') : '',
      projectId,
      projectName,
      phone:       formatPhone(normalizePhone(rawPhone)),
      sessionId:   link.sessionId ?? '',
      status:      mapStatus(row[idxTargeted], row[idxCheck]),
      createdAt:   parseRuDate(rawDate),
      startedAt:   idxDateStart >= 0 ? parseRuDate(String(row[idxDateStart] ?? '')) : '',
    }
  }).filter(f => f.id)
}

/**
 * Вычислить итоговый статус анкеты из колонок "Целевая" и "Проверка".
 *
 * Значения из SF:
 *   Целевая: 'Да' | 'Нет' | 'Незавершённая'
 *   Проверка: 'Принята (автоматически)' | 'Не проверена' | 'Забракована'
 *
 * Итоговые статусы:
 *   'targeted'    — Целевая (Да)
 *   'nontargeted' — Нецелевая (Нет, не забракована)
 *   'incomplete'  — Незавершённая
 *   'defect'      — Брак (Проверка=Забракована)
 */
function mapStatus(targeted: any, check: any): string {
  const t = String(targeted ?? '').trim()
  const c = String(check ?? '').trim()
  if (c === 'Забракована') return 'defect'
  if (t === 'Да') return 'targeted'
  if (t === 'Нет') return 'nontargeted'
  if (t === 'Незавершённая') return 'incomplete'
  return 'unknown'
}

interface FillLink { tell?: string; id?: string; sessionId?: string }

/**
 * Разбор "Ссылки на заполнение": параметры Tell / ID / SessionID.
 * Значение "test" и пустые значения считаются отсутствующими.
 */
export function parseFillLink(raw: any): FillLink {
  if (!raw || typeof raw !== 'string') return {}
  let sp: URLSearchParams
  try {
    sp = new URL(raw).searchParams
  } catch {
    const q = raw.split('?')[1]
    if (!q) return {}
    sp = new URLSearchParams(q)
  }
  const get = (name: string): string | undefined => {
    for (const [k, v] of sp.entries()) if (k.toLowerCase() === name) return v
    return undefined
  }
  const clean = (v?: string): string | undefined => {
    const s = (v ?? '').trim()
    return !s || /^test$/i.test(s) ? undefined : s
  }
  return { tell: clean(get('tell')), id: clean(get('id')), sessionId: clean(get('sessionid')) }
}

/**
 * Извлечь телефон из строки отчёта:
 * 1. Колонка "Телефон" (CATI)
 * 2. Колонка "ID" если похожа на номер (CAWI)
 * 3. Параметр Tell= из "Ссылка на заполнение" (CAWI)
 * 4. Параметр ID= из ссылки, если это номер из 10-12 цифр (дозвонщик Oki-Toki, новые волны)
 */
function extractPhone(row: any[], idxPhone: number, idxId: number, link: FillLink): string {
  if (idxPhone >= 0 && row[idxPhone]) return String(row[idxPhone])

  if (idxId >= 0 && row[idxId]) {
    const val = String(row[idxId]).replace(/\D/g, '')
    if (val.length >= 10 && val.length <= 12) return val
  }

  if (link.tell) {
    const d = link.tell.replace(/\D/g, '')
    if (d) return d
  }

  if (link.id) {
    const d = link.id.replace(/\D/g, '')
    if (d.length >= 10 && d.length <= 12) return d
  }

  return ''
}

/**
 * Парсит русский формат даты "DD.MM.YYYY HH:MM:SS" → ISO string (UTC).
 */
function parseRuDate(raw: string): string {
  if (!raw) return ''
  // Формат: "08.07.2026 09:26:43"
  const m = String(raw).match(/^(\d{2})\.(\d{2})\.(\d{4})\s+(\d{2}):(\d{2}):(\d{2})/)
  if (!m) return raw
  const [, dd, mm, yyyy, hh, min, ss] = m
  return new Date(`${yyyy}-${mm}-${dd}T${hh}:${min}:${ss}Z`).toISOString()
}

function formatPhone(normalized: string): string {
  if (normalized.length === 11) return '+' + normalized
  if (normalized.length === 10) return '+7' + normalized
  return normalized
}

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms))
}
