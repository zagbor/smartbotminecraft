import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'fs';
import { appendFile } from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { sendOutputToServer } from './mindserver_proxy.js';
import { containsCommand, commandExists, executeCommand, getCommandNames, getCommandDocs } from './commands/index.js';
import { COMMAND_SYNTAX_RULE_RU, COMMAND_SYNTAX_EXAMPLES_RU } from './commands/syntax_registry.js';
import { normalizeCommandString } from './commands/name_normalizer.js';
import { getInventoryCounts } from './library/world.js';
import { compileItemPlan } from './item_plan.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const FLUSH_INTERVAL = 3000; // ms — сброс буфера на диск каждые 3 сек

// ---------------------------------------------------------------------------
// BufferedWriter — асинхронная запись с буферизацией
// ---------------------------------------------------------------------------
class BufferedWriter {
    constructor(file) {
        this.file = file;
        this.buffer = [];
        this.timer = null;
        this.closed = false;
    }

    push(line) {
        if (this.closed) return;
        this.buffer.push(line);
        this._ensureTimer();
    }

    _ensureTimer() {
        if (this.timer) return;
        this.timer = setTimeout(() => this._flush(), FLUSH_INTERVAL);
    }

    async _flush() {
        if (this.closed || this.buffer.length === 0) { this.timer = null; return; }
        const batch = this.buffer.splice(0);
        try {
            await appendFile(this.file, batch.join(''), 'utf8');
        } catch (_) {}
        this.timer = null;
        // если за время записи набежало ещё — запускаем сброс снова
        if (this.buffer.length > 0) this._ensureTimer();
    }

    async close() {
        this.closed = true;
        if (this.timer) { clearTimeout(this.timer); this.timer = null; }
        if (this.buffer.length > 0) {
            const batch = this.buffer.splice(0);
            try { await appendFile(this.file, batch.join(''), 'utf8'); } catch (_) {}
        }
    }
}

// ---------------------------------------------------------------------------
// TaskSession — per-task log file (буферизированная запись)
// ---------------------------------------------------------------------------
class TaskSession {
    constructor(dir, taskId, goal) {
        this.dir = dir;
        this.taskId = taskId;
        this.goal = goal;
        this.status = 'in_progress';
        this.tempFile = path.join(dir, `task_${String(taskId).padStart(3, '0')}_in_progress.log`);
        this.finalFile = null;
        this.entries = [];
        mkdirSync(dir, { recursive: true });
        this.writer = new BufferedWriter(this.tempFile);
        this._write('TASK_START', `Задача #${taskId}: "${goal}"`);
    }

    _write(title, detail) {
        const ts = new Date().toISOString();
        const text = `${ts}] ${title}\n${typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2)}\n`;
        const line = `[${text}`;
        this.entries.push({ ts, title, line });
        this.writer.push(line + '\n');
    }

    logDecision(title, detail) {
        if (this.status === 'in_progress') this._write(title, detail);
    }

    logStep(stepId, command, success, detail) {
        if (this.status === 'in_progress') {
            this._write(`STEP #${stepId}`, `${command}  ${success ? 'OK' : 'FAIL'}\n${detail || ''}`);
        }
    }

    async finish(status) {
        if (this.status !== 'in_progress') return;
        this.status = status;
        this._write('TASK_END', `Статус: ${status}`);
        await this.writer.close();
        const label = status === 'completed' ? 'выполнено' : status === 'failed' ? 'провал' : 'отменено';
        this.finalFile = path.join(this.dir, `task_${String(this.taskId).padStart(3, '0')}_${label}.log`);
        try { renameSync(this.tempFile, this.finalFile); } catch (_) {}
    }

    getSummary() {
        return {
            taskId: this.taskId,
            goal: this.goal,
            status: this.status,
            entries: this.entries.length,
            file: this.finalFile || this.tempFile,
        };
    }
}

// ---------------------------------------------------------------------------
// TaskLogger — manages sessions, counter, buffered logging
// ---------------------------------------------------------------------------
class TaskLogger {
    constructor(agentName) {
        this.agentName = agentName;
        this.taskDir = path.resolve(__dirname, `../../bots/${agentName}/logs/tasks_by_id`);
        this.promptDir = path.resolve(__dirname, `../../bots/${agentName}/logs/prompts`);
        this.counterFile = path.resolve(__dirname, `../../bots/${agentName}/logs/task_counter.txt`);
        mkdirSync(this.taskDir, { recursive: true });
        mkdirSync(this.promptDir, { recursive: true });
        this.currentSession = null;
    }

    /** Вывести в консоль и в лог с номером задачи (+ отправить в веб-лог через сокет) */
    _logWithTaskId(level, message) {
        const taskId = this.getActiveTaskId();
        const prefix = taskId !== null ? `[TASK#${taskId}]` : '[---]';
        console[level === 'warn' ? 'warn' : 'log'](`${prefix} ${message}`);
        try {
            sendOutputToServer(this.agentName, `[TASK] ${prefix} ${message}`);
        } catch (_) {}
    }

    getNextTaskId() {
        let counter = 0;
        try {
            if (existsSync(this.counterFile)) {
                counter = parseInt(readFileSync(this.counterFile, 'utf8').trim(), 10) || 0;
            }
        } catch (_) {}
        counter++;
        writeFileSync(this.counterFile, String(counter));
        return counter;
    }

    startTask(goal) {
        if (this.currentSession) {
            this.currentSession.finish('cancelled');
        }
        const taskId = this.getNextTaskId();
        this._logWithTaskId('log', `\n═══════════════════════════════════════`);
        this._logWithTaskId('log', `🔔 НОВАЯ ЗАДАЧА #${taskId}: "${goal}"`);
        this._logWithTaskId('log', `═══════════════════════════════════════\n`);
        this.currentSession = new TaskSession(this.taskDir, taskId, goal);
        return this.currentSession;
    }

    async finishTask(status) {
        if (this.currentSession) {
            await this.currentSession.finish(status);
            this._logWithTaskId('log', `Задача #${this.currentSession.taskId} завершена: ${status}`);
            this.currentSession = null;
        }
    }

    getActiveTaskId() {
        return this.currentSession?.taskId || null;
    }

    /** log a prompt+response pair (sync, not performance-critical) */
    logPrompt(model, prompt, response, tag = '') {
        const safe = tag.replace(/[^a-zA-Z0-9_-]/g, '_') || 'prompt';
        const file = path.join(this.promptDir, `${this.ts().slice(0,10)}_${safe}.log`);
        const taskId = this.getActiveTaskId();
        const header = taskId !== null ? `[TASK#${taskId}]` : '[---]';
        try {
            writeFileSync(file, `
${header} ${this.ts()}  model: ${model}  ${tag}
║ ─── PROMPT ───
${typeof prompt === 'string' ? prompt : JSON.stringify(prompt, null, 2)}
║ ─── RESPONSE ───
${response ?? '(empty)'}
╚══════════════════════════════════════════════════════
`, { flag: 'a' });
        } catch (_) {}
    }

    /** log a decision (plan advanced, stuck, cancelled, …) */
    logDecision(title, detail) {
        this._logWithTaskId('log', `${title}: ${typeof detail === 'string' ? detail.slice(0, 200) : JSON.stringify(detail).slice(0, 200)}`);
        if (this.currentSession) {
            this.currentSession.logDecision(title, detail);
        }
    }

    /** log a step execution result */
    logStep(stepId, command, success, detail) {
        if (this.currentSession) {
            this.currentSession.logStep(stepId, command, success, detail);
        }
    }

    ts() { return new Date().toISOString(); }
}

// ---------------------------------------------------------------------------
// Helper — normalize a cloud-planner step into a canonical executable !command
// ---------------------------------------------------------------------------
function escapeRegExp(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Try to turn an arbitrary cloud-planner step into an executable command.
 * Returns the canonical `!command(...)` string and its command name, or null
 * if the step has no executable shape (so the plan can be rejected early).
 */
function normalizeStepCommand(raw) {
    const s = String(raw ?? '').trim();
    if (!s) return null;

    // 1) Pure command shape: `[!]name`, optionally with a parenthesized argument
    //    list. Keep the argument list; a bare known command name is also valid.
    const pure = s.match(/^!?(\w+)\s*(?:\((.*)\))?$/);
    if (pure && commandExists('!' + pure[1])) {
        const name = pure[1];
        if (pure[2] !== undefined) {
            return { command: '!' + name + '(' + pure[2] + ')', name };
        }
        return { command: '!' + name, name };
    }

    // 3) Pseudo-call names the cloud planner emits instead of real commands.
    const aliases = {
        checkIngredients: '!inventory',
        craftWorkbench: '!craftRecipe crafting_table 1',
        getInventory: '!inventory',
    };
    for (const [name, repl] of Object.entries(aliases)) {
        if (new RegExp(escapeRegExp(name), 'i').test(s)) {
            const cmdName = containsCommand(repl)?.slice(1) || repl.replace(/^!/, '');
            return { command: repl, name: cmdName };
        }
    }

    // 4) Any known command name embedded in free text. The names include the
    //    leading `!`, so strip it before building the canonical command.
    const names = getCommandNames().sort((a, b) => b.length - a.length);
    for (const rawName of names) {
        const name = rawName.replace(/^!/, '');
        if (new RegExp(`(^|[^a-zA-Z])${escapeRegExp(name)}(?:[^a-zA-Z(]|$)`, 'i').test(s)) {
            return { command: '!' + name, name };
        }
    }

    return null;
}

/**
 * Synthesize a real, executable command from the universal semantic step
 * schema `{ action, entity/item, quantity, target, where, condition }`. This is
 * the additive fallback used only when `normalizeStepCommand` cannot resolve
 * the raw `command`, so plans structured by the cloud planner still produce
 * usable steps instead of being rejected outright.
 */
function inferExpect(command, provided) {
    if (provided && provided.inventory) return provided;
    const m = String(command || '').match(/!(collectBlocks|craftRecipe|smeltItem)\("([^"]+)"\s*,\s*(\d+)/);
    if (m) return { inventory: { [m[2]]: Number(m[3]) } };
    return provided || null;
}

function worldSatisfies(agent, expect) {
    if (!expect?.inventory || !agent?.bot) return null;
    const counts = getInventoryCounts(agent.bot);
    for (const [item, n] of Object.entries(expect.inventory)) {
        if ((counts[item] || 0) < n) return false;
    }
    return true;
}

function synthesizeStepCommand(s) {
    if (!s || typeof s !== 'object') return null;
    const entity = s.entity || s.item || '';
    const num = (v) => {
        const n = Number(v);
        return (Number.isFinite(n) && n >= 0) ? `${n}` : '1';
    };
    const q = (v) => `"${String(v).replace(/"/g, '')}"`;
    const action = String(s.action || '').trim().toLowerCase();

    let name;
    let args;
    if (/collect|mine|gather|harvest|dig|cut/.test(action)) {
        name = '!collectBlocks';
        args = `${q(entity)}, ${num(s.quantity || 1)}`;
    } else if (/find|search|locate/.test(action) && /mob|entity|monster|zombie|creeper|pig|cow/.test(String(entity).toLowerCase())) {
        name = '!searchForEntity';
        args = q(entity);
    } else if (/find|search|locate/.test(action)) {
        name = '!searchForBlock';
        args = `${q(entity)}, 64`;
    } else if (/craft|make|create|build/.test(action)) {
        name = '!craftRecipe';
        args = `${q(entity)}, ${num(s.quantity || 1)}`;
    } else if (/smelt|cook|melt|furnace/.test(action)) {
        name = '!smeltItem';
        args = `${q(entity)}, ${num(s.quantity || 1)}`;
    } else if (/attack|kill|fight|hunt|damage/.test(action)) {
        name = '!attack';
        args = q(entity);
    } else if (/give|transfer|hand/.test(action)) {
        name = '!givePlayer';
        args = `${q(s.target || '')}, ${q(entity)}, ${num(s.quantity || 1)}`;
    } else if (/place|set|wield/.test(action)) {
        name = '!placeHere';
        args = q(entity);
    } else if (/sleep|rest|bed/.test(action)) {
        name = '!goToBed';
        args = '';
    } else if (/eat|consume|feed/.test(action)) {
        name = '!consume';
        args = q(entity);
    } else if (/move|go|walk|travel|goto/.test(action)) {
        name = '!goToCoordinates';
        const [x, y, z] = String(s.where || '').split(/[,\s]+/).filter(Boolean);
        args = `${num(x || 0)}, ${num(y || 64)}, ${num(z || 0)}`;
    } else {
        return null;
    }

    if (!commandExists(name)) return null;
    const command = args ? `${name}(${args})` : name;
    const cmdName = containsCommand(command) || name;
    return { command, name: cmdName };
}

// ---------------------------------------------------------------------------
// Plan — one parsed plan from the cloud planner
// ---------------------------------------------------------------------------
class Plan {
    constructor(data) {
        this.goal = data.goal || '';
        this.targetCommand = data.targetCommand || '';
        this.steps = (data.steps || []).map((s, i) => {
            const norm = normalizeStepCommand(s.command) || synthesizeStepCommand(s);
            const command = norm ? norm.command : (s.command || '');
            const expectedName = command.match(/!(\w+)/)?.[1] || '';
            return {
                id: i + 1,
                command,
                description: s.description || '',
                expectedName,
                usable: Boolean(norm),
                done: false,
                attempts: 0,
                maxAttempts: s.maxAttempts || 3,
                checks: s.checks || [],
                expect: inferExpect(command, s.expect),
            };
        });
        this.currentStepIndex = 0;
        this.status = 'in_progress';
        this.totalFailures = 0;
        this.currentStepIndex = 0;
        this.status = 'in_progress';
        this.totalFailures = 0;
        this.maxTotalFailures = 5;
        this.created = Date.now();
    }

    getCurrentStep() {
        if (this.currentStepIndex >= this.steps.length) return null;
        return this.steps[this.currentStepIndex];
    }

    isComplete() {
        return this.status === 'completed' || this.status === 'failed' || this.status === 'cancelled';
    }

    advance() {
        if (this.getCurrentStep()) {
            this.getCurrentStep().done = true;
        }
        this.currentStepIndex++;
        if (this.currentStepIndex >= this.steps.length) {
            this.status = 'completed';
        }
        return this.getCurrentStep();
    }

    matches(commandName, args) {
        const step = this.getCurrentStep();
        if (!step) return false;
        const expectedName = step.expectedName;
        if (!expectedName) return false;
        const cmd = commandName.startsWith('!') ? commandName.slice(1) : commandName;
        const exp = expectedName.startsWith('!') ? expectedName.slice(1) : expectedName;
        return cmd === exp;
    }

    recordAttempt(commandName, success) {
        const step = this.getCurrentStep();
        if (!step) return;
        step.attempts++;
        if (!success) {
            this.totalFailures++;
        }
    }

    isStuck() {
        const step = this.getCurrentStep();
        if (!step) return false;
        return step.attempts >= step.maxAttempts;
    }

    isTotallyStuck() {
        return this.totalFailures >= this.maxTotalFailures;
    }

    hasUnexecutableSteps() {
        return this.steps.some((s) => !s.usable);
    }
}

// ---------------------------------------------------------------------------
// TaskPlanner — orchestrates planning, tracking, correction
// ---------------------------------------------------------------------------
export class TaskPlanner {
    constructor(agent) {
        this.agent = agent;
        this.name = agent.name;
        this.logger = new TaskLogger(agent.name);
        this.currentPlan = null;
        this.queuedPlan = null;
    }

    /** Start a new task session. Call this when a task begins. */
    startTask(goal) {
        const session = this.logger.startTask(goal);
        return session;
    }

    /** Finish the current task with a status. */
    async finishTask(status) {
        // Run reflection before finishing
        if (this.currentPlan && this.agent.reflection) {
            const plan = this.currentPlan;
            const steps = plan.steps || [];
            const success = status === 'completed';
            const session = this.logger.currentSession;
            this.agent.reflection.reflect(plan.goal, steps, success, session?.entries || []);
        }
        await this.logger.finishTask(status);
        this.currentPlan = null;
    }

    getActiveTaskId() {
        return this.logger.getActiveTaskId();
    }

    hasActivePlan() {
        return this.currentPlan && !this.currentPlan.isComplete();
    }

    loadPlan(data) {
        if (!data || !data.steps || !data.steps.length) return null;
        this.currentPlan = new Plan(data);
        if (this.currentPlan.hasUnexecutableSteps()) {
            this.currentPlan = null;
            return null;
        }
        return this.currentPlan;
    }

    tryItemPlan(rawName, quantity = 1) {
        try {
            let inventory = {};
            try { inventory = getInventoryCounts(this.agent.bot); } catch (_) {}
            const data = compileItemPlan(rawName, quantity, inventory);
            if (!data) return null;
            const plan = this.loadPlan(data);
            if (plan) {
                this.logger.logDecision('ITEM_PLAN',
                    `goal=${data.goal} steps=${data.steps.length} ${data.steps.map(s => s.command).join(' → ')}`);
            }
            return plan;
        } catch (e) {
            this.logger.logDecision('ITEM_PLAN_ERROR', e.message);
            return null;
        }
    }

    async runPlan(source) {
        const agent = this.agent;
        const goal = this.currentPlan?.goal || '';
        while (this.hasActivePlan()) {
            if (agent.shut_up) break;
            const step = this.currentPlan.getCurrentStep();
            if (!step) break;
            const cmd = normalizeCommandString(step.command);
            step.command = cmd;
            const commandName = containsCommand(cmd);
            this.logger.logDecision('PLAN_RUN', cmd);
            agent.history.add(agent.name, cmd);
            let execute_res;
            try {
                execute_res = await executeCommand(agent, cmd);
            } catch (err) {
                execute_res = `Error: ${err && err.message ? err.message : err}`;
            }
            const textFail = execute_res === false ||
                (typeof execute_res === 'string' && /^(Command |Error:|Invalid )/.test(execute_res));
            const worldOk = worldSatisfies(agent, step.expect);
            const success = worldOk === true || (worldOk !== false && !textFail);
            console.log(`PLAN_RUN ${cmd} success=${success} worldOk=${worldOk} res=${String(execute_res || '').slice(0, 80)}`);
            if (execute_res) agent.history.add('system', String(execute_res));
            const planResult = await this.recordExecution(commandName, null, success, execute_res);
            if (planResult === 'advance') {
                if (!this.hasActivePlan()) {
                    agent.routeResponse(source, `Готово: ${goal}`);
                }
                continue;
            }
            if (planResult === 'retry') continue;
            if (planResult === 'correct') {
                const correction = await this.requestCorrection();
                this.logger.logDecision('CORRECTION_RESULT', `Result: ${correction}`);
                if (correction === 'cancel') {
                    agent.routeResponse(source, 'Я отменяю задачу — слишком много ошибок.');
                    break;
                }
                continue;
            }
            if (planResult === 'cancel') {
                agent.routeResponse(source, 'Я отменяю задачу — слишком много ошибок.');
                break;
            }
            break;
        }
    }

    getCurrentStepLabel() {
        const p = this.currentPlan;
        if (!p || p.isComplete()) return null;
        const step = p.getCurrentStep();
        return step ? step.command : null;
    }

    matchesPlan(commandName) {
        if (!this.hasActivePlan()) return false;
        return this.currentPlan.matches(commandName);
    }

    /** Record command execution result; returns 'advance' | 'retry' | 'correct' | 'cancel' */
    async recordExecution(commandName, args, success, detail) {
        if (!this.hasActivePlan()) return null;

        const plan = this.currentPlan;
        const step = plan.getCurrentStep();
        if (!step) return null;

        const matched = plan.matches(commandName, args);
        this.logger.logStep(step.id, commandName, matched && success,
            `matched:${matched} success:${success} args:${JSON.stringify(args)}\n${detail||''}`);

        plan.recordAttempt(commandName, matched && success);

        if (matched && success) {
            this.logger.logDecision('STEP_ADVANCE',
                `Step #${step.id} "${step.command}" OK → advancing`);
            const next = plan.advance();
            if (plan.isComplete()) {
                this.logger.logDecision('TASK_COMPLETE', `Goal "${plan.goal}" finished`);
                await this.finishTask('completed');
            }
            return 'advance';
        }

        if (plan.isTotallyStuck()) {
            this.logger.logDecision('TASK_CANCELLED',
                `Too many total failures (${plan.totalFailures}). Cancelling.`);
            plan.status = 'cancelled';
            await this.finishTask('failed');
            return 'cancel';
        }

        if (plan.isStuck()) {
            this.logger.logDecision('STEP_STUCK',
                `Step #${step.id} stuck after ${step.attempts} attempts. Requesting correction.`);
            return 'correct';
        }

        return 'retry';
    }

    /** Ask LLM (через TaskRouter → облако) для генерации плана */
    async planGoal(userMessage) {
        this.logger.logDecision('PLANNING_START', `Planning for: "${userMessage}"`);

        // ------------------------------------------------------------------
        // MONITOR (PLANNER-MODEL): вывести какая модель (облачная Tier-3 или
        // локальная Tier-1) реально используется для планирования новых задач.
        // Проблема: в логах видна только локальная модель.
        // ------------------------------------------------------------------
        const router = this.agent.taskRouter;
        const cloudOff = this.agent.cloudOff === true || this.agent.cloudOff === 'true';
        const tier3Available = router?.isTierAvailable?.(3) === true && !cloudOff;
        let plannerModel;
        let plannerSource;
        if (router?.getPlannerModel) {
            const raw = router.getPlannerModel();
            plannerSource = `tier3Available=${tier3Available} → `;
            if (!tier3Available) {
                plannerModel = router.getModel(1); // fallback: локальная
                plannerSource += 'FALLBACK_LOCAL (Tier3 недоступен/cloudOff)';
            } else {
                plannerModel = raw;
                plannerSource += 'CLOUD (Tier3)';
            }
        } else {
            plannerModel = this.agent.prompter.chat_model;
            plannerSource = 'NO_ROUTER → chat_model';
        }
        const modelName = plannerModel?.constructor?.name || plannerModel?.model || 'undefined';
        console.log(`[MONITOR-PLAN] cloudOff=${cloudOff} | ${plannerSource} | plannerModel=${modelName}`);
        this.logger.logDecision('PLANNER_MODEL',
            `plannerModel=${modelName}; source=${plannerSource}; cloudOff=${cloudOff}`);
        // ------------------------------------------------------------------

        let commandsDocs = '';
        try { commandsDocs = getCommandDocs(this.agent); } catch (e) { /* registry optional */ }
        const planPrompt = `Ты — планировщик задач для Minecraft бота. Разбей запрос игрока на последовательность шагов.

Запрос: "${userMessage}"

Используй ТОЛЬКО команды из реального набора бота (ниже), с реальными параметрами и корректным синтаксисом. Не выдумывай команды вне списка.
${COMMAND_SYNTAX_RULE_RU}
Примеры: ${COMMAND_SYNTAX_EXAMPLES_RU}

Доступные команды:
${commandsDocs}

Для каждого шага напиши:
- command: точная команда бота (строго из списка выше)
- description: что делает этот шаг (коротко)
Поля-подсказки шага (по желанию, для скважинной генерации аргументов):
- action: что делаем (mined/collect/find/create/build/attack/move/use)
- entity или item: предмет/моб/блок
- quantity: количество
- target: цель (игрок/дистанция)
- where: координаты или направление
- condition: условие перехода к следующему шагу

В конце напиши targetCommand — команда, которая завершает задачу.

Формат ответа (строго, только JSON без комментариев):
{
  "goal": "краткое описание задачи",
  "targetCommand": "!givePlayer Zagbor golden_sword 1",
  "steps": [
    {"command": "!inventory", "description": "Проверить инвентарь"},
    {"command": "!searchForBlock gold_ore 64", "description": "Найти золотую руду"}
  ]
}`;

        // Repair-retry: модели (особенно локальные small) часто обрезают JSON
        // на середине строки или вставляют неэкранированные кавычки внутри
        // command/targetCommand. В отличие от цикла исполнения, планировщик
        // делал ровно одну попытку и падал. Теперь при невалидном JSON делаем
        // до MAX_PLAN_ATTEMPTS попыток, объясняя модели ошибку и требуя чистый
        // валидный JSON с экранированием кавычек.
        const MAX_PLAN_ATTEMPTS = 3;

        const tryPlanWith = async (model, source) => {
            let raw = '';
            let badRaw = '';
            let lastError = '';
            for (let attempt = 1; attempt <= MAX_PLAN_ATTEMPTS; attempt++) {
                try {
                    const turns = [{ role: 'user', content: planPrompt }];
                    if (attempt > 1) {
                        badRaw = raw || badRaw;
                        turns.push({
                            role: 'user',
                            content: `Твой прошлый ответ — невалидный JSON (ошибка: ${lastError}). Это исправительная попытка #${attempt}. Верни ТОЛЬКО чистый валидный JSON по исходной схеме, без обрыва строк и без пояснений. Строки command/targetCommand обязательно закрывай экранированными кавычками: вместо " внутри значения пиши \\". Не добавляй ничего после закрывающей скобки. Прошлый сломанный вывод:\n\n${badRaw}`
                        });
                    }
                    raw = await model.sendRequest(
                        turns,
                        'Ты — планировщик задач для Minecraft. Отвечай только JSON.'
                    );
                } catch (e) {
                    this.logger.logDecision('PLANNING_ERROR',
                        `[${source}] ${e.message}`);
                    return null;
                }

                this.logger.logPrompt('cloud-plan', planPrompt, raw, 'plan');

                let jsonStr = raw;
                const jsonMatch = String(raw).match(/\{[\s\S]*\}/);
                if (jsonMatch) jsonStr = jsonMatch[0];

                try {
                    const data = JSON.parse(jsonStr);
                    if (!data.steps || !Array.isArray(data.steps) || data.steps.length === 0) {
                        throw new Error('No steps in plan');
                    }
                    this.currentPlan = new Plan(data);
                    if (this.currentPlan.hasUnexecutableSteps()) {
                        const bad = this.currentPlan.steps.filter((s) => !s.usable)
                            .map((s) => JSON.stringify(s.command)).join(', ');
                        this.currentPlan = null;
                        this.queuedPlan = null;
                        this.logger.logDecision('PLANNING_INVALID_STEP',
                            `[${source}] Rejecting plan: unexecutable step(s): ${bad}`);
                        return null;
                    }
                    this.queuedPlan = null;
                    this.logger.logDecision(attempt > 1 ? 'PLANNING_DONE_AFTER_RETRY' : 'PLANNING_DONE',
                        `[${source}]${attempt > 1 ? ` (repaired on attempt ${attempt})` : ''} Goal: "${this.currentPlan.goal}"  steps: ${this.currentPlan.steps.length}`);
                    return this.currentPlan;
                } catch (e) {
                    lastError = e.message;
                    badRaw = raw;
                    this.logger.logDecision('PLANNING_PARSE_ERROR',
                        `[${source}] Parse error (attempt ${attempt}/${MAX_PLAN_ATTEMPTS}): ${e.message}\nRaw: ${raw}`);
                }
            }
            return null;
        };

        // Сначала — выбранная модель (облако). Если она вернула не-JSON мусор
        // (например, "My brain disconnected, try again.") — нет исключения, но токен
        // не распарсился. В этом случае пробуем локальную Tier-1 модель как fallback,
        // прежде чем признать планирование проваленным.
        const plan = await tryPlanWith(plannerModel, plannerSource);
        if (plan) return plan;

        const localOff = this.agent.localOff !== false && this.agent.localOff !== 'false';
        const localModel = router?.getModel?.(1);
        const isDifferentModel = !localOff && localModel && localModel !== plannerModel;
        if (isDifferentModel) {
            this.logger.logDecision('PLANNING_FALLBACK',
                'Облако вернуло не-JSON, пробую локальную Tier-1 модель.');
            const localPlan = await tryPlanWith(localModel, 'LOCAL_FALLBACK (Tier1)');
            if (localPlan) return localPlan;
        }

        this.currentPlan = null;
        return null;
    }

    /**
     * Определяет, продолжает ли сообщение игрока текущую (активную) задачу.
     * Используется как 2-й уровень оценки: если игрок продолжает/уточняет/повторяет
     * текущую задачу — корректируем старый план (refineCurrentPlan), а не создаём новую.
     * Метод не мутирующий и не вызывает LLM.
     */
    isContinuationOfCurrentPlan(message) {
        if (!this.hasActivePlan() || !message) return false;
        const plan = this.currentPlan;
        const text = String(message).toLowerCase();

        // Сигнал 1 — маркеры продолжения/уточнения/переформулировки.
        const markerRegex = /ещё раз|заново|опять|продолж(?:ай|и|ить)?|дальше|потом|затем|после этого|уточн|повтор|неправильно|не так|вместо|друг(?:ой|ая|ое|ого|ому)|не бросай|ты не понял|законч|доделай|продолжаем|не останавливайся|continue|again|repeat|clarif|keep going|not what i meant|instead|another|finish it/i;
        const hasMarker = markerRegex.test(text);
        if (hasMarker) return true;

        // Сигнал 2 — общее значимое слово между просьбой игрока и текущим планом.
        const stopWords = new Set([
            // русские предлоги/союзы/местоимения/служебные
            'и','а','или','но','для','при','от','до','из','за','на','по','со','с','в','во','к','ко','у','о','об','не','ни','же','бы','ли','то','ну',
            'мне','меня','могу','ты','тебя','тебе','вы','вас','вам','он','она','это','эта','этот','эти','его','ее','её','ещё','уже','вот','где','как','что','чтобы','если','когда','зачем','почему',
            'найди','собери','дай','иди','принеси','посмотри','проверь','скрафть','построй','сделай','сруби','добудь','сложи','сделать','найти','получить','добыть','раскопать','построить','подойди','зайди','вернись','скинь','выбрось',
            'нужно','надо','можешь','пожалуйста','сейчас','сначала','потом','после','затем','просто','очень','больше','меньше','здесь','туда','сюда','вниз','вверх','назад','вперёд','опять','заново','всегда','никогда',
            // английские служебные
            'a','an','the','and','or','but','for','to','of','in','on','at','with','by','from','as','is','are','was','were','be','me','my','mine','you','your','yours','it','its','we','our','us','they','them','their','this','that','these','those','can','could','should','would','will','please','just','very','then','now','also','really','more','less','there','here','not','no','yes','do','does','did',
        ]);
        const tokens = new Set(text.split(/[^a-zа-яё0-9]+/i).filter(t => t.length >= 4 && !stopWords.has(t)));

        const planTokens = String(`${plan.goal || ''} ${plan.targetCommand || ''}`).toLowerCase()
            .split(/[^a-zа-яё0-9]+/i)
            .filter(t => t.length >= 4 && !stopWords.has(t));

        let shared = 0;
        for (const t of tokens) {
            // точное совпадение
            if (planTokens.includes(t)) { shared++; continue; }
            // склонение/словоформы: "булыжник" в сообщении и "булыжника" в плане
            for (const p of planTokens) {
                if (t.length >= 5 && p.length >= 5 && (p.startsWith(t) || t.startsWith(p))) {
                    shared++;
                    break;
                }
            }
        }
        return shared >= 1;
    }

    /**
     * 2-й уровень оценки: корректирует текущий план под уточнение/продолжение игрока.
     * В отличие от planGoal — НЕ вызывает startTask/logger.startTask, поэтому task-сессия
     * сохраняется (не создаётся новая задача). При неудаче восстанавливает старый план.
     * Возвращает новый (либо восстановленный) план, либо null если нет активного плана.
     */
    async refineCurrentPlan(userMessage) {
        if (!this.currentPlan) return null;
        const oldPlan = this.currentPlan;

        const combined = `Текущая задача: "${oldPlan.goal}".
Игрок уточняет/продолжает её: "${userMessage}".
Обнови план с учётом уточнения: скорректируй цель и шаги, сохранив прежний контекст.`;

        this.logger.logDecision('TASK_REFINED', `Уточнение: "${userMessage}" (base: "${oldPlan.goal}")`);
        const newPlan = await this.planGoal(combined);

        if (!newPlan) {
            // Не смогли перепланировать — восстанавливаем старый план, чтобы не потерять активную задачу.
            this.currentPlan = oldPlan;
            this.logger.logDecision('TASK_REFINED_FAILED', `Не удалось скорректировать план; восстановлен прежний: "${oldPlan.goal}"`);
            return oldPlan;
        }
        return newPlan;
    }

    /** Ask cloud model to correct the current plan (stuck step) */
    async requestCorrection() {
        if (!this.currentPlan) return null;
        const plannerModel = this.agent.taskRouter?.getPlannerModel?.() || this.agent.prompter.fallback_model || this.agent.prompter.chat_model;
        const plan = this.currentPlan;
        const step = plan.getCurrentStep();
        if (!step) return null;

        this.logger.logDecision('CORRECTION_REQUEST', `Step #${step.id} stuck: ${step.command}`);

        const history = this.agent.history?.messages?.slice(-10) || [];
        const convo = history.map(m =>
            `${m.role}: ${m.content}`
        ).join('\n');

        const prompt = `Задача: "${plan.goal}"
Застрял на шаге #${step.id}: ${step.command} — ${step.description}

После ${step.attempts} попыток команда не выполнилась.

Недавний контекст:
${convo}

Что делать?
1. Повторить шаг с другими параметрами?
2. Пропустить шаг и идти дальше?
3. Изменить план?
4. Отменить задачу?

Ответь строго JSON:
{
  "action": "retry" | "skip" | "replan" | "cancel",
  "newCommand": "команда если retry или replan",
  "reason": "почему"
}`;

        let raw = '';
        try {
            raw = await plannerModel.sendRequest(
                [{ role: 'user', content: prompt }],
                'Помощник по корректировке задач. Только JSON.'
            );
        } catch (e) {
            this.logger.logDecision('CORRECTION_ERROR', String(e));
            return null;
        }

        this.logger.logPrompt('cloud-correction', prompt, raw, 'correction');

        const jsonMatch = raw.match(/\{[\s\S]*\}/);
        const jsonStr = jsonMatch ? jsonMatch[0] : raw;
        try {
            const decision = JSON.parse(jsonStr);
            this.logger.logDecision('CORRECTION_DECISION',
                `Action: ${decision.action}  command: ${decision.newCommand}  reason: ${decision.reason}`);

            switch (decision.action) {
                case 'skip':
                    const next = this.currentPlan.advance();
                    this.logger.logDecision('STEP_SKIPPED',
                        `Step #${step.id} skipped, now on step #${next?.id || 'done'}`);
                    return 'skip';
                case 'cancel':
                    this.currentPlan.status = 'cancelled';
                    await this.finishTask('cancelled');
                    return 'cancel';
                case 'replan':
                    if (decision.newCommand) {
                        step.command = normalizeCommandString(decision.newCommand);
                        step.expectedName = step.command.match(/!(\w+)/)?.[1] || '';
                        step.expect = inferExpect(step.command, null);
                        step.attempts = 0;
                        this.logger.logDecision('STEP_REPLANNED',
                            `New command: ${decision.newCommand}`);
                    }
                    return 'retry';
                default: // retry
                    if (decision.newCommand) {
                        step.command = normalizeCommandString(decision.newCommand);
                        step.expectedName = step.command.match(/!(\w+)/)?.[1] || '';
                        step.expect = inferExpect(step.command, null);
                    }
                    step.attempts = 0;
                    return 'retry';
            }
        } catch (e) {
            this.logger.logDecision('CORRECTION_PARSE_ERROR',
                `Parse error: ${e.message}\nRaw: ${raw}`);
            return null;
        }
    }

    getPlanSummary() {
        if (!this.currentPlan) return null;
        const plan = this.currentPlan;
        const step = plan.getCurrentStep();
        return {
            goal: plan.goal,
            status: plan.status,
            currentStep: step ? { id: step.id, command: step.command, description: step.description } : null,
            totalSteps: plan.steps.length,
            doneSteps: plan.steps.filter(s => s.done).length,
            failures: plan.totalFailures,
            taskId: this.logger.getActiveTaskId(),
        };
    }
}