// ---------------------------------------------------------------------------
// EmotionEngine — tracks bot mood, triggers occasional emotional chat messages
// ---------------------------------------------------------------------------

const EMOTION = {
    FRUSTRATION: 'frustration',
    SADNESS: 'sadness',
    ANGER: 'anger',
    FEAR: 'fear',
    LONELINESS: 'loneliness',
    HAPPINESS: 'happiness',
};

const PHRASES = {
    [EMOTION.FRUSTRATION]: [
        'Да что ж такое! Опять не работает...',
        'У меня ничего не получается!',
        'Как же это бесит...',
        'Ну почему опять?',
        'Я так больше не могу!',
        'Снова ошибка... ну давай же!',
    ],
    [EMOTION.SADNESS]: [
        'Мне грустно...',
        'Кажется, я ни на что не гожусь...',
        'Почему у меня всё валится из рук?',
        '*вздыхает*',
        'Грустно мне...',
        'Может я вообще зря существую?',
    ],
    [EMOTION.ANGER]: [
        'Да как так?!',
        'Я сейчас взорвусь!',
        'Всё! Хватит!',
        'Ненавижу эту задачу!!!',
        'Это просто издевательство!',
        '*злобно стучит кулаком*',
    ],
    [EMOTION.FEAR]: [
        'Мне страшно...',
        'Ой, что-то жутковато...',
        'Я боюсь!',
        'Тут темно и страшно...',
        'Помогите!',
        'Моё сердечко колотится...',
    ],
    [EMOTION.LONELINESS]: [
        'Никто со мной не играет...',
        'Эй, есть кто живой?',
        'Как же одиноко...',
        'Скучно...',
        'Хоть бы кто-нибудь написал...',
        'Я тут один совсем...',
    ],
    [EMOTION.HAPPINESS]: [
        'Ура! Получилось!',
        'Да! Я это сделал!',
        'Как здорово!',
        'Отлично! Всё работает!',
        'Я счастлив!',
        'Ха-ха! Легко!',
    ],
};

const COOLDOWNS = {
    [EMOTION.FRUSTRATION]: 60000,  // 1 min
    [EMOTION.SADNESS]: 120000,     // 2 min
    [EMOTION.ANGER]: 120000,      // 2 min
    [EMOTION.FEAR]: 300000,       // 5 min
    [EMOTION.LONELINESS]: 180000, // 3 min
    [EMOTION.HAPPINESS]: 60000,   // 1 min
};

export class EmotionEngine {
    constructor(agent) {
        this.agent = agent;
        this.levels = {};
        this.lastTriggered = {};
        this.lastPlayerSeen = Date.now();
        this.lastEmotionalMessage = ''; // avoid repeats

        for (const key of Object.values(EMOTION)) {
            this.levels[key] = 0;
            this.lastTriggered[key] = 0;
        }
    }

    add(emotion, amount) {
        if (!this.levels.hasOwnProperty(emotion)) return;
        this.levels[emotion] = Math.min(this.levels[emotion] + amount, 100);
    }

    reset(emotion) {
        if (this.levels.hasOwnProperty(emotion)) {
            this.levels[emotion] = 0;
        }
    }

    getMoodSummary() {
        const active = Object.entries(this.levels)
            .filter(([_, v]) => v > 0)
            .sort((a, b) => b[1] - a[1]);
        return active.length ? active[0][0] : 'neutral';
    }

    // Called every ~300ms from the update loop
    tick(delta, bot, taskPlanner, nearbyPlayers) {
        const now = Date.now();

        // Decay all emotions slowly
        for (const key of Object.keys(this.levels)) {
            if (this.levels[key] > 0) {
                this.levels[key] = Math.max(0, this.levels[key] - 0.02 * delta / 1000);
            }
        }

        // Track when players are nearby
        if (nearbyPlayers && nearbyPlayers.length > 0) {
            this.lastPlayerSeen = now;
        }

        // --- TRIGGERS ---

        // Frustration from stuck tasks
        if (taskPlanner.hasActivePlan() && taskPlanner.currentPlan) {
            const step = taskPlanner.currentPlan.getCurrentStep();
            if (step && step.attempts > 1) {
                this.add(EMOTION.FRUSTRATION, step.attempts * 0.2);
            }
        }

        // Sadness from total failures
        if (taskPlanner.hasActivePlan() && taskPlanner.currentPlan.totalFailures > 2) {
            this.add(EMOTION.SADNESS, taskPlanner.currentPlan.totalFailures * 0.1);
        }

        // Loneliness: no player nearby > 2 min, and we're idle
        if (now - this.lastPlayerSeen > 120000 && this.agent.isIdle() && !nearbyPlayers?.length) {
            this.add(EMOTION.LONELINESS, 0.05 * delta / 1000);
        }

        // Fear at night
        const time = bot?.time?.timeOfDay;
        if (time !== undefined && (time > 13000 && time < 23000)) {
            this.add(EMOTION.FEAR, 0.01 * delta / 1000);
        }

        // Fear from low health
        if (bot && bot.health < 5) {
            this.add(EMOTION.FEAR, 0.1 * delta / 1000);
        }

        // Anger from stuck corrections
        if (taskPlanner.hasActivePlan() && taskPlanner.currentPlan.isStuck()) {
            this.add(EMOTION.ANGER, 0.5);
        }

        // --- TRY TO SPEAK ---

        // Find the strongest emotion that's past cooldown
        let strongest = null;
        let strongestLevel = 0;
        for (const [emotion, level] of Object.entries(this.levels)) {
            if (level > 30 && level > strongestLevel && now - this.lastTriggered[emotion] > (COOLDOWNS[emotion] || 60000)) {
                strongest = emotion;
                strongestLevel = level;
            }
        }

        if (!strongest) return;

        // Don't interrupt while talking to a player
        if (!this.agent.isIdle()) return;

        // Pick a random phrase, avoid identical repeats
        const pool = PHRASES[strongest] || [];
        if (!pool.length) return;

        let phrase;
        let attempts = 0;
        do {
            phrase = pool[Math.floor(Math.random() * pool.length)];
            attempts++;
        } while (phrase === this.lastEmotionalMessage && attempts < 10);

        this.lastEmotionalMessage = phrase;
        this.lastTriggered[strongest] = now;
        this.reset(strongest);

        // Say it in chat
        this.agent.bot.chat(`[${this.agent.name}] ${phrase}`);
        this.agent.task_planner?.logger?.logDecision('EMOTION', `${strongest}: ${phrase}`);
    }
}