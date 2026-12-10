/**
 * Аватар пользователя. Раньше жил внутри мессенджера и отдавался через
 * /api/messenger/avatar; мессенджер убран 10.12.2026 (общение ушло в ЦехУспех),
 * аватар остался — теперь его отдаёт /api/auth/avatar.
 *
 * Файлы лежат в хранилище `chat-attachments` по пути `avatars/users/<id>/…`
 * (бакет оставлен как есть, чтобы не переносить загруженные файлы).
 */

export const AVATAR_BUCKET = 'chat-attachments';
export const AVATAR_MAX_SIZE_BYTES = 5 * 1024 * 1024;
export const AVATAR_USER_PREFIX = 'avatars/users/';

const PUBLIC_STORAGE_MARKER = `/storage/v1/object/public/${AVATAR_BUCKET}/`;
const SIGNED_STORAGE_MARKER = `/storage/v1/object/sign/${AVATAR_BUCKET}/`;

export function normalizeAvatarPath(value?: string | null): string | null {
    if (!value) return null;
    if (value.startsWith('avatars/')) return value;

    if (value.startsWith('http://') || value.startsWith('https://')) {
        for (const marker of [SIGNED_STORAGE_MARKER, PUBLIC_STORAGE_MARKER]) {
            const index = value.indexOf(marker);
            if (index >= 0) return decodeURIComponent(value.slice(index + marker.length).split('?')[0]);
        }
        return null;
    }

    if (value.includes(`${AVATAR_BUCKET}/`)) return value.split(`${AVATAR_BUCKET}/`)[1] || null;
    return null;
}

/** Адрес картинки для <img>: файл из нашего хранилища — через сервер, внешняя ссылка — как есть. */
export function resolveAvatarSrc(value?: string | null): string | null {
    if (!value) return null;
    const path = normalizeAvatarPath(value);
    return path ? `/api/auth/avatar?path=${encodeURIComponent(path)}` : value;
}

export function sanitizeAvatarFileName(fileName: string): string {
    const sanitized = fileName
        .normalize('NFKC')
        .replace(/[\\/]/g, '-')
        .replace(/[^a-zA-Z0-9._()\-\s]/g, '_')
        .replace(/\s+/g, ' ')
        .trim();
    return sanitized.slice(0, 120) || 'file';
}
