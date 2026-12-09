'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { publicAddress, parsePublicUrl, resolvePublic, openPublic, createPublicProxy } = require('../lib/library-network');
const net = require('node:net');
const http = require('node:http');

test('SSRF: localhost, private, reserved and encoded IP targets are blocked', () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.0.1', '169.254.169.254', '100.64.0.1', '198.18.0.1', '203.0.113.1', '224.0.0.1', '0.0.0.0', '::1', '::ffff:127.0.0.1', 'fe80::1', 'fc00::1', '2001:db8::1', '2002:7f00:1::1', '2001::1', '3fff::1']) {
    assert.equal(publicAddress(address), false, address);
  }
  for (const address of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '2001:4860:4860::8888', '2606:4700:4700::1111']) assert.equal(publicAddress(address), true, address);
  for (const url of ['http://2130706433/', 'http://0x7f000001/', 'http://[::ffff:127.0.0.1]/', 'http://localhost/', 'http://service.local/', 'http://router.internal/', 'ftp://example.com/file', 'file:///etc/passwd', 'https://user:password@example.com/', 'https://example.com:8080/']) assert.throws(() => parsePublicUrl(url), undefined, url);
});

test('SSRF: all DNS answers must be public, and literal public IPs need no DNS', async () => {
  await assert.rejects(resolvePublic('https://example.com/a', async () => [{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }]), /内网|保留/);
  await assert.rejects(resolvePublic('https://example.com/a', async () => []), /内网|保留/);
  const result = await resolvePublic('https://1.1.1.1/a', async () => { throw new Error('unexpected lookup'); });
  assert.equal(result.address, '1.1.1.1');
});

test('SSRF: public request pins the checked IP and rejects a private redirect', async () => {
  let requests = 0;
  const requestImpl = (_url, options, callback) => {
    requests++;
    options.lookup('example.com', { all: true }, (error, answers) => {
      assert.equal(error, null);
      assert.deepEqual(answers, [{ address: '8.8.8.8', family: 4 }]);
    });
    const request = new EventEmitter();
    request.setTimeout = () => {};
    request.end = () => queueMicrotask(() => {
      const response = Readable.from([]);
      response.statusCode = 302;
      response.headers = { location: 'http://169.254.169.254/latest/meta-data/' };
      callback(response);
    });
    return request;
  };
  await assert.rejects(openPublic('https://example.com/file', { lookup: async () => [{ address: '8.8.8.8', family: 4 }], requestImpl }), /内网/);
  assert.equal(requests, 1);
});

test('SSRF: redirect DNS is checked again instead of trusting the first host', async () => {
  const lookedUp = [];
  const lookup = async hostname => {
    lookedUp.push(hostname);
    return [{ address: lookedUp.length === 1 ? '8.8.8.8' : '10.0.0.1', family: 4 }];
  };
  const requestImpl = (_url, _options, callback) => {
    const request = new EventEmitter(); request.setTimeout = () => {};
    request.end = () => queueMicrotask(() => {
      const response = Readable.from([]); response.statusCode = 302;
      response.headers = { location: 'https://redirect.example.com/private' }; callback(response);
    });
    return request;
  };
  await assert.rejects(openPublic('https://example.com/file', { lookup, requestImpl }), /内网/);
  assert.deepEqual(lookedUp, ['example.com', 'redirect.example.com']);
});

test('yt-dlp proxy blocks HTTP and CONNECT access to local network', async () => {
  const proxy = await createPublicProxy();
  try {
    const address = new URL(proxy.url);
    const status = await new Promise((resolve, reject) => {
      const req = http.request({ hostname: address.hostname, port: address.port, path: 'http://127.0.0.1:5179/api/library/status', method: 'GET' }, res => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject); req.end();
    });
    assert.equal(status, 403);
    const response = await new Promise((resolve, reject) => {
      const socket = net.connect({ host: address.hostname, port: address.port }, () => socket.write('CONNECT 127.0.0.1:443 HTTP/1.1\r\nHost: 127.0.0.1:443\r\n\r\n'));
      socket.on('data', chunk => { resolve(chunk.toString()); socket.destroy(); }); socket.on('error', reject);
    });
    assert.match(response, /403 Forbidden/);
  } finally { proxy.close(); }
});

test('connection failures try another validated public address', async () => {
  const attempted = [];
  const requestImpl = (_url, options, callback) => {
    options.lookup('example.com', {}, (_error, address) => attempted.push(address));
    const request = new EventEmitter(); request.setTimeout = () => {};
    request.end = () => queueMicrotask(() => {
      if (attempted.length === 1) return request.emit('error', new Error('ECONNREFUSED'));
      const response = Readable.from(['image']); response.statusCode = 200; response.headers = {};
      callback(response);
    });
    return request;
  };
  const response = await openPublic('https://example.com/file', { lookup: async () => [{ address: '8.8.8.8', family: 4 }, { address: '1.1.1.1', family: 4 }], requestImpl });
  assert.equal(response.statusCode, 200);
  response.destroy();
  assert.deepEqual(attempted, ['8.8.8.8', '1.1.1.1']);
});

test('connection establishment has a hard deadline before socket activity', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const requestImpl = () => {
    const request = new EventEmitter(); request.setTimeout = () => {};
    request.end = started;
    request.destroy = error => request.emit('error', error);
    return request;
  };
  const pending = openPublic('https://8.8.8.8/file', { requestImpl });
  await ready;
  const rejection = assert.rejects(pending, /超时/);
  t.mock.timers.tick(12000);
  await rejection;
});

test('DNS lookup has a hard deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = resolvePublic('https://example.com/file', () => new Promise(() => {}));
  const rejection = assert.rejects(pending, /解析超时/);
  t.mock.timers.tick(12000);
  await rejection;
});

test('TUN Fake-IP 198.18.0.0/15 and 2001:2::/48 are allowed for public domains but rejected as literal URL IPs', async () => {
  assert.throws(() => parsePublicUrl('https://198.18.0.45/media.jpg'), /内网/);
  assert.throws(() => parsePublicUrl('https://[2001:2::96]/media.jpg'), /内网/);
  const fakeResolved = await resolvePublic('https://www.youtube.com/watch?v=test', async () => [
    { address: '198.18.0.207', family: 4 },
    { address: '2001:2::96', family: 6 },
  ]);
  assert.equal(fakeResolved.address, '198.18.0.207');
  await assert.rejects(resolvePublic('https://pbs.twimg.com/media/test.jpg', async () => [{ address: '198.51.100.5', family: 4 }]), /内网|保留/);
});
