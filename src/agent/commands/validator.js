const commandMap = {
    '!gatherResources': { fix: '!collectBlocks', hint: null },
    '!startGoal': { fix: '!goal', hint: null },
    '!craftItem': { fix: '!craftRecipe', hint: null },
    '!craftTable': { fix: '!craftRecipe', hint: null },
    '!smelt': { fix: '!smeltItem', hint: null },
    '!give': { fix: '!givePlayer', hint: null },
    '!goTo': { fix: '!goToPlayer', hint: null },
    '!goto': { fix: '!goToPlayer', hint: null },
    '!follow': { fix: '!followPlayer', hint: null },
    '!search': { fix: '!searchForBlock', hint: null },
    '!searchForPlayer': { fix: '!goToPlayer', hint: null },
    '!collect': { fix: '!collectBlocks', hint: null },
    '!collectBlock': { fix: '!collectBlocks', hint: null },
    '!drop': { fix: '!discard', hint: null },
    '!place': { fix: '!placeHere', hint: null },
    '!mine': { fix: '!collectBlocks', hint: null },
    '!cook': { fix: '!smeltItem', hint: null },
    '!sleep': { fix: '!goToBed', hint: null },
    '!stopAction': { fix: '!stop', hint: null },
    '!end': { fix: '!endGoal', hint: null },
    '!nearbyPlayer': { fix: '!nearbyBlocks', hint: null },
    '!nearbyPlayers': { fix: '!nearbyBlocks', hint: null },
    '!viewNearbyBlocks': { fix: '!nearbyBlocks', hint: null },
    '!commandName': { fix: null, hint: 'Напиши реальную команду, например !inventory' },
};

const paramHints = {
    '!searchForBlock': '!searchForBlock("block_name", search_range) — например !searchForBlock("gold_ore", 64)',
    '!getCraftingPlan': '!getCraftingPlan("item_name") — например !getCraftingPlan("golden_sword")',
    '!collectBlocks': '!collectBlocks("block_name", count) — например !collectBlocks("oak_log", 10)',
    '!craftRecipe': '!craftRecipe("item_name", 1) — например !craftRecipe("golden_sword", 1)',
    '!smeltItem': '!smeltItem("item_name", count) — например !smeltItem("gold_ore", 3)',
    '!givePlayer': '!givePlayer("player_name", "item_name", count) — например !givePlayer("Zagbor", "golden_sword", 1)',
    '!followPlayer': '!followPlayer("player_name", distance) — например !followPlayer("Zagbor", 3)',
    '!goToPlayer': '!goToPlayer("player_name", distance) — например !goToPlayer("Zagbor", 3)',
    '!goToCoordinates': '!goToCoordinates(x, y, z) — например !goToCoordinates(100, 64, -200)',
    '!attack': '!attack("entity_name") — например !attack("zombie")',
};

export function validateAndFix(message) {
    const match = message.match(/!(\w+)/);
    if (!match) return null;
    const cmd = '!' + match[1];

    if (commandMap[cmd]) {
        const entry = commandMap[cmd];
        if (entry.fix) {
            return { fixed: message.replace(cmd, entry.fix), hint: null };
        }
        return { fixed: null, hint: entry.hint || `Команда ${cmd} не существует.` };
    }

    if (paramHints[cmd]) {
        const parenMatch = message.match(/\(/);
        if (!parenMatch) {
            return { fixed: null, hint: `${cmd} требует аргументы. ${paramHints[cmd]}` };
        }
    }

    return null;
}

export function getHints(commandName) {
    return paramHints[commandName] || commandMap[commandName]?.hint || null;
}
