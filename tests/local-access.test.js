'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { checkLocalAccess } = require('../lib/local-access');
const { id } = require('../config/extension-identity.json');

function check(headers, method = 'GET') {
  const res = { headers: {}, setHeader(k,v) { this.headers[k] = v; }, writeHead(status) { this.status = status; }, end(body) { this.body = body; } };
  const ok = checkLocalAccess({ headers, method, socket: { localPort: 5179 } }, res);
  return { ok, ...res };
}
test('known extension can submit captures while other sites and extensions cannot', () => {
  const headers = {host: '127.0.0.1:5179',origin:`chrome-extension://${id}`,'content-type':'application/json'};
  assert.equal(check(headers,'POST').ok,true);
  assert.equal(check({...headers,origin:'https://evil.example'},'POST').status,403);
  assert.equal(check({...headers,origin:'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'},'POST').status,403);
});
test('host validation rejects DNS rebinding and mismatched ports', () => {
  assert.equal(check({host:'download.attacker.example:5179'}).status,403);
  assert.equal(check({host:'127.0.0.1:5180'}).status,403);
  assert.equal(check({host:'127.0.0.1:5179'}).ok,true);
});
test('cross-site forms cannot create downloads, ordinary local navigation can open app', () => {
  assert.equal(check({host:'127.0.0.1:5179','content-type':'text/plain'},'POST').status,403);
  assert.equal(check({host:'127.0.0.1:5179','sec-fetch-site':'cross-site'}).status,403);
  assert.equal(check({host:'127.0.0.1:5179','sec-fetch-site':'none'}).ok,true);
});
test('preflight gets exact origin and never wildcard access', () => {
  const result=check({host:'127.0.0.1:5179',origin:`chrome-extension://${id}`},'OPTIONS');
  assert.equal(result.status,204);
  assert.equal(result.headers['Access-Control-Allow-Origin'],`chrome-extension://${id}`);
});
