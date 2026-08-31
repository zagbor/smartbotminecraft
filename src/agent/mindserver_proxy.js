import { io } from 'socket.io-client';
import convoManager from './conversation.js';
import { setSettings } from './settings.js';
import { getFullState } from './library/full_state.js';

// agent's individual connection to the mindserver
// always connect to localhost

class MindServerProxy {
    constructor() {
        if (MindServerProxy.instance) {
            return MindServerProxy.instance;
        }
        
        this.socket = null;
        this.connected = false;
        this.agents = [];
        // Алиасы игроков: сообщения от «Zagbor» считаются от «MarkZag»
        this.playerAliases = {
            'Zagbor': 'MarkZag'
        };
        MindServerProxy.instance = this;
    }

    async connect(name, port) {
        if (this.connected) return;
        
        this.name = name;
        this.socket = io(`http://localhost:${port}`);

        await new Promise((resolve, reject) => {
            this.socket.on('connect', resolve);
            this.socket.on('connect_error', (err) => {
                console.error('Connection failed:', err);
                reject(err);
            });
        });

        this.connected = true;
        console.log(name, 'connected to MindServer');

        this.socket.on('disconnect', () => {
            console.log('Disconnected from MindServer');
            this.connected = false;
            if (this.agent) {
                this.agent.cleanKill('Disconnected from MindServer. Killing agent process.');
            }
        });

        this.socket.on('chat-message', (agentName, json) => {
            convoManager.receiveFromBot(agentName, json);
        });

        this.socket.on('agents-status', (agents) => {
            this.agents = agents;
            convoManager.updateAgents(agents);
            if (this.agent?.task) {
                console.log(this.agent.name, 'updating available agents');
                this.agent.task.updateAvailableAgents(agents);
            }
        });

        this.socket.on('restart-agent', (agentName) => {
            console.log(`Restarting agent: ${agentName}`);
            this.agent.cleanKill();
        });

        // Hot-swap the agent's chat model without restart.
        this.socket.on('set-model', (model) => {
            console.log(`[mindserver_proxy] Switching model of ${this.name} to: ${model}`);
            try {
                if (typeof model === 'string' && model.trim()) {
                    this.agent.setChatModel(model.trim());
                }
            } catch (error) {
                console.error('Error switching model:', error);
            }
        });
		
        this.socket.on('send-message', (data) => {
            try {
                if (data.cloudOff !== undefined) {
                    this.agent.cloudOff = data.cloudOff === true || data.cloudOff === 'true';
                    if (this.agent.taskRouter) {
                        this.agent.taskRouter.setCloudOff(this.agent.cloudOff);
                    }
                }
                if (data.localOff !== undefined) {
                    this.agent.localOff = data.localOff === true || data.localOff === 'true';
                    if (this.agent.taskRouter) {
                        this.agent.taskRouter.setLocalOff(this.agent.localOff);
                    }
                }
                // Player identity from settings (botName / playerName / nickname):
                // update aliases so messages sent from a connected human player are
                // attributed to the configured in-game player name.
                if (data.playerName) {
                    this.agent.playerName = data.playerName;
                    this.playerAliases['Zagbor'] = data.playerName;
                }
                if (data.playerName && this.agent.playerAliases) {
                    this.agent.playerAliases['Zagbor'] = data.playerName;
                }
                if (data.nickname) {
                    this.agent.nickname = data.nickname;
                }
                if (data.voice && data.message && data.message !== '__ANDY_PLEASE_REPEAT__') {
                    this.agent.bot.chat(`[распознано] ${data.message}`);
                }
                // Маппинг алиасов: если сообщение пришло от Zagbor, считаем его от MarkZag
                if (data.from && this.playerAliases[data.from]) {
                    data.from = this.playerAliases[data.from];
                }
                // Only respond when an actual message is present — config-only
                // updates (cloudOff/localOff/playerName) must not trigger a reply.
                if (data.message) {
                    this.agent.respondFunc(data.from, data.message);
                }
            } catch (error) {
                console.error('Error: ', JSON.stringify(error, Object.getOwnPropertyNames(error)));
            }
        });

        this.socket.on('voice-status', (state) => {
            try {
                this.agent.showStatus(state);
            } catch (error) {
                console.error('Error handling voice-status:', error.message);
            }
        });

        this.socket.on('get-full-state', (callback) => {
            try {
                const state = getFullState(this.agent);
                callback(state);
            } catch (error) {
                console.error('Error getting full state:', error);
                callback(null);
            }
        });

        // Request settings and wait for response
        await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                reject(new Error('Settings request timed out after 5 seconds'));
            }, 5000);

            this.socket.emit('get-settings', name, (response) => {
                clearTimeout(timeout);
                if (response.error) {
                    return reject(new Error(response.error));
                }
                setSettings(response.settings);
                this.socket.emit('connect-agent-process', name);
                resolve();
            });
        });
    }

    setAgent(agent) {
        this.agent = agent;
        agent.playerAliases = this.playerAliases;
    }

    getAgents() {
        return this.agents;
    }

    getNumOtherAgents() {
        return this.agents.length - 1;
    }

    login() {
        this.socket.emit('login-agent', this.agent.name);
    }

    shutdown() {
        this.socket.emit('shutdown');
    }

    getSocket() {
        return this.socket;
    }
}

// Create and export a singleton instance
export const serverProxy = new MindServerProxy();

// for chatting with other bots
export function sendBotChatToServer(agentName, json) {
    serverProxy.getSocket().emit('chat-message', agentName, json);
}

// for sending general output to server for display
export function sendOutputToServer(agentName, message) {
    serverProxy.getSocket().emit('bot-output', agentName, message);
}
