const { io } = require('socket.io-client');

const socket = io('http://localhost:8080', { transports: ['websocket'], reconnectionAttempts: 0, timeout: 4000 });

let gotStateUpdate = false;
let gotAgentsStatus = false;

socket.on('connect', () => {
  console.log('[diag] connected, socket.id =', socket.id);
  socket.emit('listen-to-agents');

  socket.emit('agents-status', () => {});

  socket.emit('get-settings', 'oscar', (resp) => {
    console.log('[diag] get-settings oscar =>', JSON.stringify(resp));
  });
});

socket.on('agents-status', (agents) => {
  gotAgentsStatus = true;
  console.log('[diag] agents-status =>', JSON.stringify(agents));
});

socket.on('state-update', (states) => {
  gotStateUpdate = true;
  console.log('[diag] state-update keys =>', Object.keys(states), JSON.stringify(states).slice(0, 400));
});

socket.on('bot-output', (name, msg) => {
  console.log('[diag] bot-output [' + name + ']', String(msg).slice(0, 200));
});

socket.on('disconnect', (reason) => {
  console.log('[diag] disconnected:', reason);
});

socket.on('connect_error', (err) => {
  console.log('[diag] connect_error:', err.message);
});

setTimeout(() => {
  console.log('[diag] gotAgentsStatus =', gotAgentsStatus, '| gotStateUpdate =', gotStateUpdate);
  socket.close();
  process.exit(0);
}, 6000);