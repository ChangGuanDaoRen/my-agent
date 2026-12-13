// M1 回归：请求体按字节收集，多字节中文被分片切开也不能出 U+FFFD。
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readBody } from '../server/api.mjs';

function fakeRequest(pieces) {
  const req = new EventEmitter();
  req.destroy = () => {};
  setImmediate(() => {
    for (const piece of pieces) req.emit('data', piece);
    req.emit('end');
  });
  return req;
}

test('readBody：中文 JSON 按字节分片仍完整', async () => {
  const raw = Buffer.from(JSON.stringify({ text: '现在手机端界面适配就是一坨屎，而且连接得还很慢。' }), 'utf8');
  // 故意在汉字中间切三刀
  const pieces = [raw.subarray(0, 5), raw.subarray(5, 17), raw.subarray(17, 40), raw.subarray(40)];
  const body = await readBody(fakeRequest(pieces));
  assert.equal(body.text, '现在手机端界面适配就是一坨屎，而且连接得还很慢。');
  assert.ok(!body.text.includes('\uFFFD'));
});

test('readBody：超过上限后不再累积，并带 __tooLarge 标记', async () => {
  const raw = Buffer.from(JSON.stringify({ text: 'x'.repeat(100) }), 'utf8');
  const body = await readBody(fakeRequest([raw]), 10);
  // 以前返回空 {}，上传超限时面板会报「dataURL 格式不对」——和真实原因无关。
  assert.equal(body.__tooLarge, true);
  assert.equal(body.text, undefined);
});
