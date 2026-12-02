import { SimpleForms_Form, BinatelCall, MatchedRecord } from '../types'
import { normalizePhone } from '../clients/simpleforms'
import { config } from '../config'

const RANGE_PADDING_MS = 3 * 86_400_000 // ±3 дня вокруг дат анкет
const SKEW_MS = 60_000                  // допуск на рассинхрон часов, мс
const START_BEFORE_MS = 2 * 60_000      // «Время начала» анкеты может быть чуть раньше начала звонка
const START_AFTER_MS = 8 * 60_000       // ...и до 8 мин позже (по данным: 0–6)

/**
 * Диапазон дат для загрузки звонков: от самой ранней до самой поздней анкеты
 * с запасом ±3 дня. Позволяет не выкачивать весь месяц звонков (40k+).
 */
export function formsDateRange(forms: SimpleForms_Form[]): { from: string; to: string } | null {
  const times = forms
    .map(f => new Date(f.createdAt).getTime())
    .filter(Number.isFinite)
  if (!times.length) return null
  return {
    from: new Date(Math.min(...times) - RANGE_PADDING_MS).toISOString(),
    to:   new Date(Math.max(...times) + RANGE_PADDING_MS).toISOString(),
  }
}

function normalizePhone10(raw: string): string {
  return normalizePhone(raw).slice(-10)
}

/**
 * Сопоставляет анкеты SF со звонками 7Line.
 *
 * 1. Основной ключ — SessionID из "Ссылки на заполнение" анкеты: он равен generalCallId звонка
 *    (проверено на проде: 190 из 196 звонков за двое суток). Точное совпадение, время не нужно.
 * 2. Если SessionID нет или звонок по нему не найден — по последним 10 цифрам телефона среди звонков,
 *    у которых либо анкета пришла вскоре после конца (config.matchWindowMin), либо «Время начала»
 *    анкеты совпало с началом звонка; иначе звонок не определён.
 */
export function matchFormsWithCalls(
  forms: SimpleForms_Form[],
  calls: BinatelCall[]
): MatchedRecord[] {
  // Индекс звонков по generalCallId и по полному callId
  const callsBySession = new Map<string, BinatelCall>()
  for (const call of calls) {
    if (call.generalCallId) callsBySession.set(call.generalCallId, call)
    if (call.callId) callsBySession.set(call.callId, call)
  }

  // Индекс звонков по нормализованному номеру (10 цифр)
  const callsByPhone = new Map<string, BinatelCall[]>()
  for (const call of calls) {
    const key = normalizePhone10(call.phone)
    if (!key) continue
    if (!callsByPhone.has(key)) callsByPhone.set(key, [])
    callsByPhone.get(key)!.push(call)
  }

  return forms.map(form => {
    let bestCall: BinatelCall | null = null
    let matchedBy: 'session' | 'phone' | null = null

    if (form.sessionId) {
      bestCall = callsBySession.get(form.sessionId) ?? null
      if (bestCall) matchedBy = 'session'
    }

    if (!bestCall) {
      // Фолбэк по телефону — ТОЛЬКО со строгим условием по времени: анкета должна прийти
      // в промежутке [начало звонка − 1 мин; конец звонка + окно]. Иначе звонок не определён
      // (лучше пропуск, чем чужая запись). Из подходящих берём ближайший по концу звонка.
      const phoneKey = normalizePhone10(form.phone)
      const matchingCalls = phoneKey ? callsByPhone.get(phoneKey) ?? [] : []
      const formTime = new Date(form.createdAt).getTime()
      const formStart = form.startedAt ? new Date(form.startedAt).getTime() : NaN
      if (matchingCalls.length > 0) {
        const windowMs = config.matchWindowMin * 60_000
        const callStart = (c: BinatelCall) => new Date(c.callDate).getTime()
        const callEnd = (c: BinatelCall) => callStart(c) + (c.duration || 0) * 1000

        // Признак А: анкета пришла на сервер в промежутке [начало звонка − 1 мин; конец звонка + окно]
        const byArrival = (c: BinatelCall) =>
          Number.isFinite(formTime) && Number.isFinite(callStart(c)) &&
          formTime >= callStart(c) - SKEW_MS && formTime <= callEnd(c) + windowMs
        // Признак Б: «Время начала» анкеты совпало с началом звонка (по данным: 0–6 мин, обычно 1).
        // Не зависит от задержки отправки анкеты на сервер.
        const byStart = (c: BinatelCall) =>
          Number.isFinite(formStart) && Number.isFinite(callStart(c)) &&
          formStart >= callStart(c) - START_BEFORE_MS && formStart <= callStart(c) + START_AFTER_MS

        const candidates = matchingCalls.filter(c => byArrival(c) || byStart(c))
        if (candidates.length > 0) {
          // Лучший: сначала те, что подходят по обоим признакам, затем ближайший по началу (если оно есть),
          // иначе ближайший по концу звонка.
          const score = (c: BinatelCall) => {
            const both = byArrival(c) && byStart(c) ? 0 : 1
            const dist = Number.isFinite(formStart)
              ? Math.abs(formStart - callStart(c))
              : Math.abs(formTime - callEnd(c))
            return [both, dist] as const
          }
          bestCall = candidates.reduce((best, c) => {
            const a = score(c), b = score(best)
            return a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]) ? c : best
          })
          matchedBy = 'phone'
        }
      }
    }

    return {
      formId:        form.id,
      formNumber:    form.formNumber,
      projectId:     form.projectId,
      projectName:   form.projectName,
      phone:         form.phone,
      sessionId:     form.sessionId || null,
      matchedBy,
      formStatus:    form.status,
      formCreatedAt: form.createdAt,
      callId:        bestCall?.callId ?? null,
      recordingUrl:  bestCall ? `/api/recording/by-call/${encodeURIComponent(bestCall.callId)}` : null,
      callDate:      bestCall?.callDate ?? null,
      operator:      bestCall?.operator ?? null,
      duration:      bestCall?.duration ?? null,
    }
  })
}
