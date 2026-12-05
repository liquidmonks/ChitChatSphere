import { createHmac, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { GraphQLError } from 'graphql';

export function fail(code, message) {
  throw new GraphQLError(message, { extensions: { code } });
}

function label(value, name, max, min = 1) {
  const text = value?.trim() ?? '';
  if (text.length < min || text.length > max || /[\u0000-\u001f\u007f]/u.test(text)) {
    fail('BAD_USER_INPUT', `${name} must be ${min}–${max} characters on one line.`);
  }
  return text;
}

const seedRooms = [
  ['general', 'General', 'The common room for everyday conversation.'],
  ['engineering', 'Engineering', 'Share what you’re building.'],
].map(([id, name, topic]) => ({ id, name, topic, lock: null, messages: [] }));

// Register synchronously so the initial replay and subsequent live events have no gap.
function eventStream(listeners, initial) {
  const queue = [...initial];
  let pending;
  let closed = false;
  function stop() {
    closed = true;
    listeners.delete(push);
    queue.length = 0;
    pending?.({ done: true });
    return { done: true };
  }
  function push(value) {
    if (pending) {
      pending({ value, done: false });
      pending = undefined;
    } else if (queue.length >= 128) {
      stop();
    } else {
      queue.push(value);
    }
  }
  listeners.add(push);
  return {
    [Symbol.asyncIterator]() { return this; },
    next() {
      if (queue.length) return Promise.resolve({ value: queue.shift(), done: false });
      if (closed) return Promise.resolve({ done: true });
      return new Promise(resolve => { pending = resolve; });
    },
    async return() { return stop(); },
  };
}

export function createStore({ dataFile, secret = randomBytes(32), sessionMs = 12 * 3600_000 } = {}) {
  let records = structuredClone(seedRooms);
  if (dataFile) {
    try {
      const snapshot = JSON.parse(readFileSync(dataFile, 'utf8'));
      if (snapshot.version !== 1 || !Array.isArray(snapshot.rooms)) throw new Error('Invalid chat snapshot');
      records = snapshot.rooms;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const rooms = new Map(records.map(room => [room.id, room]));
  const live = new Map();
  const buckets = new Map();
  function state(id) {
    if (!live.has(id)) live.set(id, { members: new Map(), messages: new Set(), presence: new Set() });
    return live.get(id);
  }
  function limit(key, max, duration) {
    const now = Date.now();
    if (buckets.size > 2048) {
      for (const [k, bucket] of buckets) if (bucket.until <= now) buckets.delete(k);
      if (buckets.size > 4096 && !buckets.has(key)) fail('RATE_LIMITED', 'Server busy. Try again shortly.');
    }
    let bucket = buckets.get(key);
    if (!bucket || bucket.until <= now) {
      bucket = { count: 0, until: now + duration };
      buckets.set(key, bucket);
    }
    if (++bucket.count > max) fail('RATE_LIMITED', 'Too many requests. Try again shortly.');
  }
  function commit(room) {
    if (dataFile) {
      const temp = `${dataFile}.${randomUUID()}.tmp`;
      try {
        const next = new Map(rooms).set(room.id, room);
        writeFileSync(temp, JSON.stringify({ version: 1, rooms: [...next.values()] }), { mode: 0o600, flag: 'wx' });
        renameSync(temp, dataFile);
      } catch {
        try { rmSync(temp, { force: true }); } catch { /* Storage may also be unavailable for cleanup. */ }
        fail('STORAGE_ERROR', 'Could not save the room. Try again later.');
      }
    }
    rooms.set(room.id, room);
  }
  const describe = ({ id, name, topic, lock }) => ({ id, name, topic, isPrivate: Boolean(lock) });
  const signature = payload => createHmac('sha256', secret).update(payload).digest('base64url');
  function session(token, roomId) {
    if (typeof token !== 'string' || token.length > 2048) fail('UNAUTHENTICATED', 'Join the room first.');
    const [payload, mac, extra] = token.split('.');
    const expected = Buffer.from(signature(payload));
    const actual = Buffer.from(mac ?? '');
    if (extra !== undefined || expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      fail('UNAUTHENTICATED', 'Invalid room session.');
    }
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (claims.exp <= Date.now() || !rooms.has(claims.roomId)) fail('UNAUTHENTICATED', 'Please rejoin the room.');
    if (roomId != null && claims.roomId !== roomId) fail('FORBIDDEN', 'This session belongs to another room.');
    return claims;
  }
  function stats(roomId) {
    return { roomId, activeMembers: state(roomId).members.size };
  }
  function emit(listeners, value) {
    for (const listener of listeners) listener(value);
  }
  function checkLimit(count, min = 1) {
    if (!Number.isInteger(count) || count < min || count > 100) fail('BAD_USER_INPUT', `Limit must be ${min}–100.`);
  }
  return {
    session,
    rooms: () => [...rooms.values()].filter(room => !room.lock).map(describe),
    createRoom({ name, topic, passcode }, address) {
      name = label(name, 'Room name', 48);
      topic = label(topic, 'Topic', 160, 0);
      if (passcode && (passcode.length < 8 || passcode.length > 128 || !passcode.trim())) {
        fail('BAD_USER_INPUT', 'Use a passcode of 8–128 characters.');
      }
      limit('create:' + address, 8, 60_000);
      if (rooms.size >= 100) fail('ROOM_LIMIT', 'This server has reached its room limit.');
      const salt = randomBytes(16).toString('hex');
      const lock = passcode ? { salt, hash: scryptSync(passcode, salt, 32).toString('hex') } : null;
      const room = { id: randomUUID(), name, topic, lock, messages: [] };
      commit(room);
      return describe(room);
    },
    joinRoom({ roomId, handle, passcode }, address) {
      handle = label(handle, 'Handle', 32);
      limit('join:' + address, 30, 60_000);
      const room = rooms.get(roomId);
      if (!room || (room.lock && (!passcode || passcode.length > 128 ||
          !timingSafeEqual(scryptSync(passcode, room.lock.salt, 32), Buffer.from(room.lock.hash, 'hex'))))) {
        fail('FORBIDDEN', 'Check the room link and passcode.');
      }
      const claims = { roomId, handle, sid: randomUUID(), exp: Date.now() + sessionMs };
      const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
      return { token: payload + '.' + signature(payload), room: describe(room), handle };
    },
    messages({ roomId, limit: count = 50 }, token) {
      session(token, roomId);
      checkLimit(count);
      return rooms.get(roomId).messages.slice(-count);
    },
    sendMessage({ text }, token, address) {
      const { roomId, handle, sid } = session(token);
      text = label(text, 'Message', 2000);
      limit('send:' + sid, 8, 10_000);
      limit('traffic:' + address, 120, 60_000);
      const message = { id: randomUUID(), roomId, handle, text, createdAt: new Date().toISOString() };
      const room = rooms.get(roomId);
      commit({ ...room, messages: [...room.messages.slice(-99), message] });
      emit(state(roomId).messages, message);
      return message;
    },
    roomStats({ roomId }, token) {
      session(token, roomId);
      return stats(roomId);
    },
    connect({ roomId, sid }) {
      const { members, presence } = state(roomId);
      members.set(sid, (members.get(sid) ?? 0) + 1);
      emit(presence, stats(roomId));
      return () => {
        const remaining = members.get(sid) - 1;
        if (remaining) members.set(sid, remaining);
        else members.delete(sid);
        emit(presence, stats(roomId));
      };
    },
    messageAdded({ roomId, replay = 0 }, token) {
      session(token, roomId);
      checkLimit(replay, 0);
      return eventStream(state(roomId).messages, replay ? rooms.get(roomId).messages.slice(-replay) : []);
    },
    presenceUpdated({ roomId }, token) {
      session(token, roomId);
      return eventStream(state(roomId).presence, [stats(roomId)]);
    },
  };
}
