import { Router } from 'express'
import { SimpleformsClient, normalizePhone } from '../clients/simpleforms'
import { createBinatelClient } from '../clients/binatel'
import { formsDateRange, matchFormsWithCalls } from '../services/matcher'

const router = Router()
const sf = new SimpleformsClient()
const binatel = createBinatelClient()

// GET /api/debug/columns?projectId=X — возвращает список столбцов первого globalOrder проекта
router.get('/columns', async (req, res) => {
  const { projectId } = req.query as { projectId?: string }
  if (!projectId) return res.status(400).json({ error: 'projectId required' })

  try {
    const globalOrders = await sf.getGlobalOrders(projectId)
    if (!globalOrders.length) return res.json({ columns: [], message: 'No globalOrders' })

    const go = globalOrders[0]
    const reportId = await sf.createReport(go.id)
    const report = await sf.waitForReport(reportId)
    const zipUrl: string = report.links?.[0]
    if (!zipUrl) return res.json({ columns: [], message: 'No zip URL in report' })

    const { columns } = await (sf as any).downloadReportZip(zipUrl)
    res.json({ globalOrderId: go.id, columns })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// GET /api/debug/match?projectIds=X — диагностика сопоставления анкет и звонков.
// Возвращает только счётчики и ID (без телефонов).
router.get('/match', async (req, res) => {
  const ids = String(req.query.projectIds ?? '').split(',').map(s => s.trim()).filter(Boolean)
  if (!ids.length) return res.status(400).json({ error: 'projectIds required' })
  try {
    const forms: any[] = []
    for (const id of ids) {
      const p = await sf.getProject(id)
      forms.push(...(await sf.getForms(p.id, p.name)))
    }
    const range = formsDateRange(forms)
    const calls = range ? await binatel.getCalls(range.from, range.to) : []

    const realSessions = forms.map(f => f.sessionId).filter((s: string) => s && !/^test/i.test(s))
    const generalIds = new Set(calls.map(c => c.generalCallId).filter(Boolean))
    const callIds = new Set(calls.map(c => c.callId).filter(Boolean))
    const callTimes = calls.map(c => c.callDate).filter(Boolean).sort()
    const formTimes = forms.map(f => f.createdAt).filter(Boolean).sort()

    // Сравнение по телефону (последние 10 цифр) — без вывода самих номеров
    const key10 = (raw: string) => normalizePhone(String(raw ?? '')).slice(-10)
    const shape = (raw: string) => String(raw ?? '').replace(/\d/g, '9')
    const count = (arr: string[]) => {
      const m: Record<string, number> = {}
      arr.forEach(x => { m[x] = (m[x] ?? 0) + 1 })
      return Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, 5)
    }
    const callPhoneKeys = new Set(calls.map(c => key10(c.phone)).filter(k => k.length === 10))
    const formsWithPhone = forms.filter((f: any) => key10(f.phone).length === 10)
    const phoneHits = formsWithPhone.filter((f: any) => callPhoneKeys.has(key10(f.phone)))

    // Целевые анкеты с телефоном, для которых звонок НЕ определён: ближайшие звонки на этот номер
    // и на сколько минут анкета отстоит от конца каждого (минус = анкета раньше конца звонка).
    const matched = matchFormsWithCalls(forms, calls)
    const callsByKey = new Map<string, typeof calls>()
    for (const c of calls) {
      const k = key10(c.phone)
      if (k.length === 10) callsByKey.set(k, [...(callsByKey.get(k) ?? []), c])
    }
    const targetedUnmatched = matched
      .filter(r => r.formStatus === 'targeted' && !r.callId && key10(r.phone).length === 10)
      .map(r => {
        const t = new Date(r.formCreatedAt).getTime()
        const near = (callsByKey.get(key10(r.phone)) ?? [])
          .map(c => ({
            callId: c.callId,
            talkSec: c.duration,
            deltaMin: Math.round((t - (new Date(c.callDate).getTime() + (c.duration || 0) * 1000)) / 6000) / 10,
          }))
          .sort((a, b) => Math.abs(a.deltaMin) - Math.abs(b.deltaMin))
          .slice(0, 4)
        return { formNumber: r.formNumber, formCreatedAt: r.formCreatedAt, callsOnPhone: (callsByKey.get(key10(r.phone)) ?? []).length, nearestCalls: near }
      })

    res.json({
      targetedUnmatched,
      phoneCheck: {
        formsWithPhone: formsWithPhone.length,
        formsPhoneFoundInCalls: phoneHits.length,
        callsWithPhone: calls.filter(c => key10(c.phone).length === 10).length,
        distinctCallPhones: callPhoneKeys.size,
        formPhoneShapes: count(forms.map((f: any) => shape(f.phone))),
        callPhoneShapes: count(calls.map(c => shape(c.phone))),
      },
      formsTotal: forms.length,
      formsWithRealSession: realSessions.length,
      formsDates: [formTimes[0], formTimes[formTimes.length - 1]],
      callRange: range,
      callsFetched: calls.length,
      callsWithGeneralId: calls.filter(c => c.generalCallId).length,
      callDates: [callTimes[0], callTimes[callTimes.length - 1]],
      sessionFoundAsGeneralCallId: realSessions.filter((s: string) => generalIds.has(s)).length,
      sessionFoundAsCallId: realSessions.filter((s: string) => callIds.has(s)).length,
      sampleFormSessionIds: realSessions.slice(0, 5),
      sampleCallGeneralIds: calls.slice(0, 5).map(c => c.generalCallId),
      sampleCallIds: calls.slice(0, 5).map(c => c.callId),
    })
  } catch (err: any) {
    res.status(err.status === 429 ? 429 : 500).json({ error: err.message })
  }
})

export default router
