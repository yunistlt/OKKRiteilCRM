-- Схема ЗП «Менеджер по развитию клиентов» (ТЗ 13.12.2026, раздел «Мотивация»).
-- Оклад 30 000 + 2 000 ₽ за заявку, принятую менеджером ОП, + 5 000 ₽ за продажу
-- по ней (передано в производство). Схему менеджеров ОП не трогаем.
-- Назначение схемы человеку (salary_manager_comp) и включение в ведомость
-- (salary_participant) — отдельным решением владельца, не здесь.
do $$
declare v_id bigint;
begin
    if exists (select 1 from salary_scheme where code = 'client_dev' and archived_at is null) then
        return;
    end if;
    insert into salary_scheme (code, name, effective_from, note, created_by, participant_kind)
    values ('client_dev', 'Менеджер по развитию клиентов', date '2026-12-01',
            'Будит старых клиентов и передаёт заявки менеджерам ОП. Платим за результат: принятая заявка и продажа по ней.',
            'migration', 'manager')
    returning id into v_id;

    insert into salary_scheme_block (scheme_id, block_code, sort_order, params) values
        (v_id, 'oklad', 0, '{"oklad": 30000}'::jsonb),
        (v_id, 'dev_handoff_bonus', 1, '{"rate": 2000}'::jsonb),
        (v_id, 'dev_handoff_sale_bonus', 2, '{"rate": 5000}'::jsonb);
end $$;

-- Ярослав (менеджер 139) — по ТЗ схема назначается напрямую, а не по группе
-- RetailCRM (его группа «menedzhery» дала бы схему менеджеров ОП).
insert into salary_manager_comp (manager_id, scheme_code, effective_from, created_by)
select 139, 'client_dev', date '2026-12-01', 'migration'
where not exists (select 1 from salary_manager_comp where manager_id = 139 and scheme_code = 'client_dev');

insert into salary_participant (manager_id, created_by)
select 139, 'migration'
where not exists (select 1 from salary_participant where manager_id = 139);
