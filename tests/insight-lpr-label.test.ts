import { describe, expect, it } from 'vitest';
import { lprLabel } from '@/lib/insight-source';

describe('подпись к человеку из сводки Анны', () => {
    it('снабженца не выдаём за того, кто решает', () => {
        expect(lprLabel({ influence: 'influencer' })).toBe('Контактное лицо');
        expect(lprLabel({ influence: 'technical' })).toBe('Контактное лицо');
    });
    it('решающий и старые сводки без отметки — «Кто решает»', () => {
        expect(lprLabel({ influence: 'decider' })).toBe('Кто решает');
        expect(lprLabel(null)).toBe('Кто решает');
    });
});
