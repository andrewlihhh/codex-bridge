import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { once } from 'node:events';
import { LineJsonRpcPeer, McpStdioTransport } from '../src/protocol/jsonrpc.mjs';

test('LineJsonRpcPeer accepts chunked UTF-8, omitted jsonrpc, notifications and server requests', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const sent = [];
  const notifications = [];
  output.on('data', chunk => sent.push(chunk.toString('utf8')));
  const peer = new LineJsonRpcPeer({
    input, output,
    onNotification: msg => notifications.push(msg),
    onRequest: msg => peer.respond(msg.id, { error: { code: -32601, message: 'Unsupported' } })
  });
  const result = peer.request('example', { text: '你好' }, { timeoutMs: 1000 });
  assert.equal(JSON.parse(sent.join('')).method, 'example');
  const response = Buffer.from('{"id":1,"result":{"text":"中文😀"}}\n{"method":"progress","params":{"n":1}}\n{"id":9,"method":"please/respond"}\n');
  for (let i = 0; i < response.length; i += 2) input.write(response.subarray(i, i + 2));
  assert.deepEqual(await result, { text: '中文😀' });
  assert.equal(notifications[0].method, 'progress');
  assert.deepEqual(JSON.parse(sent.at(-1)), { jsonrpc: '2.0', id: 9, error: { code: -32601, message: 'Unsupported' } });
  peer.close();
});

test('LineJsonRpcPeer times out, ignores malformed lines, and rejects on close', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  const peer = new LineJsonRpcPeer({ input, output });
  const errors = [];
  peer.on('parseError', error => errors.push(error));
  input.write('{bad json}\n');
  assert.equal(errors.length, 1);
  await assert.rejects(peer.request('never', {}, { timeoutMs: 20 }), /timed out/);
  const pending = peer.request('closed', {}, { timeoutMs: 1000 });
  input.end();
  await assert.rejects(pending, /closed/);
});

test('McpStdioTransport replies using NDJSON framing', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const transport = new McpStdioTransport({ input, output, onMessage: msg => transport.send({ id: msg.id, result: { ok: true } }) });
  const received = once(output, 'data');
  input.write('{"id":1,"method":"ping"}\n');
  const [chunk] = await received;
  assert.deepEqual(JSON.parse(chunk.toString('utf8')), { id: 1, result: { ok: true } });
  transport.close();
});

test('McpStdioTransport replies using Content-Length framing with byte length', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const transport = new McpStdioTransport({ input, output, onMessage: msg => transport.send({ id: msg.id, result: { text: '中文' } }) });
  const body = Buffer.from('{"id":2,"method":"ping","params":{"text":"你好"}}');
  const frame = Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
  const received = once(output, 'data');
  for (let i = 0; i < frame.length; i += 3) input.write(frame.subarray(i, i + 3));
  const [chunk] = await received;
  const separator = chunk.indexOf('\r\n\r\n');
  const length = Number(/Content-Length: (\d+)/.exec(chunk.subarray(0, separator).toString())[1]);
  const responseBody = chunk.subarray(separator + 4);
  assert.equal(responseBody.length, length);
  assert.deepEqual(JSON.parse(responseBody.toString()), { id: 2, result: { text: '中文' } });
  transport.close();
});
