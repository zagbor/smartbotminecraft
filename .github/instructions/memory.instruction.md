---
applyTo: '**'
---

# Память о проекте «Mindcraft»

## Стек и окружение
- Node.js, ES modules, репозиторий `C:\Users\zagbor\Basic\tech4masters\mindcraft\`, ветка `develop`.
- Remote `origin` = `https://github.com/mindcraft-bots/mindcraft.git` — push **403 denied** для `zagbor`; коммиты ведутся **локально**, push делает пользователь сам.
- **Полный старт стека**: `node start_stack.mjs` — dedicated MC 1.20.1 на `:55916` (если порт свободен; файлы в `mc-server/`, gitignored) + супервизор `start_all.mjs` на `:8090`. Если LAN клиента уже слушает 55916 — MC не стартует. Рестарт только бота: `GET http://localhost:8090/restart` (Minecraft не трогает).

## Архитектура
- **Mindserver** (`src/mindcraft/mindserver.js`, порт 8080) — центральный сервер, страница `/settings` (inline HTML) сохраняет настройки игрока.
- **Агент** (`src/agent/agent.js`) — Minecraft-бот; компоненты: `ActionManager`, `Prompter`, `TaskPlanner`, `TaskRouter`, `RAGMemory`, `ReflectionEngine`, `TaskEvaluator`, `EmotionEngine`, `MemoryBank`, `SelfPrompter`, `conversation`, `speak`, `modes`, `vision/browser_viewer`.
- **TaskRouter** (`src/agent/memory/task_router.js`) — двухуровневая маршрутизация: Tier 1 EXECUTOR (локальная модель) / Tier 3 PLANNER (облако). Тогглы `cloudOff` (`agent.cloudOff`) и `localOff` (`taskRouter.setLocalOff`). Методы: `getModel(tier)` (tier1 → `self_prompt_model || chat_model`), `routeExecution`, `routeCorrection`, `routePlanner`, `isTierAvailable`, `markTierFailed/Available`. NOTA: сам `[TASK#NN]` не генерирует.
- **TaskPlanner + TaskLogger** (`src/agent/task_planner.js`) — планирование/исполнение/рефлексия; BufferedWriter (flush 3000 мс); лог-файлы `bots/<name>/logs/tasks_by_id/task_XXX.log`, `prompts/`, `task_counter.txt`. `_logWithTaskId` добавляет префикс `[TASK#NN]`/`[---]`.
- **Прокси агента** (`src/agent/mindserver_proxy.js`) — singleton-сокет к mindserver; `sendOutputToServer(name, msg)` шлёт событие `bot-output`; `sendBotChatToServer` шлёт `chat-message`; `data.cloudOff`/`data.localOff` из `send-message` применяются к агенту.

## Единая точка входа 8080 (вкладки Чат | Настройки бота | Логи | Настройки моделей)
- Вместо трёх URL теперь всё собрано в `http://localhost:8080` (дашборд `public/index.html`).
- В `public/index.html` добавлены: таб-бар `.tab-bar`/`.tab-btn` (кнопки `data-tab="chat|bot|logs|models"`), CSS `.tab-panel{display:none}` / `.tab-panel.active{display:block}`, `.iframe-panel iframe{height:calc(100vh-116px);min-height:480px}`.
- Контент «Чат» (`.title-row`, `#agents`, `#voicePanel`, `.page-footer`) обёрнут в `<div id="tab-chat" class="tab-panel active">`; модалки (`#createAgentModal` и т.п.) остаются на уровне body **вне** панелей.
- Добавлены iframe-панели: `#panel-bot`→`<iframe src="/settings">`, `#panel-logs`→`<iframe src="/logs">`, `#panel-models`→`<iframe src="http://localhost:8081/settings">`.
- JS-переключение вкладок в конце скрипта: клик по `.tab-btn` → `panel.classList.toggle('active', p.id==='panel-'+tab || (tab==='chat' && p.id==='tab-chat'))`.
- В `mindserver.js` добавлен маршрут `GET /logs` (инлайн-HTML вьюера логов; теперь это единственный source лог-вьюера) перед блоком редиректа `/`→`/settings`; HTML использует `<script src="/socket.io/socket.io.js">` и `io({ transports:['websocket','polling'], reconnectionDelay:3000, reconnectionAttempts:Infinity })` (same-origin 8080). Блок `/settings` закрыт `});`.
- **Проверено рантаймом** (создан сервер `createMindServer(false, 8133)`): `GET /logs` 200 (8301 байт, есть socket.io.js / кнопка «Копировать лог» / `io({ transports`), `GET /` 200 (55 378 байт, таб-бар + панели + JS), `GET /settings` 200.
- Socket.io в дашборде (`index.html`:508 `io({ path: window.location.pathname+'socket.io' })`) корректен при отдаче на `/` (pathname=`/` → path=`/socket.io`).
- **`logs_ui.mjs` (порт 55918) УДАЛЁН** (был дубликатом вкладки «Логи»): исключён из `start_all.mjs` (супервизор больше не спавнит `{ name: 'logs_ui' }`, обновлён комментарий в шапке) и файл удалён. Старый URL `http://localhost:55918` больше не отдаёт дубликат; работать нужно только через вкладку «Логи» на `:8080/logs`.
- **`/logs` ПРОВЕРЕН ПОСЛЕ РЕСТАРТА СТЕКА (задача «логи не работают» решена).** Root cause: работавший mindserver был устаревшим процессом, запущенным до добавления маршрута `/logs`; после полного перезапуска через `start_all.mjs` (супервизор `:8090` поднят — чинит кнопку «Restart Server», main `:8080`, proxy `:8081`) проверено рантаймом: `GET /logs` → 200 (HTML), `GET /socket.io/socket.io.js` → 200, socket.io-handshake `/?EIO=4&transport=polling` → sid, и сокет-клиент (`socket.io-client` 4.7.2): `agents-status` + живой `bot-output` от oscar приходят. Вкладка «Логи» использует ровно этот механизм (same-origin 8080, `io({transports})`) — логи работают.
- источник тегов `💻 [локальная модель]` (`[MODEL_LOCAL]`), `☁️ [облачная модель]` (`[MODEL_CLOUD]`), `⚙️ [система]` (`[SYS]`), `🔧 [команда]` (`[CMD]`), `⚠️ [ошибка]` (`[WARN]`), `🤖 [режим]` (`[MODE]`), `📝 [лог]` (`[LOG]`), `🗂️ [TASK]` (для `[TASK#NN]`). В `send()` читаются `localStorage` (`botName`/'oscar', `playerName`/'Zagbor', `nickname`/'Mark', `cloudOff`) и эмитится `send-message`; обработчики `bot-output` (релей в mindserver.js:494–495) и `voice-transcript`.

## Профили моделей
- Активный `zenproxy.json`: `model: "zenproxy/GigaChat-Pro"` (облако), `self_prompt_model: "ollama/qwen2.5:7b-instruct-q4_K_M"` (локальный исполнитель Tier 1), `embedding: "ollama/nomic-embed-text"`, `self_prompt_params: {options:{num_predict:512}}`. **Теперь Tier 1 НЕ падает на облако** (раньше `self_prompt_model` отсутствовал).
- Резервный `andy.json`: есть `self_prompt_model: "ollama/andy-3.5-small"`.
- Модель выбирали по качеству: `qwen2.5:7b` (лучшая логика среди `andy-3.5-small`/`andy-4:micro`/`qwen2.5:7b`); при желании Minecraft-специализации заменить на andy-модель.
- RAG-память: `src/utils/math.js` (`cosineSimilarity`, embedding), файл `./bots/${name}/memory/rag_memory.json`, max 200 записей.

## Логирование задач (только что реализовано)
- Проблема: `[TASK#NN]` писался только в stdout агента (`bots/agent_out.log`), в веб-лог `:8080/logs` (событие `bot-output`) не попадал.
- Фикс: в `task_planner.js` добавлен `import { sendOutputToServer } from './mindserver_proxy.js'`; `_logWithTaskId` дополнительно шлёт `sendOutputToServer(this.agentName, '[TASK] ...')` (обёрнуто в try/catch). В вьюере `/logs` добавлена ветка `[TASK]` → бейдж `bt` `🗂️`. Проверено `node --check` для обоих файлов.
- Уточнение отображения модели: в `src/agent/agent.js` `modelTag` (`[MODEL_LOCAL]`/`[MODEL_CLOUD]`) вычислялся из `self_prompt || cloudOff`, игнорируя реальный Tier из TaskRouter. Исправлено: тег теперь = фактическому `routed.tier` (1 → LOCAL, 3 → CLOUD), при падении на облако через `localOff`, или на `promptConvo` без router, тег верен. (`node --check src/agent/agent.js` OK.)

## ЗАДАЧА-МОНИТОРИНГ (в очереди): «облачная модель не используется при новых задачах, в логах только локальная»
- **Проблема**: при даче новых задач (decision=plan) планировщик должен уходить в облако (Tier 3, `aitunnel/deepseek-v4-flash` = `chat_model`), но в логах видно только локальную (`ollama/andy-3.5-small` = `self_prompt_model`).
- **Инструментарий диагностики (добавлен)**:
  - `task_planner.js` `planGoal` (~:384-393): `[MONITOR-PLAN] cloudOff=… | source=… | plannerModel=… | tier3Available=…`, при `!tier3Available` → `router.getModel(1)` с пометкой `FALLBACK_LOCAL (Tier3 недоступен/cloudOff)`, иначе `CLOUD (Tier3)`; + `logger.logDecision('PLANNER_MODEL', …)`.
  - `agent.js` ветка `plan` (~:500-508): `[MONITOR-PLAN] decision=plan | message=… | cloudOff=… | tier3Available=… | isRefinement=…` + `logDecision('PLANNER_DECISION_PLAN', …)`.
  - Корреляция: если у новой задачи НЕТ `[MONITOR-PLAN]` (в plan-ветке) но есть `[MODEL_LOCAL]` в чат-цикле — значит decision≠plan, задача ушла в local (execute/chat). Оба `logDecision` безопасны без task-сессии (пишут в лог, session-часть опциональна).
- **Root-cause кандидаты**: (1) `agent.cloudOff=true` → `taskRouter.setCloudOff(true)` → `tierStatus[3]=false` → `getPlannerModel()`=local; (2) прогрев сквозь `routeExecution` (исполнитель никогда не облачный, кроме `localOff`); (3) `(self_prompt || cloudOff)` в chat-цикле → tier=1.
- **Точки проверки**: `cloudOff` приходит в `send-message` (`mindserver_proxy.js:70-75`), checkbox `cloudOff` (`mindserver.js:161`), варианты модели `andy.json`/`zenproxy.json`.
- **Что делать дальше**: прогнать сценарий «скрафти деревянный меч» и проверить, появится ли `[MONITOR-PLAN] decision=plan … CLOUD (Tier3)` + `PLAN_CREATED`; если ветка plan не срабатывает — смотреть `evaluation.decision` и исправлять маршрутизацию оценщика, чтобы task-сообщения доходили до облачного планирования.

## РЕШЕНО (ЗАДАЧА-МОНИТОРИНГ → баг классификации TaskEvaluator)
- **Корневая причина**: в JS `\w` матчит только ASCII `[A-Za-z0-9_]` и НЕ матчит кириллицу. Все capture-группы паттернов `task_evaluator.js`, захватывающие русское имя/предмет/блок (`(\w+)`, `(\w+\s*\w*)`), не срабатывали → русские команды оценщика проваливались в `chat`/`execute` без единой причины. Фикс: replaceAll `\w` → `\S` во всех capture-группах `task_evaluator.js` (**не трогать** `\w` в `commands/index.js:29,40`, `validator.js:35`, `task_planner.js:217,605,614` — там они матчат ASCII-имена команд).
- После фикса: крафт/постройка → `plan` → `PLANNER_DECISION_PLAN` → `planGoal` (облако/COT Tier3). Проверено 13 unit-кейсов (`evaluate()` на свежем инстансе), все корректны.
- Доработки: регрессия «подойди ко мне» — точный паттерн `/подойди\s+ко\s+мне/i` перенесён ПЕРВЫМ в блок «ДВИЖЕНИЕ» (до обобщённого `под(?:ой|х)д...(\S+)`) → `!goToPlayer("Zagbor", 3)`. Крафт-паттерн `скрафт(?:ить|и|ь)` (инфинитив «Скрафтить» теперь тоже plan). Добавлен паттерн постройки `постр(?:ой|оить)` → plan. Паттерн помощи `что(?:\s+ты)?\s+умеешь` → `!help`. Сбор `собери\s+(?:бло(?:к|ки|ков)\s+)?(\S+\s*\S*)` → `!collectBlocks("дерева", 10)`. Передача `(?:^|\s)(?:да|отда)(?:й|ть)...(\S+\s*\S*)` → `!givePlayer` (двухсловный предмет «железный слиток»).
- Примечание для тестов: кириллицу нельзя передавать через `node -e` в PowerShell (портится кодировка) — тестовые `.mjs`-файлы писать через `write` (UTF-8) и запускать как файл.

## Непотраченное / неразрешённое
- Untracked файлы: `zenproxy.json` (активный профиль, изменён — `self_prompt_model`), `src/agent/commands/validator.js`, `src/agent/emotion_engine.js`, `src/agent/task_evaluator.js`, `src/models/aitunnel.js`, `src/models/usage_tracker.js`, `src/models/zenproxy.js`, `src/models/minecraft_glossary.json`, `voice/`, `voice_relay.mjs`, `proxy.mjs`, `bots/*.log`, `dump_prompt_example.mjs` (кандидат на удаление).
- Modified-но-uncommitted: `src/agent/agent.js` (фикс `modelTag` — см. выше), `andy.json`, `package.json`, `settings.js`, `src/agent/commands/{actions,index,queries}.js`, `src/agent/library/full_state.js`, `src/agent/{modes,self_prompter,speak,task_planner}.js`, `src/agent/vision/camera.js`, `src/mindcraft/public/index.html`, `src/models/{groq,ollama}.js`.
- Изменения по задаче «self_prompt_model + корректный тег модели» пока не закоммичены локально.
- Коммиты локально: `766c0d0` («feat: TaskRouter двухуровневая маршрутизация») и `aad9e59` («feat: RAG Memory + Task Router + Reflection + буферизированное логирование задач»).