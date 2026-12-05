import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { execute, GraphQLError } from 'graphql';
import { useServer } from 'graphql-ws/use/ws';
import { WebSocketServer } from 'ws';
import { createStore } from './store.js';
import { prepare, schema } from './schema.js';

const assets = new Map();
for (const [route, file, type] of [
  ['/', 'index.html', 'text/html'],
  ['/app.js', 'app.js', 'text/javascript'],
  ['/styles.css', 'styles.css', 'text/css'],
  ['/socket.js', '../node_modules/graphql-ws/umd/graphql-ws.min.js', 'text/javascript'],
]) {
  assets.set(route, { url: new URL('../public/' + file, import.meta.url), type });
}

function sameOrigin(request) {
  if (!request.headers.origin) return true;
  try {
    const origin = new URL(request.headers.origin);
    return ['https:', 'http:'].includes(origin.protocol) && origin.host === request.headers.host;
  } catch {
    return false;
  }
}

function bearer(header) {
  return typeof header === 'string' ? /^Bearer (\S+)$/i.exec(header)?.[1] : undefined;
}

let editorPage;
function graphiql() {
  editorPage ??= import('@graphql-yoga/render-graphiql').then(({ renderGraphiQL }) =>
    renderGraphiQL({ title: 'ChitChatSphere · GraphiQL', endpoint: '/graphql', subscriptionsProtocol: 'WS', defaultQuery: '{ rooms { id name topic } }' }));
  return editorPage;
}

const maxBody = 32 * 1024;
async function handleHttp(req, res, store) {
  const path = req.url.split('?')[0];
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  const reply = (status, body, type = 'text/plain') => {
    res.writeHead(status, { 'Content-Type': type + '; charset=utf-8' });
    res.end(body);
  };
  if (!sameOrigin(req)) return reply(403, 'Cross-origin request denied.');
  if (req.method === 'GET' && assets.has(path)) {
    const { type, url } = assets.get(path);
    return reply(200, readFileSync(url), type);
  }
  if (path !== '/graphql') return reply(404, 'Unknown endpoint.');
  if (req.method === 'GET') {
    // Only the IDE requires inline scripts/styles and Monaco blob workers.
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; worker-src blob:; frame-ancestors 'none'; base-uri 'none'");
    return reply(200, await graphiql(), 'text/html');
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return reply(405, 'Use POST for GraphQL operations.');
  }
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') return reply(415, 'Use application/json.');
  if (Number(req.headers['content-length']) > maxBody) return reply(413, 'Request too large.');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBody) return reply(413, 'Request too large.');
    chunks.push(chunk);
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    return reply(400, '{"errors":[{"message":"Invalid JSON."}]}', 'application/json');
  }
  const context = { store, address: req.socket.remoteAddress, token: bearer(req.headers.authorization) };
  const args = prepare(payload, context, 'http');
  if (Array.isArray(args)) return reply(400, JSON.stringify({ errors: args }), 'application/json');
  return reply(200, JSON.stringify(await execute(args)), 'application/json');
}

export function createChatServer(options = {}) {
  const store = createStore(options);
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
    handleHttp(req, res, store).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end('Request failed.');
    });
  });
  const sockets = new WebSocketServer({ noServer: true, maxPayload: maxBody, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/graphql' || !sameOrigin(req) || sockets.clients.size >= 512) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    sockets.handleUpgrade(req, socket, head, ws => sockets.emit('connection', ws, req));
  });
  const protocol = useServer({
    schema, isProd: true, connectionInitWaitTimeout: 5000,
    onConnect(ctx) {
      const token = bearer(ctx.connectionParams?.Authorization ?? ctx.connectionParams?.authorization);
      let claims;
      try { claims = store.session(token); } catch { return false; }
      const ws = ctx.extra.socket;
      const disconnect = store.connect(claims);
      const expiry = setTimeout(() => ws.close(4403, 'Session expired'), claims.exp - Date.now());
      ws.once('close', () => { clearTimeout(expiry); disconnect(); });
      ctx.extra.token = token;
    },
    onSubscribe(ctx, id, payload) {
      if (Object.keys(ctx.subscriptions).length > 4) return [new GraphQLError('Subscription limit reached.')];
      return prepare(payload, { store, token: ctx.extra.token }, 'ws');
    },
  }, sockets);
  return {
    server,
    async close() {
      await protocol.dispose();
      if (server.listening) await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    },
  };
}
