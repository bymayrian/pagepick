'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { id } = require('../config/extension-identity.json');

function run(origin, message) {
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[path.join(__dirname,'../scripts/native-host.cjs'),origin]);
    const chunks=[]; child.stdout.on('data',c=>chunks.push(c));child.on('error',reject);
    child.on('close',()=>{try{const b=Buffer.concat(chunks);assert.equal(b.readUInt32LE(0),b.length-4);resolve(JSON.parse(b.subarray(4)));}catch(e){reject(e);}});
    child.stdin.on('error',()=>{});
    const body=Buffer.from(JSON.stringify(message));const len=Buffer.alloc(4);len.writeUInt32LE(body.length);
    child.stdin.end(Buffer.concat([len,body]));
  });
}
test('native bridge rejects unrecognized origin',async()=>{
  const r=await run('chrome-extension://other/',{action:'start'});assert.equal(r.ok,false);assert.match(r.error,/身份/);
});
test('native bridge cannot execute arbitrary commands',async()=>{
  const r=await run(`chrome-extension://${id}/`,{action:'exec',command:'anything'});assert.equal(r.ok,false);assert.match(r.error,/仅支持/);
});
