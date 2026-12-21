import { describe, expect, it, vi } from 'vitest';

vi.mock('@/utils/supabase', () => ({ supabase: {} }));

import { claimsByWords, orderNumbersIn } from '@/lib/own-crm/transfer-review';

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
