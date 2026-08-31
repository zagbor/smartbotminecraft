// ---------------------------------------------------------------------------
// TaskEvaluator — полностью локальный, без облачных вызовов.
// Определяет намерение игрока по ключевым словам/регуляркам.
// ---------------------------------------------------------------------------

import { containsCommand, commandExists } from './commands/index.js';

const DECISIONS = new Set(['execute', 'plan', 'clarify', 'decline', 'chat']);

function buildPatterns(player) {
    const p = player || 'Zagbor';
    return [
        // --- ДВИЖЕНИЕ ---
        { re: /подойди\s+ко\s+мне/i,                                               cmd: (m) => `!goToPlayer("${p}", 3)`,                  decision: 'execute' },
        { re: /под(?:ой|х)д(?:и|ь)\s+(?:ко\s+)?(?:мне\s+)?(?:к\s+)?(\S+)/i,    cmd: (m) => `!goToPlayer("${m[1]}", 3)`,                decision: 'execute' },
        { re: /иди\s+(?:ко\s+)?(?:мне|сюда)/i,                                    cmd: (m) => `!goToPlayer("${p}", 3)`,                  decision: 'execute' },
        { re: /след(?:уй|и)\s+за\s+(?:мной|(\S+))/i,                              cmd: (m) => `!followPlayer("${m[1]||p}", 4)`,           decision: 'execute' },
        { re: /иди\s+(?:к|до)\s+(\S+)/i,                                           cmd: (m) => `!goToPlayer("${m[1]}", 3)`,                decision: 'execute' },

        // --- СБОР / ДОБЫЧА ---
        { re: /собери\s+(?:бло(?:к|ки|ков)\s+)?(\S+\s*\S*)/i,                    cmd: (m) => `!collectBlocks("${m[1]}", 10)`,            decision: 'execute' },
        { re: /добуд(?:ь|и)\s+(\S+)/i,                                             cmd: (m) => `!collectBlocks("${m[1]}", 10)`,            decision: 'execute' },
        { re: /копай\s+(\S+)/i,                                                    cmd: (m) => `!collectBlocks("${m[1]}", 10)`,            decision: 'execute' },

        // --- ПОИСК ---
        { re: /найд(?:и)\s+(\S+)/i,                                                cmd: (m) => `!searchForBlock("${m[1]}", 64)`,           decision: 'execute' },
        { re: /поищи\s+(\S+)/i,                                                    cmd: (m) => `!searchForBlock("${m[1]}", 64)`,           decision: 'execute' },

        // --- АТАКА ---
        { re: /убей\s+(\S+)/i,                                                     cmd: (m) => `!attack("${m[1]}")`,                       decision: 'execute' },
        { re: /атак(?:уй|а)\s+(\S+)/i,                                             cmd: (m) => `!attack("${m[1]}")`,                       decision: 'execute' },
        { re: /бей\s+(\S+)/i,                                                      cmd: (m) => `!attack("${m[1]}")`,                       decision: 'execute' },

        // --- КРАФТ / СЛОЖНЫЕ ДЕЙСТВИЯ (plan) ---
        { re: /сдела(?:й|ть)\s+(?:мне\s+)?(?:для\s+меня\s+)?(\S+\s*\S*)/i,        cmd: null,                                               decision: 'plan' },
        { re: /скрафт(?:ить|и|ь)\s+(?:мне\s+)?(?:для\s+меня\s+)?(\S+\s*\S*)/i,        cmd: null,                                               decision: 'plan' },
        { re: /созда(?:й|ть)\s+(?:мне\s+)?(?:для\s+меня\s+)?(\S+\s*\S*)/i,        cmd: null,                                               decision: 'plan' },
        { re: /принес(?:и|ть)\s+(?:мне\s+)?(\S+\s*\S*)/i,                         cmd: null,                                               decision: 'plan' },
        { re: /постр(?:ой|оить)\s+(?:мне\s+)?(?:для\s+меня\s+)?(\S+\s*\S*\s*\S*)/i,   cmd: null,                                          decision: 'plan' },

        // --- ПЕРЕДАЧА ПРЕДМЕТА ---
        { re: /(?:^|\s)да(?:й|ть)\s+(?:мне\s+)?(\S+\s*\S*)/i,                         cmd: (m) => `!givePlayer("${p}", "${m[1]}", 1)`,         decision: 'execute' },
        { re: /(?:^|\s)отда(?:й|ть)\s+(?:мне\s+)?(\S+\s*\S*)/i,                       cmd: (m) => `!givePlayer("${p}", "${m[1]}", 1)`,         decision: 'execute' },

        // --- ЭКИПИРОВКА ---
        { re: /надень\s+(\S+)/i,                                                   cmd: (m) => `!equip("${m[1]}")`,                         decision: 'execute' },
        { re: /экипиру(?:й|ть)\s+(\S+)/i,                                          cmd: (m) => `!equip("${m[1]}")`,                         decision: 'execute' },

        // --- ЕДА ---
        { re: /съе(?:шь|сть)\s+(\S+)/i,                                            cmd: (m) => `!consume("${m[1]}")`,                       decision: 'execute' },
        { re: /выпей\s+(\S+)/i,                                                    cmd: (m) => `!consume("${m[1]}")`,                       decision: 'execute' },

        // --- РАЗМЕЩЕНИЕ ---
        { re: /постав(?:ь|ить)\s+(?:факел|блок)\s+(\S+)?/i,                       cmd: (m) => `!placeHere("${m[1]||'torch'}")`,            decision: 'execute' },
        { re: /полож(?:и|ить)\s+(\S+)/i,                                           cmd: (m) => `!placeHere("${m[1]}")`,                     decision: 'execute' },

        // --- ДЕЙСТВИЯ ---
        { re: /спать|ложись|иди\s+спать/i,                                        cmd: () => '!goToBed',                                  decision: 'execute' },
        { re: /посмотр(?:и|еть)\s+(?:на\s+)?(?:меня|(\S+))/i,                     cmd: (m) => `!lookAtPlayer("${m[1]||p}", "at")`,        decision: 'execute' },
        { re: /смотр(?:и|еть)\s+(?:на\s+)?(?:меня|(\S+))/i,                       cmd: (m) => `!lookAtPlayer("${m[1]||p}", "at")`,        decision: 'execute' },
        { re: /выброс(?:ь|и)\s+(\S+)/i,                                            cmd: (m) => `!discard("${m[1]}", 1)`,                    decision: 'execute' },

        // --- СОСТОЯНИЕ ---
        { re: /стой(?:й)?(?:,\s*)?(?:\s*на\s*месте)?(?:\s*(\d+))?/i,             cmd: (m) => `!stay(${m[1]||30})`,                        decision: 'execute' },
        { re: /жди(?:\s+(\d+))?/i,                                                 cmd: (m) => `!stay(${m[1]||30})`,                        decision: 'execute' },
        { re: /останов(?:ись|ить)/i,                                               cmd: () => '!stop',                                     decision: 'execute' },
        { re: /стоп/i,                                                             cmd: () => '!stop',                                     decision: 'execute' },

        // --- ЗАПРОСЫ ---
        { re: /(?:что|покажи|открой)\s+(?:вокруг|рядом|поблизости)/i,             cmd: () => '!nearbyBlocks',                             decision: 'execute' },
        { re: /(?:что|покажи|открой)\s+инвентарь/i,                               cmd: () => '!inventory',                                decision: 'execute' },
        { re: /(?:где|статус|статы|мои\s+статы)/i,                                cmd: () => '!stats',                                    decision: 'execute' },
        { re: /(?:что(?:\s+ты)?\s+умеешь|помощь|помоги|команды|help)/i,                cmd: () => '!help',                                     decision: 'execute' },
        { re: /(?:что\s+скрафтить|рецепты|что\s+можно\s+сделать)/i,               cmd: () => '!craftable',                                decision: 'execute' },

        // --- НЕВОЗМОЖНЫЕ ДЕЙСТВИЯ ---
        { re: /пок(?:а|о)ка(?:й|ть|кать)|кака(?:й|ть)|ср(?:а|я)ть/i,             cmd: null,                                               decision: 'decline', msg: 'Я не могу этого сделать. У меня нет таких возможностей.' },
        { re: /крич(?:а|и)ть|крикни/i,                                             cmd: null,                                               decision: 'decline', msg: 'Я не умею кричать в Minecraft.' },
        { re: /аплодир(?:уй|овать)/i,                                              cmd: null,                                               decision: 'decline', msg: 'Я не могу аплодировать — у меня нет рук.' },
        { re: /танцу(?:й|ть)/i,                                                    cmd: null,                                               decision: 'decline', msg: 'Я не умею танцевать в Minecraft.' },
        { re: /прыг(?:а|ни)/i,                                                     cmd: null,                                               decision: 'decline', msg: 'Я не могу прыгать по команде.' },
    ];
}

export class TaskEvaluator {
    constructor(agent) {
        this.agent = agent;
        this.logger = agent.task_planner?.logger;
        this.lastMessageTime = 0;
        this.messageCount = 0;
        this.cooldownMessages = []; // sliding window of timestamps
    }

    /** Простейший детектор спама: если сообщений ≥ 5 за последние 5 секунд → chat */
    isSpam() {
        const now = Date.now();
        this.cooldownMessages = this.cooldownMessages.filter(t => now - t < 5000);
        if (this.cooldownMessages.length >= 5) {
            return true;
        }
        this.cooldownMessages.push(now);
        return false;
    }

    /** Проверка: сообщение похоже на осмысленный запрос или это шум/крик/бессмыслица */
    isNoise(message) {
        // Если сообщение состоит только из одного слова или явно бессмысленно
        const words = message.trim().split(/\s+/).filter(w => w.length > 0);

        // Очень короткие сообщения (1-2 слова) без явных action-ключей
        if (words.length <= 2) {
            // Проверим, есть ли хоть одно action-слово
            const actionWords = /подойд|иди\s|след|собери|добуд|убей|атак|сделай|скрафт|дай|найди|постав|спать|посмотр|стой|стоп|жди|выброс|надень|съешь/i;
            if (!actionWords.test(message)) {
                return true; // Шум
            }
        }

        return false;
    }

    evaluate(message, player) {
        const normalized = message.trim().toLowerCase();
        const patterns = buildPatterns(player);

        // 1. Проверка на спам
        if (this.isSpam()) {
            this.logger?.logDecision('EVALUATION_SPAM', `spam blocked: "${message}"`);
            return {
                decision: 'chat',
                intent: 'spam',
                target: '',
                command: '',
                commandCandidates: [],
                reason: 'anti-spam triggered',
                playerMessage: '',
                targetPlayer: player,
            };
        }

        // 2. Поиск по паттернам (сначала decline, execute, plan — потом проверка на шум)
        for (const pattern of patterns) {
            const match = message.match(pattern.re);
            if (!match) continue;

            if (pattern.decision === 'decline') {
                return {
                    decision: 'decline',
                    intent: 'declined',
                    target: match[0] || '',
                    command: '',
                    commandCandidates: [],
                    reason: 'blocked by pattern',
                    playerMessage: pattern.msg || 'Я не могу это сделать.',
                    targetPlayer: player,
                };
            }

            if (pattern.decision === 'plan') {
                return {
                    decision: 'plan',
                    intent: 'craft',
                    target: match[1] || '',
                    command: '',
                    commandCandidates: [],
                    reason: 'complex task, needs planning',
                    playerMessage: '',
                    targetPlayer: player,
                };
            }

            if (pattern.decision === 'execute') {
                // Сгенерировать команду
                let command = '';
                try {
                    command = pattern.cmd ? pattern.cmd(match) : '';
                } catch (e) {
                    command = '';
                }

                if (!command || !commandExists(containsCommand(command))) {
                    continue; // команда не существует — пропускаем
                }

                return {
                    decision: 'execute',
                    intent: 'action',
                    target: match[1] || '',
                    command,
                    commandCandidates: [containsCommand(command) || ''],
                    reason: 'matched by pattern',
                    playerMessage: '',
                    targetPlayer: player,
                };
            }
        }

        // 3. Проверка на шум — только если ни один паттерн не сработал
        if (this.isNoise(message)) {
            this.logger?.logDecision('EVALUATION_NOISE', `noise ignored: "${message}"`);
            return {
                decision: 'chat',
                intent: 'noise',
                target: '',
                command: '',
                commandCandidates: [],
                reason: 'message looks like noise',
                playerMessage: '',
                targetPlayer: player,
            };
        }

        // 4. Ничего не подошло — обычный разговор
        return {
            decision: 'chat',
            intent: 'unknown',
            target: '',
            command: '',
            commandCandidates: [],
            reason: 'no matching pattern',
            playerMessage: '',
            targetPlayer: player,
        };
    }
}