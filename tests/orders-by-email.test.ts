/**
 * Поиск заказов по почте для автоприёма писем.
 *
 * Разбор 14.12.2026 (ООО «РеКорд», заказ 900834): поиск по `raw_payload` падал
 * по таймауту, ошибка читалась как «заказов нет», и клиент с отгруженным
 * заказом 54820 ушёл «новым клиентом» — с новой карточкой и не к своему
 * менеджеру.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { state } = vi.hoisted(() => ({
    state: {
        rows: [] as any[],
        error: null as null | { message: string },
        calls: [] as Array<{ op: string; args: any[] }>,
    },
}));

vi.mock('@/utils/supabase', () => {
    const chain = () => {
        const c: any = {};
        for (const op of ['select', 'ilike', 'is', 'not', 'order', 'limit', 'eq', 'in']) {
            c[op] = (...args: any[]) => {
                state.calls.push({ op, args });
                return c;
            };
        }
        c.then = (resolve: any) => resolve({ data: state.error ? null : state.rows, error: state.error });
        return c;
    };
    return { supabase: { from: () => chain() } };
});

import { exactIlikePattern, findOrdersByEmail, normalizeEmail } from '@/lib/orders-by-email';
import { findOwnerByEmail } from '@/lib/email/assign';

beforeEach(() => {
    state.rows = [];
    state.error = null;
    state.calls = [];
});

describe('адрес почты', () => {
    it('регистр и пробелы не важны', () => {
        expect(normalizeEmail('  Valter.EE@Mangeta.com ')).toBe('valter.ee@mangeta.com');
    });

    it('не адрес — пусто, поиска нет', () => {
        expect(normalizeEmail('')).toBe('');
        expect(normalizeEmail('валтер')).toBe('');
        expect(normalizeEmail(null)).toBe('');
    });

    it('подчёркивание и процент в адресе — буквы, а не подстановка', () => {
        expect(exactIlikePattern('ivan_petrov@mail.ru')).toBe('ivan\\_petrov@mail.ru');
        expect(exactIlikePattern('a%b*c@x.ru')).toBe('a\\%b\\*c@x.ru');
    });
});

describe('заказы по почте', () => {
    it('ищет по колонке email с индексом, а не внутри raw_payload', async () => {
        state.rows = [{ number: '54820', email: 'valter.ee@mangeta.com' }];
        await findOrdersByEmail('valter.ee@mangeta.com', { columns: 'number' });
        const ilike = state.calls.find((c) => c.op === 'ilike');
        expect(ilike?.args).toEqual(['email', 'valter.ee@mangeta.com']);
        expect(state.calls.some((c) => String(c.args[0]).includes('raw_payload'))).toBe(false);
    });

    it('берёт только точный адрес', async () => {
        state.rows = [
            { number: '1', email: 'ivan_petrov@mail.ru' },
            { number: '2', email: 'ivanXpetrov@mail.ru' },
        ];
        const rows = await findOrdersByEmail('Ivan_Petrov@mail.ru', { columns: 'number' });
        expect(rows.map((r) => r.number)).toEqual(['1']);
    });

    it('сбой базы — ошибка, а не «заказов нет»', async () => {
        state.error = { message: 'canceling statement due to statement timeout' };
        await expect(findOrdersByEmail('valter.ee@mangeta.com', { columns: 'number' })).rejects.toThrow(/timeout/);
    });
});

describe('назначение по истории клиента', () => {
    it('известный клиент — менеджер последнего заказа', async () => {
        state.rows = [{ manager_id: 98, created_at: '2026-09-24', email: 'valter.ee@mangeta.com' }];
        await expect(findOwnerByEmail('valter.ee@mangeta.com')).resolves.toBe(98);
    });

    it('сбой базы не превращается в «новый клиент»', async () => {
        state.error = { message: 'canceling statement due to statement timeout' };
        await expect(findOwnerByEmail('valter.ee@mangeta.com')).rejects.toThrow();
    });
});
