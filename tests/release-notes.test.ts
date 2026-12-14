/**
 * Журнал «Что нового в сборке»: каждый файл в release-notes/ годен для окна,
 * а ссылки ведут на существующие инструкции. Битую запись ловим здесь, а не
 * пустым окном у людей.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'fs';
import path from 'path';
import { pickUnseenReleaseNotes, validateReleaseNote, type ReleaseNote } from '@/lib/release-notes';

const DIR = path.join(process.cwd(), 'release-notes');
const files = readdirSync(DIR).filter((name) => name.endsWith('.json'));

describe('release-notes/*.json', () => {
    it.each(files)('%s — формат и ссылки на инструкции', (name) => {
        const id = name.replace(/\.json$/, '');
        const note = JSON.parse(readFileSync(path.join(DIR, name), 'utf8'));
        expect(validateReleaseNote(id, note)).toEqual([]);
        expect(name.startsWith(`${note.date}-`)).toBe(true);
        for (const item of note.items) {
            if (item.help) {
                expect(existsSync(path.join(process.cwd(), 'docs/instructions', `${item.help}.md`)), `нет инструкции ${item.help}`).toBe(true);
            }
        }
    });
});

describe('pickUnseenReleaseNotes', () => {
    const notes: ReleaseNote[] = [
        { id: '2026-12-13-a', date: '2026-12-13', items: [] },
        { id: '2026-12-14-b', date: '2026-12-14', items: [] },
        { id: '2026-12-14-c', date: '2026-12-14', items: [] },
    ];

    it('впервые в браузере — только последний день выкатки', () => {
        expect(pickUnseenReleaseNotes(notes, null).map((n) => n.id)).toEqual(['2026-12-14-b', '2026-12-14-c']);
    });

    it('видел раньше — только непросмотренные, свежие сверху', () => {
        expect(pickUnseenReleaseNotes(notes, ['2026-12-14-b']).map((n) => n.id)).toEqual(['2026-12-14-c', '2026-12-13-a']);
    });

    it('всё видел — окна нет', () => {
        expect(pickUnseenReleaseNotes(notes, notes.map((n) => n.id))).toEqual([]);
    });
});

describe('validateReleaseNote', () => {
    it('ловит пустой текст, чужой kind и английский', () => {
        const errors = validateReleaseNote('x', { date: '2026-12-14', items: [{ kind: 'feat', text: 'Refactoring of module' }] });
        expect(errors.length).toBe(2);
    });
});
