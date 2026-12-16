import assert from 'node:assert/strict';
import test from 'node:test';
import { redact } from '../skills/bugbash/scripts/testdino.mjs';

const hidden = [
  ['known value', 'typed hunter2-long here', ['hunter2-long']],
  ['known value, url encoded', 'q=a%26b%3Dsecret', ['a&b=secret']],
  ['JSON password', '{"user":"a","password":"hunter2-long"}'],
  ['JSON access token', '{"accessToken":"hunter2-long"}'],
  ['JSON inside JSON', '{"body":"{\\"password\\":\\"hunter2-long\\"}"}'],
  ['form body', 'user=a&password=hunter2-long&x=1'],
  ['OAuth code in a URL', 'https://a.test/cb?code=hunter2-long&state=1'],
  ['bearer header', 'Authorization: Bearer hunter2-long-token'],
  ['JWT', 'x eyJhbGciOiJI.hunter2-long.abc y'],
  ['TestDino token', 'td_pat_hunter2-long'],
  ['said in chat', 'the password is hunter2-long'],
  ['pasted after an email', 'credentials qa+demo@example.com hunter2-long^ use chrome'],
];
for (const [name, text, secrets] of hidden) {
  test(`hides: ${name}`, () => assert.doesNotMatch(redact(text, secrets), /hunter2|a%26b/));
}

for (const text of ['{"total":9,"code":"SAVE10"}', 'GET /api/cart 200', 'https://a.test/list?page=2&sort=name', 'Reset your password from settings', 'Invite qa@example.com to the project']) {
  test(`keeps: ${text}`, () => assert.equal(redact(text), text));
}
