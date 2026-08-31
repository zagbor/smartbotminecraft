import { io } from 'socket.io-client';

const message = 'скрафти мне верстак';
const socket = io('http://localhost:8080', { transports: ['websocket'], reconnectionAttempts: 0 });

socket.on('connect', () => {
    console.log(`[send-task] connected id=${socket.id}`);
    socket.emit('send-message', 'oscar', {
        from: 'MarkZag',
        playerName: 'MarkZag',
        nickname: 'Mark',
        message,
        voice: false,
        cloudOff: false,
    });
    console.log(`[send-task] emitted send-message -> oscar`);
    setTimeout(() => { socket.close(); process.exit(0); }, 4000);
});

socket.on('connect_error', (err) => {
    console.log('[send-task] connect_error:', err.message);
    socket.close();
    process.exit(1);
});

setTimeout(() => {
    console.log('[send-task] timeout');
    socket.close();
    process.exit(1);
}, 8000);
