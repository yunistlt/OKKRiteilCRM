/**
 * Реквизиты заказчика: принадлежат КЛИЕНТУ, в заказ подтягиваются.
 *
 * Решение владельца 02.10.2026: «реквизиты заказчика не могут быть атрибутом
 * заказа, это атрибуты заказчика; в заказ они подтягиваются из карточки
 * клиента». RetailCRM держит их на заказе — поэтому старые реквизиты мы оттуда
 * и забираем (`fromOrderNumber`), но дальше живут они у клиента.
 *
 * Живут в таблице клиентов (`clients`): она у нас уже есть и синкается с
 * RetailCRM. Часть колонок оттуда и приехала (`company_name`, `inn`, `kpp`,
 * `contragent_type`), остальные добавлены именами RetailCRM
 * (`legalName`, `bank`, `bankAccount`, `BIK`, `corrAccount`, `legalAddress`,
 * `OGRN`, `OGRNIP`, `bankAddress`). Отдельной таблицы нет намеренно: одна
 * сущность — одна таблица. Синхронизация реквизиты больше не стирает —
 * `upsert_clients` дополняет их через COALESCE (миграция
 * `20261002_client_requisites_in_clients.sql`).
 */
import { supabase } from '@/utils/supabase';
import { writeClientHistory } from '@/lib/own-crm/client-history';
import { sameCompany } from '@/lib/own-crm/same-company';
import { hasValidInn } from '@/lib/own-crm/inn-gate';

export type Requisites = {
    contragentType: string | null;
    /** Сокращённое название: ООО «БРМЗ». */
    legalName: string | null;
    /**
     * Полное наименование: «Общество с ограниченной ответственностью
     * „Благовещенский Ремонтно-Механический Завод"». Нужно в договорах и
     * счетах, где сокращённого мало (просьба Лены Парфёновой 05.10.2026).
     */
    fullName: string | null;
    /**
     * Кто подписывает договор со стороны клиента и на каком основании.
     * «в лице генерального директора Иванова И. И., действующего на основании
     * Устава» — без этих трёх полей договор не составить (просьба Лены
     * Парфёновой 05.10.2026).
     */
    signerName: string | null;
    signerTitle: string | null;
    signerBasis: string | null;
    inn: string | null;
    kpp: string | null;
    ogrn: string | null;
    ogrnip: string | null;
    legalAddress: string | null;
    bank: string | null;
    bankAccount: string | null;
    bik: string | null;
    corrAccount: string | null;
    bankAddress: string | null;
};

export type ClientRequisitesCard = Requisites & {
    /** Откуда взяты: карточка клиента или последний заказ с реквизитами. */
    source: 'client' | 'order' | 'none';
    /** Номер заказа, если реквизиты ещё не перенесены в карточку. */
    fromOrderNumber: string | null;
    updatedAt: string | null;
    updatedBy: string | null;
};

/**
 * ИНН уже стоит в другой карточке. Отдельный тип ошибки, а не текст: карточка
 * по нему показывает кнопку «Объединить» — решает человек, а не программа.
 */
export class DuplicateInnError extends Error {
    constructor(message: string, readonly otherClientId: string, readonly otherClientName: string | null) {
        super(message);
        this.name = 'DuplicateInnError';
    }
}

/**
 * ИНН клиента, по которому уже прошли оплаты, менять нельзя.
 *
 * Решение владельца 14.10.2026. ИНН — это и есть клиент: по нему считаются его
 * покупки и признак «постоянный», от которого зависит ставка менеджера. Если
 * ИНН в карточке подменить, оплаченные заказы бесшумно уедут к другому клиенту,
 * а на старом месте пропадут. Разбор 14.10.2026: карточка 2699 за годы сменила
 * ИНН трижды (7327050877, 1655489507, 166017952539), и заказы трёх разных
 * юрлиц считались покупками одного — у «Сталкера» выходило 5 покупок вместо
 * трёх. Всего так слиплось 349 клиентов.
 *
 * Новое юрлицо — это новая карточка, а не правка старой.
 */
export class InnLockedError extends Error {
    constructor(message: string, readonly paidOrders: string[]) {
        super(message);
        this.name = 'InnLockedError';
    }
}

const EMPTY: Requisites = {
    contragentType: null, legalName: null, fullName: null,
    signerName: null, signerTitle: null, signerBasis: null, inn: null, kpp: null, ogrn: null, ogrnip: null,
    legalAddress: null, bank: null, bankAccount: null, bik: null, corrAccount: null, bankAddress: null,
};

const text = (value: unknown): string | null => {
    const result = String(value ?? '').trim();
    return result || null;
};

/** Реквизиты из заказа (формат RetailCRM `contragent`) в наши поля. */
export function fromOrderContragent(contragent: any): Requisites {
    const c = contragent || {};
    return {
        contragentType: text(c.contragentType),
        legalName: text(c.legalName),
        // В заказе RetailCRM полного наименования и подписанта нет — они
        // только в карточке клиента.
        fullName: null,
        signerName: null,
        signerTitle: null,
        signerBasis: null,
        inn: text(c.INN),
        kpp: text(c.KPP),
        ogrn: text(c.OGRN),
        ogrnip: text(c.OGRNIP),
        legalAddress: text(c.legalAddress),
        bank: text(c.bank),
        bankAccount: text(c.bankAccount),
        bik: text(c.BIK),
        corrAccount: text(c.corrAccount),
        bankAddress: text(c.bankAddress),
    };
}

/** Наши поля обратно в формат RetailCRM — его ждут заказ, счёт и КП. */
export function toOrderContragent(requisites: Partial<Requisites>): Record<string, string> {
    const map: Array<[keyof Requisites, string]> = [
        ['contragentType', 'contragentType'],
        ['legalName', 'legalName'],
        ['inn', 'INN'],
        ['kpp', 'KPP'],
        ['ogrn', 'OGRN'],
        ['ogrnip', 'OGRNIP'],
        ['legalAddress', 'legalAddress'],
        ['bank', 'bank'],
        ['bankAccount', 'bankAccount'],
        ['bik', 'BIK'],
        ['corrAccount', 'corrAccount'],
        ['bankAddress', 'bankAddress'],
    ];

    const out: Record<string, string> = {};
    for (const [ours, theirs] of map) {
        const value = text((requisites as any)[ours]);
        if (value) out[theirs] = value;
    }
    return out;
}

function rowToRequisites(row: any): Requisites {
    return {
        contragentType: text(row.contragent_type),
        legalName: text(row.legalName) || text(row.company_name),
        fullName: text(row.full_name),
        signerName: text(row.signer_name),
        signerTitle: text(row.signer_title),
        signerBasis: text(row.signer_basis),
        inn: text(row.inn),
        kpp: text(row.kpp),
        ogrn: text(row.OGRN),
        ogrnip: text(row.OGRNIP),
        legalAddress: text(row.legalAddress),
        bank: text(row.bank),
        bankAccount: text(row.bankAccount),
        bik: text(row.BIK),
        corrAccount: text(row.corrAccount),
        bankAddress: text(row.bankAddress),
    };
}

const CLIENT_COLUMNS =
    'contragent_type, company_name, full_name, signer_name, signer_title, signer_basis, inn, kpp, "legalName", "legalAddress", "bank", "bankAccount", "BIK", "corrAccount", "bankAddress", "OGRN", "OGRNIP", requisites_updated_at, requisites_updated_by';

/** Есть ли в карточке хоть что-то, кроме пустоты. */
function filled(requisites: Requisites): boolean {
    return Object.values(requisites).some((value) => Boolean(value));
}

/**
 * Реквизиты клиента из его карточки. Пока их там нет — показываем те, что
 * лежат в последнем заказе, и честно говорим, откуда они (закон «цифры
 * раскладываются»).
 */
export async function loadClientRequisites(clientId: number | string): Promise<ClientRequisitesCard> {
    const id = String(clientId ?? '').trim();
    if (!id) return { ...EMPTY, source: 'none', fromOrderNumber: null, updatedAt: null, updatedBy: null };

    const { data: card } = await supabase
        .from('clients')
        .select(CLIENT_COLUMNS)
        .eq('id', id)
        .maybeSingle();

    const fromCard = card ? rowToRequisites(card) : { ...EMPTY };

    // Банковские реквизиты в карточке — признак того, что их вносил человек:
    // из RetailCRM приезжают только название, ИНН, КПП и тип.
    const ownEntry = Boolean((card as any)?.requisites_updated_at) || Boolean(fromCard.bankAccount || fromCard.bank);

    if (ownEntry && filled(fromCard)) {
        return {
            ...fromCard,
            source: 'client',
            fromOrderNumber: null,
            updatedAt: (card as any)?.requisites_updated_at ?? null,
            updatedBy: (card as any)?.requisites_updated_by ?? null,
        };
    }

    const { data: orders } = await supabase
        .from('orders')
        .select('number, "contragent"')
        .filter('customer->>id', 'eq', id)
        .not('contragent->>INN', 'is', null)
        .order('createdAt', { ascending: false })
        .limit(1);

    const last = (orders || [])[0] as any;
    if (last?.contragent) {
        const fromOrder = fromOrderContragent(last.contragent);
        // Карточка главнее в том, что в ней есть: заказ только дополняет.
        return {
            contragentType: fromCard.contragentType || fromOrder.contragentType,
            legalName: fromCard.legalName || fromOrder.legalName,
            fullName: fromCard.fullName,
            signerName: fromCard.signerName,
            signerTitle: fromCard.signerTitle,
            signerBasis: fromCard.signerBasis,
            inn: fromCard.inn || fromOrder.inn,
            kpp: fromCard.kpp || fromOrder.kpp,
            ogrn: fromCard.ogrn || fromOrder.ogrn,
            ogrnip: fromCard.ogrnip || fromOrder.ogrnip,
            legalAddress: fromCard.legalAddress || fromOrder.legalAddress,
            bank: fromCard.bank || fromOrder.bank,
            bankAccount: fromCard.bankAccount || fromOrder.bankAccount,
            bik: fromCard.bik || fromOrder.bik,
            corrAccount: fromCard.corrAccount || fromOrder.corrAccount,
            bankAddress: fromCard.bankAddress || fromOrder.bankAddress,
            source: 'order',
            fromOrderNumber: text(last.number),
            updatedAt: null,
            updatedBy: null,
        };
    }

    return {
        ...fromCard,
        source: filled(fromCard) ? 'client' : 'none',
        fromOrderNumber: null,
        updatedAt: (card as any)?.requisites_updated_at ?? null,
        updatedBy: (card as any)?.requisites_updated_by ?? null,
    };
}

/** Сохранить реквизиты в карточке клиента. */
/** Только цифры: ИНН пишут и с пробелами, и с префиксом. */
const innDigits = (value: unknown): string | null => {
    const digits = String(value ?? '').replace(/\D/g, '');
    return digits || null;
};

/**
 * Заперт ли ИНН этого клиента оплатами — и если да, какими заказами.
 *
 * Запрет только на ИНН: банк, адрес, подписант и прочее меняются свободно
 * (уточнение владельца 14.10.2026). Поэтому проверка ничего не прерывает — она
 * лишь отвечает, можно ли трогать ИНН; остальные поля сохраняются как обычно.
 *
 * Заполнение пустого ИНН и повтор того же значения проходят: это не смена
 * клиента.
 */
async function innLockedBy(clientId: number, requisites: Partial<Requisites>): Promise<string[] | null> {
    if (requisites.inn === undefined) return null;

    const { data: current } = await supabase.from('clients').select('inn').eq('id', clientId).maybeSingle();
    const was = innDigits((current as any)?.inn);
    const becomes = innDigits(requisites.inn);
    if (!was || was === becomes) return null;

    const { data: orders } = await supabase
        .from('orders')
        .select('id, number')
        .eq('customer_id', clientId);

    const ids = ((orders as any[]) ?? []).map((o) => Number(o.id)).filter(Number.isFinite);
    if (!ids.length) return null;

    const { data: payments } = await supabase
        .from('order_payments')
        .select('order_id')
        .in('order_id', ids)
        .in('status', ['paid', 'check-off-full'])
        .gt('amount', 0);

    const paidIds = new Set(((payments as any[]) ?? []).map((p) => Number(p.order_id)));
    if (!paidIds.size) return null;

    return ((orders as any[]) ?? [])
        .filter((o) => paidIds.has(Number(o.id)))
        .map((o) => String(o.number))
        .sort();
}

/** Словами: почему ИНН не сохранился и что делать вместо этого. */
function innLockedMessage(was: string, paidOrders: string[]): string {
    const list = paidOrders.slice(0, 5).join(', ')
        + (paidOrders.length > 5 ? ` и ещё ${paidOrders.length - 5}` : '');
    return `ИНН ${was} менять нельзя: по этому клиенту уже прошли оплаты — ${list}. `
        + 'По ИНН считаются покупки клиента и признак «постоянный», от него зависит ставка менеджера: '
        + 'сменить ИНН значит увести оплаченные заказы к другому клиенту. '
        + 'Если это другое юридическое лицо — заведите ему свою карточку. '
        + 'Остальные реквизиты сохранены.';
}


/** Человеческие названия полей реквизитов — для истории карточки. */
const REQUISITE_LABELS: Record<string, string> = {
    contragent_type: 'Тип контрагента',
    legalName: 'Юридическое название',
    full_name: 'Полное наименование',
    signer_name: 'Подписант договора',
    signer_title: 'Должность подписанта',
    signer_basis: 'Основание подписи',
    inn: 'ИНН',
    kpp: 'КПП',
    OGRN: 'ОГРН',
    OGRNIP: 'ОГРНИП',
    legalAddress: 'Юридический адрес',
    bank: 'Банк',
    bankAccount: 'Расчётный счёт',
    BIK: 'БИК',
    corrAccount: 'Корреспондентский счёт',
    bankAddress: 'Адрес банка',
    company_name: 'Название клиента',
};

/** Что изменилось в реквизитах — записью в историю карточки (решение владельца 22.10.2026). */
async function logRequisiteChanges(
    id: number,
    row: Record<string, unknown>,
    before: Record<string, any> | null,
    actor?: string | null,
): Promise<void> {
    const entries = Object.entries(row)
        .filter(([column]) => REQUISITE_LABELS[column])
        .map(([column, value]) => ({
            field: REQUISITE_LABELS[column],
            oldValue: before?.[column] ?? null,
            newValue: (value as string) ?? null,
        }));
    await writeClientHistory(id, entries, { name: text(actor) });
}

export async function saveClientRequisites(
    clientId: number | string,
    requisites: Partial<Requisites>,
    actor?: string | null,
): Promise<void> {
    const id = Number(clientId);
    if (!Number.isFinite(id)) throw new Error('Не понял, какому клиенту сохранять реквизиты');

    /**
     * Пишем ТОЛЬКО то, что прислали.
     *
     * Раньше сохранялись все поля разом — тем снимком, которым форма
     * открылась. Если за время правки данные менялись (второй человек, перенос
     * из заказа, слияние карточек), сохранение затирало их пустотой: у ООО
     * «УАС» так пропал ОГРН, а до того — банковские реквизиты (жалобы Евгении
     * Матвеевой 09.10.2026). Теперь поле, которого в запросе нет, остаётся в
     * базе нетронутым.
     *
     * Пустая строка — это осознанная очистка поля человеком, она проходит.
     */
    const columns: Array<[keyof Requisites, string]> = [
        ['contragentType', 'contragent_type'],
        ['legalName', 'legalName'],
        ['fullName', 'full_name'],
        ['signerName', 'signer_name'],
        ['signerTitle', 'signer_title'],
        ['signerBasis', 'signer_basis'],
        ['inn', 'inn'],
        ['kpp', 'kpp'],
        ['ogrn', 'OGRN'],
        ['ogrnip', 'OGRNIP'],
        ['legalAddress', 'legalAddress'],
        ['bank', 'bank'],
        ['bankAccount', 'bankAccount'],
        ['bik', 'BIK'],
        ['corrAccount', 'corrAccount'],
        ['bankAddress', 'bankAddress'],
    ];

    // ИНН заперт оплатами — его из правки убираем, остальное сохраняем, а
    // человеку потом объясняем словами (уточнение владельца 14.10.2026).
    const lockedBy = await innLockedBy(id, requisites);
    let lockedInn: string | null = null;
    if (lockedBy) {
        const { data: current } = await supabase.from('clients').select('inn').eq('id', id).maybeSingle();
        lockedInn = innDigits((current as any)?.inn);
        requisites = { ...requisites };
        delete requisites.inn;
    }

    const row: Record<string, unknown> = {
        requisites_updated_by: text(actor),
        requisites_updated_at: new Date().toISOString(),
    };

    for (const [field, column] of columns) {
        if (requisites[field] === undefined) continue;
        row[column] = text(requisites[field]);
    }

    // `company_name` приезжает из RetailCRM и показывается в списке клиентов:
    // держим его в согласии с юридическим названием, если его внесли.
    if (text(requisites.legalName)) row.company_name = text(requisites.legalName);

    // Кроме служебных отметок ничего не прислали — сохранять нечего.
    if (Object.keys(row).length <= 2) {
        if (lockedBy && lockedInn) throw new InnLockedError(innLockedMessage(lockedInn, lockedBy), lockedBy);
        return;
    }

    // Что было до правки — для истории карточки.
    const { data: before } = await supabase
        .from('clients')
        .select(Object.keys(row).filter((column) => REQUISITE_LABELS[column]).map((c) => `"${c}"`).join(', ') || 'id')
        .eq('id', id)
        .maybeSingle();

    const { error } = await supabase.from('clients').update(row).eq('id', id);
    if (!error) {
        await logRequisiteChanges(id, row, (before as any) ?? null, actor);
        if (lockedBy && lockedInn) throw new InnLockedError(innLockedMessage(lockedInn, lockedBy), lockedBy);
        return;
    }

    /**
     * ИНН уже стоит в другой карточке.
     *
     * Такой ИНН запрещён уникальным индексом `clients_inn_unique` (09.10.2026:
     * «по ИНН запретить дубли просто»). Но человеку в этот момент нужно
     * выставить счёт, а не разбираться с дублями: сохраняем всё остальное и
     * говорим словами, в какой карточке этот ИНН уже стоит. База отдаёт
     * техническую фразу про индекс — её показывать нельзя.
     */
    if (String(error.code) === '23505' && String(error.message).includes('inn')) {
        const inn = text(requisites.inn);
        const { data: other } = await supabase
            .from('clients')
            .select('id, company_name')
            .eq('inn', inn)
            .is('merged_into', null)
            .maybeSingle();

        delete row.inn;
        const retry = Object.keys(row).length > 2
            ? await supabase.from('clients').update(row).eq('id', id)
            : { error: null };
        if (!retry.error) await logRequisiteChanges(id, row, (before as any) ?? null, actor);

        const where = other
            ? `он уже стоит в карточке №${(other as any).id} — ${(other as any).company_name || 'без названия'}`
            : 'он уже стоит в другой карточке';

        throw new DuplicateInnError(
            `ИНН ${inn} не сохранён: ${where}. Это одна и та же компания двумя карточками. `
            + `Остальные реквизиты${retry.error ? ' сохранить не удалось' : ' сохранены'}.`,
            other ? String((other as any).id) : '',
            other ? ((other as any).company_name ?? null) : null,
        );
    }

    throw new Error(`Не удалось сохранить реквизиты: ${error.message}`);
}

/**
 * Перенести в карточку клиента реквизиты, которые карточка показывает из заказа.
 *
 * Карточка без своих реквизитов показывает их из последнего заказа клиента
 * (`loadClientRequisites`, `source: 'order'`). Человек видит ИНН и считает
 * карточку заполненной, а ворота сохранения заказа (ЗАКОН 10.12.2026) смотрят
 * только `clients.inn` — и отвечают «в карточке нет ИНН». Так 11.12.2026
 * Елена Парфёнова не могла сохранить заказ №54010: ИНН ООО «Проектинтертехника»
 * на экране был, в карточке — нет. Таких карточек 3 233.
 *
 * Сохранение заказа человеком — то же «Править → Сохранить», к которому
 * зовёт подсказка под реквизитами: переносим поля, которых в карточке нет,
 * от имени этого человека, с записью в историю карточки.
 *
 * Не переносим, если юрлицо в заказе другое (случай «Росхимзащиты» 05.10.2026)
 * или ИНН уже стоит в другой карточке — тогда возвращаем объяснение словами.
 */
export async function adoptRequisitesFromOrder(
    clientId: unknown,
    actor?: string | null,
): Promise<{ inn: string | null; problem: string | null }> {
    const id = String(clientId ?? '').trim();
    if (!/^\d+$/.test(id)) return { inn: null, problem: null };

    const { data: card } = await supabase.from('clients').select(CLIENT_COLUMNS).eq('id', id).maybeSingle();
    if (!card) return { inn: null, problem: null };
    const fromCard = rowToRequisites(card);

    const { data: orders } = await supabase
        .from('orders')
        .select('number, "contragent"')
        .filter('customer->>id', 'eq', id)
        .not('contragent->>INN', 'is', null)
        .order('createdAt', { ascending: false })
        .limit(1);
    const last = (orders || [])[0] as any;
    if (!last?.contragent) return { inn: null, problem: null };

    const fromOrder = fromOrderContragent(last.contragent);
    const inn = innDigits(fromOrder.inn);
    if (!inn || !hasValidInn(inn)) return { inn: null, problem: null };

    // ИНН наших юрлиц (`legal_entities`) — не клиент: в заказах 2016–2021
    // «ООО ЗМК» стоит контрагентом внутренних передач ЗМК → ПОБТ (карточка
    // 11550, 401 заказ в статусе zmk-pobt). Наш ИНН в карточку клиента не пишем.
    const { data: ours } = await supabase.from('legal_entities').select('short_name').eq('inn', inn).maybeSingle();
    if (ours) {
        return {
            inn: null,
            problem: `Сохранить нельзя: в заказе №${text(last.number) ?? '—'} покупателем стоит наше юрлицо `
                + `${(ours as any).short_name || ''} (ИНН ${inn}). Это не клиент — внесите в карточку ИНН клиента.`,
        };
    }

    const cardName = text((card as any).legalName) || text((card as any).company_name);
    if (fromOrder.legalName && cardName && !sameCompany(fromOrder.legalName, cardName)) {
        return {
            inn: null,
            problem: `Сохранить нельзя: ИНН ${inn} в карточке клиента показан из заказа №${text(last.number) ?? '—'}, `
                + `но юрлицо там другое — ${fromOrder.legalName}. Проверьте, тот ли это заказчик, `
                + 'и внесите ИНН в карточку клиента («Править» → «Сохранить»).',
        };
    }

    // Только то, чего в карточке нет: заполненное человеком не трогаем.
    const delta: Partial<Requisites> = {};
    for (const key of Object.keys(fromOrder) as Array<keyof Requisites>) {
        if (!fromCard[key] && fromOrder[key]) delta[key] = fromOrder[key];
    }

    try {
        await saveClientRequisites(id, delta, actor);
    } catch (error) {
        if (error instanceof DuplicateInnError || error instanceof InnLockedError) {
            return { inn: null, problem: `Сохранить нельзя: ${error.message}` };
        }
        throw error;
    }
    return { inn, problem: null };
}
