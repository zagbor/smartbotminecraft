// send-task.mjs — feed a task to a running bot via Socket.IO (mindserver :8080).
// Usage: node send-task.mjs <message>
//   The message can contain any characters, including quotes and parentheses.
import { io } from 'socket.io-client';

// Read all arguments after the script name as a single message
// This avoids shell escaping issues for PowerShell
const args = process.argv.slice(2);
const message = args.length > 0 ? args.join(' ') : 'Say hello world and your name';

const socket = io('http://localhost:8080', { transports: ['websocket'], reconnectionAttempts: 0 });

const done = (label) => {
    console.log(`[send-task] ${label}`);
    socket.close();
    process.exit(0);
};

socket.on('connect', () => {
    console.log(`[send-task] connected id=${socket.id}`);
    socket.emit('send-message', 'oscar', {
        from: 'MarkZag',
        playerName: 'MarkZag',
        nickname: 'Mark',
        message,
        voice: false,
        cloudOff: false,
        localOff: true,
    });
    console.log(`[send-task] emitted send-message -> oscar: "${message}"`);
    // The response travels async; give the bot time, then acked.
    setTimeout(() => done('acknowledged (async response follows)'), 4000);
});

socket.on('connect_error', (err) => {
    console.log('[send-task] connect_error:', err.message);
    socket.close();
    process.exit(1);
});

setTimeout(() => {
    console.log('[send-task] timeout waiting for connection');
    socket.close();
    process.exit(1);
}, 8000);