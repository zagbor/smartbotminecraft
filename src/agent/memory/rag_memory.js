import { cosineSimilarity } from '../../utils/math.js';
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'fs';
import path from 'path';

const MAX_MEMORIES = 200;

export class RAGMemory {
    constructor(agent) {
        this.agent = agent;
        this.embeddingModel = agent.prompter?.embedding_model || null;
        this.memories = [];
        this.load();
    }

    async add(entry) {
        const text = this._formatEntry(entry);
        let embedding = null;
        if (this.embeddingModel && typeof this.embeddingModel.embed === 'function') {
            try {
                embedding = await this.embeddingModel.embed(text);
            } catch (_) { }
        }
        this.memories.push({
            id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
            ...entry,
            embedding,
            text,
            timestamp: Date.now(),
        });
        if (this.memories.length > MAX_MEMORIES) {
            this.memories.sort((a, b) => a.timestamp - b.timestamp);
            this.memories = this.memories.slice(-MAX_MEMORIES);
        }
        this.save();
    }

    async search(query, topK = 5) {
        if (this.memories.length === 0) return [];

        let queryEmb = null;
        if (this.embeddingModel && typeof this.embeddingModel.embed === 'function') {
            try {
                queryEmb = await this.embeddingModel.embed(query);
            } catch (_) { }
        }

        const scored = this.memories.map(m => {
            let score = 0;
            if (queryEmb && m.embedding) {
                score = cosineSimilarity(queryEmb, m.embedding);
            } else {
                const q = query.toLowerCase();
                const t = (m.text || '').toLowerCase();
                const words = q.split(/\s+/).filter(w => w.length > 2);
                score = words.reduce((s, w) => s + (t.includes(w) ? 1 : 0), 0) / Math.max(words.length, 1);
                if (m.task && m.task.toLowerCase().includes(q)) score += 0.3;
            }
            return { memory: m, score };
        });

        scored.sort((a, b) => b.score - a.score);
        return scored.slice(0, topK).filter(s => s.score > 0.1).map(s => s.memory);
    }

    async getContext(query, topK = 5) {
        const results = await this.search(query, topK);
        if (results.length === 0) return '';
        return 'ПРОШЛЫЙ ОПЫТ (RAG):\n' + results.map((m, i) =>
            `[${i + 1}] Задача: "${m.task}"\n    Результат: ${m.result}\n    Вывод: ${m.reflection || '—'}`
        ).join('\n');
    }

    async addTaskResult(task, result, reflection, success) {
        await this.add({ task, result, reflection, success, type: 'task' });
    }

    async addReflection(task, whatWentWell, whatWentWrong, lesson) {
        const text = `Разбор задачи: "${task}". Хорошо: ${whatWentWell}. Плохо: ${whatWentWrong}. Урок: ${lesson}`;
        await this.add({ task, reflection: text, result: whatWentWell, success: true, type: 'reflection' });
    }

    save() {
        try {
            const dir = path.resolve(`./bots/${this.agent.name}/memory`);
            mkdirSync(dir, { recursive: true });
            const data = this.memories.map(m => ({
                ...m,
                embedding: undefined,
            }));
            writeFileSync(path.join(dir, 'rag_memory.json'), JSON.stringify(data, null, 2));
        } catch (_) { }
    }

    load() {
        try {
            const file = path.resolve(`./bots/${this.agent.name}/memory/rag_memory.json`);
            if (existsSync(file)) {
                this.memories = JSON.parse(readFileSync(file, 'utf8'));
            }
        } catch (_) { }
    }

    _formatEntry(entry) {
        return [entry.task, entry.result, entry.reflection].filter(Boolean).join(' ');
    }
}