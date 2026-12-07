// Local-only integration test of the exact production transaction implementation.
import assert from 'node:assert/strict';
import {initializeApp,deleteApp} from 'firebase/app';
import {getAuth,connectAuthEmulator,signInAnonymously} from 'firebase/auth';
import {getFirestore,connectFirestoreEmulator,doc,setDoc,getDocFromServer,getDocs,collection,updateDoc,deleteDoc,terminate} from 'firebase/firestore';
import {readReplacementBaseline,commitCadReplacement} from '../src/lib/cad-replacement.mjs';
assert.equal(process.env.FIRESTORE_EMULATOR_HOST,'127.0.0.1:8088','Local emulator only');
const app=initializeApp({projectId:'demo-truckshow',apiKey:'demo-only'}),auth=getAuth(app),db=getFirestore(app);
connectAuthEmulator(auth,'http://127.0.0.1:9098',{disableWarnings:true});connectFirestoreEmulator(db,'127.0.0.1',8088);
const mapId='cad-replacement-test',levelId='floor';
const map=doc(db,'maps',mapId),level=doc(db,'maps',mapId,'levels',levelId),render=doc(db,'maps',mapId,'render',levelId),meta=doc(db,'maps',mapId,'meta','booths');
const read=async ref=>(await getDocFromServer(ref)).data();
const events=async()=>(await getDocs(collection(db,'activity'))).docs.map(d=>d.data()).filter(e=>e.mapId===mapId);
try{
 const {user}=await signInAnonymously(auth);const ctx={schemaVersion:2,authUid:user.uid,actor:{uid:user.uid,name:'Local test',isGuest:true}};
 const oldLevel={name:'Floor',order:0,status:'ready',sourceFile:'old.dwg',svgUrl:null,thumbSvg:'old-thumb',boothCount:1};
 const oldRender={svg:'<svg/>',boothsJson:'{"booths":[{"number":"1"}]}',viewBox:[100,100]};
 const assignments={assignments:{'1':{exhibitor:'Keep exhibitor',statusIdsByType:{status:'signed'}}},statusTypes:[{id:'status',name:'Status',statuses:[{id:'signed',name:'Signed',color:'#123456'}]}],splits:{}};
 await setDoc(map,{title:'Local only',ownerId:user.uid,status:'ready'});await setDoc(level,oldLevel);await setDoc(render,oldRender);await setDoc(meta,assignments);
 const converted={render:{...oldRender,svg:'<svg><path d="M0 0 L10 10"/></svg>'},thumbSvg:'new-thumb',boothCount:1};
 let baseline=await readReplacementBaseline(db,mapId,levelId);
 // A rejected audit write must roll back drawing and level metadata together.
 await assert.rejects(commitCadReplacement(db,mapId,levelId,baseline,converted,'new.dwg',{...ctx,authUid:'wrong-user'}));
 assert.deepEqual(await read(level),oldLevel);assert.deepEqual(await read(render),oldRender);assert.equal((await events()).length,0);
 // Another user's drawing or level edit must not be overwritten by stale conversion.
 await updateDoc(render,{svg:'<svg><text>Newer drawing</text></svg>'});
 await assert.rejects(commitCadReplacement(db,mapId,levelId,baseline,converted,'new.dwg',ctx),/changed while/);
 assert.match((await read(render)).svg,/Newer drawing/);
 baseline=await readReplacementBaseline(db,mapId,levelId);await updateDoc(level,{name:'Renamed by colleague'});
 await assert.rejects(commitCadReplacement(db,mapId,levelId,baseline,converted,'new.dwg',ctx),/changed while/);
 // Even an errored level retains its old render until a fully successful commit.
 await updateDoc(level,{status:'error',error:'Error: HTTP 413'});baseline=await readReplacementBaseline(db,mapId,levelId);
 await updateDoc(meta,{'assignments.1.exhibitor':'Concurrent exhibitor edit'});
 await commitCadReplacement(db,mapId,levelId,baseline,converted,'new.dwg',ctx);
 const saved=await read(level);assert.equal(saved.status,'ready');assert.equal(saved.error,undefined);assert.equal(saved.name,'Renamed by colleague');assert.equal(saved.sourceFile,'new.dwg');
 assert.deepEqual(await read(render),converted.render);
 assert.deepEqual(await read(meta),{...assignments,assignments:{'1':{...assignments.assignments['1'],exhibitor:'Concurrent exhibitor edit'}}});
 assert.equal((await events()).length,1);
 // A second conversion started from the same baseline must fail, not clobber the first.
 await assert.rejects(commitCadReplacement(db,mapId,levelId,baseline,converted,'stale.dwg',ctx),/changed while/);
 baseline=await readReplacementBaseline(db,mapId,levelId);await deleteDoc(level);
 await assert.rejects(commitCadReplacement(db,mapId,levelId,baseline,converted,'deleted.dwg',ctx),/changed while/);
 assert.equal((await getDocFromServer(level)).exists(),false);
 // Legacy main level is promoted only on success, with bundled SVG URL cleared.
 await updateDoc(map,{svgUrl:'/sample.svg',sourceFile:'sample.dwg'});
 const legacy=await readReplacementBaseline(db,mapId,'main');
 await commitCadReplacement(db,mapId,'main',legacy,converted,'legacy-replacement.dwg',ctx);
 const promoted=await read(doc(db,'maps',mapId,'levels','main'));assert.equal(promoted.svgUrl,null);assert.equal(promoted.status,'ready');
 console.log('PASS: CAD replacement atomic rollback, stale-write protection, deleted-level protection, retained assignments/colours, legacy promotion and audit. No production writes.');
}finally{await terminate(db);await deleteApp(app);}
