import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function numberOrZero(value) {
    return Number.isFinite(Number(value)) ? Number(value) : 0;
}

export class UsageTracker {
    constructor(agentName, profile = {}) {
        this.agentName = agentName;
        this.dir = path.resolve(__dirname, `../../bots/${agentName}/logs/usage`);
        mkdirSync(this.dir, { recursive: true });
        this.summaryFile = path.join(this.dir, 'summary.json');
        this.inputRate = numberOrZero(profile.input_usd_per_million ?? process.env.AITUNNEL_INPUT_USD_PER_MILLION);
        this.outputRate = numberOrZero(profile.output_usd_per_million ?? process.env.AITUNNEL_OUTPUT_USD_PER_MILLION);
        this.pricingConfigured = profile.input_usd_per_million !== undefined
            || profile.output_usd_per_million !== undefined
            || process.env.AITUNNEL_INPUT_USD_PER_MILLION !== undefined
            || process.env.AITUNNEL_OUTPUT_USD_PER_MILLION !== undefined;
        this.summary = this.loadSummary();
        this.writeSummary();
    }

    loadSummary() {
        try {
            return JSON.parse(readFileSync(this.summaryFile, 'utf8'));
        } catch (_) {
            return {
                agent: this.agentName,
                requests: 0,
                successfulRequests: 0,
                failedRequests: 0,
                promptTokens: 0,
                completionTokens: 0,
                estimatedPromptTokens: 0,
                estimatedCompletionTokens: 0,
                inputUsd: 0,
                outputUsd: 0,
                totalUsd: 0,
                pricing: {
                    inputUsdPerMillion: this.inputRate,
                    outputUsdPerMillion: this.outputRate,
                    configured: this.pricingConfigured,
                },
            };
        }
    }

    record({ model, status = 'success', usage = null, prompt, response } = {}) {
        const promptTokens = numberOrZero(usage?.prompt_tokens ?? usage?.input_tokens);
        const completionTokens = numberOrZero(usage?.completion_tokens ?? usage?.output_tokens);
        const estimatedPromptTokens = promptTokens || this.estimateTokens(prompt);
        const estimatedCompletionTokens = completionTokens || this.estimateTokens(response);
        const inputUsd = estimatedPromptTokens / 1_000_000 * this.inputRate;
        const outputUsd = estimatedCompletionTokens / 1_000_000 * this.outputRate;
        const event = {
            timestamp: new Date().toISOString(),
            model: model || 'unknown',
            status,
            usage: usage || null,
            promptTokens,
            completionTokens,
            estimatedPromptTokens,
            estimatedCompletionTokens,
            estimatedUsd: this.pricingConfigured ? inputUsd + outputUsd : null,
        };

        this.summary.requests++;
        if (status === 'success') this.summary.successfulRequests++;
        else this.summary.failedRequests++;
        this.summary.promptTokens += promptTokens;
        this.summary.completionTokens += completionTokens;
        this.summary.estimatedPromptTokens += estimatedPromptTokens;
        this.summary.estimatedCompletionTokens += estimatedCompletionTokens;
        this.summary.inputUsd += inputUsd;
        this.summary.outputUsd += outputUsd;
        this.summary.totalUsd = this.pricingConfigured
            ? this.summary.inputUsd + this.summary.outputUsd
            : null;
        this.appendEvent(event);
        this.writeSummary();
    }

    estimateTokens(value) {
        if (!value) return 0;
        const text = typeof value === 'string' ? value : JSON.stringify(value);
        return Math.ceil(text.length / 4);
    }

    appendEvent(event) {
        const date = new Date().toISOString().slice(0, 10);
        appendFileSync(path.join(this.dir, `${date}.jsonl`), `${JSON.stringify(event)}\n`);
    }

    writeSummary() {
        writeFileSync(this.summaryFile, JSON.stringify(this.summary, null, 2));
    }

    getSummary() {
        return { ...this.summary };
    }
}
