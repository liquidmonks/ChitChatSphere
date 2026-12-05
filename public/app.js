'use strict';

const $ = id => document.getElementById(id);
const roomFields = 'id name topic isPrivate';
const messageFields = 'id handle text createdAt';
const knownRooms = new Map();
const seen = new Set();
const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
let handle = sessionStorage.getItem('chat-handle') || 'Guest-' + Math.random().toString(36).slice(2, 7);
let current;
let client;
let attempt = 0;
let mode;
let target;
let sending = false;

async function api(query, variables, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const response = await fetch('/graphql', { method: 'POST', headers, body: JSON.stringify({ query, variables }) });
  const result = await response.json();
  if (!response.ok || result.errors) throw new Error(result.errors?.[0]?.message || 'Request failed.');
  return result.data;
}

function setTheme(value) {
  document.documentElement.dataset.theme = value;
  $('theme').textContent = value === 'dark' ? 'Light theme' : 'Dark theme';
  $('theme').setAttribute('aria-label', 'Switch to ' + $('theme').textContent.toLowerCase());
}
setTheme(localStorage.getItem('chat-theme') || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'));
$('theme').onclick = () => {
  setTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
  localStorage.setItem('chat-theme', document.documentElement.dataset.theme);
};

function online(label, live = false) {
  $('connection').textContent = label;
  $('connection').dataset.live = live;
  $('draft').disabled = !live;
  $('send').disabled = !live || sending;
  if (!live) $('members').textContent = 'Offline';
}

function renderRoomList() {
  $('rooms').replaceChildren(...Array.from(knownRooms.values(), room => {
    const button = document.createElement('button');
    button.textContent = room.name;
    button.dataset.private = room.isPrivate;
    button.setAttribute('aria-label', room.name + (room.isPrivate ? ', private room' : ', public room'));
    button.setAttribute('aria-current', String(room.id === current?.room.id));
    button.onclick = () => {
      if (room.id === current?.room.id && $('connection').dataset.live === 'true') return;
      if (room.isPrivate) showForm('join', room.id);
      else enter(room.id, handle).catch(showError);
    };
    return button;
  }));
}

function renderMessage(message) {
  if (seen.has(message.id)) return;
  const log = $('messages');
  const pane = log.parentElement;
  const atBottom = pane.scrollHeight - pane.clientHeight - pane.scrollTop < 80;
  const item = document.createElement('li');
  item.dataset.id = message.id;
  const author = document.createElement('strong');
  author.textContent = message.handle;
  const time = document.createElement('time');
  time.dateTime = message.createdAt;
  time.textContent = clock.format(new Date(message.createdAt));
  const body = document.createElement('p');
  body.textContent = message.text;
  item.append(author, time, body);
  $('empty').hidden = true;
  log.append(item);
  seen.add(message.id);
  if (seen.size > 100) {
    seen.delete(log.firstElementChild.dataset.id);
    log.firstElementChild.remove();
  }
  if (atBottom) pane.scrollTop = pane.scrollHeight;
}

function showError(error) {
  $('notice').textContent = error.message || 'Could not reach the chat server.';
}

function stream(session) {
  const url = new URL('/graphql', location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = graphqlWs.createClient({
    url: url.href,
    connectionParams: { Authorization: 'Bearer ' + session.token },
    retryAttempts: Infinity,
    on: {
      connecting() { if (current === session) online('Connecting'); },
      closed(event) {
        if (current !== session) return;
        online(event.code === 4403 ? 'Session ended' : 'Reconnecting');
        if (event.code === 4403) showForm('join', session.room.id);
      },
    },
  });
  function watch(query, next) {
    socket.subscribe({ query, variables: { id: session.room.id } }, {
      next(result) {
        if (current !== session) return;
        if (result.errors) return showError(result.errors[0]);
        next(result.data);
      },
      error(error) {
        if (current !== session) return;
        online('Disconnected');
        showError(Array.isArray(error) ? error[0] : error);
      },
      complete() {
        if (current === session) {
          online('Disconnected');
          showError(new Error('Stream ended. Select the room to reconnect.'));
        }
      },
    });
  }
  watch(`subscription($id: ID!) { messageAdded(roomId: $id, replay: 100) { ${messageFields} } }`,
    data => renderMessage(data.messageAdded));
  watch('subscription($id: ID!) { presenceUpdated(roomId: $id) { activeMembers } }', data => {
    $('members').textContent = data.presenceUpdated.activeMembers + ' online';
    online('Live', true);
  });
  return socket;
}

async function enter(id, name, passcode) {
  const revision = ++attempt;
  const { joinRoom: session } = await api(`mutation($id: ID!, $handle: String!, $pass: String) {
    joinRoom(roomId: $id, handle: $handle, passcode: $pass) { token handle room { ${roomFields} } }
  }`, { id, handle: name, pass: passcode });
  if (revision !== attempt) return;
  const old = client;
  current = session;
  old?.dispose();
  handle = session.handle;
  sessionStorage.setItem('chat-handle', handle);
  const room = session.room;
  knownRooms.set(room.id, room);
  history.replaceState(null, '', '#room=' + encodeURIComponent(room.id));
  $('room-name').textContent = room.name;
  $('topic').textContent = room.topic;
  $('privacy').textContent = room.isPrivate ? '⚿ Private room' : 'Public room';
  $('who').textContent = handle;
  $('initial').textContent = [...handle][0].toLocaleUpperCase();
  $('invite').disabled = false;
  $('notice').textContent = '';
  $('draft').value = '';
  $('draft').placeholder = 'Message ' + room.name + '…';
  $('messages').replaceChildren();
  seen.clear();
  $('empty').hidden = false;
  sending = false;
  online('Connecting');
  renderRoomList();
  client = stream(session);
}

function showForm(action, id) {
  mode = action;
  target = id;
  const creating = mode === 'create';
  const needsPass = creating || (knownRooms.get(id)?.isPrivate ?? true);
  $('dialog-title').textContent = creating ? 'Create a room' : (mode === 'edit' ? 'Change your handle' : 'Join room');
  $('confirm').textContent = creating ? 'Create room' : 'Join room';
  $('name-label').hidden = $('topic-label').hidden = !creating;
  $('name').required = creating;
  $('pass-label').hidden = !needsPass;
  $('pass').minLength = creating ? 8 : 0;
  $('pass-title').textContent = creating ? 'Passcode (optional)' : 'Room passcode';
  $('pass-help').textContent = creating ? 'Add a passcode of at least 8 characters for a private room. Leave it empty for a public room.' : '';
  $('handle').value = handle;
  $('form-error').textContent = '';
  if (!$('dialog').open) $('dialog').showModal();
}
$('create').onclick = () => showForm('create');
$('edit').onclick = () => showForm('edit', current?.room.id || 'general');
$('cancel').onclick = () => $('dialog').close();
$('dialog').addEventListener('close', () => {
  $('details').reset();
  if (current) history.replaceState(null, '', '#room=' + encodeURIComponent(current.room.id));
});
$('details').onsubmit = async event => {
  event.preventDefault();
  $('confirm').disabled = true;
  $('form-error').textContent = '';
  try {
    if (mode === 'create') {
      const { createRoom: room } = await api(`mutation($name: String!, $topic: String, $pass: String) {
        createRoom(name: $name, topic: $topic, passcode: $pass) { ${roomFields} }
      }`, { name: $('name').value, topic: $('new-topic').value, pass: $('pass').value });
      knownRooms.set(room.id, room);
      target = room.id;
      mode = 'join';
      renderRoomList();
    }
    await enter(target, $('handle').value, $('pass').value);
    $('dialog').close();
  } catch (error) {
    $('form-error').textContent = error.message;
  } finally {
    $('confirm').disabled = false;
  }
};

$('composer').onsubmit = async event => {
  event.preventDefault();
  if (sending || !current || !$('draft').value.trim()) return;
  const session = current;
  const draft = $('draft').value;
  sending = true;
  $('send').disabled = true;
  try {
    await api('mutation($text: String!) { sendMessage(text: $text) { id } }', { text: draft }, session.token);
    if (current === session && $('draft').value === draft) $('draft').value = '';
    if (current === session) $('notice').textContent = '';
  } catch (error) {
    if (current === session) showError(error);
  } finally {
    if (current === session) {
      sending = false;
      $('send').disabled = $('draft').disabled;
      $('draft').focus();
    }
  }
};
$('invite').onclick = async () => {
  try {
    await navigator.clipboard.writeText(location.href);
    $('notice').textContent = 'Room link copied.';
  } catch {
    $('notice').textContent = 'Share this room link: ' + location.href;
  }
};
async function followInvite() {
  const id = new URLSearchParams(location.hash.slice(1)).get('room') || 'general';
  if (current?.room.id === id) return;
  if (knownRooms.has(id) && !knownRooms.get(id).isPrivate) await enter(id, handle);
  else showForm('join', id);
}
async function start() {
  const { rooms } = await api(`{ rooms { ${roomFields} } }`);
  for (const room of rooms) knownRooms.set(room.id, room);
  renderRoomList();
  window.addEventListener('hashchange', () => followInvite().catch(showError));
  await followInvite();
}
start().catch(error => { online('Disconnected'); showError(error); });
