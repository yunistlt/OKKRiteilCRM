import { supabase } from '@/utils/supabase';

/**
 * Подпись в письме клиенту: кто пишет и как с ним связаться.
 *
 * Просьба менеджеров 08.10.2026: «можно сюда добавить наши контактные данные и
 * менеджера?» — письма уходили за подписью «отдел продаж ЗМК», и клиенту было
 * некуда перезвонить и непонятно, с кем он говорил.
 *
 * Собирается в одном месте, потому что письма уходят из трёх: ответ в переписку
 * по заказу, письмо по шаблону и массовая рассылка по выбранным заказам. Раньше
 * подпись была только в первом.
 *
 * Имя и добавочный — из справочника менеджеров (закон «имена из RetailCRM»),
 * телефон и сайт компании — здесь, одной строкой на всю систему. Здесь же
 * кнопка «Посмотрите наш каталог продукции»: она должна быть в каждом письме.
 */
const COMPANY_PHONE = '+7 (499) 350-44-90';
const COMPANY_SITE = 'https://zmktlt.ru';
const COMPANY_NAME = 'Завод металлических конструкций';
/** Общий ящик компании: письма уходят с него, туда же приходят ответы. */
const COMPANY_EMAIL = 'rop@zmktlt.ru';
/**
 * Каталог продукции — кнопкой в каждом письме (требование владельца
 * 09.10.2026). Ссылка постоянная: заменили файл в карточке юрлица, и письма,
 * ушедшие месяц назад, ведут на свежий каталог.
 *
 * Живёт здесь, а не в шаблонах: писем одиннадцать шаблонов, семь из них пишет
 * модель — в них кнопку не впишешь, и каждый новый шаблон пришлось бы
 * вспоминать. Подпись приклеивается ко всем письмам одинаково, значит и
 * кнопка тоже.
 */
const CATALOG_URL = `${(process.env.NEXT_PUBLIC_APP_URL || 'https://okk.zmksoft.com').replace(/\/+$/, '')}/katalog`;
const CATALOG_LABEL = 'ПОСМОТРИТЕ НАШ КАТАЛОГ ПРОДУКЦИИ';

/** Кнопка каталога: в письме — настоящей кнопкой, в простом тексте — строкой. */
export const catalogButtonHtml = `<a href="${CATALOG_URL}" `
    + 'style="display:inline-block;padding:10px 18px;background:#1d4ed8;color:#ffffff;'
    + 'font-weight:700;font-size:13px;letter-spacing:.3px;text-decoration:none">'
    + `${CATALOG_LABEL}</a>`;
const catalogLineText = `${CATALOG_LABEL}: ${CATALOG_URL}`;

/**
 * Каталог по умолчанию (владелец 15.12.2026: «каталог должен быть во всех
 * письмах»). Стоит в самой отправке: забыли в тексте — ОКК добавит сама, уже
 * есть — второй не ставим. Каталог из процитированного старого письма не в счёт.
 */
export function withCatalog(html: string): string {
    const own = html
        .replace(/<blockquote[\s\S]*<\/blockquote>/gi, '')
        // Форма ответа цитирует строками «> текст».
        .split(/<br\s*\/?>|<\/?p[^>]*>|\n/i)
        .filter((line) => !/^\s*(&gt;|>)/.test(line))
        .join('\n');
    if (own.includes('/katalog')) return html;
    return `${html.trimEnd()}<br><br>${catalogButtonHtml}`;
}

export type Signature = { text: string; html: string };

/**
 * Подпись того, КТО ПИШЕТ письмо, а не того, за кем закреплён заказ.
 *
 * Логист отвечает по заказу менеджера продаж — под письмом должен стоять
 * логист. Раньше подпись бралась по менеджеру заказа, и клиент звонил по
 * вопросам логистики менеджеру ОП (жалоба Евгении Матвеевой 19.10.2026).
 *
 * Если человек в справочнике менеджеров не числится (роль без карточки),
 * подписываемся менеджером заказа — лучше так, чем письмо без подписи.
 */
export async function senderSignature(
    sessionManagerId: number | null | undefined,
    orderManagerId: number | null | undefined,
): Promise<Signature | null> {
    return (await managerSignature(sessionManagerId)) ?? (await managerSignature(orderManagerId));
}

export async function managerSignature(managerId: number | null | undefined): Promise<Signature | null> {
    if (managerId == null) return null;

    const { data } = await supabase
        .from('managers')
        .select('first_name, last_name, telphin_extension')
        .eq('id', managerId)
        .maybeSingle();

    const name = [data?.last_name, data?.first_name].filter(Boolean).join(' ').trim();
    if (!name) return null;

    const extension = data?.telphin_extension ? String(data.telphin_extension).trim() : '';
    // Добавочный пишем словом, а не цифрой в скобках: клиент должен понять, что
    // набрать после ответа автоответчика.
    const phone = extension ? `${COMPANY_PHONE}, добавочный ${extension}` : COMPANY_PHONE;

    /**
     * Должности в подписи нет (решение владельца 20.10.2026).
     *
     * Раньше под каждым письмом стояло «Менеджер отдела продаж» — у всех, кто
     * бы его ни писал. Письмо логиста уходило за подписью менеджера ОП, и
     * клиенты потом звонили по вопросам логистики менеджерам продаж (жалоба
     * Евгении Матвеевой 19.10.2026). Должности в справочнике нет, выдумывать
     * её нельзя — строку убрали.
     */
    const lines = [
        'С уважением,',
        name,
        COMPANY_NAME,
        phone,
        COMPANY_EMAIL,
        COMPANY_SITE,
    ];

    return {
        text: `${catalogLineText}\n\n${lines.join('\n')}`,
        html: `${catalogButtonHtml}<br><br>${lines.map((l, i) => (i === 1 ? `<strong>${l}</strong>` : l)).join('<br>')}`,
    };
}

/** Подпись Василисы: добавочного у неё нет, ответ на письмо разбирает автоприём почты. */
export function vasilisaSignature(): Signature {
    const lines = ['С уважением,', 'Василиса', COMPANY_NAME, COMPANY_PHONE, COMPANY_EMAIL, COMPANY_SITE];
    return {
        text: `${catalogLineText}\n\n${lines.join('\n')}`,
        html: `${catalogButtonHtml}<br><br>${lines.map((l, i) => (i === 1 ? `<strong>${l}</strong>` : l)).join('<br>')}`,
    };
}

/**
 * Приклеить подпись к готовому письму.
 *
 * Если модель или шаблон уже закончили текст своим «С уважением…», этот хвост
 * срезаем: двух подписей в письме быть не должно.
 */
export function withSignature(body: string | undefined, signature: Signature | null, asHtml: boolean): string {
    const text = String(body ?? '');

    // Менеджер не определился (письмо робота, заказ без ответственного) —
    // подписи нет, но каталог в письме должен быть всё равно.
    if (!signature) {
        const catalog = asHtml ? catalogButtonHtml : catalogLineText;
        return asHtml ? `${text.trimEnd()}<br><br>${catalog}` : `${text.trimEnd()}\n\n${catalog}`;
    }

    const cut = text.search(/С уважением[,\s]/i);
    const head = (cut >= 0 ? text.slice(0, cut) : text).trimEnd();

    return asHtml
        ? `${head}<br><br>${signature.html}`
        : `${head}\n\n${signature.text}`;
}
