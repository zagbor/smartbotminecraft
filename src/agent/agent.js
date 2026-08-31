import { History } from './history.js';
import { Coder } from './coder.js';
import { VisionInterpreter } from './vision/vision_interpreter.js';
import { Prompter } from '../models/prompter.js';
import { initModes } from './modes.js';
import { initBot } from '../utils/mcdata.js';
import { containsCommand, commandExists, executeCommand, truncCommandMessage, isAction, blacklistCommands, formatCommandError } from './commands/index.js';
import { validateAndFix } from './commands/validator.js';
import { interpretCommand } from './commands/command_interpreter.js';
import { validateCommandBeforeLLM } from './commands/pre_validator.js';
import { TaskPlanner } from './task_planner.js';
import { RAGMemory, TaskRouter, ReflectionEngine } from './memory/index.js';
import { TaskEvaluator } from './task_evaluator.js';
import { EmotionEngine } from './emotion_engine.js';
import { ActionManager } from './action_manager.js';
import { NPCContoller } from './npc/controller.js';
import { MemoryBank } from './memory_bank.js';
import { SelfPrompter } from './self_prompter.js';
import convoManager from './conversation.js';
import { handleTranslation, handleEnglishTranslation } from '../utils/translator.js';
import { addBrowserViewer } from './vision/browser_viewer.js';
import { serverProxy, sendOutputToServer } from './mindserver_proxy.js';
import settings from './settings.js';
import { Task } from './tasks/tasks.js';
import { speak, stopSpeaking } from './speak.js';
import { log, validateNameFormat, handleDisconnection } from './connection_handler.js';

export class Agent {
    async start(load_mem=false, init_message=null, count_id=0) {
        this.last_sender = null;
        this.count_id = count_id;
        this._disconnectHandled = false;

        // Initialize components
        this.actions = new ActionManager(this);
        this.prompter = new Prompter(this, settings.profile);
        this.name = (this.prompter.getName() || '').trim();
        console.log(`Initializing agent ${this.name}...`);
        this.wake_aliases = this.buildWakeAliases(this.name);
        this.autoGoal = null;
        
        // Validate Name Format
        // connection_handler now ensures the message has [LoginGuard] prefix
        const nameCheck = validateNameFormat(this.name);
        if (!nameCheck.success) {
            log(this.name, nameCheck.msg);
            process.exit(1);
            return;
        }
        
this.history = new History(this);
        this.coder = new Coder(this);
        this.npc = new NPCContoller(this);
        this.memory_bank = new MemoryBank();
        this.self_prompter = new SelfPrompter(this);
        this.consecutiveUserErrors = 0;
        this.cloudOff = false;
        this.localOff = true;
        this.task_planner = new TaskPlanner(this);
        this.task_evaluator = new TaskEvaluator(this);
        this.emotions = new EmotionEngine(this);

        // Memory & Intelligence subsystems
        this.ragMemory = new RAGMemory(this);
        this.taskRouter = new TaskRouter(this);
        this.reflection = new ReflectionEngine(this);
        convoManager.initAgent(this);
        await this.prompter.initExamples();

        // load mem first before doing task
        let save_data = null;
        if (load_mem) {
            save_data = this.history.load();
        }
        let taskStart = null;
        if (save_data) {
            taskStart = save_data.taskStart;
        } else {
            taskStart = Date.now();
        }
        this.task = new Task(this, settings.task, taskStart);
        this.blocked_actions = settings.blocked_actions.concat(this.task.blocked_actions || []);
        blacklistCommands(this.blocked_actions);

        console.log(this.name, 'logging into minecraft...');
        this.bot = initBot(this.name);
        
        // Connection Handler
        const onDisconnect = (event, reason) => {
            if (this._disconnectHandled) return;
            this._disconnectHandled = true;

            // Log and Analyze
            // handleDisconnection handles logging to console and server
            const { type } = handleDisconnection(this.name, reason);
     
            process.exit(1);
        };
        
        // Bind events
        this.bot.once('kicked', (reason) => onDisconnect('Kicked', reason));
        this.bot.once('end', (reason) => onDisconnect('Disconnected', reason));
        this.bot.on('error', (err) => {
            if (String(err).includes('Duplicate') || String(err).includes('ECONNREFUSED')) {
                 onDisconnect('Error', err);
            } else {
                 log(this.name, `[LoginGuard] Connection Error: ${String(err)}`);
            }
        });

        initModes(this);

        this.bot.on('login', () => {
            console.log(this.name, 'logged in!');
            serverProxy.login();
            
            // Set skin for profile, requires Fabric Tailor. (https://modrinth.com/mod/fabrictailor)
            if (this.prompter.profile.skin)
                this.bot.chat(`/skin set URL ${this.prompter.profile.skin.model} ${this.prompter.profile.skin.path}`);
            else
                this.bot.chat(`/skin clear`);
        });
		const spawnTimeoutDuration = settings.spawn_timeout;
        const spawnTimeout = setTimeout(() => {
            const msg = `Bot has not spawned after ${spawnTimeoutDuration} seconds. Exiting.`;
            log(this.name, msg);
            process.exit(1);
        }, spawnTimeoutDuration * 1000);
        this.bot.once('spawn', async () => {
            try {
                clearTimeout(spawnTimeout);
                addBrowserViewer(this.bot, count_id);
                console.log('Initializing vision intepreter...');
                this.vision_interpreter = new VisionInterpreter(this, settings.allow_vision);

                // wait for a bit so stats are not undefined
                await new Promise((resolve) => setTimeout(resolve, 1000));
                
                console.log(`${this.name} spawned.`);
                this.clearBotLogs();
              
                this._setupEventHandlers(save_data, init_message);
                this.startEvents();
              
                if (!load_mem) {
                    if (settings.task) {
                        this.task.initBotTask();
                        this.task.setAgentGoal();
                    }
                } else {
                    // set the goal without initializing the rest of the task
                    if (settings.task) {
                        this.task.setAgentGoal();
                    }
                }

                // start auto_goal if configured
                let p = settings.profile || {};
                if (p.auto_goal_on && p.auto_goal && !settings.task && this.localOff === false) {
                    this.autoGoal = p.auto_goal;
                    await new Promise(r => setTimeout(r, 2000));
                    this.self_prompter.start(this.autoGoal);
                }

                await new Promise((resolve) => setTimeout(resolve, 10000));
                this.checkAllPlayersPresent();

            } catch (error) {
                console.error('Error in spawn event:', error);
                process.exit(0);
            }
        });
    }

    async _setupEventHandlers(save_data, init_message) {
        const ignore_messages = [
            "Set own game mode to",
            "Set the time to",
            "Set the difficulty to",
            "Teleported ",
            "Set the weather to",
            "Gamerule "
        ];
        
        const respondFunc = async (username, message) => {
            if (message === "") return;
            if (username === this.name) return;
            if (settings.only_chat_with.length > 0 && !settings.only_chat_with.includes(username)) return;
            try {
                if (ignore_messages.some((m) => message.startsWith(m))) return;

                this.shut_up = false;

                console.log(this.name, 'received message from', username, ':', message);

                const stopPhrases = ['стоп', 'хватит', 'не надо', 'замолчи', 'заткнись', 'прекрати', 'молчи', 'остановись', 'тихо'];
                const lowerMsg = message.toLowerCase();
                if (stopPhrases.some(p => lowerMsg.includes(p))) {
                    console.log(this.name, 'stop phrase detected, stopping speech');
                    this.shutUp();
                    stopSpeaking();
                    this.openChat(`Извини, ${username}, я пока еще глуповат, но я быстро учусь`);
                    return;
                }

                if (message === '__ANDY_PLEASE_REPEAT__') {
                    console.log(this.name, 'wake word only detected, asking player to repeat');
                    this.openChat(`Извини, ${username}, я не совсем расслышал тебя. Повтори, пожалуйста, ещё раз.`);
                    return;
                }

                if (settings.fixed_response) {
                    console.log(this.name, 'test mode: replying with fixed response');
                    this.openChat(settings.fixed_response);
                    return;
                }

                if (convoManager.isOtherAgent(username)) {
                    console.warn('received whisper from other bot??')
                }
                else {
                    let translation = await handleEnglishTranslation(message);
                    this.handleMessage(username, translation, false);
                }
            } catch (error) {
                console.error('Error handling message:', error);
            }
        }

        const whisperFunc = async (username, message) => {
            if (message === "") return;
            if (username === this.name) return;
            if (settings.only_chat_with.length > 0 && !settings.only_chat_with.includes(username)) return;
            try {
                this.shut_up = false;
                console.log(this.name, 'received whisper from', username, ':', message);

                if (convoManager.isOtherAgent(username)) {
                    console.warn('received whisper from other bot??')
                }
                else {
                    let translation = await handleEnglishTranslation(message);
                    this.handleMessage(username, translation, true);
                }
            } catch (error) {
                console.error('Error handling whisper:', error);
            }
        }

		this.respondFunc = respondFunc;

        this.bot.on('whisper', whisperFunc);
        
        this.bot.on('chat', (username, message) => {
            if (serverProxy.getNumOtherAgents() > 0) return;
            // only respond to open chat messages when there are no other agents
            respondFunc(username, message);
        });

        // Set up auto-eat
        this.bot.autoEat.options = {
            priority: 'foodPoints',
            startAt: 14,
            bannedFood: ["rotten_flesh", "spider_eye", "poisonous_potato", "pufferfish", "chicken"]
        };

        if (save_data?.self_prompt) {
            if (init_message) {
                this.history.add('system', init_message);
            }
            await this.self_prompter.handleLoad(save_data.self_prompt, save_data.self_prompting_state);
        }
        if (save_data?.last_sender) {
            this.last_sender = save_data.last_sender;
            if (convoManager.otherAgentInGame(this.last_sender)) {
                const msg_package = {
                    message: `You have restarted and this message is auto-generated. Continue the conversation with me.`,
                    start: true
                };
                convoManager.receiveFromBot(this.last_sender, msg_package);
            }
        }
        else if (init_message) {
            await this.handleMessage('system', init_message, 2);
        }
        else {
            this.openChat("Hello world! I am "+this.name);
        }
    }

    checkAllPlayersPresent() {
        if (!this.task || !this.task.agent_names) {
          return;
        }

        const missingPlayers = this.task.agent_names.filter(name => !this.bot.players[name]);
        if (missingPlayers.length > 0) {
            console.log(`Missing players/bots: ${missingPlayers.join(', ')}`);
            this.cleanKill('Not all required players/bots are present in the world. Exiting.', 4);
        }
    }

    requestInterrupt() {
        this.bot.interrupt_code = true;
        this.bot.stopDigging();
        this.bot.collectBlock.cancelTask();
        this.bot.pathfinder.stop();
        this.bot.pvp.stop();
    }

    clearBotLogs() {
        this.bot.output = '';
        this.bot.interrupt_code = false;
    }

    // Hot-swap the agent's chat model without restarting. Delegates to the
    // Prompter, which rebuilds all model instances and optionally refreshes
    // embeddings. Returns true when the switch succeeded.
    setChatModel(model) {
        if (!this.prompter) {
            console.error(`[agent:${this.name}] prompter not initialized, cannot switch model`);
            return false;
        }
        try {
            return !!this.prompter.setChatModel(model);
        } catch (error) {
            console.error(`[agent:${this.name}] setChatModel error:`, error);
            return false;
        }
    }

    shutUp() {
        this.shut_up = true;
        if (this.self_prompter.isActive()) {
            this.self_prompter.stop(false);
        }
        convoManager.endAllConversations();
    }

    showStatus(state) {
        const labels = {
            listening: 'Слушаю тебя...',
            transcribing: 'Распознаю речь...',
            heard: 'Услышал тебя!',
            thinking: 'Думаю...',
            speaking: 'Говорю...',
            not_addressed: 'Не услышал своего имени',
        };
        try {
            if (!labels[state]) {
                this.bot.chat('/title @a times 0 3 1');
                this.bot.chat('/title @a actionbar {"text":""}');
                return;
            }
            this.bot.chat('/title @a times 0 99999 0');
            this.bot.chat(`/title @a actionbar {"text":"${labels[state]}","color":"yellow"}`);
        } catch (error) {
            console.error('showStatus error:', error.message);
        }
    }

    // Варианты написания wake-имени агента (латиница + точная кириллица для известных имён).
    buildWakeAliases(name) {
        const base = (name || '').trim();
        if (!base) return [];
        const lower = base.toLowerCase();
        const aliases = new Set([lower, base]);
        // Точные кириллические написания для типовых имён (генерики не точны: oscar -> осцар).
        const known = {
            'oscar': 'оскар',
            'andy': 'эндю',
            'alex': 'алeкс'
        };
        const cyrOverride = known[lower];
        if (cyrOverride && cyrOverride !== lower) aliases.add(cyrOverride);
        return [...aliases];
    }

    // Обращение к боту напрямую: шёпот или упоминание его wake-имени в тексте.
    addressesAgent(message, is_whisper) {
        if (is_whisper) return true;
        if (!message || !this.wake_aliases.length) return false;
        const text = message.toLowerCase();
        return this.wake_aliases.some(alias => {
            const a = alias.toLowerCase();
            return a.length > 0 && text.includes(a);
        });
    }

    async handleMessage(source, message, is_whisper=false, max_responses=null) {
        await this.checkTaskDone();
        if (!source || !message) {
            console.warn('Received empty message from', source);
            return false;
        }

        let used_command = false;
        if (max_responses === null) {
            max_responses = settings.max_commands === -1 ? Infinity : settings.max_commands;
        }
        if (max_responses === -1) {
            max_responses = Infinity;
        }

        const self_prompt = source === 'system' || source === this.name;
        const from_other_bot = convoManager.isOtherAgent(source);

        if (!self_prompt && !from_other_bot) { // from user, check for forced commands
            const user_command_name = containsCommand(message);
            if (user_command_name) {
                if (!commandExists(user_command_name)) {
                    this.routeResponse(source, `Command '${user_command_name}' does not exist.`);
                    return false;
                }
                this.routeResponse(source, `*${source} used ${user_command_name.substring(1)}*`);
                if (user_command_name === '!newAction') {
                    // all user-initiated commands are ignored by the bot except for this one
                    // add the preceding message to the history to give context for newAction
                    this.history.add(source, message);
                }
                let execute_res = await executeCommand(this, message);
                if (execute_res) 
                    this.routeResponse(source, execute_res);
                return true;
            }
        }

        if (from_other_bot)
            this.last_sender = source;

        // Now translate the message
        message = await handleEnglishTranslation(message);
        console.log('received message from', source, ':', message);

        const checkInterrupt = () => this.self_prompter.shouldInterrupt(self_prompt) || this.shut_up || convoManager.responseScheduledFor(source);
        
        let behavior_log = this.bot.modes.flushBehaviorLog().trim();
        if (behavior_log.length > 0) {
            const MAX_LOG = 500;
            if (behavior_log.length > MAX_LOG) {
                behavior_log = '...' + behavior_log.substring(behavior_log.length - MAX_LOG);
            }
            behavior_log = 'Recent behaviors log: \n' + behavior_log;
            await this.history.add('system', behavior_log);
        }

        // Handle other user messages
        await this.history.add(source, message);
        this.history.save();

        // Evaluate a natural-language request before planning or executing it.
        // The evaluator is only for player requests; system prompts and bot
        // conversations must not create new player tasks.
        // IMPORTANT: pause self-prompting so the auto-goal loop doesn't
        // fire while the evaluator is evaluating.
        if (!self_prompt && !from_other_bot) {
            const wasSelfPrompting = this.self_prompter.isActive();
            if (wasSelfPrompting) this.self_prompter.stopLoop();

            // Хардкод команд: если игрок просит подойти — прерываем текущую задачу,
            // чтобы не оставлять «висящую» (не закрытую) logger-сессию активного плана.
            const comePattern = /подойди\s+(ко\s+)?мне|иди\s+(сюда|ко\s+мне)|come\s+(here|to\s+me)/i;
            if (comePattern.test(message)) {
                if (this.task_planner.getActiveTaskId() !== null) {
                    this.task_planner.logger.logDecision('TASK_INTERRUPTED',
                        `Игрок запросил подход — активная задача #${this.task_planner.getActiveTaskId()} прервана (comes)`);
                    await this.task_planner.finishTask('cancelled');
                }
                let targetName = source;
                // обратный алиас: если source=MarkZag, а в игре есть Zagbor — используем Zagbor
                if (this.playerAliases) {
                    for (const [alias, real] of Object.entries(this.playerAliases)) {
                        if (real === targetName && this.bot.players[alias]?.entity) {
                            targetName = alias;
                            break;
                        }
                    }
                }
                const cmd = `!come("${targetName}", 3)`;
                this.task_planner.logger.logDecision('HARDCODED_COMMAND', cmd);
                this.task_planner.startTask('подход к игроку');
                this.self_prompter.handleUserPromptedCmd(false, true);
                const executionResult = await executeCommand(this, cmd);
                this.history.add(this.name, cmd);
                if (executionResult) this.history.add('system', executionResult);
                this.routeResponse(source, executionResult || `Подошёл к ${targetName}.`);
                await this.task_planner.finishTask('completed');
                if (wasSelfPrompting && this.autoGoal) this.self_prompter.start(this.autoGoal);
                return true;
            }

            const evaluation = this.task_evaluator.evaluate(message, source);

            // Spam/noise → skip LLM entirely, restore auto-goal (private checks, not logged as chat)
            if (!is_whisper && (evaluation.reason === 'anti-spam triggered' || evaluation.reason === 'message looks like noise')) {
                if (wasSelfPrompting && this.autoGoal) this.self_prompter.start(this.autoGoal);
                return false;
            }

            // 2-й уровень оценки: если у нас есть активный план, а игрок продолжает/уточняет/
            // повторяет текущую задачу — корректируем старый план (refineCurrentPlan),
            // а не создаём новую задачу. Проверка делается ДО прерывания, т.к.
            // finishTask('cancelled') сбрасывает currentPlan.
            const isRefinement = this.task_planner.hasActivePlan() &&
                evaluation.decision === 'plan' &&
                this.task_planner.isContinuationOfCurrentPlan(evaluation.command || message);

            // Если игрок пишет новую, НЕ связанную с активной задачей просьбу — задача прервана.
            // При уточнении текущей задачи (isRefinement) текущий план НЕ трогаем.
            if (this.task_planner.getActiveTaskId() !== null && !isRefinement) {
                this.task_planner.logger.logDecision('TASK_INTERRUPTED',
                    `Игрок прислал новый запрос — активная задача #${this.task_planner.getActiveTaskId()} прервана`);
                await this.task_planner.finishTask('cancelled');
            }

            // Все сообщения от игрока, дошедшие до сюда (не спам/шум), показываем в логах (включая шёпот)
            sendOutputToServer(this.name, `[LOG] received message from ${source}: ${message}`);

            if (evaluation.decision === 'clarify' || evaluation.decision === 'decline') {
                if (wasSelfPrompting && this.autoGoal) this.self_prompter.start(this.autoGoal);
                this.routeResponse(source, evaluation.playerMessage || 'Я не могу выполнить эту просьбу сейчас.');
                return false;
            }

            if (evaluation.decision === 'execute') {
                const rawCommand = evaluation.command || '';
                const validation = validateCommandBeforeLLM(rawCommand);
                if (!validation.valid) {
                    this.task_planner.logger.logDecision('EXECUTION_REJECTED', { raw: rawCommand, error: validation.error });
                    if (wasSelfPrompting && this.autoGoal) this.self_prompter.start(this.autoGoal);
                    this.routeResponse(source, validation.error);
                    return false;
                }
                const commandName = validation.commandName;
                if (!commandName || !commandExists(commandName)) {
                    this.task_planner.logger.logDecision('EXECUTION_REJECTED', evaluation);
                    if (wasSelfPrompting && this.autoGoal) this.self_prompter.start(this.autoGoal);
                    this.routeResponse(source, 'Я не нашёл подходящей команды для этого действия.');
                    return false;
                }

                this.task_planner.logger.logDecision('DIRECT_EXECUTION', evaluation.command);
                this.task_planner.startTask(`выполнение: ${evaluation.command.slice(0, 80)}`);
                this.self_prompter.handleUserPromptedCmd(self_prompt, isAction(commandName));
                const executionResult = await executeCommand(this, evaluation.command);
                this.history.add(this.name, evaluation.command);
                if (executionResult) {
                    const isExecFail = typeof executionResult === 'string' &&
                        (executionResult.startsWith('Command ') || executionResult.startsWith('Error:') || executionResult.startsWith('Invalid '));
                    this.history.add('system', isExecFail ? formatCommandError(this, executionResult) : executionResult);
                }
                this.routeResponse(source, executionResult || 'Готово.');
                this.task_planner.logger.logDecision('DIRECT_EXECUTION_RESULT', {
                    command: evaluation.command,
                    result: executionResult || null,
                });
                await this.task_planner.finishTask('completed');
                return true;
            }

            if (evaluation.decision === 'plan') {
                const monCloud = this.cloudOff === true || this.cloudOff === 'true';
                console.log(`[MONITOR-PLAN] decision=plan | message="${message.slice(0,60)}" | cloudOff=${monCloud} | isRefinement=${isRefinement}`);
                this.task_planner.logger.logDecision('PLANNER_DECISION_PLAN',
                    `message="${message.slice(0, 80)}"; cloudOff=${monCloud}; isRefinement=${isRefinement}`);
                if (isRefinement) {
                    const refinedPlan = await this.task_planner.refineCurrentPlan(evaluation.command || message);
                    if (!refinedPlan) {
                        this.routeResponse(source, 'Я понял уточнение, но пока не смог обновить план.');
                        return false;
                    }
                    this.history.add('system', `TASK PLAN (refined): ${JSON.stringify(this.task_planner.getPlanSummary())}`);
                    await this.task_planner.runPlan(source);
                    return true;
                }
                this.task_planner.startTask(message.slice(0, 120));
                let plan = this.task_planner.tryItemPlan(evaluation.target || message, 1);
                if (!plan && !monCloud) {
                    plan = await this.task_planner.planGoal(message);
                }
                if (!plan) {
                    await this.task_planner.finishTask('failed');
                    this.routeResponse(source, 'Я понял задачу, но пока не смог составить надёжный план.');
                    return false;
                }
                this.history.add('system', `TASK PLAN: ${JSON.stringify(this.task_planner.getPlanSummary())}`);
                this.task_planner.logger.logDecision('PLAN_CREATED',
                    `Plan for "${message}" — ${plan.steps.length} steps, target: ${plan.targetCommand}`);
                await this.task_planner.runPlan(source);
                return true;
            }

            // If we got here (chat), restore self-prompting for the auto-goal loop
            if (wasSelfPrompting && this.autoGoal && !this.task_planner.hasActivePlan()) {
                this.self_prompter.start(this.autoGoal);
            }
        }

        if (!self_prompt && this.task_planner.hasActivePlan()) {
            await this.task_planner.runPlan(source);
            return true;
        }

        if (!self_prompt && this.self_prompter.isActive()) // message is from user during self-prompting
            max_responses = 1; // force only respond to this message, then let self-prompting take over
        for (let i=0; i<max_responses; i++) {
            if (checkInterrupt()) break;
            let history = this.history.getHistory();
            this.showStatus('thinking');

            // Используем TaskRouter для выбора модели, если он доступен
            let res;
            const localOff = this.localOff !== false && this.localOff !== 'false';
            let modelTier = localOff ? 3 : (this.cloudOff ? 1 : 3);
            if (this.taskRouter && !self_prompt) {
                const routed = await this.taskRouter.routeExecution(history);
                res = routed?.response || '';
                if (routed?.tier) modelTier = routed.tier;
            } else if (localOff) {
                res = await this.prompter.promptConvo(history);
                modelTier = 3;
            } else {
                res = await (self_prompt || this.cloudOff ? this.prompter.promptConvoSelf(history) : this.prompter.promptConvo(history));
                if (self_prompt || this.cloudOff) modelTier = 1;
            }

            this.showStatus('idle');

            console.log(`${this.name} full response to ${source}: ""${res}""`);
            const modelTag = modelTier === 1 ? 'LOCAL' : 'CLOUD';
            const modelMsg = `[MODEL_${modelTag}] ${res.slice(0, 200)}`;
            // Дублируем метрику в stdout (попадает в main.log) для разбора тестов
            console.log(this.name + ' ' + modelMsg);
            sendOutputToServer(this.name, modelMsg);

            let command_name = containsCommand(res);

            // PLAN_DRIVEN EXECUTION — во время активного плана точная команда
            // текущего шага является источником истины. Слабая локальная модель
            // не может надёжно пере-вывести её, поэтому подставляем команду шага
            // дословно, сохраняя ведущий текст (комментарий) модели до её
            // собственной (ошибочной) команды.
            if (this.task_planner.hasActivePlan()) {
                const planCmd = this.task_planner.getCurrentStepLabel();
                const planName = planCmd ? containsCommand(planCmd) : null;
                if (planName && commandExists(planName)) {
                    const pre = command_name ? res.substring(0, res.indexOf(command_name)).trim() : res.trim();
                    res = (pre ? pre + '  ' : '') + planCmd;
                    command_name = planName;
                    console.log(`PLAN_DRIVEN: ${this.name} executing plan step: ${planCmd}`);
                    this.task_planner.logger.logDecision('PLAN_DRIVEN',
                        `Исполняю шаг плана дословно: ${planCmd}`);
                }
            }

            if (res.trim().length === 0) {
                console.warn('no response')
                sendOutputToServer(this.name, '[LOG] no response from model');
                break;
            }

            if (command_name) { // contains query or command
                res = truncCommandMessage(res); // everything after the command is ignored
                this.history.add(this.name, res);
                
                if (!commandExists(command_name)) {
                    let fixed = validateAndFix(res);
                    if (fixed && fixed.fixed) {
                        res = fixed.fixed;
                        command_name = containsCommand(res);
                        console.log('Validator fixed command:', command_name);
                    } else {
                        console.warn('Agent hallucinated command:', command_name);
                        sendOutputToServer(this.name, `[WARN] галлюцинация: ${command_name}`);

                        // SELF-CORRECTION: переводим несуществующую команду/фразу
                        // в реальную команду через интерпретатор (он сам проходит
                        // стадии: прямой матч -> эвристика -> LLM с реестром команд).
                        // Если исправить не вышло — шаг плана помечается проваленным,
                        // и планировщик сам решит: retry / correct / cancel.
                        const corrected = await this.selfCorrectCommand(
                            res, command_name, { hint: formatCommandError(this, `Command ${command_name} does not exist.`) }
                        );
                        if (corrected) {
                            res = corrected.res;
                            command_name = corrected.command;
                            console.log('Self-corrected command:', command_name, '->', res);
                            this.history.add('system', `SKIP: исправлено на ${command_name} — ${res}`);
                            this.task_planner?.logger?.logDecision('SELF_CORRECT', `${command_name} -> ${res}`);
                        } else {
                            const errorMsg = `Command ${command_name} does not exist.`;
                            if (!self_prompt) this.consecutiveUserErrors++;
                            if (this.task_planner?.hasActivePlan()) {
                                const planResult = await this.task_planner.recordExecution(
                                    command_name, null, false, errorMsg
                                );
                                if (planResult === 'correct' && !self_prompt) {
                                    console.log('Step stuck, requesting cloud correction...');
                                    await this.task_planner.requestCorrection();
                                } else if (planResult === 'cancel') {
                                    this.routeResponse(source, 'Я отменяю задачу — слишком много ошибок.');
                                    break;
                                }
                            }
                            this.routeResponse(source, errorMsg);
                            this.history.add('system', formatCommandError(this, errorMsg));
                            break;
                        }
                    }
                }

                if (checkInterrupt()) break;
                this.self_prompter.handleUserPromptedCmd(self_prompt, isAction(command_name));

                if (settings.show_command_syntax === "full") {
                    this.routeResponse(source, res);
                }
                else if (settings.show_command_syntax === "shortened") {
                    // show only "used !commandname"
                    let pre_message = res.substring(0, res.indexOf(command_name)).trim();
                    let chat_message = `*used ${command_name.substring(1)}*`;
                    if (pre_message.length > 0)
                        chat_message = `${pre_message}  ${chat_message}`;
                    this.routeResponse(source, chat_message);
                }
                else {
                    // no command at all
                    let pre_message = res.substring(0, res.indexOf(command_name)).trim();
                    if (pre_message.trim().length > 0)
                        this.routeResponse(source, pre_message);
                }

                // Log command vs plan
                if (this.task_planner.hasActivePlan()) {
                    const matches = this.task_planner.matchesPlan(command_name);
                    this.task_planner.logger.logDecision('COMMAND_VS_PLAN',
                        `${command_name} matches plan step: ${matches}`);
                }

                let execute_res;
                try {
                    execute_res = await executeCommand(this, res);
                }
                catch (err) {
                    // A thrown error (e.g. a pathfinding timeout from a step that
                    // does not catch internally) must not crash the execution loop;
                    // surface it as a failed step so the plan can retry/correct.
                    execute_res = `Error: ${err && err.message ? err.message : err}`;
                    console.warn('PLAN_DRIVEN executeCommand threw:', err);
                }

                console.log('Agent executed:', command_name, 'and got:', execute_res);
                sendOutputToServer(this.name, `[CMD] ${command_name} → ${(execute_res || 'ok').slice(0, 100)}`);
                used_command = true;
                this.consecutiveUserErrors = 0;

                // Track against plan
                const isFailure =
                    execute_res === false ||
                    (typeof execute_res === 'string' && (execute_res.startsWith('Command ') || execute_res.startsWith('Error:') || execute_res.startsWith('Invalid ')));
                const planResult = await this.task_planner.recordExecution(
                    command_name, null,
                    !isFailure,
                    execute_res
                );
                if (planResult === 'correct' && !self_prompt) {
                    console.log('Step stuck — requesting cloud correction...');
                    const correction = await this.task_planner.requestCorrection();
                    this.task_planner.logger.logDecision('CORRECTION_RESULT', `Result: ${correction}`);
                } else if (planResult === 'cancel') {
                    this.routeResponse(source, 'Я отменяю задачу — слишком много ошибок.');
                }

                if (isFailure) {
                    const failureMsg = typeof execute_res === 'string' ? execute_res : 'Command failed (no result).';
                    this.routeResponse(source, failureMsg);
                    this.history.add('system', formatCommandError(this, failureMsg));
                    break;
                }
                if (execute_res)
                    this.history.add('system', execute_res);
                else
                    break;
            }
            else { // conversation response
                this.history.add(this.name, res);
                this.routeResponse(source, res);
                break;
            }
            
            this.history.save();
        }

        return used_command;
    }

    async selfCorrectCommand(res, command_name, opts = {}) {
        // Первая попытка интерпретации попадает на свежую команду с нулевым
        // смещением скоринга (score = 1.0 на прямом совпадении, 0.6 на эвристике).
        if (Number(settings.correction_attempts || 2) >= 1) {
            try {
                const interpreted = await interpretCommand(this, res, { attempt: 1 });
                if (interpreted?.command) {
                    return { res: interpreted.command, command: interpreted.matched || command_name };
                }
            } catch (e) {
                console.warn('Self-correct (attempt 1) error:', e);
            }
        }

        // Дополнительные попытки (обычно не нужны, но дают LLM ещё пару шансов).
        const attempts = Number(settings.correction_attempts || 2);
        for (let i = 2; i <= attempts; i++) {
            if (this.shut_up) break;
            const sleep = (ms) => new Promise(r => setTimeout(r, ms));
            await sleep(800);
            try {
                const interpreted = await interpretCommand(this, res, {
                    attempt: i,
                    maxAttempts: attempts,
                    failHint: opts.hint,
                });
                if (interpreted?.command) {
                    return { res: interpreted.command, command: interpreted.matched || command_name };
                }
            } catch (e) {
                console.warn(`Self-correct (attempt ${i}) error:`, e);
            }
        }
        return null;
    }

    async routeResponse(to_player, message) {
        if (this.shut_up) return;
        let self_prompt = to_player === 'system' || to_player === this.name;
        if (self_prompt && this.last_sender) {
            to_player = this.last_sender;
            self_prompt = false; // it's now routed to a real player
        }

        // System messages with no player recipient → don't spam chat, only log
        if (self_prompt) {
            console.log(`[${this.name}] (system) ${message}`);
            sendOutputToServer(this.name, `[SYS] ${message.slice(0, 200)}`);
            if (this.task_planner) this.task_planner.logger.logDecision('INTERNAL', message);
            return;
        }

        if (convoManager.isOtherAgent(to_player) && convoManager.inConversation(to_player)) {
            convoManager.sendToBot(to_player, message);
        }
        else {
            this.openChat(message);
        }
    }

    async openChat(message) {
        let to_translate = message;
        let remaining = '';
        let command_name = containsCommand(message);
        let translate_up_to = command_name ? message.indexOf(command_name) : -1;
        if (translate_up_to != -1) { // don't translate the command
            to_translate = to_translate.substring(0, translate_up_to);
            remaining = message.substring(translate_up_to);
        }
        message = (await handleTranslation(to_translate)).trim() + " " + remaining;
        // newlines are interpreted as separate chats, which triggers spam filters. replace them with spaces
        message = message.replaceAll('\n', ' ');

        if (settings.only_chat_with.length > 0) {
            for (let username of settings.only_chat_with) {
                this.bot.whisper(username, message);
            }
        }
        else {
            if (settings.speak) {
                speak(to_translate, this.prompter.profile.speak_model);
            }
            if (settings.chat_ingame) {this.bot.chat(message);}
            sendOutputToServer(this.name, message);
        }
    }

    startEvents() {
        // Custom events
        this.bot.on('time', () => {
            if (this.bot.time.timeOfDay == 0)
            this.bot.emit('sunrise');
            else if (this.bot.time.timeOfDay == 6000)
            this.bot.emit('noon');
            else if (this.bot.time.timeOfDay == 12000)
            this.bot.emit('sunset');
            else if (this.bot.time.timeOfDay == 18000)
            this.bot.emit('midnight');
        });

        let prev_health = this.bot.health;
        this.bot.lastDamageTime = 0;
        this.bot.lastDamageTaken = 0;
        this.bot.on('health', () => {
            if (this.bot.health < prev_health) {
                this.bot.lastDamageTime = Date.now();
                this.bot.lastDamageTaken = prev_health - this.bot.health;
            }
            prev_health = this.bot.health;
        });
        // Logging callbacks
        this.bot.on('error' , (err) => {
            console.error('Error event!', err);
        });
        // Use connection handler for runtime disconnects
        this.bot.on('end', (reason) => {
            if (!this._disconnectHandled) {
                const { msg } = handleDisconnection(this.name, reason);
                this.cleanKill(msg);
            }
        });
        this.bot.on('death', () => {
            this.actions.cancelResume();
            this.actions.stop();
        });
        this.bot.on('kicked', (reason) => {
            if (!this._disconnectHandled) {
                const { msg } = handleDisconnection(this.name, reason);
                this.cleanKill(msg);
            }
        });
        this.bot.on('messagestr', async (message, _, jsonMsg) => {
            if (jsonMsg.translate && jsonMsg.translate.startsWith('death') && message.startsWith(this.name)) {
                console.log('Agent died: ', message);
                let death_pos = this.bot.entity.position;
                this.memory_bank.rememberPlace('last_death_position', death_pos.x, death_pos.y, death_pos.z);
                let death_pos_text = null;
                if (death_pos) {
                    death_pos_text = `x: ${death_pos.x.toFixed(2)}, y: ${death_pos.y.toFixed(2)}, z: ${death_pos.z.toFixed(2)}`;
                }
                let dimention = this.bot.game.dimension;
                this.handleMessage('system', `You died at position ${death_pos_text || "unknown"} in the ${dimention} dimension with the final message: '${message}'. Your place of death is saved as 'last_death_position' if you want to return. Previous actions were stopped and you have respawned.`);
            }
        });
        this.bot.on('idle', () => {
            this.bot.clearControlStates();
            this.bot.pathfinder.stop(); // clear any lingering pathfinder
            this.bot.modes.unPauseAll();
            setTimeout(() => {
                if (this.isIdle()) {
                    this.actions.resumeAction();
                }
            }, 1000);
        });

        // Init NPC controller
        this.npc.init();

        // This update loop ensures that each update() is called one at a time, even if it takes longer than the interval
        const INTERVAL = 300;
        let last = Date.now();
        setTimeout(async () => {
            while (true) {
                let start = Date.now();
                await this.update(start - last);
                let remaining = INTERVAL - (Date.now() - start);
                if (remaining > 0) {
                    await new Promise((resolve) => setTimeout(resolve, remaining));
                }
                last = start;
            }
        }, INTERVAL);

        this.bot.emit('idle');
    }

    async update(delta) {
        await this.bot.modes.update();
        // restore auto_goal after player-issued action completes and bot becomes idle
        if (this.self_prompter.shouldRestore && this.self_prompter.shouldRestore() && this.isIdle()) {
            this.self_prompter.restoreGoal();
        }
        this.self_prompter.update(delta);
        await this.checkTaskDone();

        // Emotion tick — occasional emotional chat messages
        const nearby = this.bot?.players ? Object.keys(this.bot.players).filter(p => p !== this.name) : [];
        this.emotions.tick(delta, this.bot, this.task_planner, nearby);
    }

    isIdle() {
        return !this.actions.executing;
    }
    

    cleanKill(msg='Killing agent process...', code=1) {
        this.history.add('system', msg);
        this.bot.chat(code > 1 ? 'Restarting.': 'Exiting.');
        this.history.save();
        process.exit(code);
    }
    async checkTaskDone() {
        if (this.task.data) {
            let res = this.task.isDone();
            if (res) {
                await this.history.add('system', `Task ended with score : ${res.score}`);
                await this.history.save();
                // await new Promise(resolve => setTimeout(resolve, 3000)); // Wait 3 second for save to complete
                console.log('Task finished:', res.message);
                this.killAll();
            }
        }
    }

    killAll() {
        serverProxy.shutdown();
    }
}
