import { describe, it, expect, vi, beforeEach } from 'vitest'

// Подменяем базу: запоминаем фильтры поиска и вставки в очередь.
const state = vi.hoisted(() => ({
  queued: null as any,
  filters: [] as Array<[string, string]>,
  upserts: [] as any[],
}))

vi.mock('@/utils/openai', () => ({ isOpenAIConfigured: () => true }))

vi.mock('@/utils/supabase', () => {
  const builder: any = {
    select: () => builder,
    eq: (col: string, val: string) => {
      state.filters.push([col, val])
      return builder
    },
    limit: () => builder,
    maybeSingle: async () => ({ data: state.queued, error: null }),
    upsert: (row: any) => {
      state.upserts.push(row)
      return { select: () => ({ single: async () => ({ data: { id: 99, ...row }, error: null }) }) }
    },
  }
  return { supabase: { from: () => builder } }
})

import { enqueueOrderRefreshJob } from '@/lib/system-jobs'

describe('сводка по заказу — одна ждущая работа на заказ', () => {
  beforeEach(() => {
    state.queued = null
    state.filters = []
    state.upserts = []
  })

  it('не ставит вторую работу, пока первая ждёт', async () => {
    state.queued = { id: 7, job_type: 'order_insight_refresh', status: 'queued' }
    const job = await enqueueOrderRefreshJob({ jobType: 'order_insight_refresh', orderId: 5512, source: 'external_stt' })
    expect(job).toMatchObject({ id: 7 })
    expect(state.upserts).toHaveLength(0)
    expect(state.filters).toContainEqual(['status', 'queued'])
    expect(state.filters).toContainEqual(['payload->>order_id', '5512'])
  })

  it('ставит работу, когда ждущей нет', async () => {
    const job = await enqueueOrderRefreshJob({ jobType: 'order_insight_refresh', orderId: 5512, source: 'external_stt' })
    expect(job).toMatchObject({ id: 99 })
    expect(state.upserts).toHaveLength(1)
  })

  it('баллы по заказу ставятся как раньше, без проверки', async () => {
    state.queued = { id: 7 }
    await enqueueOrderRefreshJob({ jobType: 'order_score_refresh', orderId: 5512, source: 'external_stt' })
    expect(state.upserts).toHaveLength(1)
    expect(state.filters).toHaveLength(0)
  })
})
