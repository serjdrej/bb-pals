import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { currentSha } from '../watch-service.ts';

const bytes = readFileSync(new URL('../automation/bb-watch.mjs', import.meta.url));
assert.equal(hash('sha256', bytes), currentSha, 'Distributed watch script differs from the approved pilot SHA-256');
