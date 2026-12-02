import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server.ts';
import { CODEX, FakeApp, GPT, userTurn } from './fake-app.ts';

async function connect(app = new FakeApp(), queued: string[] = []) {
  const page = {
    run: <T>(task: () => Promise<T>) => {
      queued.push('page');
      return task();
    },
    holdForeground: async () => async () => {},
    pageState: async () => null,
    launch: async () => false,
    raise: async () => async () => {},
    scroll: async () => true,
    reveal: async () => true,
    readReply: async () => '',
    startChat: async () => {},
    approval: async () => null,
    press: async () => {},
  };
  const server = createServer({ app, page, version: '0.0.0', timeoutMs: 1000 });
  const client = new Client({ name: 'test', version: '0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return client;
}

const text = (result: Awaited<ReturnType<Client['callTool']>>) =>
  JSON.parse((result.content as { text: string }[])[0].text);

test('the server offers one tool per operation, with read-only ones marked', async () => {
  const { tools } = await (await connect()).listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    'acb_archive',
    'acb_codex_approval',
    'acb_codex_approval_answer',
    'acb_codex_create',
    'acb_codex_list',
    'acb_codex_read',
    'acb_codex_send',
    'acb_gpt_create',
    'acb_gpt_history',
    'acb_gpt_list',
    'acb_gpt_read',
    'acb_gpt_send',
    'acb_open',
    'acb_projects',
    'acb_rename',
    'acb_status',
  ]);
  const readOnly = tools.filter((tool) => tool.annotations?.readOnlyHint).map((tool) => tool.name);
  assert.deepEqual(readOnly.sort(), [
    'acb_codex_approval',
    'acb_codex_list',
    'acb_codex_read',
    'acb_gpt_history',
    'acb_gpt_list',
    'acb_gpt_read',
    'acb_projects',
    'acb_status',
  ]);
});

test('results are JSON text', async () => {
  const app = new FakeApp();
  app.add({ id: CODEX, kind: 'codex', title: 'Task', turns: [userTurn('t1', 'Q', 'A')] });
  const read = text(await (await connect(app)).callTool({ name: 'acb_codex_read', arguments: { threadId: CODEX } }));
  assert.equal(read.title, 'Task');
  assert.equal(read.turns[0].reply, 'A');
});

test('failures carry their code and details', async () => {
  const result = await (await connect()).callTool({ name: 'acb_codex_read', arguments: { threadId: CODEX } });
  assert.equal(result.isError, true);
  assert.equal(text(result).error, 'NOT_FOUND');
});

test('malformed arguments are rejected before any tool runs', async () => {
  const result = await (await connect()).callTool({ name: 'acb_codex_read', arguments: { threadId: 'nope' } });
  assert.equal(result.isError, true);
  assert.match((result.content as { text: string }[])[0].text, /Expected a Codex conversation ID/);
});

test('showing a conversation waits for the page operations already queued', async () => {
  const app = new FakeApp();
  const queued: string[] = [];
  await (await connect(app, queued)).callTool({ name: 'acb_open', arguments: { id: CODEX } });
  assert.deepEqual(queued, ['page']);
  assert.deepEqual(app.shown, [CODEX]);
});

test('acb_status reports process pid and startedAt', async () => {
  const status = text(await (await connect()).callTool({ name: 'acb_status', arguments: {} }));
  assert.equal(status.app, 'reachable');
  assert.equal(status.pid, process.pid);
  assert.equal(typeof status.startedAt, 'string');
});

test('acb_rename and acb_archive manage both Codex and ChatGPT conversations without page ops', async () => {
  const app = new FakeApp();
  app.add({ id: CODEX, kind: 'codex', title: 'Old' });
  app.add({ id: GPT, kind: 'chatgpt', title: 'Chat' });
  const queued: string[] = [];
  const client = await connect(app, queued);
  const renamed = text(await client.callTool({ name: 'acb_rename', arguments: { id: CODEX, title: 'Renamed Task' } }));
  assert.deepEqual(renamed, { id: CODEX, kind: 'codex', title: 'Renamed Task' });
  const archived = text(await client.callTool({ name: 'acb_archive', arguments: { id: GPT, archived: true } }));
  assert.deepEqual(archived, { id: GPT, kind: 'chatgpt', archived: true });
  assert.deepEqual(queued, []);
});

test('acb_gpt_create supports wait: false', async () => {
  const app = new FakeApp();
  app.add({ id: GPT, kind: 'chatgpt', title: 'Seed' });
  app.answerAfterReads = Number.POSITIVE_INFINITY;
  const page = {
    run: <T>(task: () => Promise<T>) => task(),
    holdForeground: async () => async () => {},
    pageState: async () => null,
    launch: async () => false,
    raise: async () => async () => {},
    scroll: async () => true,
    reveal: async () => true,
    readReply: async () => '',
    startChat: async (prompt: string) => {
      app.start(app.add({ id: '6adc9087-70c4-83e8-8f06-000000000001', kind: 'chatgpt', title: 'New' }), prompt);
    },
    approval: async () => null,
    press: async () => {},
  };
  const server = createServer({ app, page, version: '0.0.0', timeoutMs: 1000 });
  const client = new Client({ name: 'test', version: '0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  const result = text(await client.callTool({ name: 'acb_gpt_create', arguments: { prompt: 'Hello', wait: false } }));
  assert.equal(result.conversationId, '6adc9087-70c4-83e8-8f06-000000000001');
  assert.equal(result.turn, null);
});
