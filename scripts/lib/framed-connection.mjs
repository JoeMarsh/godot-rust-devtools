import { EventEmitter } from "node:events";

const HEADER_SEPARATOR = Buffer.from("\r\n\r\n", "ascii");
const DEFAULT_MAX_MESSAGE_BYTES = 32 * 1024 * 1024;

export class ContentLengthReader extends EventEmitter {
  constructor({ maxMessageBytes = DEFAULT_MAX_MESSAGE_BYTES } = {}) {
    super();
    this.buffer = Buffer.alloc(0);
    this.maxMessageBytes = maxMessageBytes;
  }

  push(chunk) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.buffer = this.buffer.length === 0 ? bytes : Buffer.concat([this.buffer, bytes]);
    this.#drain();
  }

  #drain() {
    while (this.buffer.length > 0) {
      const headerEnd = this.buffer.indexOf(HEADER_SEPARATOR);
      if (headerEnd < 0) {
        if (this.buffer.length > 8192) {
          this.emit("error", new Error("Protocol header exceeded 8192 bytes"));
          this.buffer = Buffer.alloc(0);
        }
        return;
      }

      const header = this.buffer.subarray(0, headerEnd).toString("ascii");
      const match = /(?:^|\r\n)Content-Length:\s*(\d+)\s*(?:\r\n|$)/i.exec(header);
      if (!match) {
        this.emit("error", new Error("Protocol frame is missing Content-Length"));
        this.buffer = Buffer.alloc(0);
        return;
      }

      const contentLength = Number(match[1]);
      if (!Number.isSafeInteger(contentLength) || contentLength < 0 || contentLength > this.maxMessageBytes) {
        this.emit("error", new Error(`Invalid Content-Length: ${match[1]}`));
        this.buffer = Buffer.alloc(0);
        return;
      }

      const bodyStart = headerEnd + HEADER_SEPARATOR.length;
      const bodyEnd = bodyStart + contentLength;
      if (this.buffer.length < bodyEnd) return;

      const body = this.buffer.subarray(bodyStart, bodyEnd).toString("utf8");
      this.buffer = this.buffer.subarray(bodyEnd);
      try {
        this.emit("message", JSON.parse(body));
      } catch (error) {
        this.emit("error", new Error(`Invalid protocol JSON: ${error.message}`));
      }
    }
  }
}

export function encodeFramedMessage(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
  return Buffer.concat([header, body]);
}

export function writeFramedMessage(writable, message) {
  if (!writable || writable.destroyed || writable.writableEnded) {
    throw new Error("Protocol connection is not writable");
  }
  writable.write(encodeFramedMessage(message));
}
