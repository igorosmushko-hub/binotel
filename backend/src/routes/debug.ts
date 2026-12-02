import { Router } from 'express'
import { SimpleformsClient, normalizePhone, seedReport } from '../clients/simpleforms'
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

// GET /api/debug/report?projectId=X — создаёт отчёт и 20 раз (раз в 15 сек) показывает его сырой статус
router.get('/report', async (req, res) => {
  const { projectId, reportIds } = req.query as { projectId?: string; reportIds?: string }
  // ?reportIds=a,b,c — только посмотреть статус уже созданных отчётов (новые не создаём)
  if (reportIds) {
    try {
      const out: any[] = []
      for (const id of reportIds.split(',').map(x => x.trim()).filter(Boolean)) {
        const r: any = await sf.getReport(id)
        out.push({ ...r, links: r.links?.length ? `${r.links.length} link(s)` : r.links })
      }
      return res.json(out)
    } catch (err: any) {
      return res.status(500).json({ error: err.message })
    }
  }
  if (!projectId) return res.status(400).json({ error: 'projectId required' })
  try {
    const globalOrders = await sf.getGlobalOrders(projectId)
    const out: any = { globalOrders: globalOrders.map((g: any) => ({ id: g.id, keys: Object.keys(g) })), polls: [] }
    if (!globalOrders.length) return res.json(out)
    const reportId = await sf.createReport(globalOrders[0].id)
    out.reportId = reportId
    for (let i = 0; i < 20; i++) {
      const r: any = await sf.getReport(reportId)
      out.polls.push({ t: i * 15, ...r, links: r.links?.length ? `${r.links.length} link(s)` : r.links })
      if (r.isCompleted || r.isFailed) break
      await new Promise(rs => setTimeout(rs, 15000))
    }
    res.json(out)
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// GET /api/debug/match?projectIds=X — диагностика сопоставления анкет и звонков.
// Возвращает только счётчики и ID (без телефонов).
router.get('/match', async (req, res) => {
  const ids = String(req.query.projectIds ?? '').split(',').map(s => s.trim()).filter(Boolean)
  if (!ids.length) return res.status(400).json({ error: 'projectIds required' })
  // ?seed=<globalOrderId>:<reportId> — использовать уже готовый отчёт вместо создания нового
  const seed = String(req.query.seed ?? '')
  if (seed.includes(':')) { const [go, rep] = seed.split(':'); seedReport(go.trim(), rep.trim()) }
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
    const formById = new Map((forms as any[]).map(f => [f.id, f]))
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
            // «Время начала» анкеты минус начало звонка (мин): рядом с 0 — анкета заполнялась во время этого звонка
            startDeltaMin: Math.round((new Date((formById.get(r.formId) as any)?.startedAt).getTime() - new Date(c.callDate).getTime()) / 6000) / 10,
          }))
          .sort((a, b) => Math.abs(a.deltaMin) - Math.abs(b.deltaMin))
          .slice(0, 4)
        return { formNumber: r.formNumber, formCreatedAt: r.formCreatedAt, callsOnPhone: (callsByKey.get(key10(r.phone)) ?? []).length, nearestCalls: near }
      })

    // Числовые SessionID анкет: сколько нашлось среди звонков по дням создания анкеты,
    // и для ненайденных — ближайшие номера звонков в выгрузке (есть ли «дыра»)
    const sortedIds = calls.map(c => Number(c.generalCallId)).filter(Number.isFinite).sort((a, b) => a - b)
    const neighbours = (n: number) => {
      let lo = 0, hi = sortedIds.length
      while (lo < hi) { const m = (lo + hi) >> 1; if (sortedIds[m] < n) lo = m + 1; else hi = m }
      return { below: lo > 0 ? sortedIds[lo - 1] : null, above: lo < sortedIds.length ? sortedIds[lo] : null }
    }
    const skipped: Map<string, string> = (binatel as any).skippedNotReady ?? new Map()
    let unmatchedTotal = 0, unmatchedInSkipped = 0
    const skippedKinds: Record<string, number> = {}
    const byDay: Record<string, { total: number; found: number }> = {}
    const unmatchedSample: any[] = []
    for (const f of forms as any[]) {
      if (!/^\d+$/.test(String(f.sessionId ?? ''))) continue
      const day = String(f.createdAt).slice(0, 10)
      byDay[day] ??= { total: 0, found: 0 }
      byDay[day].total++
      if (generalIds.has(f.sessionId)) byDay[day].found++
      else {
        unmatchedTotal++
        const sk = skipped.get(String(f.sessionId))
        if (sk) { unmatchedInSkipped++; skippedKinds[sk] = (skippedKinds[sk] ?? 0) + 1 }
        if (unmatchedSample.length < 8) {
          const nb = neighbours(Number(f.sessionId))
          unmatchedSample.push({ session: f.sessionId, formDay: day, nearestBelow: nb.below, nearestAbove: nb.above, skippedNotReady: sk ?? null })
        }
      }
    }

    // Для уже найденных (строго) пар: «Время начала» анкеты − начало звонка, мин. По этому распределению
    // видно часовой пояс колонки и насколько «Время начала» можно использовать как точный признак.
    const startDeltas = matched.filter(r => r.callId).map(r => {
      const f: any = formById.get(r.formId)
      const st = new Date(f?.startedAt).getTime()
      return Number.isFinite(st) ? Math.round((st - new Date(r.callDate!).getTime()) / 60000) : null
    }).filter((x): x is number => x !== null)

    res.json({
      startVsCallStartMin: count(startDeltas.map(String)),
      sessionByDay: Object.entries(byDay).sort().map(([day, v]) => `${day}: анкет ${v.total}, найдено ${v.found}`),
      sessionUnmatchedSample: unmatchedSample,
      sessionUnmatchedStats: { unmatchedTotal, unmatchedInSkipped, skippedKinds, totalSkippedNotReady: skipped.size },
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
