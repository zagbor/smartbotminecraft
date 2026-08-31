// ---------------------------------------------------------------------------
// TaskRouter — двухуровневая маршрутизация с динамическим выбором модели.
//   Tier 1 (EXECUTOR): локальная модель — выполнение подзадач
//   Tier 3 (PLANNER):  облачная модель — декомпозиция и исправление ошибок
//   Tier 2 (HYBRID):   динамический выбор на основе сложности
//
// Логика:
//   - Простые команды (одношаговые) → локальная модель (Tier 1)
//   - Сложные (многошаговые, требующие рассуждений) → облачная модель (Tier 3)
//   - Если локальная застряла → облачная исправляет
//   - Если облачная недоступна → fallback на локальную
// ---------------------------------------------------------------------------

const TIER_NAMES = {
    1: 'executor (local)',
    2: 'hybrid (dynamic)',
    3: 'planner (cloud)',
};

export class TaskRouter {
    constructor(agent) {
        this.agent = agent;
        this.cloudOff = agent.cloudOff === true || agent.cloudOff === 'true';
        this.localOff = agent.localOff !== false && agent.localOff !== 'false';
        this.tierStatus = { 1: !this.localOff, 2: !this.localOff && !this.cloudOff, 3: !this.cloudOff };
        this.history = [];
        this.fallbackCount = 0;
        this.maxFallbacks = 3;
    }

    setCloudOff(val) {
        this.cloudOff = val;
        this.tierStatus[3] = !val;
        this.tierStatus[2] = !this.localOff && !val;
        this.resetFailures();
    }

    setLocalOff(val) {
        this.localOff = val === true || val === 'true';
        this.tierStatus[1] = !this.localOff;
        this.tierStatus[2] = !this.localOff && !this.cloudOff;
        this.resetFailures();
    }

    resetFailures() {
        this.fallbackCount = 0;
        this.history = [];
    }

    markTierFailed(tier) {
        this.tierStatus[tier] = false;
        this.fallbackCount++;
        console.warn(`[TaskRouter] Tier ${tier} (${TIER_NAMES[tier]}) помечен как недоступный (попытка ${this.fallbackCount}/${this.maxFallbacks}).`);
    }

    markTierAvailable(tier) {
        this.tierStatus[tier] = true;
    }

    isTierAvailable(tier) {
        return this.tierStatus[tier] === true;
    }

    /** Получить модель для указанного Tier */
    getModel(tier) {
        const p = this.agent.prompter;
        switch (tier) {
            case 1:
                return p.self_prompt_model || p.chat_model;
            case 2:
            case 3:
                return p.chat_model;
            default:
                return p.chat_model;
        }
    }

    /** Определить сложность команды */
    assessComplexity(command) {
        if (!command) return 0;
        const cmd = command.toLowerCase();
        // Простые одношаговые команды
        const simplePatterns = ['!inventory', '!stats', '!nearbyBlocks', '!craftable', '!stop', '!goToBed'];
        if (simplePatterns.some(p => cmd.includes(p))) return 1;
        // Средней сложности (2-3 шага)
        const mediumPatterns = ['!collectBlocks', '!goToCoordinates', '!followPlayer', '!attack'];
        if (mediumPatterns.some(p => cmd.includes(p))) return 2;
        // Сложные (многошаговые, требуют планирования)
        const complexPatterns = ['!craftRecipe', '!smeltItem', '!givePlayer', '!placeHere'];
        if (complexPatterns.some(p => cmd.includes(p))) return 3;
        return 2; // default medium
    }

    /** Динамический выбор модели на основе сложности */
    selectTier(command) {
        const complexity = this.assessComplexity(command);
        if (this.cloudOff) return 1; // только локальная
        if (this.localOff) return 3; // только облачная
        
        if (complexity === 1 && this.isTierAvailable(1)) return 1; // простая → локальная
        if (complexity === 2 && this.isTierAvailable(2)) return 2; // средняя → гибрид (локальная + облачная проверка)
        if (complexity === 3 && this.isTierAvailable(3)) return 3; // сложная → облачная
        
        // Fallback
        if (this.isTierAvailable(1)) return 1;
        if (this.isTierAvailable(3)) return 3;
        return 1; // последний fallback
    }

    /** Получить модель для планирования */
    getPlannerModel() {
        return this.isTierAvailable(3) ? this.getModel(3) : this.getModel(1);
    }

    /** Исполнение с динамическим выбором */
    async routeExecution(history, command) {
        const tier = this.selectTier(command);
        this.history.push({ tier, command, timestamp: Date.now() });
        
        switch (tier) {
            case 1:
                return this._sendSafe(this.getModel(1), history, this._prompt('executor'), { tier: 1, reason: 'executor (local)' }, 3);
            case 2:
                // Гибрид: сначала локальная, если не удалось → облачная
                const localResult = await this._sendSafe(this.getModel(1), history, this._prompt('executor'), { tier: 1, reason: 'executor (local) - hybrid' }, 3);
                if (localResult && !localResult.response.includes('Error') && !localResult.response.includes('не найдена')) {
                    return localResult;
                }
                console.log('[TaskRouter] Local model failed in hybrid mode, falling back to cloud.');
                return this._send(this.getModel(3), history, this._prompt('planner'), { tier: 3, reason: 'hybrid → cloud fallback' });
            case 3:
                return this._send(this.getModel(3), history, this._prompt('planner'), { tier: 3, reason: 'planner (cloud)' });
            default:
                return this._send(this.getModel(1), history, this._prompt('executor'), { tier: 1, reason: 'default (local)' });
        }
    }

    /** Исправление ошибки — облако с fallback на локальную */
    async routeCorrection(history) {
        if (this.fallbackCount >= this.maxFallbacks) {
            console.warn('[TaskRouter] Max fallbacks reached, returning null.');
            return null;
        }
        if (this.isTierAvailable(3)) {
            return this._send(this.getModel(3), history, this._prompt('correction'), { tier: 3, reason: 'correction (cloud)' });
        } else if (this.isTierAvailable(1)) {
            console.warn('[TaskRouter] Cloud unavailable for correction, falling back to local.');
            return this._send(this.getModel(1), history, this._prompt('executor'), { tier: 1, reason: 'correction → local fallback' });
        }
        return null;
    }

    async _sendSafe(model, history, systemPrompt, classification, fallbackTier) {
        try {
            const result = await model.sendRequest(history, systemPrompt);
            return {
                response: result,
                tier: classification.tier,
                reason: classification.reason,
                model: model.constructor?.name || 'unknown',
            };
        } catch (e) {
            this.markTierFailed(classification.tier);
            console.warn(`[TaskRouter] ${TIER_NAMES[classification.tier]} ошибка:`, e.message);
            if (fallbackTier && this.isTierAvailable(fallbackTier) && this.fallbackCount < this.maxFallbacks) {
                const fbModel = this.getModel(fallbackTier);
                classification.tier = fallbackTier;
                classification.reason += ` → fallback Tier ${fallbackTier}`;
                return this._send(fbModel, history, this._prompt(
                    fallbackTier === 3 ? 'planner' : 'executor'
                ), classification);
            }
            return null;
        }
    }

    async _send(model, history, systemPrompt, classification) {
        try {
            const result = await model.sendRequest(history, systemPrompt);
            return {
                response: result,
                tier: classification.tier,
                reason: classification.reason,
                model: model.constructor?.name || 'unknown',
            };
        } catch (e) {
            this.markTierFailed(classification.tier);
            console.warn(`[TaskRouter] ${TIER_NAMES[classification.tier]} ошибка:`, e.message);
            return null;
        }
    }

    /** Системный промпт в зависимости от режима */
    _prompt(mode) {
        const base = this.agent.prompter.profile.conversing || '';
        switch (mode) {
            case 'executor':
                return base + '\nВАЖНО: Ты в режиме ИСПОЛНИТЕЛЯ. У тебя уже есть план задачи. Просто выполняй команды шаг за шагом. Отвечай коротко, сразу командуй. Не размышляй, не перепланируй.';
            case 'correction':
                return base + '\nВАЖНО: Предыдущая попытка выполнения команды не удалась. Проанализируй проблему и дай исправленную команду. Если ошибка синтаксическая — исправь синтаксис. Если логическая — предложи альтернативу.';
            default:
                return base;
        }
    }

    getStatus() {
        const plannerModel = this.getModel(3);
        const executorModel = this.getModel(1);
        const plannerOk = this.isTierAvailable(3) && !!plannerModel;
        const executorOk = this.isTierAvailable(1) && !!executorModel;
        return {
            planner: plannerOk,
            executor: executorOk && !this.localOff,
            hybrid: this.isTierAvailable(2) && !this.localOff && !this.cloudOff,
            cloudOff: this.cloudOff,
            localOff: this.localOff,
            fallbackCount: this.fallbackCount,
            maxFallbacks: this.maxFallbacks,
            plannerModel: plannerModel?.constructor?.name || '—',
            executorModel: this.localOff ? '(disabled)' : (executorModel?.constructor?.name || '—'),
            historyLength: this.history.length,
        };
    }
}