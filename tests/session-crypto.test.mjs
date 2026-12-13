import test from 'node:test'
import assert from 'node:assert/strict'
import { protectSessionText, unprotectSessionText } from '../src/session-crypto.mjs'
test('non-Windows storage preserves plaintext format',async()=>{const s='{"version":1}';assert.equal(await protectSessionText(s,{platform:'linux'}),s);assert.equal(await unprotectSessionText(s,{platform:'linux'}),s)})
test('Windows protection uses injected user-scoped round trip and version prefix',async()=>{const runner=async(op,text)=>op==='Protect'?Buffer.from(text).toString('base64'):Buffer.from(text,'base64').toString();const s='{"secret":"fixture"}';const p=await protectSessionText(s,{platform:'win32',runner});assert.notEqual(p,s);assert.equal(await unprotectSessionText('dpapi:v1:'+p,{platform:'win32',runner}),s)})
test('legacy plaintext migration remains readable',async()=>{assert.equal(await unprotectSessionText('{"version":1}',{platform:'win32'}),'{"version":1}')})
test('pre-abort is honored even for plaintext paths', async()=>{
  const controller=new AbortController();controller.abort();
  await assert.rejects(protectSessionText('fixture',{platform:'linux',signal:controller.signal}),{name:'AbortError'});
  await assert.rejects(unprotectSessionText('fixture',{platform:'win32',signal:controller.signal}),{name:'AbortError'});
})
test(process.platform==='win32' ? 'real DPAPI preserves multi-chunk Unicode and rejects damaged ciphertext' : 'native POSIX storage preserves multi-chunk Unicode without DPAPI', async()=>{
  const fixture=JSON.stringify({note:'测试é😀'.repeat(20000),email:'fixture@example.invalid'});
  const protectedText=await protectSessionText(fixture);
  if(process.platform==='win32') {
    assert.match(protectedText,/^[A-Za-z0-9+/]+={0,2}$/);
    assert.notEqual(protectedText,fixture);
    assert.equal(await unprotectSessionText('dpapi:v1:'+protectedText),fixture);
    await assert.rejects(unprotectSessionText('dpapi:v1:invalid-fixture'));
  } else {
    assert.equal(protectedText,fixture);
    assert.equal(await unprotectSessionText(protectedText),fixture);
  }
})
test(process.platform==='win32' ? 'real DPAPI runner bounds input and aborts child process' : 'native POSIX storage honors pre-cancellation and preserves large plaintext', async()=>{
  const large='x'.repeat(1024*1024+1);
  const controller=new AbortController();
  if(process.platform==='win32') {
    await assert.rejects(protectSessionText(large),/input exceeded/);
    const pending=protectSessionText('fixture',{signal:controller.signal});
    controller.abort();
    await assert.rejects(pending,{name:'AbortError'});
  } else {
    assert.equal(await protectSessionText(large),large);
    controller.abort();
    await assert.rejects(protectSessionText('fixture',{signal:controller.signal}),{name:'AbortError'});
    await assert.rejects(unprotectSessionText('fixture',{signal:controller.signal}),{name:'AbortError'});
  }
})
