import OpenAIApi from 'openai';
import { getKey, hasKey } from '../utils/keys.js';
import { strictFormat } from '../utils/text.js';

export class AITunnel {
    static prefix = 'aitunnel';
    constructor(model_name, url, params) {
        this.model_name = model_name;
        this.params = params;
        this.onUsage = null;

        let config = {};
        config.baseURL = url || 'https://api.aitunnel.ru/v1';
        config.apiKey = getKey('AITUNNEL_API_KEY');

        this.openai = new OpenAIApi(config);
    }

    async sendRequest(turns, systemMessage, stop_seq='***') {
        let messages = [{'role': 'system', 'content': systemMessage}].concat(turns);
        messages = strictFormat(messages);

        const pack = {
            model: this.model_name || "deepseek-v4-flash",
            messages,
            stop: stop_seq,
            ...(this.params || {})
        };

        let res = null;
        const requestStarted = Date.now();
        const requestInfo = {
            model: this.model_name || 'deepseek-v4-flash',
            prompt: { system: systemMessage, turns },
            response: null,
        };
        this.onUsage?.({ ...requestInfo, status: 'request' });
        try {
            console.log('Awaiting aitunnel api response...')
            let completion = await this.openai.chat.completions.create(pack);
            if (completion.choices[0].finish_reason == 'length')
                throw new Error('Context length exceeded');
            console.log('Received.')
            res = completion.choices[0].message.content;
            requestInfo.response = res;
            this.onUsage?.({
                ...requestInfo,
                status: 'success',
                usage: completion.usage || null,
                latencyMs: Date.now() - requestStarted,
            });
        }
        catch (err) {
            if ((err.message == 'Context length exceeded' || err.code == 'context_length_exceeded') && turns.length > 1) {
                console.log('Context length exceeded, trying again with shorter context.');
                return await this.sendRequest(turns.slice(1), systemMessage, stop_seq);
            } else {
                console.log(err);
                res = 'My brain disconnected, try again.';
                requestInfo.response = res;
                this.onUsage?.({
                    ...requestInfo,
                    status: 'error',
                    error: err.message,
                    latencyMs: Date.now() - requestStarted,
                });
            }
        }
        return res;
    }

    async embed(text) {
        throw new Error('Embeddings are not supported by AITunnel.');
    }
}
