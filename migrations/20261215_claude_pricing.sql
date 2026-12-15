-- Тариф Claude для учёта расходов: им проверяются письма Василисы (владелец 15.12.2026).
insert into ai_model_pricing (model, input_per_1m, cached_input_per_1m, output_per_1m, note)
values ('claude-opus-5-5', 4, 0.2, 20, 'Anthropic Claude Opus 5.5 — проверка писем Василисы')
on conflict (model) do nothing;
