import { describe, it, expect } from 'vitest';
import { clientDevCallOnlyFromClient, clientDevOrderReadOnly } from '@/lib/own-crm/client-dev-guard';

/** Владелец 15.12.2026: Ярослав работает с клиентом — заказ только просмотр, звонок только из карточки клиента. */
const dev = { user: { role: 'client_dev', retail_crm_manager_id: 139 } };
const op = { user: { role: 'manager', retail_crm_manager_id: 10 } };

describe('менеджер развития: заказ — только просмотр', () => {
    it('запись в любой заказ — отказ', () => {
        expect(clientDevOrderReadOnly(dev)?.status).toBe(403);
    });
    it('менеджера ОП запрет не касается', () => {
        expect(clientDevOrderReadOnly(op)).toBeNull();
    });
});

describe('менеджер развития: звонок — только из карточки клиента', () => {
    it('из карточки клиента — можно', () => {
        expect(clientDevCallOnlyFromClient(dev, { clientId: 43091 })).toBeNull();
    });
    it('из заказа, даже с клиентом, — отказ', () => {
        expect(clientDevCallOnlyFromClient(dev, { orderId: 40615 })?.status).toBe(403);
        expect(clientDevCallOnlyFromClient(dev, { orderId: 40615, clientId: 43091 })?.status).toBe(403);
    });
    it('с панели «Телефон» и из реестра звонков — отказ', () => {
        expect(clientDevCallOnlyFromClient(dev, {})?.status).toBe(403);
    });
    it('менеджер ОП звонит откуда угодно', () => {
        expect(clientDevCallOnlyFromClient(op, { orderId: 1 })).toBeNull();
    });
});
