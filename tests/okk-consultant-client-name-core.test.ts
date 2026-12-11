import { describe, expect, it, vi } from 'vitest';

vi.mock('@/utils/supabase', () => ({ supabase: {} }));

import { clientNameCore } from '@/lib/okk-consultant-assistant-tools';

describe('clientNameCore — название клиента для поиска заказов', () => {
    it('убирает форму собственности и кавычки любого вида', () => {
        expect(clientNameCore('АО " ИТЕКО Ресурс"')).toBe('ИТЕКО Ресурс');
        expect(clientNameCore('АО «ИТЕКО Ресурс»')).toBe('ИТЕКО Ресурс');
        expect(clientNameCore('ооо "Ромашка"')).toBe('Ромашка');
    });

    it('не режет начало названия, похожее на форму собственности', () => {
        expect(clientNameCore('Аорта')).toBe('Аорта');
        expect(clientNameCore('Ипподром')).toBe('Ипподром');
    });

    it('одна форма собственности без названия остаётся как есть', () => {
        expect(clientNameCore('ООО')).toBe('ООО');
    });
});
