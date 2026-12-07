// Firestore + Storage helpers for "maps" (a map == a collaborative doc).
import {
  collection,
  doc,
  addDoc,
  getDoc,
  getDocs,
  setDoc,
  deleteDoc,
  onSnapshot,
  query,
  orderBy,
  serverTimestamp,
  updateDoc,
  deleteField,
  runTransaction,
  writeBatch,
  type Timestamp,
} from "firebase/firestore";
import { auth, db } from "./firebase";
import type { Identity } from "./auth";
import {
  matchBoothsByPosition,
  findDuplicateBoothNumbers,
  transferNumberedData,
  type MatchBooth,
  type RemapResult,
  type TransferConflict,
} from "./remap";
import { activeStatusTypeIds as normalizeActiveStatusTypeIds } from "./statuses";
import { auditAction } from "./activity";
import { getAuditContext } from "./audit-context";
import type { BoothEdit } from "./booth-edit";
import { commitAuditedBoothEdit } from "./audited-booth-store.mjs";
import { replaceCadSafely, readReplacementBaseline, commitCadReplacement, conversionError } from "./cad-replacement.mjs";

export type MapStatus = "processing" | "ready" | "error";

export type MapDoc = {
  id: string;
  title: string;
  ownerId: string;
  ownerName: string;
  ownerPhoto: string | null;
  status: MapStatus;
  svgUrl: string | null; // where the rendered floorplan SVG lives (bundled sample only)
  thumbSvg: string | null; // small inline SVG thumbnail for the dashboard card
  sourceFile: string | null; // original CAD filename
  boothCount: number | null;
  createdAt: Timestamp | null;
  updatedAt: Timestamp | null;
};

const mapsCol = collection(db, "maps");

/** Firestore create rules compare ownerId with the authenticated Firebase UID. Guest
 * personas intentionally use a separate per-tab display id, so user.uid is not always
 * the credential UID that the rules require. */
function authenticatedOwnerId(): string {
  const uid = auth.currentUser?.uid;
  if (!uid) throw new Error("You need to sign in again before creating a map.");
  return uid;
}

/** Live-subscribe to all maps, newest first. Returns an unsubscribe fn. */
export function subscribeMaps(cb: (maps: MapDoc[]) => void) {
  const q = query(mapsCol, orderBy("updatedAt", "desc"));
  return onSnapshot(q, (snap) => {
    cb(snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<MapDoc, "id">) })));
  });
}

/** Live-subscribe to a single map doc. */
export function subscribeMap(id: string, cb: (m: MapDoc | null) => void) {
  return onSnapshot(doc(db, "maps", id), (snap) => {
    cb(snap.exists() ? ({ id: snap.id, ...(snap.data() as Omit<MapDoc, "id">) }) : null);
  });
}

export async function getMap(id: string): Promise<MapDoc | null> {
  const snap = await getDoc(doc(db, "maps", id));
  return snap.exists() ? ({ id: snap.id, ...(snap.data() as Omit<MapDoc, "id">) }) : null;
}

/** Create a map that points at an already-rendered SVG (e.g. the bundled sample). */
export async function createMapFromSvg(
  user: Identity,
  title: string,
  svgUrl: string,
  boothCount: number | null = null,
): Promise<string> {
  const docRef = await addDoc(mapsCol, {
    title,
    ownerId: authenticatedOwnerId(),
    ownerName: user.name,
    ownerPhoto: user.photo,
    status: "ready" as MapStatus,
    svgUrl,
    thumbSvg: null,
    sourceFile: null,
    boothCount,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  auditAction("Create sample map", { mapId: docRef.id });
  return docRef.id;
}

export type MapRender = {
  svg: string;
  // Booth data is stored as a JSON string: Firestore rejects nested arrays, and each
  // booth has a polygon (array of [x,y] pairs). Parse when needed (click-to-inspect).
  boothsJson: string;
  viewBox: [number, number] | null;
};

/** Subscribe to a level's rendered floorplan (subdoc, to keep the main doc light). */
export function subscribeRender(id: string, levelId: string, cb: (r: MapRender | null) => void) {
  return onSnapshot(doc(db, "maps", id, "render", levelId), (snap) => {
    cb(snap.exists() ? (snap.data() as MapRender) : null);
  });
}

/** One-shot read of a level's booth records (parsed from its render doc). Empty for
 *  sample levels that render from svgUrl. Used to search/aggregate across all levels. */
export async function getRenderBooths(id: string, levelId: string): Promise<unknown[]> {
  const snap = await getDoc(doc(db, "maps", id, "render", levelId));
  if (!snap.exists()) return [];
  try {
    return (JSON.parse((snap.data() as MapRender).boothsJson).booths as unknown[]) ?? [];
  } catch {
    return [];
  }
}

/**
 * Create a map by uploading a CAD file and converting it server-side.
 *
 * Flow: create the doc (processing) → POST the file to /api/convert, which runs the
 * libredwg→JSON→SVG pipeline on the host → store the rendered SVG + booth data in a
 * render subdoc and flip the map to "ready". On failure the map is marked "error".
 */
export async function createMapFromUpload(
  user: Identity,
  title: string,
  file: File,
): Promise<string> {
  const docRef = await addDoc(mapsCol, {
    title,
    ownerId: authenticatedOwnerId(),
    ownerName: user.name,
    ownerPhoto: user.photo,
    status: "processing" as MapStatus,
    svgUrl: null,
    thumbSvg: null,
    sourceFile: file.name,
    boothCount: null,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  // Convert in the background so the caller can navigate straight to the map; the
  // viewer subscribes to the doc and flips from "Converting…" to the floorplan live.
  void convertAndStore(docRef.id, file);
  auditAction("Create map from CAD", { mapId: docRef.id });
  return docRef.id;
}

async function convertAndStore(id: string, file: File) {
  try {
    const converted = await convertCadFile(file);

    await setDoc(doc(db, "maps", id, "render", "main"), {
      ...converted.render,
    });
    await updateDoc(doc(db, "maps", id), {
      status: "ready" as MapStatus,
      thumbSvg: converted.thumbSvg,
      boothCount: converted.boothCount,
      updatedAt: serverTimestamp(),
    });
  } catch (e) {
    await updateDoc(doc(db, "maps", id), {
      status: "error" as MapStatus,
      error: String(e),
      updatedAt: serverTimestamp(),
    }).catch(() => {});
  }
}

export async function renameMap(id: string, title: string) {
  await updateDoc(doc(db, "maps", id), { title, updatedAt: serverTimestamp() });
  auditAction("Rename map", { mapId: id });
}

/** Delete a map and all its subdocs (levels, renders, meta). Presence docs expire. */
export async function deleteMap(id: string) {
  // Per-level renders + level docs.
  const levels = await getDocs(collection(db, "maps", id, "levels")).catch(() => null);
  if (levels) {
    for (const d of levels.docs) {
      await deleteDoc(doc(db, "maps", id, "render", d.id)).catch(() => {});
      await deleteDoc(doc(db, "maps", id, "meta", `level_${d.id}`)).catch(() => {});
      await deleteDoc(d.ref).catch(() => {});
    }
  }
  // The default level's render + booth meta + shared search state.
  await deleteDoc(doc(db, "maps", id, "render", DEFAULT_LEVEL_ID)).catch(() => {});
  await deleteDoc(boothMeta(id)).catch(() => {});
  await deleteDoc(doc(db, "maps", id, "meta", "search")).catch(() => {});
  await deleteDoc(doc(db, "maps", id));
  auditAction("Delete map", { mapId: id });
}

// ---------------------------------------------------------------------------
// Booth management: exhibitor names + statuses, assigned per booth.
//
// All of it lives in one collaborative doc `maps/{id}/meta/booths` (live-synced;
// any collaborator can edit). Assignments are keyed by booth NUMBER (string) — the
// stable identity that survives a CAD re-import, so relabelled/re-rendered maps keep
// their data where numbers match.
// ---------------------------------------------------------------------------
export type BoothStatus = { id: string; name: string; color: string };
export type StatusType = { id: string; name: string; statuses: BoothStatus[] };
export type BoothAssignment = {
  exhibitor?: string;
  /** Legacy single-status field. Kept readable so existing maps need no migration. */
  statusId?: string | null;
  /** One independently selected status per status type. Null explicitly clears a
   * legacy status for that type without rewriting historical data. */
  statusIdsByType?: Record<string, string | null>;
  // What the small metric line on the booth's map label shows: its area (default)
  // or its width × depth. Absent = "area".
  labelMode?: "area" | "dims";
};

// Adaptability: a booth can be split in half in-app (e.g. it was subdivided after the
// CAD was drawn). A split replaces the source booth with two independently-assignable
// parts; it's reversible. Stored per-level alongside assignments, keyed by source number.
export type SplitPart = {
  number: string;
  polygon: number[]; // FLAT [x0,y0,x1,y1,...] — Firestore rejects nested arrays
  centroid: [number, number];
  width_m: number | null;
  depth_m: number | null;
  area_m2: number | null;
};
export type BoothSplit = { parts: SplitPart[] };

export type BoothData = {
  assignments: Record<string, BoothAssignment>;
  statusTypes: StatusType[];
  activeStatusTypeIds: string[];
  /** Legacy visibility field retained in backups and writes for old clients. */
  activeStatusTypeId: string | null;
  splits: Record<string, BoothSplit>;
};

// Status types AND booth assignments (exhibitor + status) are MAP-WIDE: one exhibitor
// and one status per type per booth NUMBER across the whole map (numbers are unique across the
// levels), so search / filtering / counts all span every level. It all lives in the
// single collaborative doc `maps/{id}/meta/booths`.
const boothMeta = (id: string) => doc(db, "maps", id, "meta", "booths");
export const DEFAULT_LEVEL_ID = "main";

/** Subscribe to the map-wide assignments + splits + status types. */
export function subscribeBoothData(id: string, cb: (d: BoothData) => void) {
  return onSnapshot(boothMeta(id), (snap) => {
    const d = (snap.data() as Partial<BoothData>) || {};
    const statusTypes = d.statusTypes ?? [];
    const activeIds = normalizeActiveStatusTypeIds(d, statusTypes);
    cb({
      assignments: d.assignments ?? {},
      statusTypes,
      activeStatusTypeIds: activeIds,
      activeStatusTypeId: activeIds[0] ?? null,
      splits: d.splits ?? {},
    });
  });
}

/**
 * Split a booth into two halves. The source booth's existing assignment moves to the
 * first part. Parts are independently assignable thereafter. Reversible via unsplitBooth.
 */
export async function splitBooth(
  id: string,
  sourceNumber: string,
  parts: SplitPart[],
  currentAssignment?: BoothAssignment,
) {
  if (parts.length < 2) throw new Error("A split needs at least two parts.");
  if (new Set(parts.map((p) => p.number)).size !== parts.length)
    throw new Error("Split part numbers must differ.");
  const update: Record<string, unknown> = {
    [`splits.${sourceNumber}`]: { parts },
  };
  // Carry the source's exhibitor/status onto the first half so nothing is lost.
  if (
    currentAssignment &&
    (currentAssignment.exhibitor ||
      currentAssignment.statusId ||
      Object.keys(currentAssignment.statusIdsByType ?? {}).length)
  ) {
    update[`assignments.${parts[0].number}`] = {
      ...(currentAssignment.exhibitor ? { exhibitor: currentAssignment.exhibitor } : {}),
      ...(currentAssignment.statusId ? { statusId: currentAssignment.statusId } : {}),
      ...(currentAssignment.statusIdsByType
        ? { statusIdsByType: { ...currentAssignment.statusIdsByType } }
        : {}),
    };
  }
  await setDoc(boothMeta(id), {}, { merge: true }); // ensure doc exists
  await updateDoc(boothMeta(id), update);
  auditAction("Split booth", { mapId: id, boothNumber: sourceNumber });
}

/** Undo a split, restoring the original booth. */
export async function unsplitBooth(id: string, sourceNumber: string) {
  await updateDoc(boothMeta(id), { [`splits.${sourceNumber}`]: deleteField() });
  auditAction("Merge split booth", { mapId: id, boothNumber: sourceNumber });
}

export async function setBoothExhibitor(id: string, boothNumber: string, exhibitor: string) {
  await saveAuditedBoothEdit(id, { kind: "exhibitor", boothNumber, exhibitor });
}

async function saveAuditedBoothEdit(mapId: string, edit: BoothEdit) {
  const context = getAuditContext();
  try {
    await commitAuditedBoothEdit(db, mapId, edit, context);
  } catch (error) {
    // One diagnostic per failed user operation, never one per retry or keystroke.
    const code = typeof error === "object" && error && "code" in error ? String(error.code) : "validation-error";
    auditAction("Booth edit failed", { mapId, boothNumber: edit.boothNumber, field: edit.kind, code }, "error");
    throw error;
  }
}

export async function setBoothStatus(
  id: string,
  boothNumber: string,
  statusTypeId: string,
  statusId: string | null,
) {
  await saveAuditedBoothEdit(id, { kind: "status", boothNumber, statusTypeId, statusId });
}

/** Per-booth label metric: show area (m², the default) or width × depth on the map. */
export async function setBoothLabelMode(id: string, boothNumber: string, labelMode: "area" | "dims") {
  await setDoc(boothMeta(id), { assignments: { [boothNumber]: { labelMode } } }, { merge: true });
  auditAction("Change booth label mode", { mapId: id, boothNumber, labelMode });
}

/**
 * Flip a booth between "built" (shell) and "space_only". Unlike assignments, `kind`
 * lives in the level's CAD-derived render data, so this rewrites that level's
 * boothsJson — inside a transaction, so two collaborators toggling kinds at the same
 * time can't clobber each other's edit.
 */
export async function setBoothKind(
  id: string,
  levelId: string,
  boothNumber: string,
  kind: "built" | "space_only",
) {
  const ref = doc(db, "maps", id, "render", levelId);
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists()) throw new Error("This level has no floorplan data to edit.");
    const parsed = JSON.parse((snap.data() as MapRender).boothsJson);
    const b = (parsed.booths as { number?: string | null; kind?: string }[]).find(
      (x) => x.number === boothNumber,
    );
    if (!b) throw new Error(`Booth ${boothNumber} isn’t in this level’s data.`);
    if (b.kind === kind) return;
    b.kind = kind;
    tx.update(ref, { boothsJson: JSON.stringify(parsed) });
  });
  auditAction("Change booth type", { mapId: id, boothNumber, kind });
}

export async function saveStatusTypes(id: string, statusTypes: StatusType[]) {
  await setDoc(boothMeta(id), { statusTypes }, { merge: true });
  auditAction("Update status definitions", { mapId: id, statusTypeCount: statusTypes.length });
}

export async function setActiveStatusTypes(id: string, activeStatusTypeIds: string[]) {
  const uniqueIds = [...new Set(activeStatusTypeIds)];
  await setDoc(
    boothMeta(id),
    {
      activeStatusTypeIds: uniqueIds,
      // Keep an old client usable: it will display the highest-priority type.
      activeStatusTypeId: uniqueIds[0] ?? null,
    },
    { merge: true },
  );
}

// ---------------------------------------------------------------------------
// Collaborative search: the search query, view mode and open/closed state are shared,
// so a search one person runs shows up for everyone. (Navigation — which map and which
// level — stays per-user; matches are computed locally by each viewer for its level.)
// `by` is the uid of the last writer, so a client ignores the echo of its own writes.
// ---------------------------------------------------------------------------
export type BoothKindFilter = "built" | "space_only";
export type SearchState = {
  query: string;
  active: boolean;
  view: "list" | "map";
  statusFilter: string[]; // statusIds to include; empty = any status
  kindFilter: BoothKindFilter[]; // booth types to include; empty = both (shell + space)
  by: string;
};
const searchDoc = (id: string) => doc(db, "maps", id, "meta", "search");

export function subscribeSearch(id: string, cb: (s: SearchState) => void) {
  return onSnapshot(searchDoc(id), (snap) => {
    const d = (snap.data() as Partial<SearchState>) || {};
    cb({
      query: d.query ?? "",
      active: d.active ?? false,
      view: d.view ?? "list",
      statusFilter: Array.isArray(d.statusFilter) ? d.statusFilter : [],
      kindFilter: Array.isArray(d.kindFilter)
        ? (d.kindFilter.filter((k) => k === "built" || k === "space_only") as BoothKindFilter[])
        : [],
      by: d.by ?? "",
    });
  });
}

export async function setSearchState(
  id: string,
  by: string,
  patch: Partial<Omit<SearchState, "by">>,
) {
  await setDoc(searchDoc(id), { ...patch, by }, { merge: true }).catch(() => {});
}

/** One-shot read of the map-wide assignments + status types. */
export async function getBoothDataOnce(id: string): Promise<BoothData> {
  const snap = await getDoc(boothMeta(id));
  const d = (snap.data() as Partial<BoothData>) || {};
  const statusTypes = d.statusTypes ?? [];
  const activeIds = normalizeActiveStatusTypeIds(d, statusTypes);
  return {
    assignments: d.assignments ?? {},
    statusTypes,
    activeStatusTypeIds: activeIds,
    activeStatusTypeId: activeIds[0] ?? null,
    splits: d.splits ?? {},
  };
}

/**
 * Bulk-assign exhibitor names by booth number (e.g. from an imported list). Merges
 * into existing assignments, so a booth's status is preserved.
 */
export async function importExhibitors(id: string, mapping: Record<string, string>) {
  const assignments: Record<string, BoothAssignment> = {};
  for (const [num, name] of Object.entries(mapping)) {
    assignments[num] = { exhibitor: name.trim() };
  }
  if (Object.keys(assignments).length === 0) return;
  await setDoc(boothMeta(id), { assignments }, { merge: true });
  auditAction("Import exhibitors", { mapId: id, boothCount: Object.keys(assignments).length });
}

/**
 * Copy exhibitor assignments from another map into this one, keyed by booth number.
 * When `includeStatuses` is true the source's status-type definitions are copied too
 * (so the copied statusIds resolve) and each booth's status is carried over.
 */
export async function copyAssignmentsFromMap(
  targetId: string,
  sourceId: string,
  includeStatuses: boolean,
) {
  const source = await getBoothDataOnce(sourceId);
  const assignments: Record<string, BoothAssignment> = {};
  for (const [num, a] of Object.entries(source.assignments)) {
    const next: BoothAssignment = {};
    if (a.exhibitor?.trim()) next.exhibitor = a.exhibitor.trim();
    if (includeStatuses && a.statusId) next.statusId = a.statusId;
    if (includeStatuses && a.statusIdsByType)
      next.statusIdsByType = { ...a.statusIdsByType };
    if (Object.keys(next).length) assignments[num] = next;
  }
  await setDoc(boothMeta(targetId), { assignments }, { merge: true });
  if (includeStatuses) {
    await setDoc(
      boothMeta(targetId),
      {
        statusTypes: source.statusTypes,
        activeStatusTypeIds: source.activeStatusTypeIds,
        activeStatusTypeId: source.activeStatusTypeIds[0] ?? null,
      },
      { merge: true },
    );
  }
  auditAction("Copy booth assignments", {
    mapId: targetId,
    sourceMapId: sourceId,
    boothCount: Object.keys(assignments).length,
    includedStatuses: includeStatuses,
  });
  return Object.keys(assignments).length;
}

// ---------------------------------------------------------------------------
// Levels: a map can hold multiple CAD floorplans (e.g. Plaza / Mezzanine / Halls).
// Each level is a doc in `maps/{id}/levels/{levelId}` with its own render subdoc at
// `render/{levelId}`. Assignments are NOT per-level — they're map-wide in meta/booths
// (keyed by booth number, which is unique across levels; see subscribeBoothData above).
//
// Legacy maps (created before levels) have no `levels` docs; the viewer synthesizes a
// single default level from the map doc, whose render is `render/main`. Adding a level
// to such a map first "promotes" that default level into the subcollection.
// ---------------------------------------------------------------------------
export type Level = {
  id: string;
  name: string;
  sourceFile: string | null;
  svgUrl: string | null; // bundled sample only
  status: MapStatus;
  boothCount: number | null;
  thumbSvg: string | null;
  order: number;
  error?: string;
};

const levelsCol = (id: string) => collection(db, "maps", id, "levels");
const levelDoc = (id: string, levelId: string) => doc(db, "maps", id, "levels", levelId);
const newId = () => Math.random().toString(36).slice(2, 10);

/** Derive the synthesized default level from a map doc (for legacy single-level maps). */
function defaultLevelFromMap(map: MapDoc): Level {
  return {
    id: DEFAULT_LEVEL_ID,
    name: "Level 1",
    sourceFile: map.sourceFile ?? null,
    svgUrl: map.svgUrl ?? null,
    status: map.status ?? "ready",
    boothCount: map.boothCount ?? null,
    thumbSvg: map.thumbSvg ?? null,
    order: 0,
  };
}

/**
 * Subscribe to a map's levels. If the `levels` subcollection is empty, yields a single
 * synthesized default level derived from the map doc, so the viewer always has ≥1 level.
 */
export function subscribeLevels(map: MapDoc, cb: (levels: Level[]) => void) {
  return onSnapshot(query(levelsCol(map.id), orderBy("order", "asc")), (snap) => {
    if (snap.empty) {
      cb([defaultLevelFromMap(map)]);
      return;
    }
    cb(snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Level, "id">) })));
  });
}

export async function getLevelsOnce(map: MapDoc): Promise<Level[]> {
  const snap = await getDocs(query(levelsCol(map.id), orderBy("order", "asc")));
  if (snap.empty) return [defaultLevelFromMap(map)];
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Level, "id">) }));
}

/** Write the synthesized default level into the subcollection if it isn't there yet. */
async function promoteDefaultLevel(map: MapDoc) {
  const existing = await getDocs(levelsCol(map.id));
  if (!existing.empty) return;
  const lvl = defaultLevelFromMap(map);
  await setDoc(levelDoc(map.id, DEFAULT_LEVEL_ID), {
    name: lvl.name,
    sourceFile: lvl.sourceFile,
    svgUrl: lvl.svgUrl,
    status: lvl.status,
    boothCount: lvl.boothCount,
    thumbSvg: lvl.thumbSvg,
    order: 0,
  });
}

/** Add a new CAD level to a map and convert it in the background. */
export async function addLevel(map: MapDoc, name: string, file: File): Promise<string> {
  await promoteDefaultLevel(map); // ensure the original level is represented first
  const levels = await getDocs(levelsCol(map.id));
  const maxOrder = levels.docs.reduce((m, d) => Math.max(m, (d.data().order as number) ?? 0), 0);
  const levelId = newId();
  await setDoc(levelDoc(map.id, levelId), {
    name: name.trim() || file.name,
    sourceFile: file.name,
    svgUrl: null,
    status: "processing" as MapStatus,
    boothCount: null,
    thumbSvg: null,
    order: maxOrder + 1,
  });
  await updateDoc(doc(db, "maps", map.id), { updatedAt: serverTimestamp() });
  void convertAndStoreLevel(map.id, levelId, file);
  auditAction("Add map level", { mapId: map.id, levelId });
  return levelId;
}

/** Replace a level's CAD file (re-convert). Assignments survive (keyed by booth number). */
export async function replaceLevelCad(map: MapDoc, levelId: string, file: File) {
  const context = getAuditContext();
  await replaceCadSafely({
    readBaseline: () => readReplacementBaseline(db, map.id, levelId),
    backup: async () => saveRevisionSafetyBackup(map.id, await getMapBackup(map)),
    convert: () => convertCadFile(file),
    commit: (baseline: Awaited<ReturnType<typeof readReplacementBaseline>>, converted: ConvertedCad) =>
      commitCadReplacement(db, map.id, levelId, baseline, converted, file.name, context),
  });
}

async function convertAndStoreLevel(mapId: string, levelId: string, file: File) {
  try {
    const converted = await convertCadFile(file);
    await setDoc(doc(db, "maps", mapId, "render", levelId), {
      ...converted.render,
    });
    await updateDoc(levelDoc(mapId, levelId), {
      status: "ready" as MapStatus,
      thumbSvg: converted.thumbSvg,
      boothCount: converted.boothCount,
    });
    await updateDoc(doc(db, "maps", mapId), { updatedAt: serverTimestamp() });
  } catch (e) {
    await updateDoc(levelDoc(mapId, levelId), {
      status: "error" as MapStatus,
      error: String(e),
    }).catch(() => {});
  }
}

export async function renameLevel(mapId: string, levelId: string, name: string) {
  await updateDoc(levelDoc(mapId, levelId), { name });
  auditAction("Rename map level", { mapId, levelId });
}

// ---------------------------------------------------------------------------
// Backup & recovery: a map's entire state (levels, rendered SVGs, booth data,
// exhibitor assignments and statuses) serialized to a single self-contained JSON.
// Because the rendered SVG + booth records are embedded, a restore needs NO CAD file
// and NO re-conversion — it rebuilds the map directly. This is the "accessible fallback
// format" that survives a Firestore/website failure (also auto-saved to disk; see
// /api/backup), and the basis for recovery.
// ---------------------------------------------------------------------------
export type LevelBackup = {
  name: string;
  sourceFile: string | null;
  svgUrl: string | null;
  boothCount: number | null;
  thumbSvg: string | null;
  order: number;
  render: MapRender | null;
  // Legacy per-level backups carried these; assignments/splits are now map-wide (below).
  assignments?: Record<string, BoothAssignment>;
  splits?: Record<string, BoothSplit>;
};
export type MapBackup = {
  version: 1;
  exportedAt: string;
  title: string;
  statusTypes: StatusType[];
  activeStatusTypeId: string | null;
  activeStatusTypeIds?: string[];
  assignments: Record<string, BoothAssignment>; // map-wide, keyed by booth number
  splits: Record<string, BoothSplit>;
  levels: LevelBackup[];
};

export type ConvertedCad = {
  render: MapRender;
  thumbSvg: string | null;
  boothCount: number | null;
};

/** Convert a CAD upload without writing map state. Revision imports use this to show
 * a complete spatial-match preview before a new cloned map is created. */
export async function convertCadFile(file: File): Promise<ConvertedCad> {
  const form = new FormData();
  form.append("file", file);
  const response = await fetch("/api/convert", { method: "POST", body: form });
  if (!response.ok) {
    const { error } = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
    throw new Error(conversionError(response.status, error));
  }
  const { svg, thumbSvg, booths, boothCount } = await response.json();
  if (!svg || !booths || !Array.isArray(booths.booths)) {
    throw new Error("The converter returned an incomplete floorplan.");
  }
  return {
    render: {
      svg,
      boothsJson: JSON.stringify(booths),
      viewBox: Array.isArray(booths.viewBox) ? (booths.viewBox as [number, number]) : null,
    },
    thumbSvg: thumbSvg || null,
    boothCount: boothCount ?? booths.count ?? null,
  };
}

/** Read a map's complete state (all levels + renders + map-wide assignments + statuses). */
export async function getMapBackup(map: MapDoc): Promise<MapBackup> {
  const levels = await getLevelsOnce(map);
  const metaSnap = await getDoc(boothMeta(map.id));
  const meta = (metaSnap.data() as Partial<BoothData>) || {};
  const statusTypes = meta.statusTypes ?? [];
  const activeIds = normalizeActiveStatusTypeIds(meta, statusTypes);

  const levelBackups: LevelBackup[] = await Promise.all(
    levels.map(async (lvl) => {
      const renderSnap = await getDoc(doc(db, "maps", map.id, "render", lvl.id));
      return {
        name: lvl.name,
        sourceFile: lvl.sourceFile ?? null,
        svgUrl: lvl.svgUrl ?? null,
        boothCount: lvl.boothCount ?? null,
        thumbSvg: lvl.thumbSvg ?? null,
        order: lvl.order ?? 0,
        render: renderSnap.exists() ? (renderSnap.data() as MapRender) : null,
      };
    }),
  );

  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    title: map.title,
    statusTypes,
    activeStatusTypeIds: activeIds,
    activeStatusTypeId: activeIds[0] ?? null,
    assignments: meta.assignments ?? {},
    splits: meta.splits ?? {},
    levels: levelBackups.sort((a, b) => a.order - b.order),
  };
}

export type RevisionReport = {
  oldNumberedBooths: number;
  newNumberedBooths: number;
  matchedOldBooths: number;
  splitBooths: number;
  mergedBooths: number;
  unmatchedOld: string[];
  unmatchedNew: string[];
  assignmentsFound: number;
  assignmentsTransferred: number;
  populatedNewBooths: number;
  conflicts: TransferConflict[];
};

export type PreparedMapRevision = {
  sourceTitle: string;
  levelName: string;
  fileName: string;
  match: RemapResult;
  report: RevisionReport;
  /** Full cloned snapshot, held client-side until the user confirms creation. */
  backup: MapBackup;
};

const REVISION_BACKUP_DB = "truck-show-safety-backups";
const REVISION_BACKUP_STORE = "map-backups";

function openRevisionBackupDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("This browser does not support local safety backups."));
      return;
    }
    const request = indexedDB.open(REVISION_BACKUP_DB, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(REVISION_BACKUP_STORE)) {
        request.result.createObjectStore(REVISION_BACKUP_STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Could not open local backup storage."));
  });
}

/** Persist and read back the source snapshot before revision analysis. IndexedDB is
 * durable browser storage and works on serverless hosts such as Netlify, where the
 * function filesystem cannot be used as a persistent backup destination. */
async function saveRevisionSafetyBackup(mapId: string, backup: MapBackup): Promise<void> {
  const database = await openRevisionBackupDb();
  // A timestamped key preserves revision history. Never replace an earlier safety
  // snapshot merely because another revision is analyzed for the same source map.
  const backupKey = `${mapId}:${backup.exportedAt}`;
  const serialized = JSON.stringify(backup);
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(REVISION_BACKUP_STORE, "readwrite");
      transaction.objectStore(REVISION_BACKUP_STORE).put(
        { savedAt: new Date().toISOString(), backup },
        backupKey,
      );
      transaction.oncomplete = () => resolve();
      transaction.onerror = () =>
        reject(transaction.error ?? new Error("Could not save the local safety backup."));
      transaction.onabort = () =>
        reject(transaction.error ?? new Error("The local safety backup was cancelled."));
    });

    const saved = await new Promise<{ backup?: MapBackup } | undefined>((resolve, reject) => {
      const request = database
        .transaction(REVISION_BACKUP_STORE, "readonly")
        .objectStore(REVISION_BACKUP_STORE)
        .get(backupKey);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () =>
        reject(request.error ?? new Error("Could not verify the local safety backup."));
    });
    if (
      saved?.backup?.version !== 1 ||
      JSON.stringify(saved.backup) !== serialized
    ) {
      throw new Error("The local safety backup could not be verified.");
    }
  } finally {
    database.close();
  }
}

function parsedBooths(render: MapRender | null): MatchBooth[] {
  if (!render?.boothsJson) return [];
  const parsed = JSON.parse(render.boothsJson) as { booths?: MatchBooth[] };
  return Array.isArray(parsed.booths) ? parsed.booths : [];
}

function applyStoredSplitsForRemap(
  booths: MatchBooth[],
  splits: Record<string, BoothSplit>,
): MatchBooth[] {
  const splitPartNumbers = new Set(
    Object.values(splits).flatMap((split) => split.parts?.map((part) => part.number) ?? []),
  );
  return booths.flatMap((booth) => {
    // A split part can replace an orphan CAD label with the same number. Keep the
    // real split geometry and discard only that geometry-less duplicate.
    if (booth.number && !booth.polygon?.length && splitPartNumbers.has(booth.number)) return [];
    const split = booth.number ? splits[booth.number] : undefined;
    if (!split?.parts?.length) return [booth];
    return split.parts.map((part) => {
      const polygon: [number, number][] = [];
      for (let i = 0; i + 1 < part.polygon.length; i += 2) {
        polygon.push([part.polygon[i], part.polygon[i + 1]]);
      }
      return { number: part.number, centroid: part.centroid, polygon };
    });
  });
}

/** Analyze an updated CAD against one level of an existing map. The source snapshot is
 * saved and verified in durable browser storage first. This function never mutates the
 * source map and does not create the new map until the caller confirms the preview. */
export async function prepareMapRevision(
  sourceMap: MapDoc,
  sourceLevelId: string,
  file: File,
): Promise<PreparedMapRevision> {
  const levels = await getLevelsOnce(sourceMap);
  const levelIndex = levels.findIndex((level) => level.id === sourceLevelId);
  if (levelIndex < 0) throw new Error("The selected source level no longer exists.");

  const backup = await getMapBackup(sourceMap);
  await saveRevisionSafetyBackup(sourceMap.id, backup);

  const selected = backup.levels[levelIndex];
  if (!selected?.render) throw new Error("The selected level has no converted booth geometry.");
  const rawOldBooths = parsedBooths(selected.render);
  const oldBooths = applyStoredSplitsForRemap(rawOldBooths, backup.splits);
  const converted = await convertCadFile(file);
  const newBooths = parsedBooths(converted.render);
  const oldDuplicates = findDuplicateBoothNumbers(oldBooths);
  const newDuplicates = findDuplicateBoothNumbers(newBooths);
  if (oldDuplicates.length || newDuplicates.length) {
    const side = newDuplicates.length ? "new" : "old";
    const numbers = newDuplicates.length ? newDuplicates : oldDuplicates;
    throw new Error(
      `The ${side} level contains duplicate booth number${numbers.length === 1 ? "" : "s"} ` +
        `${numbers.slice(0, 5).join(", ")}. Position transfer would be ambiguous.`,
    );
  }
  const match = matchBoothsByPosition(oldBooths, newBooths);
  if (!match.stats.old || !match.stats.new) {
    throw new Error("Both the old and new level need numbered booth outlines for position matching.");
  }

  const rawOldNumbers = rawOldBooths.flatMap((booth) => (booth.number ? [booth.number] : []));
  const effectiveOldNumbers = oldBooths.flatMap((booth) => (booth.number ? [booth.number] : []));
  const oldLevelNumbers = new Set([...rawOldNumbers, ...effectiveOldNumbers]);
  const newNumbers = new Set(newBooths.flatMap((booth) => (booth.number ? [booth.number] : [])));

  // Assignments are currently map-wide, so a new number that already exists on another
  // level would make two physical booths share data. Refuse that ambiguous import.
  const otherLevelNumbers = new Set<string>();
  backup.levels.forEach((level, index) => {
    if (index === levelIndex) return;
    const effectiveBooths = applyStoredSplitsForRemap(parsedBooths(level.render), backup.splits);
    for (const booth of effectiveBooths) if (booth.number) otherLevelNumbers.add(booth.number);
  });
  const crossLevelCollisions = [...newNumbers].filter((number) => otherLevelNumbers.has(number));
  if (crossLevelCollisions.length) {
    throw new Error(
      `The new CAD reuses ${crossLevelCollisions.length} booth number(s) from another level ` +
        `(for example ${crossLevelCollisions.slice(0, 3).join(", ")}).`,
    );
  }

  const transferred = transferNumberedData(backup.assignments, oldLevelNumbers, match);
  backup.assignments = transferred.data;
  backup.splits = Object.fromEntries(
    Object.entries(backup.splits).filter(([number]) => !oldLevelNumbers.has(number)),
  );
  selected.sourceFile = file.name;
  selected.boothCount = converted.boothCount;
  selected.thumbSvg = converted.thumbSvg;
  selected.render = converted.render;

  return {
    sourceTitle: sourceMap.title,
    levelName: levels[levelIndex].name,
    fileName: file.name,
    match,
    report: {
      oldNumberedBooths: match.stats.old,
      newNumberedBooths: match.stats.new,
      matchedOldBooths: match.stats.matched,
      splitBooths: match.stats.split,
      mergedBooths: match.stats.merged,
      unmatchedOld: match.unmatched.map(({ number }) => number),
      unmatchedNew: match.unmatchedNew.map(({ number }) => number),
      assignmentsFound: transferred.sourceWithData,
      assignmentsTransferred: transferred.transferredSources,
      populatedNewBooths: transferred.populatedDestinations,
      conflicts: transferred.conflicts,
    },
    backup,
  };
}

/** Commit a confirmed revision preview as a completely new map. */
export async function createMapFromRevision(
  user: Identity,
  title: string,
  prepared: PreparedMapRevision,
): Promise<string> {
  const mapId = await restoreMap(
    user,
    prepared.backup,
    title.trim() || `${prepared.sourceTitle} (updated)`,
  );
  auditAction("Create map from updated CAD", { mapId });
  return mapId;
}

/** Rebuild a map from a backup JSON. Creates a fresh map doc + all levels/renders/data. */
export async function restoreMap(
  user: Identity,
  backup: MapBackup,
  titleOverride?: string,
): Promise<string> {
  if (!backup || backup.version !== 1 || !Array.isArray(backup.levels) || !backup.levels.length) {
    throw new Error("Not a valid map backup file.");
  }
  const first = backup.levels[0];
  const mapRef = doc(mapsCol);
  const mapId = mapRef.id;

  // Build the whole restore as one atomic commit. If any render/meta/level write is
  // rejected, no half-created map is left behind on the dashboard.
  const batch = writeBatch(db);
  batch.set(mapRef, {
    title: titleOverride ?? (backup.title ? `${backup.title} (restored)` : "Restored map"),
    ownerId: authenticatedOwnerId(),
    ownerName: user.name,
    ownerPhoto: user.photo,
    status: "ready" as MapStatus,
    svgUrl: first?.svgUrl ?? null,
    thumbSvg: first?.thumbSvg ?? null,
    sourceFile: first?.sourceFile ?? null,
    boothCount: first?.boothCount ?? null,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  // Map-wide status types + assignments + splits. (Old backups stored assignments/splits
  // per level; fold those in for backward compatibility.)
  const assignments: Record<string, BoothAssignment> = { ...(backup.assignments ?? {}) };
  const splits: Record<string, BoothSplit> = { ...(backup.splits ?? {}) };
  for (const lvl of backup.levels) {
    Object.assign(assignments, lvl.assignments ?? {});
    Object.assign(splits, lvl.splits ?? {});
  }
  batch.set(boothMeta(mapId), {
    statusTypes: backup.statusTypes ?? [],
    activeStatusTypeIds: normalizeActiveStatusTypeIds(backup, backup.statusTypes ?? []),
    activeStatusTypeId:
      normalizeActiveStatusTypeIds(backup, backup.statusTypes ?? [])[0] ?? null,
    assignments,
    splits,
  });

  // Levels (first becomes the default "main" level to match the storage convention).
  for (let i = 0; i < backup.levels.length; i++) {
    const lvl = backup.levels[i];
    const levelId = i === 0 ? DEFAULT_LEVEL_ID : newId();
    batch.set(levelDoc(mapId, levelId), {
      name: lvl.name,
      sourceFile: lvl.sourceFile ?? null,
      svgUrl: lvl.svgUrl ?? null,
      status: "ready" as MapStatus,
      boothCount: lvl.boothCount ?? null,
      thumbSvg: lvl.thumbSvg ?? null,
      order: lvl.order ?? i,
    });
    if (lvl.render) {
      batch.set(doc(db, "maps", mapId, "render", levelId), {
        svg: lvl.render.svg,
        boothsJson: lvl.render.boothsJson,
        viewBox: lvl.render.viewBox ?? null,
      });
    }
  }
  await batch.commit();
  return mapId;
}

/** Duplicate a map: a full deep copy (all levels, renders, assignments, statuses,
 *  splits) into a new "<title> (copy)" map. Returns the new map id. */
export async function duplicateMap(user: Identity, map: MapDoc): Promise<string> {
  const backup = await getMapBackup(map);
  const mapId = await restoreMap(user, backup, `${map.title} (copy)`);
  auditAction("Duplicate map", { mapId, sourceMapId: map.id });
  return mapId;
}

/** Remove a level (its render). Refuses to remove the last level. Map-wide assignments
 *  are keyed by booth number and left intact (harmless if the level is re-added). */
export async function removeLevel(map: MapDoc, levelId: string) {
  await promoteDefaultLevel(map);
  const levels = await getDocs(levelsCol(map.id));
  if (levels.size <= 1) throw new Error("A map must keep at least one level.");
  await deleteDoc(doc(db, "maps", map.id, "render", levelId)).catch(() => {});
  await deleteDoc(levelDoc(map.id, levelId));
  await updateDoc(doc(db, "maps", map.id), { updatedAt: serverTimestamp() });
  auditAction("Remove map level", { mapId: map.id, levelId });
}
