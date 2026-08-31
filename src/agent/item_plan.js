import * as mc from '../utils/mcdata.js';
import { isValidMcName, normalizeMcName } from './commands/name_normalizer.js';

function pushStep(steps, command, expect) {
    if (!steps.some(s => s.command === command)) {
        steps.push({ command, description: command, expect });
    }
}

function gather(item, qty, inventory, steps, stack) {
    if (!item || qty <= 0) return;
    if (stack.has(item)) return;
    stack.add(item);

    const have = inventory[item] || 0;
    if (have >= qty) {
        stack.delete(item);
        return;
    }
    const still = qty - have;

    const smeltFrom = mc.getItemSmeltingIngredient(item);
    if (smeltFrom) {
        gather(smeltFrom, still, inventory, steps, stack);
        pushStep(steps, `!smeltItem("${smeltFrom}", ${still})`, { inventory: { [item]: qty } });
        stack.delete(item);
        return;
    }

    const recipes = mc.getItemCraftingRecipes(item);
    if (recipes && recipes[0]) {
        const [ingredients, result] = recipes[0];
        const per = result?.craftedCount || 1;
        const batches = Math.max(1, Math.ceil(still / per));
        const units = Object.values(ingredients).reduce((a, n) => a + n, 0);
        if (units > 4) {
            gather('crafting_table', 1, inventory, steps, stack);
        }
        for (const [ing, n] of Object.entries(ingredients)) {
            gather(ing, n * batches, inventory, steps, stack);
        }
        pushStep(steps, `!craftRecipe("${item}", ${batches})`, { inventory: { [item]: qty } });
        stack.delete(item);
        return;
    }

    const sources = mc.getItemBlockSources(item);
    const block = (sources && sources[0]) || item;
    const collectName = isValidMcName(block) ? block : item;
    pushStep(steps, `!collectBlocks("${collectName}", ${still})`, { inventory: { [item]: qty } });
    stack.delete(item);
}

export function compileItemPlan(rawName, quantity = 1, inventory = {}) {
    const target = normalizeMcName(rawName, 'craft');
    if (!isValidMcName(target)) return null;
    const qty = Math.max(1, Number(quantity) || 1);
    const steps = [];
    gather(target, qty, { ...inventory }, steps, new Set());
    if (steps.length === 0) return null;
    const last = steps[steps.length - 1].command;
    return {
        goal: `получить ${target} x${qty}`,
        targetCommand: last,
        steps,
    };
}
