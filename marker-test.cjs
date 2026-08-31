// Diagnostic: inject a visible marker into the /logs stream on localhost:8080.
// Run from the project root:  node marker-test.js
const { io } = require('socket.io-client');

const URL = 'http://localhost:8080';
const AGENT = 'OSKAR';
const MARKER = '!!!!! MARKER from external socket.io-client ' + new Date().toISOString();

const socket = io(URL, {
  transports: ['websocket'],
  reconnection: false,
});

socket.on('connect', () => {
  console.log('connected to', URL, 'socket id:', socket.id);
  // mindserver re-broadcasts this to every client, including the /logs page.
  socket.emit('bot-output', AGENT, MARKER);
  console.log('emitted bot-output:', AGENT, MARKER);
});

socket.on('connect_error', (err) => {
  console.error('connect_error:', err.message);
  process.exit(1);
});

socket.on('connect_timeout', () => {
  console.error('connect_timeout');
  process.exit(1);
});

setTimeout(() => {
  console.log('done (after 3s)');
  socket.close();
  process.exit(0);
}, 3000);