import { createChatServer } from './src/server.js';

const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 4000);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid PORT');
const app = createChatServer({ dataFile: process.env.CHITCHAT_DATA_FILE });
app.server.listen(port, host, () => {
  console.log(`ChitChatSphere listening at http://${host}:${app.server.address().port}/`);
});
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  await app.close();
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
