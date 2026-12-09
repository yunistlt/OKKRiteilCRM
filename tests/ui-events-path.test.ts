import { describe, it, expect } from 'vitest'
import { normalizeUiPath } from '@/lib/ui-events/shared'

// Журнал считает экраны вместе: «/orders/54932» и «/orders/1038А» — один экран.
describe('журнал действий: адрес экрана', () => {
  it('номера и uuid заменяются на [id]', () => {
    expect(normalizeUiPath('/orders/54932')).toBe('/orders/[id]')
    expect(normalizeUiPath(`/orders/${encodeURIComponent('1038А')}`)).toBe('/orders/[id]')
    expect(normalizeUiPath('/clients/3f2b8c1e-1a2b-4c3d-8e9f-0a1b2c3d4e5f/edit')).toBe('/clients/[id]/edit')
  })

  it('query, якорь и хвостовой слэш отбрасываются', () => {
    expect(normalizeUiPath('/orders?order=54932#x')).toBe('/orders')
    expect(normalizeUiPath('/settings/qa/')).toBe('/settings/qa')
    expect(normalizeUiPath('/')).toBe('/')
  })

  it('слова не трогаются', () => {
    expect(normalizeUiPath('/orders/new')).toBe('/orders/new')
    expect(normalizeUiPath('/salary/my')).toBe('/salary/my')
  })
})
