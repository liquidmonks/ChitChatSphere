# ChitChatSphere

[![CI](https://github.com/liquidmonks/ChitChatSphere/actions/workflows/ci.yml/badge.svg)](https://github.com/liquidmonks/ChitChatSphere/actions/workflows/ci.yml)
[![Node 20 or newer](https://img.shields.io/badge/node-%3E%3D20-31744f)](https://nodejs.org/)
[![MIT license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

A browser chat app for public and passcode-protected rooms. Open the app in two tabs to see messages arrive and the online count change as people join or leave. The Node.js server serves the client, GraphQL API, GraphiQL editor and WebSocket endpoint from one port.

## Run locally

With Node.js 20 or newer and npm installed, run these three commands.

```sh
git clone https://github.com/liquidmonks/ChitChatSphere.git && cd ChitChatSphere
npm install
npm start
```

Open [the chat](http://localhost:4000/) or [GraphiQL](http://localhost:4000/graphql). Each tab opens General with a guest handle. Use **Edit** to change your handle. Select **+ New Private Room** and enter a passcode of at least eight characters to lock a room. Leaving the passcode empty creates a public room. Use **Copy invite** to share a room link. Send the passcode separately.

## Architecture

```mermaid
flowchart LR
  Client[Browser tabs] -->|JSON POST /graphql| HTTP[Node HTTP server]
  Client <-->|graphql-transport-ws| WS[WebSocket server]
  HTTP --> G[GraphQL schema]
  WS <--> G
  G <--> S[Room store and live subscribers]
  S -->|Optional atomic snapshot| D[(JSON file)]
```

Public discovery exposes room names and topics. Joining issues a twelve-hour HMAC-signed bearer token bound to one room, handle and session. History, presence, posting and subscriptions all require that room’s token. Passcodes use salted scrypt hashes and timing-safe comparison. Handles are self-chosen display names. The online count tracks connected sessions and deduplicates sockets using the same token.

Messages are plain text. The client inserts chat content through DOM text nodes. Each room retains its most recent 100 messages, with up to 2,000 characters per message. A session can send eight messages per ten seconds. The server also limits creation, joins and sends by peer address. Each instance supports up to 100 rooms, including General and Engineering.

## GraphQL examples

Send queries and mutations as JSON with `query` and optional `variables` to `POST /graphql`. These operations can also be run individually in GraphiQL.

```graphql
query Discover {
  rooms { id name topic isPrivate }
}

mutation Create($pass: String!) {
  createRoom(name: "Book club", topic: "Sunday reading", passcode: $pass) {
    id name isPrivate
  }
}

mutation Join($room: ID!, $pass: String) {
  joinRoom(roomId: $room, handle: "River", passcode: $pass) {
    token handle room { id name }
  }
}
```

For a first conversation, run **Join** with variables `{"room":"general"}`. For a private room, supply the ID returned by **Create** and the same passcode. Put the returned token in the HTTP `Authorization: Bearer <token>` header for subsequent operations.

```graphql
mutation Post($text: String!) {
  sendMessage(text: $text) { id handle text createdAt }
}

query CatchUp($room: ID!) {
  messages(roomId: $room, limit: 25) { id handle text createdAt }
  roomStats(roomId: $room) { activeMembers }
}
```

Connect to `ws://localhost:4000/graphql` using the `graphql-transport-ws` subprotocol. Set `connectionParams` to `{"Authorization":"Bearer <token>"}`. Run each subscription as a separate operation with `{"room":"general"}` or your private room ID.

```graphql
subscription Conversation($room: ID!) {
  messageAdded(roomId: $room, replay: 25) { id handle text createdAt }
}

subscription Online($room: ID!) {
  presenceUpdated(roomId: $room) { roomId activeMembers }
}
```

Without `replay`, a message subscription delivers new events only. With `replay`, it first delivers the requested number of retained messages in order. The client deduplicates by message ID after reconnecting. Presence starts with the current count. A wrong passcode or token belonging to another room returns `FORBIDDEN`. A missing or expired HTTP token returns `UNAUTHENTICATED`. Rate-limited mutations return `RATE_LIMITED`.

## Running a persistent instance

The default process binds to `127.0.0.1:4000` and keeps rooms in memory. Set `HOST` and `PORT` to override the listener. To preserve rooms and messages across restarts, point `CHITCHAT_DATA_FILE` at a writable location with an existing parent directory.

```sh
mkdir -p data
CHITCHAT_DATA_FILE=./data/rooms.json npm start
```

A successful mutation writes a mode-0600 temporary snapshot and renames it into place before publishing the event. Keep the file in a private directory and back it up. The snapshot contains readable chat history and passcode hashes. Restarting clears presence and rotates the in-memory signing key, so clients must rejoin.

For internet access, run one server process behind an HTTPS reverse proxy that forwards the original Host and WebSocket upgrades for `/graphql`. Use WSS for subscriptions. The app authenticates access to rooms. Messages are readable by the server operator. Rate limits use the immediate peer address, so clients behind one reverse proxy share its address limits. The synchronous JSON snapshot is intended for small single-process installations.

## Verification

```sh
npm ci
npm test
npm audit
```

The Node integration suite starts isolated servers on ephemeral ports and exercises protected joins, history, validation, rate limits, two-client WebSocket delivery, session expiry, presence and JSON recovery. CI runs the API suite and dependency audit on Node 20 and 22.

The browser check uses headless Chromium to send messages between two tabs, join a private invite, switch rooms, edit a handle, toggle themes, check mobile layout and execute a GraphiQL query. CI runs it on Node 22. To run it locally:

```sh
npx playwright install chromium
npm run test:browser
```

Released under the [MIT License](LICENSE).
