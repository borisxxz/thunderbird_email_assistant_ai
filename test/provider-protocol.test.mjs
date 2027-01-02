import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';

import { listModels, testConnection } from '../src/core/connection.js';
import { SYSTEM_PROMPT, SYSTEM_PROMPT_SUMMARY, SYSTEM_PROMPT_TRANSLATE } from '../src/core/config.js';
import { buildReplyPrompt, REPLY_SYSTEM } from '../src/core/reply.js';
import { PROVIDER_ENGINES } from '../src/providers/index.js';
import { armAbort, triggerAbort } from '../src/providers/utils.js';

const mail = { headers: { subject: ['Synthetic'] }, body: 'Local fixture', attachments: [] };
const replyPrompt = buildReplyPrompt(mail.body, { tone: 'formal', language: 'en', instructions: 'Ask for a date.' });
const tags = [{ key: 'work', prompt: 'Work mail' }];
const answer = '{"work":true}';
const model = 'test-v1';
const apiKey = 'synthetic-only';
const providers = ['gemini', 'openai', 'claude', 'ollama', 'mistral', 'deepseek', 'custom'];

function settings(provider, base = 'http://127.0.0.1:1/local') {
  return {
    provider, [provider + 'BaseUrl']: base + '///', [provider + 'Model']: model,
    [provider + 'ApiKey']: ['ollama', 'custom'].includes(provider) ? '' : apiKey,
    temperature: 0, maxTokens: 234
  };
}

function grantLoopback(t) {
  const previous = globalThis.messenger;
  const origins = ['http://127.0.0.1/*'];
  globalThis.messenger = { permissions: {
    getAll: async () => ({ origins }),
    contains: async access => access.origins.every(origin => origins.includes(origin))
  } };
  t.after(() => {
    if (previous === undefined) delete globalThis.messenger;
    else globalThis.messenger = previous;
  });
}

function output(provider, text) {
  // Split inside a word or JSON key. Reasoning must never become visible output.
  const parts = [text.slice(0, 3), text.slice(3)].map(text => ({ type: 'text', text }));
  switch (provider) {
    case 'gemini':
      return { candidates: [{ finishReason: 'STOP', content: { parts: [
        { thought: true, text: 'private' }, ...parts.map(({ text }) => ({ text }))
      ] } }] };
    case 'openai':
      return { status: 'completed', output: [
        { type: 'reasoning', summary: [{ type: 'summary_text', text: 'private' }] },
        { type: 'message', phase: 'commentary', content: [{ type: 'output_text', text: 'draft' }] },
        { type: 'message', phase: 'final_answer', status: 'completed',
          content: parts.map(({ text }) => ({ type: 'output_text', text })) }
      ] };
    case 'claude':
      return { stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: 'private' }, ...parts] };
    case 'ollama':
      return { done: true, done_reason: 'stop', thinking: 'private', response: text };
    default:
      return { choices: [{ finish_reason: 'stop', message: {
        reasoning_content: 'private', content: provider === 'deepseek' ? text : parts
      } }] };
  }
}

function respond(t, data) {
  grantLoopback(t);
  return t.mock.method(globalThis, 'fetch', async () => Response.json(data));
}

function incomplete(provider) {
  switch (provider) {
    case 'gemini': return { candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: answer }] } }] };
    case 'openai': return { status: 'completed', output: [
      { type: 'message', status: 'incomplete', content: [{ type: 'output_text', text: answer }] }
    ] };
    case 'claude': return { stop_reason: 'max_tokens', content: [{ type: 'text', text: answer }] };
    case 'ollama': return { done: true, done_reason: 'length', response: answer };
    default: return { choices: [{ finish_reason: 'length', message: { content: answer } }] };
  }
}

for (const provider of providers) {
  test(provider + ' rejects incomplete output even when the text is usable JSON', async t => {
    respond(t, incomplete(provider));
    const engine = PROVIDER_ENGINES[provider];
    const config = settings(provider);
    await assert.rejects(engine.analyze(config, mail, tags), /incomplete|limit/i);
    await assert.rejects(engine.summarize(config, 'summary'), /incomplete|limit/i);
    await assert.rejects(engine.summarize(config, 'translation', SYSTEM_PROMPT_TRANSLATE), /incomplete|limit/i);
    await assert.rejects(engine.summarize(config, replyPrompt, REPLY_SYSTEM), /incomplete|limit/i);
  });
}

test('refusal, safety blocks and failed or unfinished generations never yield text or leak details', async t => {
  const fetch = respond(t, {});
  const completed = output('openai', answer);
  const refusal = { type: 'refusal', refusal: 'private' };
  for (const [provider, partial] of [
    ['gemini', { promptFeedback: { blockReason: 'SAFETY', blockReasonMessage: 'private' } }],
    ['gemini', { candidates: [{ finishReason: 'SAFETY', content: { parts: [{ text: answer }] } }] }],
    ['claude', { stop_reason: 'refusal' }], ['claude', { stop_reason: 'pause_turn' }],
    ['openai', { status: 'incomplete', incomplete_details: { reason: 'private' } }],
    ['openai', { status: 'failed', error: { message: 'private' } }],
    ['openai', { status: 'in_progress' }], ['openai', { status: 'cancelled' }],
    ['openai', { output: [...completed.output, { type: 'message', content: [refusal] }] }],
    ['custom', { choices: [{ finish_reason: 'stop', message: { content: answer, refusal: 'private' } }] }],
    ['custom', { choices: [{ message: { content: [refusal, { type: 'text', text: answer }] } }] }],
    ['mistral', { choices: [{ finish_reason: 'model_length', message: { content: answer } }] }],
    ['deepseek', { choices: [{ finish_reason: 'content_filter', message: { content: answer } }] }],
    ['deepseek', { choices: [{ finish_reason: 'insufficient_system_resource', message: { content: answer } }] }],
    ['ollama', { done: false }], ['ollama', { error: 'private' }]
  ]) {
    fetch.mock.mockImplementation(async () => Response.json({ ...output(provider, answer), ...partial }));
    const safe = err => !/private|synthetic-only|work/.test(err.message) && /blocked|refused|incomplete|limit|failed|error/i.test(err.message);
    const engine = PROVIDER_ENGINES[provider];
    await assert.rejects(engine.summarize(settings(provider), 'summary'), safe, provider);
    await assert.rejects(engine.analyze(settings(provider), mail, tags), safe, provider);
  }
});

test('classification accepts booleans including all false and rejects unusable tag data', async t => {
  const fetch = respond(t, {});
  const analyze = text => {
    fetch.mock.mockImplementation(async () => Response.json(output('deepseek', text)));
    return PROVIDER_ENGINES.deepseek.analyze(settings('deepseek'), mail, tags);
  };
  assert.deepEqual(await analyze('\u0060\u0060\u0060json\n{"work":false}\n\u0060\u0060\u0060'), { work: false });
  for (const text of ['[{"work":true}]', 'Here: [{"work":true}]', '{"work":true} {"work":false}',
    '{"work":"true"}', '{"unrelated":true}', '{}', 'private', '   ']) {
    await assert.rejects(analyze(text), /tag|classif|text/i);
  }
  fetch.mock.mockImplementation(async () => Response.json(output('deepseek', '{"work":true,"other":"false"}')));
  await assert.rejects(PROVIDER_ENGINES.deepseek.analyze(settings('deepseek'), mail,
    [...tags, { key: 'other', prompt: 'Other mail' }]), /tag/i);
});

async function serverFor(t, replies) {
  grantLoopback(t);
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ method: req.method, path: req.url, headers: req.headers, body: body && JSON.parse(body) });
    const reply = replies.shift();
    if (!reply) return res.writeHead(500).end();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(reply));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { requests, base: 'http://127.0.0.1:' + server.address().port + '/local' };
}

function examples(provider) {
  const cursor = 'next+id?&x=1';
  const other = 'test-v2';
  const common = { data: [{ id: other }, {}, { id: '' }, { id: model }, { id: model }] };
  switch (provider) {
    case 'gemini':
      return {
        paths: ['/models?pageSize=100', '/models?pageSize=100&pageToken=' + encodeURIComponent(cursor)],
        pages: [
          { models: [{ name: 'models/' + model, supportedGenerationMethods: ['generateContent'] },
            { name: 'models/embeddings', supportedGenerationMethods: ['embedContent'] }], nextPageToken: cursor },
          { models: [{ name: other }, { name: 'models/' + model }, null] }
        ],
        endpoint: '/models/' + model + ':generateContent'
      };
    case 'claude':
      return {
        paths: ['/v1/models?limit=100', '/v1/models?limit=100&after_id=' + encodeURIComponent(cursor)],
        pages: [{ data: [{ id: model }], has_more: true, last_id: cursor }, { ...common, has_more: false }],
        endpoint: '/v1/messages'
      };
    case 'ollama':
      return {
        paths: ['/api/tags'], pages: [{ models: [{ name: model }, { name: other }] }],
        endpoint: '/api/generate'
      };
    default:
      if (provider === 'mistral') common.data.push({ id: 'embed', capabilities: { completion_chat: false } });
      return { paths: ['/models'], pages: [common], endpoint: provider === 'openai' ? '/responses' : '/chat/completions' };
  }
}

function assertWireBody(provider, body, task) {
  const ping = task === 'ping';
  const classify = task === 'classify';
  const system = {
    classify: SYSTEM_PROMPT, summary: SYSTEM_PROMPT_SUMMARY, translation: SYSTEM_PROMPT_TRANSLATE, reply: REPLY_SYSTEM
  }[task];
  const prompt = {
    ping: 'ping', classify: /Local fixture[\s\S]+work: \(boolean\) Work mail/,
    summary: 'Summarize this.', translation: 'Translate this.', reply: replyPrompt
  }[task];
  const checkPrompt = value => classify ? assert.match(value, prompt) : assert.equal(value, prompt);
  if (provider !== 'gemini') assert.equal(body.model, model);
  if (provider === 'gemini') {
    assert.equal(body.systemInstruction?.parts[0].text, system);
    checkPrompt(body.contents[0].parts[0].text);
    assert.deepEqual(body.generationConfig, ping ? { maxOutputTokens: 1 } : {
      temperature: 0, maxOutputTokens: 234, ...(classify && { responseMimeType: 'application/json' })
    });
    return;
  }
  if (provider === 'ollama') {
    assert.equal(body.stream, false);
    assert.equal(body.format, classify ? 'json' : undefined);
    assert.deepEqual(body.options, ping ? { num_predict: 1 } : { temperature: 0, num_predict: 234 });
    if (ping || classify) checkPrompt(body.prompt);
    else assert.equal(body.prompt, system + '\n\n' + prompt);
    return;
  }
  assert.equal(body.temperature, ping ? undefined : 0);
  if (provider === 'openai') {
    assert.equal(body.store, false);
    assert.equal(body.instructions, system);
    checkPrompt(body.input);
    assert.equal(body.max_output_tokens, ping ? 64 : 234);
    assert.deepEqual(body.text, classify ? { format: { type: 'json_object' } } : undefined);
    return;
  }
  const messages = [...body.messages];
  if (provider === 'claude') assert.equal(body.system, system);
  else if (!ping) assert.deepEqual(messages.shift(), { role: 'system', content: system });
  assert.equal(messages.length, 1);
  assert.equal(messages[0].role, 'user');
  checkPrompt(messages[0].content);
  assert.equal(body.max_tokens, ping ? 1 : 234);
  assert.deepEqual(body.response_format, classify && provider !== 'claude' ? { type: 'json_object' } : undefined);
}

for (const provider of providers) {
  test(provider + ' end-to-end loopback requests and final text for all six operations', async t => {
    const { paths, pages, endpoint } = examples(provider);
    const { base, requests } = await serverFor(t, [
      ...pages, incomplete(provider), output(provider, answer),
      output(provider, 'Summary\n\nSecond.'), output(provider, '翻译\n第二行'),
      output(provider, 'Thank you.\n\nWhich day works?')
    ]);
    const config = settings(provider, provider === 'ollama' ? base + endpoint : base);
    if (provider === 'gemini') config.geminiModel = 'models/' + model;
    const engine = PROVIDER_ENGINES[provider];
    assert.deepEqual(await listModels(config), [model, 'test-v2']);
    await testConnection(config);
    assert.deepEqual(await engine.analyze(config, mail, tags), { work: true });
    assert.equal(await engine.summarize(config, 'Summarize this.'), 'Summary\n\nSecond.');
    assert.equal(await engine.summarize(config, 'Translate this.', SYSTEM_PROMPT_TRANSLATE), '翻译\n第二行');
    assert.equal(await engine.summarize(config, replyPrompt, REPLY_SYSTEM), 'Thank you.\n\nWhich day works?');
    assert.equal(requests.length, paths.length + 5);
    for (const [i, req] of requests.entries()) {
      const { headers, method, body, path } = req;
      assert.equal(path, '/local' + (paths[i] ?? endpoint));
      assert.equal(headers['x-goog-api-key'], provider === 'gemini' ? apiKey : undefined);
      assert.equal(headers['x-api-key'], provider === 'claude' ? apiKey : undefined);
      assert.equal(headers['anthropic-version'], provider === 'claude' ? '2023-06-01' : undefined);
      assert.equal(headers['anthropic-dangerous-direct-browser-access'], provider === 'claude' ? 'true' : undefined);
      const bearer = ['openai', 'mistral', 'deepseek'].includes(provider);
      assert.equal(headers.authorization, bearer ? 'Bearer ' + apiKey : undefined);
      assert.equal(headers.cookie, undefined);
      assert.ok(!JSON.stringify(body).includes(apiKey));
      if (i < paths.length) {
        assert.equal(method, 'GET');
        assert.equal(body, '');
      } else {
        assert.equal(method, 'POST');
        assert.equal(headers['content-type'], 'application/json');
        assertWireBody(provider, body, ['ping', 'classify', 'summary', 'translation', 'reply'][i - paths.length]);
      }
    }
  });
}

test('pagination stops on repeated or missing cursors and checks access again before the next page', async t => {
  const fetch = respond(t, { models: [], nextPageToken: 'loop' });
  await assert.rejects(listModels(settings('gemini')), /model list/i);
  assert.equal(fetch.mock.callCount(), 2);
  fetch.mock.mockImplementation(async () => Response.json({ data: [], has_more: true }));
  await assert.rejects(listModels(settings('claude')), /model list/i);
  assert.equal(fetch.mock.callCount(), 3);
  fetch.mock.mockImplementation(async () => {
    globalThis.messenger.permissions.contains = async () => false;
    return Response.json({ data: [{ id: model }], has_more: true, last_id: model });
  });
  await assert.rejects(listModels(settings('claude')), /host access/i);
  assert.equal(fetch.mock.callCount(), 4);
});

test('an edited form cancels pagination before the second request', async t => {
  const controller = new AbortController();
  const fetch = respond(t, {});
  fetch.mock.mockImplementation(async () => {
    controller.abort();
    return Response.json({ models: [], nextPageToken: 'do-not-follow' });
  });
  await assert.rejects(listModels(settings('gemini'), controller.signal), { name: 'AbortError' });
  assert.equal(fetch.mock.callCount(), 1);
});

test('only listing permits an empty model, and missing addresses or required keys never trigger fetch', async t => {
  const fetch = respond(t, { data: [] });
  assert.deepEqual(await listModels({ ...settings('custom'), customModel: '' }), []);
  for (const name of providers) {
    const engine = PROVIDER_ENGINES[name];
    const config = settings(name);
    await assert.rejects(testConnection({ ...config, [name + 'Model']: '  ' }), /model/i);
    for (const field of ['BaseUrl', ...(['custom', 'ollama'].includes(name) ? [] : ['ApiKey'])]) {
      const broken = { ...config, [name + field]: ' ' };
      for (const op of [testConnection, listModels, s => engine.summarize(s, 'sample'), s => engine.analyze(s, mail, tags)]) {
        await assert.rejects(op(broken), /URL|key/i);
      }
    }
  }
  assert.equal(fetch.mock.callCount(), 1);
});

test('Custom can use a bearer token, and only a ping accepts an empty or plain acknowledgement', async t => {
  const fetch = respond(t, {});
  const config = { ...settings('custom'), customApiKey: apiKey };
  for (const ack of ['', 'ok']) {
    fetch.mock.mockImplementation(async () => new Response(ack));
    await testConnection(config);
    await assert.rejects(listModels(config), /format/i);
    await assert.rejects(PROVIDER_ENGINES.custom.summarize(config, 'hello'), /format/i);
  }
  for (const { arguments: [url, init] } of fetch.mock.calls) {
    assert.equal(init.headers.Authorization, 'Bearer ' + apiKey);
    assert.ok(!url.includes(apiKey));
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
  }
});

test('HTTP errors, JSON errors and invalid bodies only expose safe messages', async t => {
  const fetch = respond(t, {});
  const config = settings('openai');
  for (const [reply, pattern] of [
    [() => new Response('private', { status: 401, statusText: 'private' }), /401 Unauthorized/],
    [() => new Response('private', { status: 429, statusText: 'private' }), /429/],
    [() => Response.json({ error: { message: 'private' } }), /reported an error/],
    [() => new Response('{"private":', { headers: { 'Content-Type': 'application/json' } }), /format/i],
    [() => new Response('<html>private</html>'), /format/i],
    [() => { throw new TypeError('private'); }, /server/i]
  ]) {
    fetch.mock.mockImplementation(async () => reply());
    for (const op of [listModels, testConnection, s => PROVIDER_ENGINES.openai.summarize(s, 'hello')]) {
      await assert.rejects(op(config), err => pattern.test(err.message) && !/private/.test(err.message));
    }
  }
});

test('batch cancellation does not disable probes or independent summaries', async t => {
  const config = settings('custom');
  const fetch = respond(t, { ...output('custom', 'ok'), data: [{ id: model }] });
  armAbort();
  t.after(() => { armAbort(); });
  triggerAbort();
  await assert.rejects(PROVIDER_ENGINES.custom.analyze(config, mail, tags), { name: 'AbortError' });
  await testConnection(config);
  assert.deepEqual(await listModels(config), [model]);
  assert.equal(await PROVIDER_ENGINES.custom.summarize({ ...config, requestGuard: {} }, 'summary'), 'ok');
  assert.equal(fetch.mock.callCount(), 3);
});

test('model discovery and connection tests time out during body reads and remain reusable', async t => {
  const config = settings('custom');
  const timers = [];
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if (ms !== 20000) return schedule(callback, ms, ...args);
    timers.push(ms);
    return schedule(callback, 15, ...args);
  });
  const fetch = respond(t, {});
  for (const op of [listModels, testConnection]) {
    fetch.mock.mockImplementation(async (_url, { signal }) => {
      const read = () => new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(new DOMException('stopped', 'AbortError')), { once: true }));
      return { ok: true, json: read, text: read };
    });
    await assert.rejects(op(config), /timed out/i);
    fetch.mock.mockImplementation(async () => Response.json({ data: [] }));
    await op(config);
  }
  assert.deepEqual(timers, [20000, 20000, 20000, 20000]);
});

test('unset sampling options stay unset except the required Claude output budget', async t => {
  const fetch = respond(t, {});
  for (const provider of providers) {
    const config = { ...settings(provider), temperature: null, maxTokens: null };
    const engine = PROVIDER_ENGINES[provider];
    fetch.mock.mockImplementation(async () => Response.json(output(provider, answer)));
    await engine.analyze(config, mail, tags);
    await engine.summarize(config, 'summary');
    for (const [index, call] of fetch.mock.calls.slice(-2).entries()) {
      const body = JSON.parse(call.arguments[1].body);
      assert.equal(body.max_tokens, provider === 'claude' ? [4096, 2048][index] : undefined);
      assert.equal(body.temperature, undefined);
      assert.equal(body.max_output_tokens, undefined);
      assert.equal(body.options, undefined);
      assert.equal(body.generationConfig?.maxOutputTokens, undefined);
      assert.equal(body.generationConfig?.temperature, undefined);
    }
  }
});

test('reasoning, commentary, empty content and tool calls cannot stand in for final text', async t => {
  const fetch = respond(t, {});
  for (const [provider, data] of [
    ['openai', { status: 'completed', output: output('openai', answer).output.slice(0, 2) }],
    ['gemini', { candidates: [{ finishReason: 'STOP', content: { parts: [{ thought: true, text: answer }] } }] }],
    ['claude', { stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: answer }] }],
    ['claude', { stop_reason: 'tool_use', content: [{ type: 'text', text: answer }] }],
    ['custom', { choices: [{ finish_reason: 'tool_calls', message: { content: answer } }] }],
    ['mistral', { choices: [{ message: { content: [{ type: 'image_url', text: answer }] } }] }],
    ['deepseek', { choices: [{ message: { reasoning_content: answer, content: ' ' } }] }],
    ['ollama', { done: true, response: '', thinking: answer }]
  ]) {
    fetch.mock.mockImplementation(async () => Response.json(data));
    await assert.rejects(PROVIDER_ENGINES[provider].summarize(settings(provider), 'summary'), /text|error/);
  }
});

test('a provider cannot redirect discovery or mail to a second endpoint', async t => {
  grantLoopback(t);
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(307, { Location: '/other' });
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const config = settings('openai', 'http://127.0.0.1:' + server.address().port);
  await assert.rejects(listModels(config), /server/i);
  await assert.rejects(testConnection(config), /server/i);
  await assert.rejects(PROVIDER_ENGINES.openai.analyze(config, mail, tags), /server/i);
  assert.deepEqual(requests, ['/models', '/responses', '/responses']);
});

test('an overdue response is discarded even if the timer callback has not run', async t => {
  // Advancing the clock inside one task models a throttled extension window.
  let now = 500;
  t.mock.method(Date, 'now', () => now);
  const fetch = respond(t, {});
  const config = { ...settings('custom'), requestGuard: { timeoutMs: 120000 } };
  const engine = PROVIDER_ENGINES.custom;
  fetch.mock.mockImplementation(async () => ({
    ok: true,
    json: async () => {
      now += 125000;
      return output('custom', answer);
    }
  }));
  await assert.rejects(engine.summarize(config, 'translation', SYSTEM_PROMPT_TRANSLATE), {
    name: 'TimeoutError', message: /timed out/i
  });
  await assert.rejects(engine.analyze(config, mail, tags), /timed out/i);

  // An expired request must not send mail after a slow consent check.
  config.requestGuard.canSend = async () => { now += 120000; return true; };
  await assert.rejects(engine.summarize(config, 'summary'), /timed out/i);
  assert.equal(fetch.mock.callCount(), 2);
  config.requestGuard = { timeoutMs: Infinity };
  assert.equal(await engine.summarize(config, 'summary'), answer);
});

test('pagination has a total budget and an upper bound even for unique cursors', async t => {
  const config = settings('gemini');
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const fetch = respond(t, {});
  let page = 0;
  const reply = () => Response.json({ models: [{ name: model }], nextPageToken: 'next-' + ++page });
  fetch.mock.mockImplementation(async () => reply());
  await assert.rejects(listModels(config), /model list/i);
  assert.equal(page, 20);

  page = 0;
  fetch.mock.mockImplementation(async () => {
    now += 11000;
    return reply();
  });
  await assert.rejects(listModels(config), /timed out/i);
  assert.equal(page, 2);
});

test('late response headers stop the request before consuming the body, including ping and list operations', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const fetch = respond(t, {});
  const read = t.mock.fn(async () => ({}));
  fetch.mock.mockImplementation(async () => {
    now += 125000;
    return { ok: true, text: read, json: read };
  });
  const config = settings('openai');
  for (const op of [listModels, testConnection, s => PROVIDER_ENGINES.openai.analyze(s, mail, tags)]) {
    await assert.rejects(op(config), /timed out/i);
  }
  assert.equal(read.mock.callCount(), 0);
  for (const { arguments: [, init] } of fetch.mock.calls) assert.equal(init.signal.aborted, true);
});
