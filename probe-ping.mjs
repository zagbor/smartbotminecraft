import mc from 'minecraft-protocol';

const HOST = '127.0.0.1';
const PORT = 55916;

mc.ping({ host: HOST, port: PORT }, (err, response) => {
  if (err) {
    console.error('PING ERROR:', err);
    process.exit(1);
  }
  console.log('PING OK');
  console.log('version.name :', response?.version?.name);
  console.log('version.protocol:', response?.version?.protocol);
  console.log('latency      :', response?.latency);
  console.log('players      :', JSON.stringify(response?.players));
  console.log('description  :', JSON.stringify(response?.description));
  console.log('supportedVersions count:', mc.supportedVersions.length);
  // does the reported version match any supported one?
  const v = String(response?.version?.name || '');
  const m = v.match(/\d+\.\d+(?:\.\d+)?/);
  const numeric = m ? m[0] : null;
  console.log('numeric version:', numeric, 'supported?', numeric ? mc.supportedVersions.includes(numeric) : 'n/a');
  process.exit(0);
});