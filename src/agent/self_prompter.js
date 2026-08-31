const STOPPED = 0
const ACTIVE = 1
const PAUSED = 2
export class SelfPrompter {
    constructor(agent) {
        this.agent = agent;
        this.state = STOPPED;
        this.loop_active = false;
        this.interrupt = false;
        this.prompt = '';
        this.idle_time = 0;
        this.cooldown = 2000;
        this.restoreGoalPrompt = null;
        this.stuckCount = 0;
        this.lastResponse = '';
    }

    start(prompt) {
        console.log('Self-prompting started.');
        if (!prompt) {
            if (!this.prompt)
                return 'No prompt specified. Ignoring request.';
            prompt = this.prompt;
        }
        this.state = ACTIVE;
        this.prompt = prompt;
        this.stuckCount = 0;
        this.lastResponse = '';
        this.startLoop();
    }

    getGoal() {
        return this.prompt;
    }

    markForRestore(goal) {
        this.restoreGoalPrompt = goal || this.prompt;
    }

    shouldRestore() {
        return this.state === STOPPED && this.restoreGoalPrompt !== null;
    }

    restoreGoal() {
        if (this.restoreGoalPrompt) {
            const g = this.restoreGoalPrompt;
            this.restoreGoalPrompt = null;
            this.start(g);
        }
    }

    isActive() {
        return this.state === ACTIVE;
    }

    isStopped() {
        return this.state === STOPPED;
    }

    isPaused() {
        return this.state === PAUSED;
    }

    async handleLoad(prompt, state) {
        if (state == undefined)
            state = STOPPED;
        this.state = state;
        this.prompt = prompt;
        if (state !== STOPPED && !prompt)
            throw new Error('No prompt loaded when self-prompting is active');
        if (state === ACTIVE) {
            await this.start(prompt);
        }
    }

    setPromptPaused(prompt) {
        this.prompt = prompt;
        this.state = PAUSED;
    }

    async startLoop() {
        if (this.loop_active) {
            console.warn('Self-prompt loop is already active. Ignoring request.');
            return;
        }
        console.log('starting self-prompt loop')
        this.loop_active = true;
        let no_command_count = 0;
        const MAX_NO_COMMAND = 3;
        while (!this.interrupt) {
            const msg = `You are self-prompting with the goal: '${this.prompt}'. Your next response MUST contain exactly one command with this syntax: !commandName("arg", 10). Example: !collectBlocks("oak_log", 10). Respond:`;
            
            let used_command = await this.agent.handleMessage('system', msg, -1);
            if (!used_command) {
                no_command_count++;
                if (no_command_count >= MAX_NO_COMMAND) {
                    const fallback = this.agent.prompter.fallback_model || this.agent.prompter.chat_model;
                    if (fallback) {
                        console.log('Local model failing, asking fallback model...');
                        let fb_prompt = `You are an AI Minecraft bot. Your goal: "${this.prompt}".
You failed to produce a valid command 3 times. Think step by step and produce ONE command to move toward your goal.
Available commands: !inventory, !stats, !nearbyBlocks, !craftable, !collectBlocks("type", count), !searchForBlock("type", range), !craftRecipe("item", 1), !smeltItem("item", count), !goToPlayer("name", dist), !goToCoordinates(x, y, z), !attack("entity"), !givePlayer("player", "item", count), !followPlayer("name", dist), !placeHere("block", x, y, z), !lookAtPlayer("name", at), !equip("item"), !consume("item"), !discard("item"), !goToBed, !stop
Write commands with parentheses and quotes, exactly one command per response. Example: !collectBlocks("oak_log", 10)
Respond with ONLY ONE command, nothing else. Example: !inventory`;
                        try {
                            let fb_res = await fallback.sendRequest([{role:"user",content:fb_prompt}], 'You are a Minecraft bot.');
                            let fb_cmd = fb_res?.trim();
                            if (fb_cmd && fb_cmd.match(/^!/)) {
                                console.log('Fallback produced:', fb_cmd);
                                let used = await this.agent.handleMessage('system', fb_cmd, -1);
                                if (used) {
                                    no_command_count = 0;
                                    continue;
                                }
                            }
                        } catch(e) {
                            console.warn('Fallback model error:', e);
                        }
                    }
                    let out = `Agent did not use command in the last ${MAX_NO_COMMAND} auto-prompts. Stopping auto-prompting.`;
                    console.warn(`[${this.agent.name}] ${out}`);
                    this.agent.task_planner?.logger?.logDecision('SELF_PROMPT_STOP', out);
                    this.state = STOPPED;
                    break;
                }
            }
            else {
                no_command_count = 0;
                await new Promise(r => setTimeout(r, this.cooldown));
            }
        }
        console.log('self prompt loop stopped')
        this.loop_active = false;
        this.interrupt = false;
    }

    update(delta) {
        // automatically restarts loop
        if (this.state === ACTIVE && !this.loop_active && !this.interrupt) {
            if (this.agent.isIdle())
                this.idle_time += delta;
            else
                this.idle_time = 0;

            if (this.idle_time >= this.cooldown) {
                console.log('Restarting self-prompting...');
                this.startLoop();
                this.idle_time = 0;
            }
        }
        else {
            this.idle_time = 0;
        }
    }

    async stopLoop() {
        // you can call this without await if you don't need to wait for it to finish
        if (this.interrupt)
            return;
        console.log('stopping self-prompt loop')
        this.interrupt = true;
        while (this.loop_active) {
            await new Promise(r => setTimeout(r, 500));
        }
        this.interrupt = false;
    }

    async stop(stop_action=true) {
        this.interrupt = true;
        if (stop_action)
            await this.agent.actions.stop();
        this.stopLoop();
        this.state = STOPPED;
    }

    async pause() {
        this.interrupt = true;
        await this.agent.actions.stop();
        this.stopLoop();
        this.state = PAUSED;
    }

    shouldInterrupt(is_self_prompt) { // to be called from handleMessage
        return is_self_prompt && (this.state === ACTIVE || this.state === PAUSED) && this.interrupt;
    }

    handleUserPromptedCmd(is_self_prompt, is_action) {
        // if a user messages and the bot responds with an action, stop the self-prompt loop
        if (!is_self_prompt && is_action) {
            this.markForRestore(this.prompt);
            this.stopLoop();
            // this stops it from responding from the handlemessage loop and the self-prompt loop at the same time
        }
    }
}