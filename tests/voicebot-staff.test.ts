/** Василиса соединяет с человеком по имени или добавочному (Андрей 16.12.2026). */
import { describe, expect, it, vi } from 'vitest';

const rows = vi.hoisted(() => ({ managers: [] as any[], settings: [] as any[] }));
vi.mock('@/utils/supabase', () => ({
    supabase: {
        from: (table: string) => {
            const q: any = {};
            for (const m of ['select', 'eq', 'not', 'in', 'order', 'limit']) q[m] = () => q;
            q.then = (ok: any) => ok({ data: table === 'managers' ? rows.managers : rows.settings, error: null });
            return q;
        },
    },
}));

import { staffText } from '@/lib/sales-rop/voicebot-rules';
import { isSalesExtension, loadStaff, routingText, withStaff } from '@/lib/sales-rop/voicebot';

const katya = { ext: '117', name: 'Екатерина', surname: 'Симонова' };

describe('сотрудники у Василисы', () => {
    it('берёт из ОКК тех, у кого есть имя и добавочный, без повторов', async () => {
        rows.managers = [
            { first_name: 'Екатерина', last_name: 'Симонова', telphin_extension: ' 117 ' },
            { first_name: 'Двойник', last_name: null, telphin_extension: '117' },
            { first_name: 'Без номера', last_name: null, telphin_extension: '' },
        ];
        expect(await loadStaff()).toEqual([katya]);
    });
    it('каждый сотрудник — отдельное направление, прежние три на месте', () => {
        const r = withStaff({ sales: ['120', '119'], complaint: ['118'], shipping: ['117'] }, [katya, { ext: '143', name: 'Ярослав', surname: '' }]);
        expect(r).toMatchObject({ sales: ['120', '119'], complaint: ['118'], shipping: ['117'], '117': ['117'], '118': ['118'], '143': ['143'] });
    });
    it('в инструкции есть имя, добавочный и поле «to»', () => {
        const t = routingText(null, null, staffText([katya], '118'));
        expect(t).toContain('Екатерина Симонова — 117');
        expect(t).toContain('специалист по рекламациям — 118');
        expect(t).toContain('"to": ""');
    });
    it('без списка инструкция прежняя', () => {
        expect(routingText(null, null)).toBe('Куда соединять. Нужна продукция, хочет купить или посчитать — соединяй с менеджером: transfer=true, to="sales".');
    });
    it('логист заявок не ведёт', async () => {
        rows.settings = [{ key: 'plan_manager_ids', value: '249' }, { key: 'voicebot_shipping_extension', value: '117' }];
        rows.managers = [{ id: 249, telphin_extension: '120', active: true }];
        expect(await isSalesExtension('120')).toBe(true);
        expect(await isSalesExtension('117')).toBe(false);
    });
});
