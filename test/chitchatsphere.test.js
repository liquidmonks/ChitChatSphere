import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createClient } from 'graphql-ws';
import { createChatServer } from '../src/server.js';

const create = 'mutation($name:String!, $pass:String) { createRoom(name:$name, passcode:$pass) { id name isPrivate } }';
const joinRoom = 'mutation($id:ID!, $handle:String!, $pass:String) { joinRoom(roomId:$id,handle:$handle,passcode:$pass) { token handle } }';
const send = 'mutation($text:String!) { sendMessage(text:$text) { id text handle roomId } }';
const history = 'query($id:ID!, $n:Int) { messages(roomId:$id,limit:$n) { id text handle roomId } }';
const stats = 'query($id:ID!) { roomStats(roomId:$id) { activeMembers } }';
const presence = 'subscription($id:ID!) { presenceUpdated(roomId:$id) { activeMembers } }';
const stream = 'subscription($id:ID!, $n:Int=0) { messageAdded(roomId:$id,replay:$n) { id text handle roomId } }';

async function setup(t, options) {
  const app = createChatServer(options);
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const url = `http://127.0.0.1:${app.server.address().port}/graphql`;
  const clients = [];
  async function close() {
    await Promise.all(clients.map(c => c.dispose()));
    if (app.server.listening) await app.close();
  }
  t.after(close);
  async function request(query, variables, token) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    return (await fetch(url, { method: 'POST', headers, body: JSON.stringify({ query, variables }) })).json();
  }
  return {
    url, request, close,
    async join(id = 'general', handle = 'River', pass) {
      const result = await request(joinRoom, { id, handle, pass });
      assert.equal(result.errors, undefined);
      return result.data.joinRoom.token;
    },
    socket(token) {
      const client = createClient({
        url: url.replace('http:', 'ws:'), webSocketImpl: WebSocket, retryAttempts: 0,
        connectionParams: { Authorization: 'Bearer ' + token },
      });
      clients.push(client);
      return client;
    },
  };
}

function code(result, expected) {
  assert.equal(result.errors?.[0].extensions.code, expected, result.errors?.[0].message);
}

test('rooms are seeded, protected rooms are unlisted, and sessions are scoped and signed', async t => {
  const app = await setup(t);
  const publicRoom = (await app.request(create, { name: ' Garden ' })).data.createRoom;
  const locked = (await app.request(create, { name: 'Studio', pass: 'a test passcode' })).data.createRoom;
  assert.equal(publicRoom.name, 'Garden');
  assert.equal(publicRoom.isPrivate, false);
  assert.equal(locked.isPrivate, true);
  const list = (await app.request('{ rooms { id } }')).data.rooms.map(r => r.id);
  assert.deepEqual(list, ['general', 'engineering', publicRoom.id]);
  code(await app.request(joinRoom, { id: locked.id, handle: 'Ari', pass: 'wrong pass' }), 'FORBIDDEN');
  const token = await app.join(locked.id, 'Ari', 'a test passcode');
  assert.deepEqual((await app.request(history, { id: locked.id, n: 5 }, token)).data.messages, []);
  for (const query of [stats, history]) {
    code(await app.request(query, { id: locked.id }), 'UNAUTHENTICATED');
    code(await app.request(query, { id: 'general' }, token), 'FORBIDDEN');
    code(await app.request(query, { id: locked.id }, token + 'x'), 'UNAUTHENTICATED');
  }
});

test('messages retain literal plain text and sender, trim whitespace, and return in chronological order', async t => {
  const app = await setup(t);
  const token = await app.join();
  code(await app.request(send, { text: 'hello' }), 'UNAUTHENTICATED');
  const first = (await app.request(send, { text: '  <strong>Hello</strong>  ' }, token)).data.sendMessage;
  assert.equal(first.text, '<strong>Hello</strong>');
  assert.equal(first.handle, 'River');
  const second = (await app.request(send, { text: 'again' }, token)).data.sendMessage;
  assert.deepEqual((await app.request(history, { id: 'general', n: 50 }, token)).data.messages, [first, second]);
  assert.deepEqual((await app.request(history, { id: 'general', n: 1 }, token)).data.messages, [second]);
});

async function next(iterator) {
  const event = await iterator.next();
  assert.equal(event.done, false);
  assert.equal(event.value.errors, undefined);
  return event.value.data;
}

test('two connected clients receive the same event, replay and live membership changes', { timeout: 7000 }, async t => {
  const app = await setup(t);
  const tokenA = await app.join('general', 'One');
  const tokenB = await app.join('general', 'Two');
  await app.request(send, { text: 'earlier' }, tokenA);
  const a = app.socket(tokenA);
  const b = app.socket(tokenB);
  const variables = { id: 'general', n: 1 };
  const messagesA = a.iterate({ query: stream, variables });
  const presenceA = a.iterate({ query: presence, variables });
  assert.equal((await next(messagesA)).messageAdded.text, 'earlier');
  assert.equal((await next(presenceA)).presenceUpdated.activeMembers, 1);
  const messagesB = b.iterate({ query: stream, variables });
  assert.equal((await next(messagesB)).messageAdded.text, 'earlier');
  assert.equal((await next(presenceA)).presenceUpdated.activeMembers, 2);
  const posted = (await app.request(send, { text: 'live from Two' }, tokenB)).data.sendMessage;
  assert.deepEqual((await next(messagesA)).messageAdded, posted);
  assert.deepEqual((await next(messagesB)).messageAdded, posted);
  await b.dispose();
  assert.equal((await next(presenceA)).presenceUpdated.activeMembers, 1);
  assert.equal((await app.request(stats, variables, tokenA)).data.roomStats.activeMembers, 1);
});

test('WebSocket denies invalid sessions, another room, and expired sessions', { timeout: 7000 }, async t => {
  const app = await setup(t, { sessionMs: 1000 });
  const invalid = app.socket('invalid').iterate({ query: presence, variables: { id: 'general' } });
  await assert.rejects(invalid.next(), err => err.code === 4403);
  const token = await app.join();
  const client = app.socket(token);
  const other = client.iterate({ query: presence, variables: { id: 'engineering' } });
  const denied = await other.next().catch(errors => ({ value: { errors } }));
  code(denied.value, 'FORBIDDEN');
  const here = client.iterate({ query: presence, variables: { id: 'general' } });
  assert.equal((await next(here)).presenceUpdated.activeMembers, 1);
  await assert.rejects(here.next(), err => err.code === 4403);
  code(await app.request(stats, { id: 'general' }, token), 'UNAUTHENTICATED');
});

test('rejects malformed inputs, oversized requests, cross-origin traffic and excessive sends', async t => {
  const app = await setup(t);
  const token = await app.join();
  for (const text of ['  ', 'x'.repeat(2001)]) code(await app.request(send, { text }, token), 'BAD_USER_INPUT');
  for (const n of [0, 101]) code(await app.request(history, { id: 'general', n }, token), 'BAD_USER_INPUT');
  code(await app.request(create, { name: '  ' }), 'BAD_USER_INPUT');
  code(await app.request(create, { name: 'test', pass: 'short' }), 'BAD_USER_INPUT');
  code(await app.request(joinRoom, { id: 'general', handle: '\n' }), 'BAD_USER_INPUT');
  assert.equal((await fetch(app.url, { method: 'POST', body: 'text' })).status, 415);
  assert.equal((await fetch(app.url, { headers: { Origin: 'https://other.invalid' } })).status, 403);
  assert.equal((await fetch(app.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: 'x'.repeat(33000) })).status, 413);
  for (let i = 0; i < 8; i++) assert.ok((await app.request(send, { text: String(i) }, token)).data.sendMessage.id);
  code(await app.request(send, { text: 'one more' }, token), 'RATE_LIMITED');
  assert.ok((await app.request(send, { text: 'independent sender' }, await app.join('general', 'Bee'))).data.sendMessage.id);
});

test('atomic JSON restores private rooms and history while keeping tokens and passcodes out of snapshots', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'chitchatsphere-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataFile = join(dir, 'rooms.json');
  const app = await setup(t, { dataFile });
  const pass = 'test room entry';
  const { id } = (await app.request(create, { name: 'Workshop', pass })).data.createRoom;
  const token = await app.join(id, 'River', pass);
  const posted = (await app.request(send, { text: 'saved' }, token)).data.sendMessage;
  const disk = readFileSync(dataFile, 'utf8');
  assert.ok(!disk.includes(pass) && !disk.includes(token));
  assert.equal(statSync(dataFile).mode & 0o777, 0o600);
  await app.close();
  const restored = await setup(t, { dataFile });
  code(await restored.request(history, { id, n: 1 }, token), 'UNAUTHENTICATED');
  code(await restored.request(joinRoom, { id, handle: 'River' }), 'FORBIDDEN');
  assert.deepEqual((await restored.request(history, { id, n: 1 }, await restored.join(id, 'River', pass))).data.messages, [posted]);
});

test('a failed snapshot leaves history intact and the operation can be retried', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'chitchatsphere-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const parent = join(dir, 'storage');
  const app = await setup(t, { dataFile: join(parent, 'rooms.json') });
  const token = await app.join();
  code(await app.request(send, { text: 'retry me' }, token), 'STORAGE_ERROR');
  assert.deepEqual((await app.request(history, { id: 'general', n: 10 }, token)).data.messages, []);
  mkdirSync(parent);
  assert.equal((await app.request(send, { text: 'retry me' }, token)).data.sendMessage.text, 'retry me');
  assert.equal((await app.request(history, { id: 'general', n: 10 }, token)).data.messages.length, 1);
});
