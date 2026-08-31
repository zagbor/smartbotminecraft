import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const PURGE = argv.includes('--purge');
const DRY = argv.includes('--dry-run');
const KEEP_HISTORIES = argv.includes('--keep-histories');
const MAX_ARCHIVES = 5;
const DUMP_NAME = /^(conversation|coding|memSaving)_/i;
const ARCHIVE_ROOT = path.join(ROOT, 'logs', 'archive');

const stats = { archived: 0, truncated: 0, deleted: 0, skipped: 0, bytesArchived: 0, bytesDeleted: 0, locked: [] };

function tsStamp() {
    return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

function ensureDir(dir) {
    if (!DRY) fs.mkdirSync(dir, { recursive: true });
}

function exists(p) {
    try { return fs.existsSync(p); } catch { return false; }
}

function copyFile(src, dest) {
    if (DRY) return;
    ensureDir(path.dirname(dest));
    fs.copyFileSync(src, dest);
}

function wipeFile(file) {
    if (DRY) { stats.truncated++; return 'truncated'; }
    try {
        fs.truncateSync(file, 0);
        stats.truncated++;
        return 'truncated';
    } catch {
        try {
            fs.writeFileSync(file, '');
            stats.truncated++;
            return 'overwritten';
        } catch (e) {
            stats.locked.push(`${file} (${e.message})`);
            return 'locked';
        }
    }
}

function unlinkFile(file) {
    const size = safeSize(file);
    if (DRY) { stats.deleted++; stats.bytesDeleted += size; return; }
    try {
        fs.unlinkSync(file);
        stats.deleted++;
        stats.bytesDeleted += size;
    } catch (e) {
        stats.locked.push(`${file} (${e.message})`);
    }
}

function safeSize(file) {
    try { return fs.statSync(file).size; } catch { return 0; }
}

function listFiles(dir) {
    if (!exists(dir)) return [];
    try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

function archiveThenWipeFile(src, archiveBase) {
    if (!exists(src)) return;
    const size = safeSize(src);
    if (!PURGE && archiveBase) {
        const dest = path.join(archiveBase, path.relative(ROOT, src));
        try {
            copyFile(src, dest);
            stats.archived++;
            stats.bytesArchived += size;
        } catch (e) {
            console.warn(`[clean-logs] archive copy failed: ${src} — ${e.message}`);
        }
    }
    wipeFile(src);
}

function pruneArchives() {
    if (!exists(ARCHIVE_ROOT) || DRY) return;
    const dirs = listFiles(ARCHIVE_ROOT)
        .filter(d => d.isDirectory())
        .map(d => d.name)
        .sort();
    while (dirs.length > MAX_ARCHIVES) {
        const old = dirs.shift();
        fs.rmSync(path.join(ARCHIVE_ROOT, old), { recursive: true, force: true });
        console.log(`[clean-logs] pruned old archive ${old}`);
    }
}

function collectRuntimeLogs() {
    const files = [];
    const logsDir = path.join(ROOT, 'logs');
    for (const ent of listFiles(logsDir)) {
        if (!ent.isFile()) continue;
        if (!ent.name.endsWith('.log')) continue;
        files.push(path.join(logsDir, ent.name));
    }
    for (const name of ['start_all_console.log', 'start_all_console.out.log', 'start_all_console.err.log']) {
        const p = path.join(ROOT, name);
        if (exists(p)) files.push(p);
    }
    const botsDir = path.join(ROOT, 'bots');
    for (const ent of listFiles(botsDir)) {
        if (!ent.isFile() || !ent.name.endsWith('.log')) continue;
        files.push(path.join(botsDir, ent.name));
    }
    return files;
}

function cleanBotLogs(botDir, archiveBase) {
    const logsDir = path.join(botDir, 'logs');
    if (!exists(logsDir)) return;

    for (const ent of listFiles(logsDir)) {
        const full = path.join(logsDir, ent.name);
        if (ent.isFile()) {
            if (DUMP_NAME.test(ent.name) || ent.name.endsWith('.txt')) {
                unlinkFile(full);
            } else {
                archiveThenWipeFile(full, archiveBase);
            }
            continue;
        }
        if (!ent.isDirectory()) continue;
        const keep = ['prompts', 'tasks', 'tasks_by_id', 'usage', 'steps'];
        if (keep.includes(ent.name)) {
            cleanTree(full, archiveBase, { archive: !PURGE && ent.name !== 'prompts' });
        } else {
            cleanTree(full, archiveBase, { archive: false });
        }
    }
}

function cleanTree(dir, archiveBase, { archive }) {
    for (const ent of listFiles(dir)) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
            cleanTree(full, archiveBase, { archive });
            continue;
        }
        if (!ent.isFile()) continue;
        if (archive && archiveBase) {
            archiveThenWipeFile(full, archiveBase);
        } else {
            unlinkFile(full);
        }
    }
}

function cleanHistories(botDir, archiveBase) {
    const hist = path.join(botDir, 'histories');
    if (!exists(hist)) return;
    for (const ent of listFiles(hist)) {
        if (!ent.isFile()) continue;
        const full = path.join(hist, ent.name);
        if (!PURGE && archiveBase) {
            try {
                copyFile(full, path.join(archiveBase, path.relative(ROOT, full)));
                stats.archived++;
                stats.bytesArchived += safeSize(full);
            } catch (e) {
                console.warn(`[clean-logs] history copy failed: ${full} — ${e.message}`);
            }
        }
        unlinkFile(full);
    }
}

function mb(n) {
    return (n / 1048576).toFixed(2);
}

const archiveBase = PURGE || DRY ? null : path.join(ARCHIVE_ROOT, tsStamp());
if (archiveBase) ensureDir(archiveBase);

console.log(`[clean-logs] mode=${DRY ? 'dry-run' : PURGE ? 'purge' : 'archive'} root=${ROOT}`);

for (const file of collectRuntimeLogs()) {
    archiveThenWipeFile(file, archiveBase);
}

const botsRoot = path.join(ROOT, 'bots');
for (const ent of listFiles(botsRoot)) {
    if (!ent.isDirectory()) continue;
    const botDir = path.join(botsRoot, ent.name);
    cleanBotLogs(botDir, archiveBase);
    if (!KEEP_HISTORIES) cleanHistories(botDir, archiveBase);
}

if (!DRY) pruneArchives();

console.log(JSON.stringify({
    mode: DRY ? 'dry-run' : PURGE ? 'purge' : 'archive',
    archive: archiveBase ? path.relative(ROOT, archiveBase) : null,
    archived: stats.archived,
    truncated: stats.truncated,
    deleted: stats.deleted,
    skipped: stats.skipped,
    archivedMB: mb(stats.bytesArchived),
    deletedMB: mb(stats.bytesDeleted),
    locked: stats.locked,
}, null, 2));
if (stats.locked.length) {
    console.warn('[clean-logs] some files were locked (stack still writing). Restart bot after clean so main.log starts fresh.');
}
