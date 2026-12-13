/**
 * Роли продаж — без обращения к базе, годится и для браузера.
 *
 * «Менеджер по развитию клиентов» (`client_dev`, решение владельца
 * 13.12.2026) работает как менеджер ОП — свои клиенты, заказы, звонки,
 * письма, «Мой день», — но новые заявки ему не назначаются. Кто из карточек
 * менеджеров такой — lib/client-dev-managers.ts (там запрос к базе).
 */
import type { AppRole } from '@/lib/auth';

export const CLIENT_DEV_ROLE: AppRole = 'client_dev';

/** Роли, которые работают как менеджер продаж: свои клиенты, заказы, «Мой день». */
export function isSalesManagerRole(role: unknown): boolean {
    return role === 'manager' || role === CLIENT_DEV_ROLE;
}

export function isClientDevRole(role: unknown): boolean {
    return role === CLIENT_DEV_ROLE;
}
