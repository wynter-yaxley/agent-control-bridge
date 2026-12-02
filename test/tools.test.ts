import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGpt, listGpt, type Page, readGpt, sendGpt } from '../src/chatgpt.ts';
import { answerApproval, createCodex, listCodex, readApproval, readCodex, sendCodex } from '../src/codex.ts';
import { AcbError } from '../src/errors.ts';
import { type ApprovalCard, type PageState, WindowsHelper } from '../src/helper.ts';
import { CODEX, delegatedTurn, FakeApp, type FakeThread, GPT, userTurn } from './fake-app.ts';

/** Options waiting up to two seconds from the moment they are used. */
const fast = {
  get deadline() {
    return Date.now() + 2000;
  },
  pollMs: 1,
};
const PAGE_REPLY = '::chatgpt-content-reference{index="0" source_message_id="m1"}';
const code = (expected: string) => (error: unknown) => error instanceof AcbError && error.code === expected;

interface FakePage extends Page {
  reads: { title: string; prompts: string[] }[];
  chats: string[];
  /** What the page shows; by default it shows no conversation, so only the app's list counts. */
  view: () => PageState | null;
  card: ApprovalCard | null;
  /** The buttons pressed, with the text of the card they were pressed on. */
  pressed: string[];
  /** Times the window was raised and not yet put back. */
  raised: number;
}

/**
 * A ChatGPT page with the real operation queue. It reads `reply` once the app was asked to
 * show a conversation, and starting a chat adds a conversation opened by the prompt.
 */
function fakePage(app: FakeApp, reply = 'reply from the page'): FakePage {
  const queue = new WindowsHelper();
  let created = 0;
  return {
    reads: [],
    chats: [],
    view: () => null,
    card: null,
    pressed: [],
    raised: 0,
    run: (task) => queue.run(task),
    holdForeground: async () => async () => {},
    launch: async () => false,
    async raise() {
      this.raised++;
      return async () => {
        this.raised--;
      };
    },
    scroll: async () => true,
    reveal: async () => true,
    async pageState() {
      return this.view();
    },
    async readReply(title, prompts) {
      this.reads.push({ title, prompts });
      if (!app.shown.length) throw new AcbError('WINDOW', 'nothing shown');
      return reply;
    },
    async approval() {
      return app.shown.length ? this.card : undefined;
    },
    async press(_title, text, name) {
      this.pressed.push(`${text}: ${name}`);
    },
    async startChat(prompt) {
      this.chats.push(prompt);
      const id = `6adc9087-70c4-83e8-8f06-${String(++created).padStart(12, '0')}`;
      app.start(app.add({ id, kind: 'chatgpt', title: 'Auto title' }), prompt);
    },
  };
}

const answerOnPage = (thread: FakeThread) => {
  thread.turns[0].status = 'completed';
  thread.turns[0].items.push({ type: 'agentMessage', text: PAGE_REPLY });
  thread.status = 'idle';
};

test('Codex conversations are filtered by folder regardless of case and separators', async () => {
  const app = new FakeApp();
  app.add({ id: CODEX, kind: 'codex', cwd: 'D:\\Work\\Repo' });
  app.add({ id: '01a16d92-0000-7000-8000-000000000009', kind: 'codex', cwd: 'D:\\Other' });
  app.add({ id: GPT, kind: 'chatgpt' });
  const listed = await listCodex(app, { cwd: 'd:/work/repo/' });
  assert.deepEqual(
    listed.map((thread) => thread.id),
    [CODEX],
  );
});

test('a kind of conversation the app could not list is not an empty list', async () => {
  const app = new FakeApp();
  app.unavailable = ['chatgpt'];
  await assert.rejects(listGpt(app), code('UNAVAILABLE'));
});

test('a Codex message names its own conversation as caller', async () => {
  const app = new FakeApp();
  app.add({ id: CODEX, kind: 'codex' });
  await sendCodex(app, CODEX, 'Hi', { ...fast, wait: true });
  assert.equal(app.sent[0].caller, CODEX);
});

test('a Codex message too long to be read back whole is refused before sending', async () => {
  const app = new FakeApp();
  app.add({ id: CODEX, kind: 'codex' });
  // 5,000 ampersands become 25,000 characters once the app escapes them.
  await assert.rejects(sendCodex(app, CODEX, '&'.repeat(5000), { ...fast, wait: true }), code('INPUT'));
  assert.deepEqual(app.sent, []);
});

test('a Codex conversation is created in a project or in a new folder', async () => {
  const app = new FakeApp();
  const projectId = 'bee59c1b-2a5e-4e67-9bbe-12f8152b606d';
  const inProject = await createCodex(app, { prompt: 'Build it', title: 'Task', projectId, wait: true }, fast);
  await createCodex(app, { prompt: 'Draft it', folder: 'notes', wait: false }, fast);
  assert.deepEqual(
    app.created.map((entry) => entry.target),
    [
      { type: 'project', projectId, environment: { type: 'local' } },
      { type: 'projectless', directoryName: 'notes' },
    ],
  );
  assert.equal(inProject.turn?.reply, 'ok');
  assert.equal(inProject.title, 'Task');
});

test('a ChatGPT reply kept on the page is read there after sending', async () => {
  const app = new FakeApp();
  app.add({ id: GPT, kind: 'chatgpt', title: 'Chat' });
  app.answer = answerOnPage;
  const page = fakePage(app);
  const sent = await sendGpt(app, page, GPT, 'Question', { ...fast, wait: true });
  assert.ok(app.shown.every((id) => id === GPT));
  assert.deepEqual(page.reads, [{ title: 'Chat', prompts: ['Question'] }]);
  assert.equal(sent.turn?.reply, 'reply from the page');
  assert.equal(sent.turn?.replyOnPage, false);
});

test('a page that cannot be read leaves a successful send with the reason', async () => {
  const app = new FakeApp();
  app.add({ id: GPT, kind: 'chatgpt' });
  app.answer = answerOnPage;
  const page = fakePage(app);
  page.readReply = async () => {
    throw new AcbError('WINDOW', 'covered');
  };
  const sent = await sendGpt(app, page, GPT, 'Question', { ...fast, wait: true });
  assert.equal(sent.turn?.replyOnPage, true);
  assert.match(sent.pageError ?? '', /covered.*page: true/);
});

test('a reply read while the conversation moved on is not returned', async () => {
  const app = new FakeApp();
  const thread = app.add({ id: GPT, kind: 'chatgpt', turns: [userTurn('t1', 'Q', PAGE_REPLY)] });
  const page = fakePage(app);
  page.readReply = async () => {
    app.start(thread, 'A newer question');
    return 'reply of t1, or of the newer one?';
  };
  await assert.rejects(readGpt(app, page, GPT, { fromPage: true }), code('BUSY'));
});

test('reading from the page only touches the newest finished reply', async () => {
  const app = new FakeApp();
  app.add({ id: GPT, kind: 'chatgpt', turns: [userTurn('t1', 'Q', PAGE_REPLY)] });
  const page = fakePage(app);
  assert.equal((await readGpt(app, page, GPT)).turns[0].replyOnPage, true);
  assert.deepEqual(app.shown, []);
  const read = await readGpt(app, page, GPT, { fromPage: true });
  assert.equal(read.turns[0].reply, 'reply from the page');
});

test('reading a page reply retries one transient window error without sending', async () => {
  const app = new FakeApp();
  app.add({ id: GPT, kind: 'chatgpt', turns: [userTurn('t1', 'Q', PAGE_REPLY)] });
  const page = fakePage(app);
  const readReply = page.readReply.bind(page);
  let attempts = 0;
  page.readReply = async (...args) => {
    if (++attempts === 1) throw new AcbError('WINDOW', 'The page is updating');
    return readReply(...args);
  };
  const read = await readGpt(app, page, GPT, { fromPage: true });
  assert.equal(read.turns[0].reply, 'reply from the page');
  assert.equal(attempts, 2);
  assert.deepEqual(app.sent, []);
});

test('reading a page reply stops after a second window error', async () => {
  const app = new FakeApp();
  app.add({ id: GPT, kind: 'chatgpt', turns: [userTurn('t1', 'Q', PAGE_REPLY)] });
  const page = fakePage(app);
  let attempts = 0;
  page.readReply = async () => {
    attempts++;
    throw new AcbError('WINDOW', 'The window stays covered');
  };
  await assert.rejects(readGpt(app, page, GPT, { fromPage: true }), code('WINDOW'));
  assert.equal(attempts, 2);
  assert.deepEqual(app.sent, []);
});

test('a new ChatGPT conversation is found by its first message and titled after its reply', async () => {
  const app = new FakeApp();
  app.add({ id: GPT, kind: 'chatgpt', title: 'Existing' });
  const page = fakePage(app);
  const created = await createGpt(app, page, { prompt: 'Start here', title: 'My title' }, fast);
  assert.equal(app.shown[0], GPT, 'an existing conversation puts the window in ChatGPT mode');
  assert.deepEqual(page.chats, ['Start here']);
  assert.equal(created.conversationId, '6adc9087-70c4-83e8-8f06-000000000001');
  assert.equal(created.title, 'My title');
  assert.equal(created.turn?.reply, 'ok');
});

test('createGpt releases page.run while recognize polls and supports wait: false', async () => {
  const app = new FakeApp();
  app.add({ id: GPT, kind: 'chatgpt', title: 'Existing' });
  const page = fakePage(app);
  let resolveList!: () => void;
  const unblockList = new Promise<void>((resolve) => {
    resolveList = resolve;
  });
  let resolveStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });
  const baseStart = page.startChat.bind(page);
  page.startChat = async (prompt) => {
    await baseStart(prompt);
    resolveStarted();
  };
  const baseList = app.listThreads.bind(app);
  let calls = 0;
  app.listThreads = async () => {
    if (++calls === 2) await unblockList;
    return baseList();
  };
  app.answerAfterReads = Number.POSITIVE_INFINITY;

  const creating = createGpt(app, page, { prompt: 'New async', wait: false }, fast);
  await started;
  let otherPageRan = false;
  await page.run(async () => {
    otherPageRan = true;
  });
  assert.equal(otherPageRan, true, 'page.run is free while createGpt waits for listThreads');
  resolveList();
  const created = await creating;
  assert.equal(created.turn, null);
  assert.equal(created.conversationId, '6adc9087-70c4-83e8-8f06-000000000001');
});

test('readCodex hydrates deep turn prompts split behind nextItemCursor and recovers stubbed replies', async () => {
  const app = new FakeApp();
  const deep = delegatedTurn('t2', 'Inspect module', 'done');
  const extraSteps = Array.from({ length: 10 }, (_, index) => ({ type: 'commandExecution', text: `cmd-${index}` }));
  deep.items.splice(1, 0, ...extraSteps);
  const stubbed = delegatedTurn('t1', 'Earlier task', 'full recovered reply longer than ten chars');
  app.add({ id: CODEX, kind: 'codex', title: 'Deep', turns: [deep, stubbed] });
  app.maxItemsPerTurn = 4;
  app.truncateOutputsAfterTurns = 1;
  const conversation = await readCodex(app, CODEX, { turns: 2 });
  assert.equal(conversation.turns[0].prompt, 'Earlier task');
  assert.equal(conversation.turns[0].reply, 'full recovered reply longer than ten chars');
  assert.equal(conversation.turns[1].prompt, 'Inspect module');
  assert.equal(conversation.turns[1].reply, 'done');
});

test('concurrent creations with the same prompt each get their own conversation', async () => {
  const app = new FakeApp();
  app.add({ id: GPT, kind: 'chatgpt' });
  const page = fakePage(app);
  const [first, second] = await Promise.all([
    createGpt(app, page, { prompt: 'Same' }, fast),
    createGpt(app, page, { prompt: 'Same' }, fast),
  ]);
  assert.notEqual(first.conversationId, second.conversationId);
});

test('a page cannot tell apart conversations with the same title', async () => {
  const app = new FakeApp();
  app.add({ id: GPT, kind: 'chatgpt', title: 'Same', turns: [userTurn('t1', 'Q', PAGE_REPLY)] });
  app.add({ id: '6adc9087-70c4-83e8-8f06-a3c84ccaa86d', kind: 'chatgpt', title: 'Same' });
  await assert.rejects(readGpt(app, fakePage(app), GPT, { fromPage: true }), code('WINDOW'));
  assert.deepEqual(app.shown, []);
});

test('the page must end with the prompts of the turns the app lists', async () => {
  const app = new FakeApp();
  app.add({
    id: GPT,
    kind: 'chatgpt',
    turns: [userTurn('t3', 'S', PAGE_REPLY), userTurn('t2', 'R', PAGE_REPLY), userTurn('t1', 'Q', PAGE_REPLY)],
  });
  const page = fakePage(app);
  await readGpt(app, page, GPT, { fromPage: true });
  assert.deepEqual(page.reads[0].prompts, ['Q', 'R', 'S']);
});

test('a page is not read when the prompts repeat, as an older state of it would match', async () => {
  const app = new FakeApp();
  app.add({
    id: GPT,
    kind: 'chatgpt',
    turns: ['Q', 'R', 'Q', 'R'].map((prompt, index) => userTurn(`t${4 - index}`, prompt, PAGE_REPLY)),
  });
  const page = fakePage(app);
  await assert.rejects(readGpt(app, page, GPT, { fromPage: true }), code('WINDOW'));
  assert.deepEqual(page.reads, []);
});

/** A finished page showing `prompts`. */
const showing = (prompts: string[], reply = 'Earlier reply'): PageState => ({
  busy: false,
  atEnd: true,
  scroll: null,
  older: false,
  messages: [],
  prompts,
  reply,
  complete: true,
});

/** A page with one earlier exchange that shows `reply` to `prompt` once the app has taken it. */
function answeringPage(app: FakeApp, page: FakePage, prompt: string, reply: string): void {
  page.view = () => {
    const sent = app.sent.filter((entry) => entry.id === GPT).map((entry) => entry.prompt);
    return sent.includes(prompt) ? showing(['Earlier', ...sent], reply) : showing(['Earlier', ...sent]);
  };
}

/** A ChatGPT conversation with one earlier turn whose new turns the app lists a minute late. */
function lateConversation(): FakeApp {
  const app = new FakeApp();
  app.add({ id: GPT, kind: 'chatgpt', title: 'Chat', turns: [userTurn('t1', 'Earlier', PAGE_REPLY)] });
  app.listAfterMs = 60_000;
  return app;
}

test('a ChatGPT reply on the page is returned without waiting for the app to list it', async () => {
  const app = lateConversation();
  const page = fakePage(app);
  answeringPage(app, page, 'Question', 'reply from the page');
  const sent = await sendGpt(app, page, GPT, 'Question', { ...fast, wait: true });
  assert.equal(sent.turn?.turnId, null);
  assert.equal(sent.turn?.reply, 'reply from the page');
});

test("a page that does not catch up leaves the reply to the app's list", async () => {
  const app = new FakeApp();
  app.add({ id: GPT, kind: 'chatgpt', title: 'Chat', turns: [userTurn('t1', 'Earlier', 'Earlier reply')] });
  const page = fakePage(app);
  page.view = () => showing(['Earlier']);
  const sent = await sendGpt(app, page, GPT, 'Question', { ...fast, wait: true });
  assert.equal(typeof sent.turn?.turnId, 'string');
  assert.equal(sent.turn?.reply, 'ok');
});

test('a page behind the app is not taken for the reply, nor its newest prompt for one sent', async () => {
  const app = new FakeApp();
  const turns = ['R', 'Q', 'R'].map((prompt, index) => userTurn(`t${3 - index}`, prompt, 'listed reply'));
  app.add({ id: GPT, kind: 'chatgpt', title: 'Chat', turns });
  const page = fakePage(app);
  // The page still shows the conversation as it was after the first Q.
  page.view = () => showing(['R', 'Q'], 'reply to the first Q');
  const sent = await sendGpt(app, page, GPT, 'S', { ...fast, wait: true });
  assert.equal(sent.turn?.reply, 'ok');
  await assert.rejects(sendGpt(app, page, GPT, 'Q', { ...fast, wait: true }), code('BUSY'));
  assert.deepEqual(
    app.sent.map((entry) => entry.prompt),
    ['S'],
  );
});

test('a busy page refuses a new prompt even when it cannot be matched to the app', async () => {
  const app = new FakeApp();
  app.add({ id: GPT, kind: 'chatgpt', title: 'Chat', turns: [userTurn('t1', 'X', PAGE_REPLY)] });
  const page = fakePage(app);
  page.view = () => ({ ...showing(['X', 'Q', 'X', 'R'], ''), busy: true, complete: false });
  await assert.rejects(sendGpt(app, page, GPT, 'R', { ...fast, wait: true }), code('BUSY'));
  page.view = () => showing(['X', 'Q', 'X', 'R'], 'reply to R');
  await assert.rejects(sendGpt(app, page, GPT, 'R', { ...fast, wait: true }), code('BUSY'));
  assert.deepEqual(app.sent, []);
});

test('a reply confirmed on the page is returned again, and does not hold back the next message', async () => {
  const app = lateConversation();
  const page = fakePage(app);
  answeringPage(app, page, 'First', 'first reply');
  await sendGpt(app, page, GPT, 'First', { ...fast, wait: true });
  const again = await sendGpt(app, page, GPT, 'First', { ...fast, wait: true });
  assert.deepEqual([again.alreadySent, again.turn?.reply], [true, 'first reply']);
  const second = await sendGpt(app, page, GPT, 'Second', { ...fast, wait: false });
  assert.equal(second.alreadySent, false);
  assert.deepEqual(
    app.sent.map((entry) => entry.prompt),
    ['First', 'Second'],
  );
});

test('a message that was certainly not sent keeps the protection of the one before', async () => {
  const app = lateConversation();
  const page = fakePage(app);
  answeringPage(app, page, 'First', 'first reply');
  await sendGpt(app, page, GPT, 'First', { ...fast, wait: true });
  app.refuse = new AcbError('FAILED', 'Rate limited', { refused: true });
  await assert.rejects(sendGpt(app, page, GPT, 'Second', { ...fast, wait: true }), code('FAILED'));
  app.refuse = null;
  const again = await sendGpt(app, page, GPT, 'First', { ...fast, wait: true });
  assert.equal(again.alreadySent, true);
  assert.deepEqual(
    app.sent.map((entry) => entry.prompt),
    ['First'],
  );
});

test('a page busy with a message the app does not list yet refuses a new one', async () => {
  const app = new FakeApp();
  app.add({ id: GPT, kind: 'chatgpt', title: 'Chat', turns: [userTurn('t1', 'Earlier', PAGE_REPLY)] });
  const page = fakePage(app);
  page.view = () => ({ ...showing(['Earlier', 'Typed in the app'], ''), busy: true, complete: false });
  await assert.rejects(sendGpt(app, page, GPT, 'Question', { ...fast, wait: true }), code('BUSY'));
  assert.deepEqual(app.sent, []);
});

test('a page two messages ahead of the app still tells that ChatGPT is busy, or that the prompt was sent', async () => {
  const app = new FakeApp();
  app.add({ id: GPT, kind: 'chatgpt', title: 'Chat', turns: [userTurn('t1', 'X', PAGE_REPLY)] });
  const page = fakePage(app);
  page.view = () => ({ ...showing(['X', 'Q', 'R'], ''), busy: true, complete: false });
  await assert.rejects(sendGpt(app, page, GPT, 'Other', { ...fast, wait: true }), code('BUSY'));
  page.view = () => showing(['X', 'Q', 'R'], 'reply to R');
  const sent = await sendGpt(app, page, GPT, 'R', { ...fast, wait: true });
  assert.deepEqual([sent.alreadySent, sent.turn?.reply], [true, 'reply to R']);
  assert.deepEqual(app.sent, []);
});

test('a prompt the page shows as its newest message is not sent again', async () => {
  const app = new FakeApp();
  app.add({ id: GPT, kind: 'chatgpt', title: 'Chat', turns: [userTurn('t1', 'Earlier', PAGE_REPLY)] });
  const page = fakePage(app);
  page.view = () => showing(['Earlier', 'Question'], 'reply from the page');
  const sent = await sendGpt(app, page, GPT, 'Question', { ...fast, wait: true });
  assert.deepEqual(app.sent, []);
  assert.deepEqual([sent.alreadySent, sent.turn?.reply], [true, 'reply from the page']);
});

test('a reply confirmed on the page is read back before the app lists it', async () => {
  const app = lateConversation();
  const page = fakePage(app);
  answeringPage(app, page, 'Question', 'reply from the page');
  await sendGpt(app, page, GPT, 'Question', { ...fast, wait: true });
  const read = await readGpt(app, page, GPT, { turns: 2, fromPage: true });
  assert.deepEqual(
    read.turns.map((turn) => [turn.turnId, turn.prompt, turn.reply]),
    [
      ['t1', 'Earlier', null],
      [null, 'Question', 'reply from the page'],
    ],
  );
  assert.equal(page.reads.length, 0);
});

test('answers confirmed on the page follow the turns the app lists, also once it lists some of them', async () => {
  const app = lateConversation();
  const thread = app.threads.get(GPT) as FakeThread;
  const page = fakePage(app);
  answeringPage(app, page, 'A', 'reply to A');
  await sendGpt(app, page, GPT, 'A', { ...fast, wait: true });
  answeringPage(app, page, 'B', 'reply to B');
  await sendGpt(app, page, GPT, 'B', { ...fast, wait: true });
  // The app lists A, but only right after the first read of acb_gpt_read.
  app.afterRead = () => {
    app.afterRead = null;
    thread.turns.unshift(userTurn('a', 'A', PAGE_REPLY));
  };
  const read = await readGpt(app, page, GPT, { turns: 3 });
  assert.deepEqual(
    read.turns.map((turn) => [turn.turnId, turn.prompt]),
    [
      ['t1', 'Earlier'],
      ['a', 'A'],
      [null, 'B'],
    ],
  );
});

test('a prompt equal to the newest known message is sent when the page shows newer ones', async () => {
  const app = new FakeApp();
  app.add({ id: GPT, kind: 'chatgpt', title: 'Chat', turns: [userTurn('t1', 'X', PAGE_REPLY)] });
  const page = fakePage(app);
  // Q was sent from elsewhere; the app does not list it yet.
  page.view = () => showing(['X', 'Q'], 'reply to Q');
  const sent = await sendGpt(app, page, GPT, 'X', { ...fast, wait: false });
  assert.equal(sent.alreadySent, false);
  assert.deepEqual(
    app.sent.map((entry) => entry.prompt),
    ['X'],
  );
});

test('an answer confirmed on the page is not returned again once newer messages follow it', async () => {
  const app = lateConversation();
  const page = fakePage(app);
  answeringPage(app, page, 'A', 'reply to A');
  await sendGpt(app, page, GPT, 'A', { ...fast, wait: true });
  // E was sent from elsewhere after A.
  page.view = () => showing(['Earlier', 'A', 'E'], 'reply to E');
  const again = await sendGpt(app, page, GPT, 'A', { ...fast, wait: false });
  assert.equal(again.alreadySent, false);
  assert.deepEqual(
    app.sent.map((entry) => entry.prompt),
    ['A', 'A'],
  );
});

test('a page that holds only the newest messages still returns the reply at once', async () => {
  const app = new FakeApp();
  const turns = ['P1', 'P2', 'P3'].map((prompt, index) => userTurn(`t${3 - index}`, prompt, PAGE_REPLY));
  app.add({ id: GPT, kind: 'chatgpt', title: 'Chat', turns });
  app.listAfterMs = 60_000;
  const page = fakePage(app);
  // The page holds three messages: the oldest drops out as the new one comes in.
  page.view = () => (app.sent.length ? showing(['P2', 'P3', 'Q'], 'reply to Q') : showing(['P1', 'P2', 'P3']));
  const sent = await sendGpt(app, page, GPT, 'Q', { ...fast, wait: true });
  assert.deepEqual([sent.turn?.turnId, sent.turn?.reply], [null, 'reply to Q']);
});

test('a page that cannot be placed keeps an older newest message from being taken for this one', async () => {
  const app = new FakeApp();
  app.add({ id: GPT, kind: 'chatgpt', title: 'Chat', turns: [userTurn('t1', 'X', 'reply to the first X')] });
  const page = fakePage(app);
  // Q and another X were sent from elsewhere; X shows twice, so the page cannot be placed.
  page.view = () => ({ ...showing(['X', 'Q', 'X'], 'reply to the second X') });
  await assert.rejects(sendGpt(app, page, GPT, 'X', { ...fast, wait: true }), code('BUSY'));
  page.view = () => showing(['X', 'Q', 'X', 'R'], 'reply to R');
  await assert.rejects(sendGpt(app, page, GPT, 'X', { ...fast, wait: true }), code('BUSY'));
  assert.deepEqual(app.sent, []);
});

test('a page scrolled up to older messages is not taken for the reply', async () => {
  const app = new FakeApp();
  app.add({ id: GPT, kind: 'chatgpt', title: 'Chat', turns: [userTurn('t1', 'D', PAGE_REPLY)] });
  const page = fakePage(app);
  // After sending, the user scrolls up to where an older E was answered.
  page.view = () =>
    app.sent.length
      ? { ...showing(['A', 'B', 'C', 'D', 'E'], 'reply to the older E'), atEnd: false }
      : showing(['X', 'A', 'B', 'C', 'D']);
  app.answer = 'reply to E';
  const sent = await sendGpt(app, page, GPT, 'E', { ...fast, wait: true });
  assert.equal(sent.turn?.reply, 'reply to E');
});

/** A computer-use approval card as the page shows it. */
const CARD: ApprovalCard = {
  text: 'Computer Use\n允许 ChatGPT 使用 Calculator？',
  buttons: [
    { name: '始终允许', className: 'border bg-primary-soft-alpha @max-md/approval-card:justify-center', usable: true },
    { name: '拒绝', className: 'border bg-primary-soft-alpha @max-md/approval-card:justify-center', usable: true },
    { name: '允许此对话', className: 'border bg-primary-solid @max-md/approval-card:justify-center', usable: true },
  ],
};
const QUESTION = '允许 ChatGPT 使用 Calculator？';

function waitingForApproval(app: FakeApp) {
  return app.add({
    id: CODEX,
    kind: 'codex',
    title: 'Task',
    status: 'active',
    activeFlags: ['waitingOnApproval'],
    turns: [userTurn('t1', 'Use the calculator', null, 'inProgress')],
  });
}

test('an approval card is read from the page only while Codex waits for the user', async () => {
  const app = new FakeApp();
  const thread = app.add({ id: CODEX, kind: 'codex', title: 'Task' });
  const page = fakePage(app);
  page.card = CARD;
  assert.deepEqual(await readApproval(app, page, CODEX), { threadId: CODEX, status: 'none' });
  assert.deepEqual(app.shown, [], 'the page is not touched');
  Object.assign(thread, { status: 'active', activeFlags: ['waitingOnApproval'] });
  const pending = await readApproval(app, page, CODEX);
  assert.deepEqual(app.shown, [CODEX]);
  assert.ok(pending.status === 'pending');
  assert.equal(pending.title, 'Computer Use');
  assert.equal(pending.question, QUESTION);
  assert.deepEqual(
    pending.buttons.map((button) => [button.name, button.kind]),
    [
      ['始终允许', 'other'],
      ['拒绝', 'deny'],
      ['允许此对话', 'allow'],
    ],
  );
  assert.equal(pending.defaultButton, '允许此对话', 'without 允许一次, the primary allow button, never 始终允许');
});

test('an approval is answered only with confirm: true, on the card that asks the question', async () => {
  const app = new FakeApp();
  waitingForApproval(app);
  const page = fakePage(app);
  page.card = CARD;
  await assert.rejects(
    answerApproval(app, page, CODEX, { question: QUESTION, button: '拒绝', confirm: false }),
    code('UNCONFIRMED'),
  );
  assert.deepEqual(app.shown, [], 'an unconfirmed answer touches nothing');
  await assert.rejects(
    answerApproval(app, page, CODEX, { question: '允许 ChatGPT 使用 Paint？', button: '拒绝', confirm: true }),
    code('NO_APPROVAL'),
  );
  await assert.rejects(
    answerApproval(app, page, CODEX, { question: QUESTION, button: '允许一次', confirm: true }),
    code('NO_APPROVAL'),
  );
  assert.deepEqual(page.pressed, []);
  assert.deepEqual(await answerApproval(app, page, CODEX, { question: QUESTION, button: '拒绝', confirm: true }), {
    threadId: CODEX,
    pressed: '拒绝',
    title: 'Computer Use',
    question: QUESTION,
  });
  assert.deepEqual(page.pressed, [`${CARD.text}: 拒绝`]);
  assert.equal(page.raised, 0, 'a raised window is put back');
});
