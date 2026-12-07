// Metadata-only repair. Dry-run by default. Never restores old booth assignments.
// node --env-file=.env.local scripts/repair_mezzanine_visibility.mjs CURRENT_BACKUP GOOD_BACKUP [--apply]
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { initializeApp, deleteApp } from 'firebase/app';
import { getAuth, signInAnonymously } from 'firebase/auth';
import { getFirestore, doc, runTransaction, getDocFromServer, deleteField, serverTimestamp, terminate } from 'firebase/firestore';

export const MAP_ID = 'xDUYA9nxn7ThMmYcJXhZ';
export const LEVEL_ID = 'co4c2k9g';
const OPERATION = 'repair-mezzanine-413-2026-12-07';
export const stable = value => value === null || typeof value !== 'object' ? JSON.stringify(value)
  : Array.isArray(value) ? `[${value.map(stable).join(',')}]`
  : `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;

export function prepareVisibilityRepair(current, good) {
  assert.equal(current.id, MAP_ID);
  assert.equal(good.id, MAP_ID);
  assert.equal(current.document.title, 'All Levels – Working Plans');
  const level = current.levels[LEVEL_ID], previous = good.levels[LEVEL_ID];
  assert.equal(level.name, 'Mezzanine');
  assert.equal(level.status, 'error');
  assert.equal(level.error, 'Error: HTTP 413');
  assert.equal(previous.status, 'ready');
  assert.ok(previous.sourceFile && current.render[LEVEL_ID]?.svg);
  assert.equal(stable(current.render[LEVEL_ID]), stable(good.render[LEVEL_ID]), 'Drawing changed; do not repair blindly');
  assert.equal(JSON.parse(current.render[LEVEL_ID].boothsJson).booths.length, 49);
  const repaired = { ...level, status: 'ready', sourceFile: previous.sourceFile };
  delete repaired.error;
  return repaired;
}

async function verifiedBackup(directory) {
  const manifest = JSON.parse(await readFile(resolve(directory, 'manifest.json'), 'utf8'));
  assert.equal(manifest.projectId, 'truckshow-platform');
  let target;
  for (const entry of manifest.maps) {
    const bytes = await readFile(resolve(directory, entry.filename));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), entry.sha256, 'Backup checksum failed');
    if (entry.id === MAP_ID) target = { data: JSON.parse(bytes), sha256: entry.sha256 };
  }
  assert.ok(target, 'Map missing from backup');
  return target;
}

async function main() {
  const [currentDir, goodDir, ...flags] = process.argv.slice(2);
  assert.ok(currentDir && goodDir, 'Supply current and known-good backup directories');
  assert.ok(flags.every(f => f === '--apply'));
  const current = await verifiedBackup(currentDir), good = await verifiedBackup(goodDir);
  const repaired = prepareVisibilityRepair(current.data, good.data);
  const report = { operation: OPERATION, backupSha256: current.sha256,
    before: { status: current.data.levels[LEVEL_ID].status, sourceFile: current.data.levels[LEVEL_ID].sourceFile, error: current.data.levels[LEVEL_ID].error },
    after: { status: repaired.status, sourceFile: repaired.sourceFile },
    renderAndAssignmentsUntouched: true };
  console.log(JSON.stringify(report, null, 2));
  if (!flags.includes('--apply')) return;
  assert.equal(process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID, 'truckshow-platform');
  const app = initializeApp({ projectId: 'truckshow-platform', apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY });
  const db = getFirestore(app);
  try {
    const { user } = await signInAnonymously(getAuth(app));
    const levelRef = doc(db, 'maps', MAP_ID, 'levels', LEVEL_ID);
    const renderRef = doc(db, 'maps', MAP_ID, 'render', LEVEL_ID);
    const auditRef = doc(db, 'activity', OPERATION);
    await runTransaction(db, async tx => {
      const [level, render, audit, map] = await Promise.all([
        levelRef, renderRef, auditRef, doc(db, 'maps', MAP_ID),
      ].map(ref => tx.get(ref)));
      assert.ok(map.exists() && map.data().title === current.data.document.title);
      assert.ok(!audit.exists(), 'Repair already applied');
      assert.equal(stable(level.data()), stable(current.data.levels[LEVEL_ID]), 'Level changed since backup');
      assert.equal(stable(render.data()), stable(current.data.render[LEVEL_ID]), 'Drawing changed since backup');
      tx.update(levelRef, { status: 'ready', sourceFile: repaired.sourceFile, error: deleteField() });
      tx.set(auditRef, { authUid: user.uid, actor: { uid: user.uid, name: 'Authorized Mezzanine visibility repair', isGuest: true },
        schemaVersion: 2, eventType: 'mutation', action: 'Repair Mezzanine visibility', mapId: MAP_ID,
        createdAt: serverTimestamp(), clientAt: Date.now(),
        metadata: { levelId: LEVEL_ID, backupSha256: current.sha256, before: JSON.stringify(report.before), after: JSON.stringify(report.after) } });
    });
    const [level, render] = await Promise.all([levelRef, renderRef].map(ref => getDocFromServer(ref)));
    assert.equal(stable(level.data()), stable(repaired));
    assert.equal(stable(render.data()), stable(current.data.render[LEVEL_ID]));
    await writeFile(resolve(currentDir, 'mezzanine-repair-receipt.json'), JSON.stringify({ ...report, verifiedAt: new Date().toISOString() }, null, 2), { flag: 'wx' });
    console.log('APPLIED AND VERIFIED: only level status, source filename and error field changed, plus one audit event.');
  } finally { await terminate(db); await deleteApp(app); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
