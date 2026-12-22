import { describe, expect, it, vi } from 'vitest';

vi.mock('@/utils/supabase', () => ({ supabase: {} }));

import { claimsByWords, orderNumbersIn, tenderMatch } from '@/lib/own-crm/transfer-review';

// Причины взяты из журнала переводов order_manager_transfers за декабрь 2026.
describe('Семён: на что сослалась менеджер', () => {
    it('постоянный клиент, в том числе с опечаткой', () => {
        expect(claimsByWords('постоянный Жени, перевела, верстаки').claimed).toContain('permanent_client');
        expect(claimsByWords('потсоянный').claimed).toContain('permanent_client');
        expect(claimsByWords('Жени пост клиент').claimed).toContain('permanent_client');
        expect(claimsByWords('мой клиент пост').claimed).toContain('permanent_client');
    });

    it('дубль и дело по другому заказу — с номером', () => {
        expect(claimsByWords('дубль заявки 51178, просят обновить КП').claimed).toContain('order_ref');
        expect(claimsByWords('по отгруженному 54820, запрос УПД').claimed).toContain('order_ref');
        expect(orderNumbersIn('дубль 46554, рекламация, в работе')).toEqual(['46554']);
    });

    it('уже работала с клиентом', () => {
        expect(claimsByWords('перевела на Ирину, работала первая по заказу 900431').claimed)
            .toEqual(expect.arrayContaining(['first_contact', 'order_ref']));
    });

    it('очередь — не причина', () => {
        const r = claimsByWords('очередность Лены по суш, перевела');
        expect(r.claimed).toEqual([]);
        expect(r.queue).toBe(true);
        expect(claimsByWords('по очереди').claimed).toEqual([]);
    });
});

// Заказ 901090 (ТранСфера) — дубль на тендер заказа 54454 (ТК Регион 42):
// клиенты разные, товар тот же. Семён отказал трижды, переводил владелец.
describe('Семён: дубль на тендер у другого клиента', () => {
    const item = (article: string, quantity = 1) => ({ quantity, offer: { article } });

    it('общая позиция — дубль подтверждён', () => {
        expect(tenderMatch(
            [item('ID-22210'), item('РИ.6.66.1300.2380.485')],
            [item('40727'), item('ри.6.66.1300.2380.485 ')],
        )).toBe('same_items');
    });

    it('состав не заполнен — просим заполнить', () => {
        expect(tenderMatch([], [item('40727')])).toBe('no_items');
        expect(tenderMatch(null, [item('40727')])).toBe('no_items');
    });

    it('товар другой или другое количество — не дубль', () => {
        expect(tenderMatch([item('A-1')], [item('B-2')])).toBe('different_items');
        expect(tenderMatch([item('A-1', 2)], [item('A-1', 1)])).toBe('different_items');
        expect(tenderMatch([item('A-1')], null)).toBe('different_items');
    });
});
