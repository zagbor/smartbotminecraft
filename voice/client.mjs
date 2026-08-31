import { io } from 'socket.io-client';

export class VoiceClient {
    constructor(server, botName, playerName) {
        this.server = server;
        this.botName = botName;
        this.playerName = playerName;
        this.socket = null;
        this.connected = false;
    }

    connect() {
        return new Promise((resolve, reject) => {
            this.socket = io(this.server, { reconnection: true, reconnectionDelay: 2000 });

            this.socket.on('connect', () => {
                this.connected = true;
                console.log(`[voice] connected to mindserver at ${this.server}`);
                resolve();
            });

            this.socket.on('connect_error', (err) => {
                console.error(`[voice] connection error: ${err.message}`);
                reject(err);
            });

            this.socket.on('disconnect', () => {
                this.connected = false;
                console.log('[voice] disconnected from mindserver');
            });
        });
    }

    sendText(text) {
        if (!this.connected) {
            console.error('[voice] not connected, dropping message:', text);
            return false;
        }
        this.socket.emit('send-message', this.botName, { from: this.playerName, message: text, voice: true });
        console.log(`[voice] -> bot "${this.botName}" (as ${this.playerName}): ${text}`);
        return true;
    }

    sendStatus(state) {
        if (!this.connected) return false;
        this.socket.emit('voice-status', { bot: this.botName, state });
        return true;
    }

    disconnect() {
        if (this.socket) {
            this.socket.disconnect();
        }
    }
}