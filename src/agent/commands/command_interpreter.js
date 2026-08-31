import { containsCommand, commandExists, getCommandDocs } from './index.js';
import { validateAndFix } from './validator.js';

/**
 * Resolve a real `!command` name from any text. Returns the canonical name
 * (including the leading `!`) or null if no known command is present.
 */
function resolveCommand(text) {
    const cmd = containsCommand(text);
    return cmd && commandExists(cmd) ? cmd : null;
}

/**
 * Interpret a "raw" intent — a hallucinated command, a paraphrased phrase or
 * anything the model emitted — into a real executable `!command(...)`.
 *
 * Three stages, in order of confidence:
 *   1. The input already contains a valid known command -> use as-is.
 *   2. Heuristic validator (aliases + param fixes) -> best-effort fix.
 *   3. LLM mapping with the real, injected command registry -> choose exactly
 *      one existing command for the intent, or `null` if none fits.
 *
 * Returns `{ matched, command, score, hint } | null`. `command` is the full
 * canonical string (e.g. `!collectBlocks oak_log 10`), `matched` is its
 * command name. Scoring descends with attempts so the caller can inspect fit.
 */
export async function interpretCommand(agent, rawMessage, options = {}) {
    const input = String(rawMessage ?? '').trim();
    if (!input) return null;

    const attempt = options.attempt || 1;
    const maxAttempts = options.maxAttempts || 2;
    const failHint = options.failHint || '';

    // Stage 1: already a real command.
    const direct = resolveCommand(input);
    if (direct) return { matched: direct, command: input, score: 1.0 };

    // Stage 2: heuristic validator (alias/substitution + argument fixes).
    const fixed = validateAndFix(input);
    if (fixed && fixed.fixed) {
        const cmd = resolveCommand(fixed.fixed);
        if (cmd) {
            return {
                matched: cmd,
                command: fixed.fixed,
                score: 0.6,
                hint: fixed.hint,
            };
        }
    }

    // Stage 3: LLM intent-to-command mapping against the live registry.
    const model = agent?.prompter?.fallback_model || agent?.prompter?.chat_model;
    if (!model || !getCommandDocs) return null;

    const docs = getCommandDocs(agent);
    const hintBlock = failHint
        ? `Предыдущая несуществующая команда не подошла.\n${failHint}\n`
        : '';

    const userPrompt = `Ты — переводчик намерений в команды Minecraft-бота. Модель выдала несуществующую команду или фразу.
Фраза: "${input}"
Попытка ${attempt}/${maxAttempts}.
${hintBlock}
Выбери ОДНУ существующую команду строго из списка ниже и преврати фразу в неё с конкретными аргументами.

Доступные команды:
${docs}

Правила:
- Учитывай намерение: добыча, крафт, постройка, бой/защита, взаимодействие, перемещение, инвентарь.
- Помни про суффиксы в аргументах (oak_planks, golden_sword) и точный синтаксис ниже.
- Не выдумывай команды, которых нет в списке.
- Пиши ровно одну команду в канонической форме: !commandName("arg", 10) — строки в кавычках, числа без. Пример: !collectBlocks("oak_log", 10)
- Ответь ТОЛЬКО одной командой вида !collectBlocks("oak_log", 10) ИЛИ строго null, если ни одна не подходит. Без пояснений.`;

    const systemPrompt =
        'You are an intent-to-command translator for a Minecraft bot. ' +
        'Reply only with exactly one command or the word "null". No explanations.';

    try {
        const out = await model.sendRequest(
            [{ role: 'user', content: userPrompt }],
            systemPrompt
        );
        const cmd = resolveCommand(out);
        if (cmd) {
            return {
                matched: cmd,
                command: String(out).trim(),
                score: 0.9 - (attempt - 1) * 0.2,
            };
        }
    } catch (e) {
        const msg = e && e.message ? e.message : e;
        console.warn('interpretCommand (LLM) error:', msg);
    }

    return null;
}