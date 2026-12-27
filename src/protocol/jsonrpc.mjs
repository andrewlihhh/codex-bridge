import { EventEmitter } from 'node:events';

function asError(value) {
  if (value instanceof Error) return value;
  const error = new Error(value?.message || String(value));
  if (value?.code !== undefined) error.code = value.code;
  if (value?.data !== undefined) error.data = value.data;
  return error;
}

/** Newline-delimited JSON-RPC for the Codex app-server protocol. */
export class LineJsonRpcPeer extends EventEmitter {
  constructor({ input, output, onNotification, onRequest, onError } = {}) {
    super();
    this.input = input;
    this.output = output;
    this.onNotification = onNotification;
    this.onRequest = onRequest;
    this.onError = onError;
    this.pending = new Map();
    this.nextId = 1;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    this.handleData = chunk => this.consume(chunk);
    this.handleClose = () => this.close(new Error('JSON-RPC input closed'));
    this.handleError = error => this.close(error);
    input.on('data', this.handleData);
    input.on('end', this.handleClose);
    input.on('close', this.handleClose);
    input.on('error', this.handleError);
    output.on('error', this.handleError);
  }

  report(error) {
    this.emit('parseError', error);
    this.onError?.(error);
  }

  consume(chunk) {
    this.buffer = Buffer.concat([this.buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    let newline;
    while ((newline = this.buffer.indexOf(10)) >= 0) {
      const line = this.buffer.subarray(0, newline).toString('utf8').trim();
      this.buffer = this.buffer.subarray(newline + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); }
      catch (error) { this.report(error); continue; }
      if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
        this.report(new Error('Invalid JSON-RPC message'));
        continue;
      }
      if (msg.id !== undefined && typeof msg.method === 'string') {
        try {
          const result = this.onRequest?.(msg);
          if (result?.catch) result.catch(error => this.report(error));
        } catch (error) { this.report(error); }
      } else if (msg.id !== undefined) {
        const pending = this.pending.get(msg.id);
        if (!pending) continue;
        this.pending.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.error !== undefined) pending.reject(asError(msg.error));
        else pending.resolve(msg.result);
      } else if (typeof msg.method === 'string') {
        try {
          const result = this.onNotification?.(msg);
          if (result?.catch) result.catch(error => this.report(error));
        } catch (error) { this.report(error); }
      } else this.report(new Error('Invalid JSON-RPC message'));
    }
  }

  send(message) {
    if (this.closed) throw new Error('JSON-RPC peer is closed');
    this.output.write(`${JSON.stringify(message)}\n`);
  }

  request(method, params, { timeoutMs } = {}) {
    if (this.closed) return Promise.reject(new Error('JSON-RPC peer is closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`JSON-RPC request timed out: ${method}`));
      }, timeoutMs) : undefined;
      this.pending.set(id, { resolve, reject, timer });
      try { this.send({ jsonrpc: '2.0', id, method, params }); }
      catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  notify(method, params) {
    this.send({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
  }

  respond(id, response = {}) {
    this.send({ jsonrpc: '2.0', id, ...(response.error !== undefined ? { error: response.error } : { result: response.result }) });
  }

  close(reason = new Error('JSON-RPC peer closed')) {
    if (this.closed) return;
    this.closed = true;
    this.input.off('data', this.handleData);
    this.input.off('end', this.handleClose);
    this.input.off('close', this.handleClose);
    this.input.off('error', this.handleError);
    this.output.off('error', this.handleError);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(reason);
    }
    this.pending.clear();
    this.emit('close', reason);
  }
}

/** MCP stdio transport accepting NDJSON and Content-Length framed messages. */
export class McpStdioTransport extends EventEmitter {
  constructor({ input = process.stdin, output = process.stdout, onMessage, onError } = {}) {
    super();
    this.input = input;
    this.output = output;
    this.onMessage = onMessage;
    this.onError = onError;
    this.buffer = Buffer.alloc(0);
    this.framing = undefined;
    this.closed = false;
    this.handleData = chunk => this.consume(chunk);
    this.handleClose = () => this.close();
    this.handleError = error => this.report(error);
    input.on('data', this.handleData);
    input.on('end', this.handleClose);
    input.on('close', this.handleClose);
    input.on('error', this.handleError);
  }

  report(error) {
    this.emit('parseError', error);
    if (this.onError) this.onError(error);
    else process.stderr.write(`codex-bridge MCP: ${error.message}\n`);
  }

  dispatch(bytes) {
    let message;
    try { message = JSON.parse(bytes.toString('utf8')); }
    catch (error) { this.report(error); return; }
    try {
      const result = this.onMessage?.(message);
      if (result?.catch) result.catch(error => this.report(error));
      this.emit('message', message);
    } catch (error) { this.report(error); }
  }

  consume(chunk) {
    this.buffer = Buffer.concat([this.buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    while (this.buffer.length) {
      if (!this.framing) {
        const first = this.buffer[0];
        if (first === 67 || first === 99) this.framing = 'content-length';
        else this.framing = 'ndjson';
      }
      if (this.framing === 'ndjson') {
        const newline = this.buffer.indexOf(10);
        if (newline < 0) return;
        const line = this.buffer.subarray(0, newline);
        this.buffer = this.buffer.subarray(newline + 1);
        if (line.toString('utf8').trim()) this.dispatch(line);
        continue;
      }
      const separator = this.buffer.indexOf('\r\n\r\n');
      if (separator < 0) return;
      const header = this.buffer.subarray(0, separator).toString('ascii');
      const match = /^Content-Length:\s*(\d+)\s*$/im.exec(header);
      if (!match) {
        this.report(new Error('Missing Content-Length header'));
        this.buffer = this.buffer.subarray(separator + 4);
        continue;
      }
      const length = Number(match[1]);
      const start = separator + 4;
      if (this.buffer.length < start + length) return;
      const body = this.buffer.subarray(start, start + length);
      this.buffer = this.buffer.subarray(start + length);
      this.dispatch(body);
    }
  }

  send(message) {
    if (this.closed) throw new Error('MCP transport is closed');
    const body = Buffer.from(JSON.stringify(message), 'utf8');
    if (this.framing === 'content-length') {
      this.output.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]));
    } else this.output.write(Buffer.concat([body, Buffer.from('\n')]));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.input.off('data', this.handleData);
    this.input.off('end', this.handleClose);
    this.input.off('close', this.handleClose);
    this.input.off('error', this.handleError);
    this.emit('close');
  }
}
