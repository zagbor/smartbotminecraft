// ---------------------------------------------------------------------------
// ReflectionEngine — анализирует завершённые задачи, извлекает уроки,
// сохраняет их в RAGMemory для обучения на опыте.
// ---------------------------------------------------------------------------

export class ReflectionEngine {
    constructor(agent) {
        this.agent = agent;
        this.rag = agent.ragMemory;
        this.router = agent.taskRouter;
    }

    /** Запустить рефлексию после выполнения задачи */
    async reflect(taskGoal, steps, success, logEntries) {
        if (!taskGoal) return;

        // Шаг 1: собираем факты
        const whatWentWell = this._extractGood(logEntries, steps);
        const whatWentWrong = this._extractBad(logEntries, steps, success);
        const lesson = this._deriveLesson(whatWentWell, whatWentWrong, taskGoal);

        // Шаг 2: сохраняем в RAG
        await this.rag.addReflection(taskGoal, whatWentWell, whatWentWrong, lesson);

        // Шаг 3: логируем
        const logger = this.agent.task_planner?.logger;
        if (logger) {
            logger.logDecision('REFLECTION', {
                task: taskGoal,
                success,
                well: whatWentWell,
                wrong: whatWentWrong,
                lesson,
            });
        }

        return { whatWentWell, whatWentWrong, lesson };
    }

    /** Извлечь что пошло хорошо из шагов */
    _extractGood(logEntries, steps) {
        if (!steps || steps.length === 0) return 'задача выполнена';
        const done = steps.filter(s => s.done);
        if (done.length === 0) return 'нет завершённых шагов';
        return `выполнено ${done.length}/${steps.length} шагов: ${done.map(s => s.command).join(', ')}`;
    }

    /** Извлечь что пошло плохо */
    _extractBad(logEntries, steps, success) {
        if (success) return 'без ошибок';
        if (!steps) return 'задача провалена';
        const failed = steps.filter(s => s.attempts > 0 && !s.done);
        if (failed.length === 0) return 'общая неудача';
        return failed.map(s =>
            `шаг "${s.command}" не удался после ${s.attempts} попыток`
        ).join('; ');
    }

    /** Сформулировать урок */
    _deriveLesson(good, bad, goal) {
        if (!bad || bad === 'без ошибок' || bad === 'общая неудача') {
            return '—';
        }
        return `В задаче "${goal.slice(0, 60)}..." проблема: ${bad}`;
    }
}