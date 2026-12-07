import { collection, doc, getDocFromServer, runTransaction, serverTimestamp, deleteField } from 'firebase/firestore';

const stable = value => value === null || typeof value !== 'object' ? JSON.stringify(value)
  : Array.isArray(value) ? `[${value.map(stable).join(',')}]`
  : `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;

/** Prepare everything before publishing anything. Failure must never flag the old level as broken. */
export async function replaceCadSafely({ readBaseline, backup, convert, commit }) {
  const baseline = await readBaseline();
  await backup(); // must persist and read back successfully before attempting replacement
  const converted = await convert();
  validateReplacement(converted);
  await commit(baseline, converted);
}

export function validateReplacement(converted) {
  let data;
  try { data = JSON.parse(converted?.render?.boothsJson); } catch { /* fail closed below */ }
  if (typeof converted?.render?.svg !== 'string' || !/<svg\b/i.test(converted.render.svg)
      || !Array.isArray(data?.booths) || !data.booths.length) {
    throw new Error('The replacement drawing is empty or incomplete. The existing floorplan has not been changed.');
  }
}

export function conversionError(status, detail) {
  if (status === 413) return 'The CAD upload exceeds the server’s size limit. Try a smaller DWG or have it converted offline.';
  return typeof detail === 'string' && detail ? detail : `Conversion failed (HTTP ${status}).`;
}

/** @param {import('firebase/firestore').Firestore} db */
export async function readReplacementBaseline(db, mapId, levelId) {
  const [map, level, render] = await Promise.all([
    doc(db, 'maps', mapId), doc(db, 'maps', mapId, 'levels', levelId), doc(db, 'maps', mapId, 'render', levelId),
  ].map(ref => getDocFromServer(ref)));
  if (!map.exists() || (!level.exists() && levelId !== 'main')) throw new Error('This level no longer exists. Refresh the map.');
  return { map: map.data(), level: level.exists() ? level.data() : null, render: render.exists() ? render.data() : null };
}

/** Atomically publish render + metadata + audit; never write the assignment document.
 * @param {import('firebase/firestore').Firestore} db
 */
export async function commitCadReplacement(db, mapId, levelId, baseline, converted, sourceFile, context) {
  validateReplacement(converted);
  const mapRef = doc(db, 'maps', mapId), levelRef = doc(db, 'maps', mapId, 'levels', levelId);
  const renderRef = doc(db, 'maps', mapId, 'render', levelId), eventRef = doc(collection(db, 'activity'));
  await runTransaction(db, async tx => {
    const [map, level, render] = await Promise.all([mapRef, levelRef, renderRef].map(ref => tx.get(ref)));
    const currentLevel = level.exists() ? level.data() : null, currentRender = render.exists() ? render.data() : null;
    if (!map.exists() || stable(currentLevel) !== stable(baseline.level) || stable(currentRender) !== stable(baseline.render)
        || (!level.exists() && stable(map.data()) !== stable(baseline.map))) {
      throw new Error('This level changed while the CAD was converting. Nothing was replaced. Refresh and try again.');
    }
    const patch = { sourceFile, status: 'ready', svgUrl: null, thumbSvg: converted.thumbSvg,
      boothCount: converted.boothCount, error: deleteField() };
    if (level.exists()) tx.update(levelRef, patch);
    else tx.set(levelRef, { name: 'Level 1', order: 0, ...patch }, { merge: true });
    tx.set(renderRef, converted.render);
    tx.update(mapRef, { updatedAt: serverTimestamp() });
    tx.set(eventRef, { ...context, eventType: 'mutation', action: 'Replace level CAD', mapId,
      metadata: { mapId, levelId, sourceFile, previousSourceFile: baseline.level?.sourceFile ?? baseline.map.sourceFile ?? null },
      createdAt: serverTimestamp() });
  });
}
