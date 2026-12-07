import test from 'node:test';
import assert from 'node:assert/strict';
import { replaceCadSafely, conversionError, validateReplacement } from '../src/lib/cad-replacement.mjs';

const valid = () => ({render: {svg:'<svg xmlns="http://www.w3.org/2000/svg"></svg>', boothsJson:JSON.stringify({booths:[{number:'1'}]})}, thumbSvg:null, boothCount:1});

test('replacement backs up and converts before its only publish step', async () => {
  const calls=[], baseline={old:true}, converted=valid();
  await replaceCadSafely({readBaseline:async()=>{calls.push('read');return baseline;},
    backup:async()=>calls.push('backup'), convert:async()=>{calls.push('convert');return converted;},
    commit:async(b,c)=>{assert.equal(b,baseline);assert.equal(c,converted);calls.push('commit');}});
  assert.deepEqual(calls,['read','backup','convert','commit']);
});

for (const failedStep of ['readBaseline','backup','convert']) {
  test(`${failedStep} failure never publishes or changes the existing level`, async () => {
    const before={status:'ready',render:valid().render,assignments:{'1':{exhibitor:'Keep me'}}};
    const state=structuredClone(before);let committed=false;
    const tasks={readBaseline:async()=>state,backup:async()=>{},convert:async()=>valid(),commit:async()=>{committed=true;state.status='error';}};
    tasks[failedStep]=async()=>{throw Error('simulated failure');};
    await assert.rejects(replaceCadSafely(tasks),/simulated failure/);
    assert.equal(committed,false);assert.deepEqual(state,before);
  });
}

test('incomplete and empty conversion responses cannot replace a good drawing', async () => {
  for (const converted of [null,{}, {render:{svg:'<svg/>',boothsJson:'bad'}}, {render:{svg:'<svg/>',boothsJson:'{"booths":[]}'}}]) {
    let committed=false;
    await assert.rejects(replaceCadSafely({readBaseline:async()=>({}),backup:async()=>{},convert:async()=>converted,commit:async()=>{committed=true;}}),/empty or incomplete/);
    assert.equal(committed,false);
  }
  assert.doesNotThrow(()=>validateReplacement(valid()));
});

test('HTTP 413 gets actionable text even for a non-JSON hosting response',()=>{
  assert.match(conversionError(413,'HTTP 413'),/size limit/);
  assert.match(conversionError(413,undefined),/smaller DWG/);
  assert.equal(conversionError(500,'Converter unavailable'),'Converter unavailable');
  assert.match(conversionError(502,undefined),/502/);
});

test('a failed atomic publish is propagated; no recovery write can hide the old map',async()=>{
  let commits=0;
  await assert.rejects(replaceCadSafely({readBaseline:async()=>({}),backup:async()=>{},convert:async()=>valid(),
    commit:async()=>{commits++;throw Error('permission-denied');}}),/permission-denied/);
  assert.equal(commits,1);
});
