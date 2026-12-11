import { describe, expect, it, vi } from 'vitest';
import { authorizeCallRecording, recordingStoragePath } from '@/lib/calls/recording-proxy';

vi.mock('@/lib/telphin', () => ({ getTelphinToken: async () => 't' }));

const REC = 'https://storage.telphin.ru/CL9P3o7T1yT63VKMhQgfFBPzI7Ww4T50cNNwbYVnWKNNCT25TZmKRlpIy1HyK45l';

describe('Запись разговора: отдача с прокси в РФ', () => {
    it('пускает только хранилище Телфина', () => {
        expect(recordingStoragePath(REC)).toBe('/CL9P3o7T1yT63VKMhQgfFBPzI7Ww4T50cNNwbYVnWKNNCT25TZmKRlpIy1HyK45l');
        expect(recordingStoragePath('https://evil.ru/abc')).toBeNull();
        expect(recordingStoragePath('http://storage.telphin.ru/abc')).toBeNull();
        expect(recordingStoragePath('https://storage.telphin.ru/a/b')).toBeNull();
        expect(recordingStoragePath('https://storage.telphin.ru/abc?x=1')).toBeNull();
        expect(recordingStoragePath(null)).toBeNull();
    });

    it('берёт ссылку из исходного адреса плеера, который передаёт nginx', () => {
        const res = authorizeCallRecording(
            new Request('https://okk.zmksoft.com/api/proxy/audio/access', {
                headers: { 'X-Original-URI': `/api/proxy/audio?url=${encodeURIComponent(REC)}` },
            }),
        );
        expect(res.status).toBe(204);
        expect(res.headers.get('X-Recording-Path')).toBe(new URL(REC).pathname);
    });

    it('чужую ссылку не пускает — nginx уйдёт старым путём', () => {
        const res = authorizeCallRecording(
            new Request('https://okk.zmksoft.com/api/proxy/audio/access', {
                headers: { 'X-Original-URI': `/api/proxy/audio?url=${encodeURIComponent('https://evil.ru/x')}` },
            }),
        );
        expect(res.status).toBe(400);
    });
});
