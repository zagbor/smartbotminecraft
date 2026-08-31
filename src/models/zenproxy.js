import OpenAI from 'openai';
import { strictFormat } from '../utils/text.js';

const GIGA_MODELS = ['GigaChat-Pro', 'GigaChat-Plus', 'GigaChat-Max', 'GigaChat-Standard'];
const YANDEX_MODELS = ['yandexgpt/latest', 'yandexgpt/rc', 'yandexgpt/4', 'yandexgpt/3'];

export class ZenProxy {
    static prefix = 'zenproxy';
    constructor(model_name, url, params) {
        this.model_name = model_name;
        this.params = params;
        const baseURL = url || 'http://localhost:8081/v1';
        this.openai = new OpenAI({ baseURL, apiKey: 'not-needed' });
    }

    async sendRequest(turns, systemMessage, stop_seq = '***') {
        const model = this.model_name || 'big-pickle';
        const messages = strictFormat([{ role: 'system', content: systemMessage }].concat(turns));

        if (GIGA_MODELS.includes(model)) {
            return await this._sendGiga(model, messages, stop_seq);
        }
        if (YANDEX_MODELS.includes(model)) {
            return await this._sendYandex(model, messages, stop_seq);
        }

        return await this._sendOpenAI(model, messages, stop_seq);
    }

    async _sendOpenAI(model, messages, stop_seq) {
        const pack = { model, messages, stop: stop_seq, ...(this.params || {}) };
        try {
            console.log('Awaiting Zen proxy response...');
            const completion = await this.openai.chat.completions.create(pack);
            if (completion.choices[0].finish_reason === 'length')
                throw new Error('Context length exceeded');
            console.log('Received.');
            return completion.choices[0].message.content;
        } catch (err) {
            if ((err.message === 'Context length exceeded' || err.code === 'context_length_exceeded') && messages.length > 1) {
                console.log('Context length exceeded, trying again with shorter context.');
                return await this._sendOpenAI(model, messages.slice(1), stop_seq);
            }
            console.log(`[zen-error] ${err?.message || err}`);
            throw err;
        }
    }

    async _sendGiga(model, messages, stop_seq) {
        try {
            console.log('Awaiting GigaChat response...');
            const resp = await fetch('http://localhost:8081/v1/giga/chat/completions', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    model,
                    messages,
                    max_tokens: this.params?.max_completion_tokens || 4096,
                })
            });
            const data = await resp.json();
            if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
            if (data.choices?.[0]?.finish_reason === 'length')
                throw new Error('Context length exceeded');
            console.log('Received.');
            return data.choices?.[0]?.message?.content || '';
        } catch (err) {
            if ((err.message === 'Context length exceeded' || err.code === 'context_length_exceeded') && messages.length > 1) {
                console.log('Context length exceeded, trying again with shorter context.');
                return await this._sendGiga(model, messages.slice(1), stop_seq);
            }
            console.log(`[giga-error] ${err?.message || err}`);
            throw err;
        }
    }

    async _sendYandex(model, messages, stop_seq) {
        try {
            console.log('Awaiting YandexGPT response...');
            const resp = await fetch('http://localhost:8081/v1/yandex/chat/completions', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    model,
                    messages,
                    max_tokens: this.params?.max_completion_tokens || 4096,
                })
            });
            const data = await resp.json();
            if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
            if (data.choices?.[0]?.finish_reason === 'length')
                throw new Error('Context length exceeded');
            console.log('Received.');
            return data.choices?.[0]?.message?.content || '';
        } catch (err) {
            if ((err.message === 'Context length exceeded' || err.code === 'context_length_exceeded') && messages.length > 1) {
                console.log('Context length exceeded, trying again with shorter context.');
                return await this._sendYandex(model, messages.slice(1), stop_seq);
            }
            console.log(`[yandex-error] ${err?.message || err}`);
            throw err;
        }
    }

    async embed(text) {
        throw new Error('Embeddings are not supported by Zen proxy.');
    }
}