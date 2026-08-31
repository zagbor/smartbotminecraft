import { commandExists, getCommandNames } from './index.js';

const COMMAND_PATTERN = /^!\w+(?:\([^)]*\))?$/;

function normalizeCommand(raw) {
  const trimmed = raw.trim();
  const match = trimmed.match(/^(!\w+)/);
  return match ? match[1] : null;
}

export function validateCommandBeforeLLM(rawCommand) {
  const trimmed = rawCommand.trim();
  if (!trimmed.startsWith('!')) {
    return { valid: false, error: 'Команда должна начинаться с "!"' };
  }

  const cmdName = normalizeCommand(trimmed);
  if (!cmdName || !commandExists(cmdName)) {
    const suggestion = findClosestCommand(cmdName);
    return {
      valid: false,
      error: `Неизвестная команда "${cmdName}".${suggestion ? ` Возможно, вы имели в виду "${suggestion}"` : ''}`
    };
  }

  const hasParens = trimmed.includes('(') && trimmed.includes(')');
  const hasQuotes = trimmed.match(/"[^"]*"/);

  if (!hasParens) {
    return {
      valid: false,
      error: `Команда должна использовать скобочную форму: ${cmdName}("args", 10). Строки в кавычках, числа без.`
    };
  }

  return { valid: true, command: trimmed, commandName: cmdName };
}

function findClosestCommand(cmdName) {
  if (!cmdName) return null;
  const names = getCommandNames();
  const lower = cmdName.toLowerCase();
  let best = null;
  let bestScore = 0;
  for (const name of names) {
    const score = similarity(lower, name.toLowerCase());
    if (score > bestScore) {
      bestScore = score;
      best = name;
    }
  }
  return bestScore > 0.6 ? best : null;
}

function similarity(a, b) {
  if (a.length === 0 || b.length === 0) return 0;
  const len = Math.min(a.length, b.length);
  let same = 0;
  for (let i = 0; i < len; i++) {
    if (a[i] === b[i]) same++;
  }
  return same / Math.max(a.length, b.length);
}
