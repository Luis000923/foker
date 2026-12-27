// Local simulated model for real host clients: it speaks the provider protocols well enough for one turn and
// records every request body. It never forwards anything; used only by scripts/verify-host-sessions.mjs.
import { createServer } from 'node:http';
import { listenFetchable } from './listen.mjs';

const REPLY = 'OK (simulated model).';
const MAX_BODY = 8 * 1024 * 1024;

/** @param {import('node:http').ServerResponse} res @param {[string | null, unknown][]} events */
function sse(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const [event, data] of events) {
    if (event) res.write(`event: ${event}\n`);
    res.write(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
  }
  res.end();
}

/** @param {import('node:http').ServerResponse} res @param {unknown} data */
function send(res, data) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
}

/** @typedef {{ name: string, args: Record<string, unknown> }} ToolCall */

/** @param {string} model @param {ToolCall | undefined} call */
function anthropic(model, call) {
  const block = call ? { type: 'tool_use', id: 'toolu_mock1', name: call.name, input: {} } : { type: 'text', text: '' };
  const delta = call
    ? { type: 'input_json_delta', partial_json: JSON.stringify(call.args) }
    : { type: 'text_delta', text: REPLY };
  const message = {
    id: 'msg_mock',
    type: 'message',
    role: 'assistant',
    model,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  return /** @type {[string, unknown][]} */ ([
    ['message_start', { type: 'message_start', message }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: block }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null },
        usage: { output_tokens: 1 },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ]);
}

/** @param {string} model @param {ToolCall | undefined} call */
function responses(model, call) {
  const item = call
    ? {
        type: 'function_call',
        id: 'fc_mock',
        call_id: 'call_mock1',
        name: call.name,
        arguments: JSON.stringify(call.args),
        status: 'completed',
      }
    : {
        type: 'message',
        id: 'msg_mock',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: REPLY, annotations: [] }],
      };
  const response = { id: 'resp_mock', object: 'response', created_at: 0, model, status: 'in_progress', output: [] };
  const usage = {
    input_tokens: 1,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 1,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 2,
  };
  const events = /** @type {[string, Record<string, unknown>][]} */ ([
    ['response.created', { response }],
    [
      'response.output_item.added',
      { output_index: 0, item: call ? { ...item, arguments: '' } : { ...item, content: [] } },
    ],
  ]);
  if (!call) {
    events.push(
      [
        'response.content_part.added',
        {
          item_id: 'msg_mock',
          output_index: 0,
          content_index: 0,
          part: { type: 'output_text', text: '', annotations: [] },
        },
      ],
      ['response.output_text.delta', { item_id: 'msg_mock', output_index: 0, content_index: 0, delta: REPLY }],
    );
  }
  events.push(
    ['response.output_item.done', { output_index: 0, item }],
    ['response.completed', { response: { ...response, status: 'completed', output: [item], usage } }],
  );
  return /** @type {[string, unknown][]} */ (
    events.map(([type, data], sequence_number) => [type, { type, sequence_number, ...data }])
  );
}

/** @param {string} model @param {ToolCall | undefined} call */
function chat(model, call) {
  const delta = call
    ? {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'call_mock1',
            type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.args) },
          },
        ],
      }
    : { role: 'assistant', content: REPLY };
  const chunk = (/** @type {unknown} */ d, /** @type {string | null} */ finish) => ({
    id: 'chat_mock',
    object: 'chat.completion.chunk',
    created: 0,
    model,
    choices: [{ index: 0, delta: d, finish_reason: finish }],
  });
  return /** @type {[null, unknown][]} */ ([
    [null, chunk(delta, null)],
    [null, chunk({}, call ? 'tool_calls' : 'stop')],
    [null, '[DONE]'],
  ]);
}

/** @param {ToolCall | undefined} call */
function gemini(call) {
  return {
    candidates: [
      {
        content: {
          role: 'model',
          parts: [call ? { functionCall: { name: call.name, args: call.args } } : { text: REPLY }],
        },
        finishReason: 'STOP',
        index: 0,
      },
    ],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    modelVersion: 'mock',
  };
}

/**
 * Starts the server on 127.0.0.1. `toolCall` makes the first turn that offers that tool answer with a call, so a
 * host runs its own hooks and returns the outcome in the next request.
 * @param {{ toolCall?: ToolCall }} [options]
 */
export async function startMockModel(options = {}) {
  /** @type {{ path: string, body: string }[]} */
  const requests = [];
  let called = false;
  const create = () =>
    createServer((req, res) => {
      /** @type {Buffer[]} */
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) req.destroy();
        else chunks.push(c);
      });
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const path = req.url ?? '';
        requests.push({ path, body });
        /** @type {{ model?: string, tools?: unknown[], stream?: boolean }} */
        let input = {};
        try {
          input = JSON.parse(body);
        } catch {
          // GET requests and binary uploads carry no JSON.
        }
        const model = input.model ?? 'mock';
        const call =
          !called && options.toolCall && JSON.stringify(input.tools ?? []).includes(`"${options.toolCall.name}"`)
            ? options.toolCall
            : undefined;
        if (call) called = true;
        if (path.includes('count_tokens')) return send(res, { input_tokens: 1 });
        if (path.includes(':countTokens')) return send(res, { totalTokens: 1 });
        if (path.includes(':streamGenerateContent')) return sse(res, [[null, gemini(call)]]);
        if (path.includes(':generateContent')) return send(res, gemini(call));
        if (path.includes('/chat/completions')) return sse(res, chat(model, call));
        if (path.includes('/responses')) return sse(res, responses(model, call));
        if (path.includes('/messages')) return sse(res, anthropic(model, call));
        send(res, { data: [], models: [] });
      });
    });
  const { server, port } = await listenFetchable(create);
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((done) => server.close(() => done(undefined))),
  };
}
