import { describe, expect, it, vi } from 'vitest';

vi.mock('@/utils/supabase', () => ({ supabase: {} }));
vi.mock('@/utils/openai', () => ({ getOpenAIClient: () => { throw new Error('ИИ в тесте не зовём'); } }));
vi.mock('@/lib/ai-usage', () => ({ recordAiUsage: vi.fn(), AiAgent: {} }));
vi.mock('@/lib/telphin', () => ({ getTelphinToken: vi.fn() }));
vi.mock('@/lib/telphin-storage', () => ({ syncRecordingToStorage: vi.fn() }));

import { channelByWords, channelPrior, hasOurWords, recordedLeg } from '@/lib/stereo-roles';
import { buildTranscriptFromChannels } from '@/lib/transcribe';

// Плечи записи — из карточек звонков Телфина 14.12.2026, канал сотрудника сверен по записи.
const leg = (from: string, to: string, url = 'u') => ({ cdr: [{ from_username: from, to_username: to, storage_url: url }] });

describe('канал сотрудника по карточке Телфина', () => {
    it('входящий от клиента — сотрудник в канале 1', () => {
        expect(channelPrior(recordedLeg(leg('+79833271445', '12037*105'), 'u'))).toMatchObject({ channel: 1, sure: true });
    });
    it('перезвон из ОКК (Телфин набирает клиента) — канал 1', () => {
        expect(channelPrior(recordedLeg(leg('79781310530', '+79781310530'), 'u'))).toMatchObject({ channel: 1, sure: true });
    });
    it('перевод от коллеги — канал 0', () => {
        expect(channelPrior(recordedLeg(leg('12037*105', '12037*117'), 'u'))).toMatchObject({ channel: 0, sure: true });
    });
    it('прямой исходящий с телефона — не уверены', () => {
        expect(channelPrior(recordedLeg(leg('12037*108', '79061021034'), 'u'))).toMatchObject({ sure: false });
    });
    it('плечо ищется по ссылке на запись среди нескольких', () => {
        const payload = { cdr: [
            { from_username: '+7999', to_username: '74993504490', storage_url: null },
            { from_username: '12037*105', to_username: '12037*117', storage_url: 'B' },
            { from_username: '+7999', to_username: '12037*105', storage_url: 'A' },
        ] };
        expect(recordedLeg(payload, 'A')?.to_username).toBe('12037*105');
    });
    it('нет карточки — решаем по тексту', () => {
        expect(channelPrior(recordedLeg(null, 'u'))).toBeNull();
    });
});

describe('наши слова', () => {
    it.each([
        'Добрый день, компания ЗМК, меня зовут Василиса',
        'Компания «ЖМК» Екатерина, здравствуйте',
        'Компания «Зенка Ирина». Добрый день',
        'Это Евгения, завод металлических конструкций',
    ])('находит: %s', (t) => expect(hasOurWords(t)).toBe(true));
    it.each([
        'Вы позвонили в компанию SmartSnap. Наберите добавочный в тоновом режиме',
        'Алло, здравствуйте, МегаСити.',
        'Змей Горыныч',
    ])('не находит: %s', (t) => expect(hasOurWords(t)).toBe(false));
    it('автоответчик клиента в канале 1, Василиса в 0', () => {
        expect(channelByWords('Добрый день, компания ЗМК, меня зовут Василиса', 'Вы позвонили в компанию SmartSnap')).toBe(0);
    });
});

describe('транскрипт по каналам', () => {
    const seg = (channel: number, start: number, text: string) => ({ channel, start, text });

    it('исходящий Василисы: автоответчик клиента не становится менеджером', async () => {
        const t = await buildTranscriptFromChannels([
            seg(0, 0.3, 'Добрый день, компания ЗМК, меня зовут Василиса, вы звонили нам.'),
            seg(1, 5, 'Вы позвонили в компанию SmartSnap. Наберите добавочный.'),
            seg(0, 13, 'Ой, извините, значит, ошибка.'),
        ], { channel: 1, sure: false, why: 'исходящий с телефона' });
        expect(t).toBe('Менеджер: Добрый день, компания ЗМК, меня зовут Василиса, вы звонили нам.\nКлиент: Вы позвонили в компанию SmartSnap. Наберите добавочный.\nМенеджер: Ой, извините, значит, ошибка.');
    });

    it('один канал пуст (клиент сказал только «Алло») — весь текст Василисе', async () => {
        const t = await buildTranscriptFromChannels([
            seg(0, 0.3, 'Добрый день. Компания ЗМК. Меня зовут Василиса. Вы звонили нам. Слушаю вас.'),
            seg(0, 13, 'Да, здравствуйте. Чем могу помочь?'),
        ], { channel: 1, sure: false, why: 'исходящий с телефона' });
        expect(t).toBe('Менеджер: Добрый день. Компания ЗМК. Меня зовут Василиса. Вы звонили нам. Слушаю вас. Да, здравствуйте. Чем могу помочь?');
    });

    it('входящий: канал по карточке, даже если клиент называет ЗМК', async () => {
        const t = await buildTranscriptFromChannels([
            seg(1, 0, 'ЖМК, добрый день.'),
            seg(0, 2, 'Да, да. ЗМК, правильно. По поводу запчастей.'),
        ], { channel: 1, sure: true, why: 'звонит внешний номер' });
        expect(t).toBe('Менеджер: ЖМК, добрый день.\nКлиент: Да, да. ЗМК, правильно. По поводу запчастей.');
    });

    it('один канал пуст и не понять, чей он — моно-разбор', async () => {
        const t = await buildTranscriptFromChannels([seg(1, 0, 'Алло, слушаю.')], { channel: 1, sure: false, why: 'исходящий с телефона' });
        expect(t).toBeNull();
    });
});
