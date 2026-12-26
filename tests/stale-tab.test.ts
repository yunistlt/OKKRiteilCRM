import { describe, expect, it } from 'vitest';
import { shouldReloadStaleTab } from '@/lib/stale-tab';

const base = { pageBuild: 'aaa1111', serverBuild: 'bbb2222', planRead: false, hasDraft: false, triedBuild: null };

describe('старая вкладка после выкатки', () => {
    it('вчерашняя вкладка, план не прочитан — обновляем', () => {
        expect(shouldReloadStaleTab(base)).toBe(true);
    });
    it('та же сборка — не трогаем', () => {
        expect(shouldReloadStaleTab({ ...base, serverBuild: 'aaa1111' })).toBe(false);
    });
    it('план прочитан, идёт работа с заказом — не трогаем', () => {
        expect(shouldReloadStaleTab({ ...base, planRead: true })).toBe(false);
    });
    it('в ответе нет плана (выбор менеджера, тренировка) — не трогаем', () => {
        expect(shouldReloadStaleTab({ ...base, planRead: undefined })).toBe(false);
    });
    it('отмечены заказы или набран текст — не трогаем', () => {
        expect(shouldReloadStaleTab({ ...base, hasDraft: true })).toBe(false);
    });
    it('для этой сборки уже обновлялись — по кругу не крутимся', () => {
        expect(shouldReloadStaleTab({ ...base, triedBuild: 'bbb2222' })).toBe(false);
    });
    it('вышла ещё одна сборка — обновляем снова', () => {
        expect(shouldReloadStaleTab({ ...base, triedBuild: 'ccc3333' })).toBe(true);
    });
    it('номер сборки неизвестен — не трогаем', () => {
        expect(shouldReloadStaleTab({ ...base, pageBuild: '' })).toBe(false);
        expect(shouldReloadStaleTab({ ...base, serverBuild: undefined })).toBe(false);
        expect(shouldReloadStaleTab({ ...base, serverBuild: '' })).toBe(false);
    });
});
