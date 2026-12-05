import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveBrowserTimezone, timezoneOptions } from '../timezone.ts';

function patchIntl(key, value, run) {
  const original = Object.getOwnPropertyDescriptor(Intl, key);
  Object.defineProperty(Intl, key, { ...original, value });
  try {
    run();
  } finally {
    Object.defineProperty(Intl, key, original);
  }
}

test('browser timezone resolution falls back to UTC when Intl fails', () => {
  patchIntl('DateTimeFormat', function BrokenDateTimeFormat() { throw new Error('unsupported'); }, () => {
    assert.equal(resolveBrowserTimezone(), 'UTC');
  });
});

test('timezone options survive missing or failing supportedValuesOf and deduplicate UTC/browser zone', () => {
  for (const value of [undefined, () => { throw new Error('unsupported'); }]) {
    patchIntl('supportedValuesOf', value, () => {
      assert.deepEqual(timezoneOptions('UTC'), ['UTC']);
      assert.deepEqual(timezoneOptions('Europe/Moscow'), ['Europe/Moscow', 'UTC']);
    });
  }
  patchIntl('supportedValuesOf', () => ['Europe/Moscow', 'UTC', 'Europe/Moscow', 'Asia/Tokyo'], () => {
    assert.deepEqual(timezoneOptions('Europe/Moscow'), ['Asia/Tokyo', 'Europe/Moscow', 'UTC']);
  });
});
