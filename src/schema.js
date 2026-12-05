import { buildSchema, getOperationAST, GraphQLError, Kind, parse, validate } from 'graphql';
import { fail } from './store.js';

export const schema = buildSchema(`
  type Room { id: ID!, name: String!, topic: String!, isPrivate: Boolean! }
  type Session { token: String!, handle: String!, room: Room! }
  type Message { id: ID!, roomId: ID!, handle: String!, text: String!, createdAt: String! }
  type RoomStats { roomId: ID!, activeMembers: Int! }
  type Query {
    rooms: [Room!]!
    messages(roomId: ID!, limit: Int = 50): [Message!]!
    roomStats(roomId: ID!): RoomStats!
  }
  type Mutation {
    createRoom(name: String!, topic: String, passcode: String): Room!
    joinRoom(roomId: ID!, handle: String!, passcode: String): Session!
    sendMessage(text: String!): Message!
  }
  type Subscription {
    messageAdded(roomId: ID!, replay: Int = 0): Message!
    presenceUpdated(roomId: ID!): RoomStats!
  }
`);

const query = schema.getQueryType().getFields();
query.rooms.resolve = (_, args, { store }) => store.rooms();
query.messages.resolve = (_, args, { store, token }) => store.messages(args, token);
query.roomStats.resolve = (_, args, { store, token }) => store.roomStats(args, token);

const mutation = schema.getMutationType().getFields();
mutation.createRoom.resolve = (_, args, { store, address }) => store.createRoom(args, address);
mutation.joinRoom.resolve = (_, args, { store, address }) => store.joinRoom(args, address);
mutation.sendMessage.resolve = (_, args, { store, token, address }) => store.sendMessage(args, token, address);

for (const [name, field] of Object.entries(schema.getSubscriptionType().getFields())) {
  field.subscribe = (_, args, { store, token }) => store[name](args, token);
  field.resolve = value => value;
}

// Bound expanded selections before GraphQL validates overlapping fields and fragments.
function boundDocument(document) {
  const fragments = new Map(document.definitions.filter(d => d.kind === Kind.FRAGMENT_DEFINITION)
    .map(d => [d.name.value, d]));
  let selections = 0;
  function walk(set, depth) {
    for (const field of set?.selections ?? []) {
      if (++selections > 600 || depth > 24) fail('BAD_USER_INPUT', 'Operation is too complex.');
      const target = field.kind === Kind.FRAGMENT_SPREAD ? fragments.get(field.name.value) : field;
      walk(target?.selectionSet, depth + 1);
    }
  }
  for (const definition of document.definitions) walk(definition.selectionSet, 1);
}

export function prepare(payload, contextValue, transport) {
  try {
    if (!payload || typeof payload.query !== 'string' || (payload.variables != null &&
        (typeof payload.variables !== 'object' || Array.isArray(payload.variables)))) {
      fail('BAD_USER_INPUT', 'Provide a query string and a variables object.');
    }
    const document = parse(payload.query, { maxTokens: 2000 });
    boundDocument(document);
    const errors = validate(schema, document, undefined, { maxErrors: 10 });
    if (errors.length) return errors;
    const operation = getOperationAST(document, payload.operationName);
    if (!operation) fail('BAD_USER_INPUT', 'Select one operation by name.');
    if ((operation.operation === 'subscription') !== (transport === 'ws')) {
      fail('BAD_USER_INPUT', 'Use HTTP for queries and mutations and WebSocket for subscriptions.');
    }
    return { schema, document, operationName: payload.operationName, variableValues: payload.variables, contextValue };
  } catch (error) {
    return [error instanceof GraphQLError ? error : new GraphQLError('Invalid operation.')];
  }
}
