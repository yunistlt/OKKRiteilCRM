import { describe, it, expect, vi } from 'vitest'

vi.mock('@/utils/supabase', () => ({ supabase: {} }))

import { cleanTranscript, isLiveConversation } from '@/lib/insight-input'

describe('Анна: расшифровки звонков', () => {
  it('убирает ложный текст распознавания на тишине', () => {
    const text = cleanTranscript('Менеджер: Алло. Клиент: Субтитры сделал DimaTorzok Продолжение следует...')
    expect(text).not.toMatch(/Субтитры|DimaTorzok|Продолжение следует/)
  })

  it('автоответчик и голосовое меню — не разговор', () => {
    const ivr = cleanTranscript(
      'Менеджер: Здравствуйте! Вы позвонили в компанию RealTorque. Оставаясь на линии, вы соглашаетесь на обработку данных. ' +
        'Разговор записывается. Для соединения с приемной наберите 1. Клиент: Продолжение следует...',
    )
    expect(isLiveConversation(ivr)).toBe(false)
    expect(isLiveConversation(cleanTranscript('Менеджер: Номер занят. Клиент: Оставьте сообщение на автоответчик.'))).toBe(false)
  })

  it('живой разговор после голосового меню остаётся', () => {
    const call = cleanTranscript(
      'Клиент: Вы позвонили в АО «Гипрониавиапром», наберите добавочный номер. Да, слушаю. ' +
        'Менеджер: Здравствуйте, это Евгения, ЗМК. Помните, считали вам печь для силикагеля, запрос актуален? ' +
        'Клиент: Скорее всего, переносится всё на следующий год. Менеджер: Поняла, давайте созвонимся в апреле.',
    )
    expect(isLiveConversation(call)).toBe(true)
  })
})
