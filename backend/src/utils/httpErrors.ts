import { AxiosInstance } from 'axios'

/**
 * Делает сообщения axios-ошибок информативными: сервис, метод, путь, статус,
 * Retry-After и кусок тела ответа. Без этого в логах и в UI было только
 * "Request failed with status code 429" — не понятно, чей это ответ.
 */
export function annotateHttpErrors(http: AxiosInstance, service: string): void {
  http.interceptors.response.use(
    res => res,
    err => {
      const status = err?.response?.status
      const cfg = err?.config
      if (status && cfg && !err.__annotated) {
        const retryAfter = err.response.headers?.['retry-after']
        let body = err.response.data
        if (body && typeof body === 'object' && typeof body.pipe === 'function') {
          body = '[stream]' // responseType: 'stream' — тело читать нельзя
        } else if (typeof body !== 'string') {
          try { body = JSON.stringify(body) } catch { body = '' }
        }
        const snippet = String(body ?? '').replace(/\s+/g, ' ').slice(0, 200)
        err.message =
          `${service} ${String(cfg.method ?? 'get').toUpperCase()} ${cfg.url} -> ${status}` +
          (retryAfter ? ` (Retry-After: ${retryAfter})` : '') +
          (snippet ? `: ${snippet}` : '')
        err.__annotated = true
      }
      return Promise.reject(err)
    }
  )
}

/** Retry-After (секунды или HTTP-дата) -> миллисекунды; null, если заголовка нет. */
export function retryAfterMs(err: any, capMs = 30_000): number | null {
  const raw = err?.response?.headers?.['retry-after']
  if (!raw) return null
  const secs = Number(raw)
  if (Number.isFinite(secs)) return Math.min(Math.max(secs, 0) * 1000, capMs)
  const date = Date.parse(String(raw))
  if (Number.isFinite(date)) return Math.min(Math.max(date - Date.now(), 0), capMs)
  return null
}
