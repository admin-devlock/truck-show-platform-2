import test from 'node:test';
import assert from 'node:assert/strict';
import {prepareVisibilityRepair, MAP_ID, LEVEL_ID} from '../scripts/repair_mezzanine_visibility.mjs';

const fixture=()=>({
  id:MAP_ID,
  document:{title:'All Levels – Working Plans'},
  levels:{[LEVEL_ID]:{name:'Mezzanine',status:'ready',sourceFile:'old.dwg',boothCount:49,thumbSvg:'keep'}},
  render:{[LEVEL_ID]:{svg:'<svg/>',boothsJson:JSON.stringify({booths:Array.from({length:49},(_,i)=>({number:String(i)}))})}},
  meta:{booths:{assignments:{'1':{exhibitor:'Keep'}}}},
});
test('repair changes only visibility/error/source metadata and does not mutate backups',()=>{
  const good=fixture(),current=fixture();Object.assign(current.levels[LEVEL_ID],{status:'error',error:'Error: HTTP 413',sourceFile:'failed.dwg'});
  const copy=structuredClone(current), result=prepareVisibilityRepair(current,good);
  assert.deepEqual(result,good.levels[LEVEL_ID]);assert.deepEqual(current,copy);
});
test('repair refuses changed drawing, different error, wrong map or already-ready level',()=>{
  for(const alter of [d=>{d.render[LEVEL_ID].svg='changed';},d=>{d.levels[LEVEL_ID].error='Other';},d=>{d.id='different';},d=>{d.levels[LEVEL_ID].status='ready';}]){
    const good=fixture(),current=fixture();Object.assign(current.levels[LEVEL_ID],{status:'error',error:'Error: HTTP 413'});alter(current);
    assert.throws(()=>prepareVisibilityRepair(current,good));
  }
});
