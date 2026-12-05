import test from 'node:test';
import assert from 'node:assert/strict';
import { signInErrorMessage } from '../src/utils/authErrors.js';

test('quota and transient failures are not reported as wrong passwords', () => {
  assert.match(signInErrorMessage({ status: 402 }), /kota/);
  assert.match(signInErrorMessage({ status: 429 }), /Çok fazla/);
  assert.match(signInErrorMessage({ status: 500, message: 'internal secret' }), /Giriş servisine/);
  assert.ok(!signInErrorMessage(new TypeError('Failed to fetch')).includes('parola hatalı'));
  assert.ok(!signInErrorMessage({ message: 'internal secret' }).includes('internal secret'));
  assert.equal(signInErrorMessage({ code: 'invalid_credentials' }), 'Kullanıcı adı veya parola hatalı.');
});
