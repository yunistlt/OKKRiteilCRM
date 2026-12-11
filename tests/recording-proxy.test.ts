import { describe, expect, it, vi } from 'vitest';
import { downloadRecording, parseRange } from '@/lib/calls/recording-proxy';

vi.mock('@/lib/telphin', () => ({ getTelphinToken: async () => 't' }));

describe('Запись разговора: загрузка из хранилища Телфина', () => {
    it('оборванную загрузку повторяет и отдаёт файл', async () => {
        const download = vi
            .fn()
            .mockRejectedValueOnce(new Error('terminated'))
            .mockResolvedValueOnce(Buffer.from('mp3'));
        const file = await downloadRecording('https://storage.telphin.ru/x', 't', download);
        expect(file.toString()).toBe('mp3');
        expect(download).toHaveBeenCalledTimes(2);
    });

    it('после трёх обрывов сдаётся с ошибкой', async () => {
        const download = vi.fn().mockRejectedValue(new Error('terminated'));
        await expect(downloadRecording('https://storage.telphin.ru/x', 't', download)).rejects.toThrow('terminated');
        expect(download).toHaveBeenCalledTimes(3);
    });

    it('кусок для Safari режется по запросу', () => {
        expect(parseRange('bytes=0-1', 100)).toEqual({ start: 0, end: 1 });
    });
});
