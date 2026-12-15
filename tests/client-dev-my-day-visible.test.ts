/**
 * «Развитие клиентов» в «Моём дне» выключено менеджерам ОП (13.12.2026), но у
 * менеджера развития это вся работа: 15.12.2026 его план был записан, а экран
 * показывал пустой день.
 */
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('выключатель развития не действует на менеджера развития', () => {
    const src = readFileSync('lib/sales-rop/now.ts', 'utf8');
    expect(src).toMatch(/DEFAULT_NOW_SETTINGS\.developmentEnabled\) \|\| await isClientDevManager\(managerId\)/);
    expect(src).toContain('loadNowSettings(params.managerId)');
});
