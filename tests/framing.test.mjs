import assert from "node:assert/strict";
import test from "node:test";
import { ContentLengthReader, encodeFramedMessage } from "../scripts/lib/framed-connection.mjs";

test("ContentLengthReader handles fragmented unicode frames", async () => {
  const reader = new ContentLengthReader();
  const expected = { text: "Galeón ⚓", value: 7 };
  const frame = encodeFramedMessage(expected);
  const message = new Promise((resolve, reject) => {
    reader.once("message", resolve);
    reader.once("error", reject);
  });

  reader.push(frame.subarray(0, 5));
  reader.push(frame.subarray(5, 19));
  reader.push(frame.subarray(19));
  assert.deepEqual(await message, expected);
});

test("ContentLengthReader drains adjacent frames", () => {
  const reader = new ContentLengthReader();
  const messages = [];
  reader.on("message", message => messages.push(message));
  reader.push(Buffer.concat([encodeFramedMessage({ id: 1 }), encodeFramedMessage({ id: 2 })]));
  assert.deepEqual(messages, [{ id: 1 }, { id: 2 }]);
});
