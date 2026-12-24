/**
 * Добавочные голосового помощника Василисы. В карточке менеджера место одно (108),
 * а входящие с 22.12.2026 она берёт на 121 — без этого списка они стояли без имени.
 */
/** С него звонит сама и переводит клиента сотруднику. */
export const BOT_OUT_EXTENSION = '108';
/** На него приходят входящие, которые она принимает. */
export const BOT_IN_EXTENSION = '121';

/** Все добавочные того же говорящего: у Василисы два, у остальных один. */
export function sameSpeakerExtensions(extension: string): string[] {
    return extension === BOT_OUT_EXTENSION || extension === BOT_IN_EXTENSION
        ? [BOT_OUT_EXTENSION, BOT_IN_EXTENSION]
        : [extension];
}
