// ---------------------------------------------------------------------------
// Единый канонический синтаксис команд бота.
// Единственный источник истины для всех промптов (планер / исполнитель /
// валидатор / интерпретатор / self-prompter).
//
// Каноническая форма — скобочная:  !commandName("arg", 10)
//   - строки берутся в двойные кавычки
//   - числа и булевы значения пишутся без кавычек
// Парсер (index.js) дополнительно нормализует пробельную форму
//   !commandName arg 10  ->  !commandName("arg", 10)
// но модели ВСЕГДА получают один и тот же канонический пример.
// ---------------------------------------------------------------------------

export const COMMAND_SYNTAX_RULE_EN =
    'Write exactly one command per response with the syntax: !commandName("arg", 10) — string args in double quotes, numbers and bools bare.';

export const COMMAND_SYNTAX_RULE_RU =
    'Пиши ровно одну команду в ответ в форме: !commandName("строка", 10) — строки в двойных кавычках, числа и булевы без кавычек.';

export const COMMAND_SYNTAX_EXAMPLES_EN =
    '!collectBlocks("oak_log", 10)   !craftRecipe("oak_planks", 4)   !goToPlayer("Zagbor", 3)   !goToCoordinates(100, 64, -200)   !stay(30)';

export const COMMAND_SYNTAX_EXAMPLES_RU =
    '!collectBlocks("oak_log", 10)   !craftRecipe("oak_planks", 4)   !goToPlayer("Zagbor", 3)   !goToCoordinates(100, 64, -200)   !stay(30)';
