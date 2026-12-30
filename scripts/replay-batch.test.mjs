import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runReplayBatch } from './run-device-replay.mjs';
import { sensitiveReplayErrorCode } from './sensitive-replay.mjs';

test('a lost device or shared lease stops the batch but a failed product assertion stays local', async () => {
  for (const [code, count] of [
    ['DEVICE_BUSY', 1],
    ['SESSION_BUSY', 1],
    ['DEVICE_OFFLINE', 1],
    ['BLOCKED_BY_ENV', 1],
    ['ELEMENT_NOT_FOUND', 6],
    ['TIMEOUT', 6]
  ]) {
    const calls = [];
    const blocked = Object.assign(new Error('failed'), { stderr: JSON.stringify({ error: { code } }) });
    await assert.rejects(
      runReplayBatch(
        Array.from({ length: 6 }, (_, i) => i + '.ad'),
        async (file) => {
          calls.push(file);
          throw Object.assign(new Error('redacted'), {
            code: code === 'TIMEOUT' || code === 'ELEMENT_NOT_FOUND' ? code : sensitiveReplayErrorCode(blocked)
          });
        }
      ),
      (error) => {
        if (count === 1) assert.equal(error.code, code);
        else {
          assert.ok(error instanceof AggregateError);
          assert.equal(error.errors.length, count);
          for (const file of calls) assert.ok(error.message.includes(file));
        }
        return true;
      }
    );
    assert.equal(calls.length, count, code);
  }
});
