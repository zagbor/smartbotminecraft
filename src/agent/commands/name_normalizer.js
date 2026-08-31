import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getBlockId, getItemId } from '../../utils/mcdata.js';

const glossaryPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../models/minecraft_glossary.json');
const glossary = JSON.parse(readFileSync(glossaryPath, 'utf8'));

const extras = {
    'дуб': 'oak_log',
    'дубовое бревно': 'oak_log',
    'дубовые брёвна': 'oak_log',
    'дубовые доски': 'oak_planks',
    'ель': 'spruce_log',
    'берёза': 'birch_log',
    'золотой меч': 'golden_sword',
    'золотая кирка': 'golden_pickaxe',
    'железная кирка': 'iron_pickaxe',
    'деревянная кирка': 'wooden_pickaxe',
    'каменная кирка': 'stone_pickaxe',
    'алмазная кирка': 'diamond_pickaxe',
    'деревянный меч': 'wooden_sword',
    'каменный меч': 'stone_sword',
    'железный меч': 'iron_sword',
    'алмазный меч': 'diamond_sword',
    'верстак': 'crafting_table',
    'печка': 'furnace',
    'печь': 'furnace',
};

const ruEntries = [
    ...Object.entries(extras).map(([ru, en]) => ({ ru, en })),
    ...glossary,
].sort((a, b) => String(b.ru).length - String(a.ru).length);

const CONTEXT_TRY = {
    collect: ['_log', '_ore', '_block', ''],
    craft: ['', '_planks', '_ingot', '_sword', '_pickaxe'],
    smelt: ['_ore', '', '_ingot'],
};

export function isValidMcName(name) {
    if (!name || typeof name !== 'string') return false;
    try {
        return getItemId(name) != null || getBlockId(name) != null;
    } catch {
        return false;
    }
}

function cleanEn(en) {
    return String(en || '')
        .split('(')[0]
        .split('/')[0]
        .trim()
        .toLowerCase()
        .replace(/\s+/g, '_');
}

function tryVariants(base, context) {
    if (isValidMcName(base)) return base;
    const suffixes = CONTEXT_TRY[context] || ['', '_log', '_planks', '_ore', '_ingot'];
    for (const s of suffixes) {
        const cand = s.startsWith('_') || s === '' ? base + s : s + base;
        if (isValidMcName(cand)) return cand;
    }
    if (base === 'gold' && isValidMcName('gold_ingot')) {
        if (context === 'craft') return 'gold_ingot';
        if (context === 'collect') return 'gold_ore';
    }
    if (base === 'iron' && isValidMcName('iron_ingot')) {
        if (context === 'craft') return 'iron_ingot';
        if (context === 'collect') return 'iron_ore';
    }
    if (base === 'oak' && isValidMcName('oak_log')) {
        return context === 'craft' ? 'oak_planks' : 'oak_log';
    }
    return null;
}

function contextFromCommand(commandName) {
    const n = String(commandName || '').replace(/^!/, '');
    if (/collect|mine|gather/.test(n)) return 'collect';
    if (/craft/.test(n)) return 'craft';
    if (/smelt|cook/.test(n)) return 'smelt';
    return '';
}

export function normalizeMcName(raw, contextOrCommand = '') {
    if (raw == null) return raw;
    let s = String(raw).trim().toLowerCase().replace(/['"]/g, '').replace(/\s+/g, ' ');
    if (!s) return raw;
    const context = contextFromCommand(contextOrCommand) || contextOrCommand;

    const underscored = s.replace(/\s+/g, '_');
    if (isValidMcName(underscored)) return underscored;
    if (isValidMcName(s)) return s;

    for (const entry of ruEntries) {
        const ru = String(entry.ru || '').toLowerCase();
        if (!ru || ru.length < 2) continue;
        if (s === ru || s.includes(ru)) {
            const en = cleanEn(entry.en);
            if (!/^[a-z0-9_]+$/.test(en)) continue;
            const hit = tryVariants(en, context);
            if (hit) return hit;
        }
    }

    const guessed = tryVariants(underscored, context);
    if (guessed) return guessed;
    return underscored;
}

export function normalizeCommandString(message) {
    if (!message) return message;
    const cmd = String(message).match(/!(\w+)/);
    const context = cmd ? cmd[1] : '';
    return String(message).replace(/"([^"]+)"/g, (_, inner) => `"${normalizeMcName(inner, context)}"`);
}
