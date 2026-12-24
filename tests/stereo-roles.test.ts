import { describe, expect, it, vi } from 'vitest';

vi.mock('@/utils/supabase', () => ({ supabase: {} }));
vi.mock('@/utils/openai', () => ({ getOpenAIClient: () => { throw new Error('ИИ в тесте не зовём'); } }));
vi.mock('@/lib/ai-usage', () => ({ recordAiUsage: vi.fn(), AiAgent: {} }));
vi.mock('@/lib/telphin', () => ({ getTelphinToken: vi.fn() }));
vi.mock('@/lib/telphin-storage', () => ({ syncRecordingToStorage: vi.fn() }));

import { channelByWords, channelHabit, channelPrior, hasOurWords, recordedLeg, splitByPauses } from '@/lib/stereo-roles';
import { buildTranscriptFromChannels } from '@/lib/transcribe';

// Плечи записи — из карточек звонков Телфина 14.12.2026, канал сотрудника сверен по записи.
const leg = (from: string, to: string, url = 'u') => ({ cdr: [{ from_username: from, to_username: to, storage_url: url }] });

describe('канал сотрудника по карточке Телфина', () => {
    it('входящий от клиента — сотрудник в канале 1', () => {
        expect(channelPrior(recordedLeg(leg('+79833271445', '12037*105'), 'u'))).toMatchObject({ channel: 1, sure: true });
    });
    it('исходящий из ОКК — обычно канал 1, но зависит от аппарата', () => {
        expect(channelPrior(recordedLeg(leg('79781310530', '+79781310530'), 'u'))).toMatchObject({ channel: 1, sure: false, outgoing: 'okk' });
    });
    it('перевод от коллеги — канал 0', () => {
        expect(channelPrior(recordedLeg(leg('12037*105', '12037*117'), 'u'))).toMatchObject({ channel: 0, sure: true });
    });
    it('перевод от Василисы (108) — сотрудник в канале 1', () => {
        expect(channelPrior(recordedLeg(leg('12037*108', '12037*105'), 'u'))).toMatchObject({ channel: 1, sure: true, fromBot: true });
    });
    it('входящий приняла Василиса (121) — наша сторона в канале 0', () => {
        expect(channelPrior(recordedLeg(leg('+79044921533', '12037*121'), 'u'))).toMatchObject({ channel: 0, sure: true });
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

describe('исходящий из ОКК: канал зависит от аппарата', () => {
    const seg = (channel: number, start: number, text: string) => ({ channel, start, text });
    const okk = { channel: 1 as const, sure: false, why: 'исходящий из ОКК', outgoing: 'okk' as const };

    it('сотрудник назвал ЗМК в канале 0 — он менеджер (Ярослав, 15.12.2026)', async () => {
        const t = await buildTranscriptFromChannels([
            seg(1, 0, 'Здравствуйте, вы позвонили в компанию.'),
            seg(0, 5, 'Добрый день, это компания ЗМК.'),
        ], okk);
        expect(t).toBe('Клиент: Здравствуйте, вы позвонили в компанию.\nМенеджер: Добрый день, это компания ЗМК.');
    });
    it('наших слов нет — берём канал из прошлых звонков добавочного', async () => {
        const t = await buildTranscriptFromChannels([seg(1, 0, 'Алло.'), seg(0, 1, 'Добрый день.')], { ...okk, habit: 0 });
        expect(t).toBe('Клиент: Алло.\nМенеджер: Добрый день.');
    });
    it('нет ни слов, ни прошлых звонков — обычный канал 1, без ИИ', async () => {
        const t = await buildTranscriptFromChannels([seg(0, 0, 'Алло.'), seg(1, 1, 'Добрый день.')], okk);
        expect(t).toBe('Клиент: Алло.\nМенеджер: Добрый день.');
    });
    it('привычный канал — только когда прошлые звонки согласны', () => {
        expect(channelHabit([0, 0, 0, 0, 1])).toBe(0);
        expect(channelHabit([1, 1])).toBe(1);
        expect(channelHabit([0])).toBeNull();
        expect(channelHabit([0, 1, 0, 1])).toBeNull();
    });
});

describe('реплики режутся по паузам', () => {
    const w = (start: number, end: number, word: string) => ({ start, end, word });

    it('ответы через паузу встают на свои места', async () => {
        const t = await buildTranscriptFromChannels([
            { channel: 0, start: 0, end: 12, text: 'Алло. Прямой. Пока нет.', words: [
                w(0, 0.5, ' Алло.'), w(5, 5.5, ' Прямой.'), w(11, 11.3, ' Пока'), w(11.3, 11.6, ' нет.'),
            ] },
            { channel: 1, start: 1, end: 10, text: 'Это ЗМК. Тендер? Бюджет есть?', words: [
                w(1, 1.5, ' Это'), w(1.5, 2, ' ЗМК.'), w(3.5, 4, ' Тендер?'), w(8, 8.5, ' Бюджет'), w(8.5, 9, ' есть?'),
            ] },
        ], { channel: 1, sure: true, why: 'звонит внешний номер' });
        expect(t).toBe('Клиент: Алло.\nМенеджер: Это ЗМК. Тендер?\nКлиент: Прямой.\nМенеджер: Бюджет есть?\nКлиент: Пока нет.');
    });
    it('без времени слов кусок остаётся целым', () => {
        expect(splitByPauses([{ channel: 0, start: 1, text: 'Алло. Да.' }])).toEqual([{ channel: 0, start: 1, text: 'Алло. Да.' }]);
    });
});

describe('перевод от Василисы', () => {
    const prior = { channel: 1 as const, sure: true, why: 'перевод от Василисы', fromBot: true };
    const seg = (channel: number, start: number, text: string) => ({ channel, start, text });
    const w = (start: number, end: number, word: string) => ({ start, end, word });

    it('объявление — наше, дальше в том же канале клиент (24.12.2026, 105)', async () => {
        const t = await buildTranscriptFromChannels([
            seg(0, 0, 'Звонок вашего клиента приняла Василиса. Клиент хочет поговорить. Соединяю.'),
            seg(1, 7, 'Здравствуйте, компания ЗМК.'),
            seg(0, 9, 'Привет. Нижний Новгород.'),
        ], prior);
        expect(t).toBe('Менеджер: Звонок вашего клиента приняла Василиса. Клиент хочет поговорить. Соединяю. Здравствуйте, компания ЗМК.\nКлиент: Привет. Нижний Новгород.');
    });
    it('слова клиента в одном куске с объявлением отрезаются по времени слов', async () => {
        const t = await buildTranscriptFromChannels([
            { channel: 0, start: 0, end: 9, text: 'Клиент хочет поговорить. Соединяю. Алло.', words: [
                w(0, 0.5, ' Клиент'), w(0.5, 1, ' хочет'), w(1, 1.5, ' поговорить.'), w(1.5, 2, ' Соединяю.'), w(8, 8.5, ' Алло.'),
            ] },
            seg(1, 5, 'Компания ЗМК.'),
        ], prior);
        expect(t).toBe('Менеджер: Клиент хочет поговорить. Соединяю. Компания ЗМК.\nКлиент: Алло.');
    });
    it('объявления в записи нет — канал 0 целиком клиент', async () => {
        const t = await buildTranscriptFromChannels([seg(1, 0, 'Компания ЗМК, добрый день.'), seg(0, 3, 'Екатерина, добрый день.')], prior);
        expect(t).toBe('Менеджер: Компания ЗМК, добрый день.\nКлиент: Екатерина, добрый день.');
    });
    it('объявление оборвалось до «Соединяю»', async () => {
        const t = await buildTranscriptFromChannels([seg(0, 0, 'Клиент с пропущенного звонка.'), seg(1, 3, 'ЗМК, добрый день.')], prior);
        expect(t).toBe('Менеджер: Клиент с пропущенного звонка. ЗМК, добрый день.');
    });
    it('проверочный звонок: говорит сама Василиса', async () => {
        const t = await buildTranscriptFromChannels([seg(0, 0, 'Здравствуйте, меня зовут Василиса.'), seg(1, 3, 'Нужен шкаф.')], prior);
        expect(t).toBe('Менеджер: Здравствуйте, меня зовут Василиса.\nКлиент: Нужен шкаф.');
    });
});
