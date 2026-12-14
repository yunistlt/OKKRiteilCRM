/**
 * Номер сборки — чтобы человек видел в интерфейсе, дошёл ли до прода деплой
 * (просьба владельца 02.10.2026). На Vercel берём коммит из их переменной, в
 * локальной сборке — из git. Пустая строка не страшна: интерфейс тогда просто
 * не показывает номер.
 */
function buildSha() {
    const fromVercel = process.env.VERCEL_GIT_COMMIT_SHA;
    if (fromVercel) return fromVercel.slice(0, 7);
    try {
        return require('child_process').execSync('git rev-parse --short HEAD').toString().trim();
    } catch {
        return '';
    }
}

/**
 * «Что нового в сборке» (решение владельца 14.12.2026): записи из
 * release-notes/*.json вшиваем в страницу при сборке — окно после
 * перезагрузки не делает ни одного запроса. Берём полтора месяца: старое
 * человеку уже не новость, а страница не пухнет. Битый файл роняет сборку —
 * лучше узнать при выкатке, чем показать людям пустое окно.
 */
function releaseNotes() {
    const fs = require('fs');
    const path = require('path');
    const dir = path.join(__dirname, 'release-notes');
    if (!fs.existsSync(dir)) return '[]';
    const since = new Date(Date.now() - 45 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    const notes = fs.readdirSync(dir)
        .filter((name) => name.endsWith('.json'))
        .map((name) => {
            const id = name.replace(/\.json$/, '');
            try {
                const note = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
                return { id, date: note.date, items: note.items };
            } catch (error) {
                throw new Error(`release-notes/${name}: не читается как JSON — ${error.message}`);
            }
        })
        .filter((note) => typeof note.date === 'string' && note.date >= since);
    return JSON.stringify(notes);
}

/** @type {import('next').NextConfig} */
const nextConfig = {
    // Переезд на свой сервер (Timeweb, 23.10.2026): сборка едет на VPS одним
    // каталогом вместе с нужными модулями, без npm install на сервере — на
    // 4 ГБ собирать рядом с работающим приложением нечем.
    output: 'standalone',
    env: {
        NEXT_PUBLIC_BUILD_SHA: buildSha(),
        NEXT_PUBLIC_BUILD_TIME: new Date().toISOString(),
        NEXT_PUBLIC_RELEASE_NOTES: releaseNotes(),
    },
    // nunjucks (шаблоны документов и писем) тянет за собой chokidar/fsevents — нативный
    // модуль, который webpack не собирает. На сервере он и не нужен как бандл: подключаем
    // как обычную зависимость Node.
    //
    // @react-pdf/renderer — по другой причине, но с тем же лечением. Собранный
    // webpack'ом, он падает в рантайме с «Component is not a constructor»: свой
    // React-рендерер пакета не переживает бандлинг и переименование классов.
    // Локально через tsx документ собирается, на сервере — нет, и это ровно то,
    // что ломало скачивание PDF.
    experimental: {
        serverComponentsExternalPackages: ['nunjucks', '@react-pdf/renderer'],
    },
    async redirects() {
        return [
            {
                source: '/statuses',
                destination: '/settings/statuses',
                permanent: true,
            },
        ];
    },
};

module.exports = nextConfig;
