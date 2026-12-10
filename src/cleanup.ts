// Removes a preview track's Dune resources after its work has been merged and verified
// (docs/preview.md#cleanup). Started by the Preview cleanup workflow, automatically when a pull
// request closes, or by hand.
//
// A resource is removed only if it is recorded in the track's preview state, carries the track's
// tag and is private or carries the track's preview name (queries), or belongs to such a query
// (visualizations), and is neither a production resource nor part of a protected dashboard. Before any write, every other query the
// team owns is checked for query_<id> references to the candidates; any such dependency, or a
// candidate that fails one of the conditions, stops the cleanup with nothing changed.

import { snapshotProtected, sqlQueryIds, type Guard } from "./deploy.ts";
import { DuneApiError, type DuneClient, type RemoteQuery } from "./dune.ts";
import { assertDisjoint, isPreviewSlug, previewQueryName, previewTrackTag, productionGuard } from "./preview.ts";
import { emptyState, type State } from "./state.ts";

export type CleanupItem = {
  resource: "query" | "visualization" | "dashboard";
  key: string;
  id: number;
  action: "archive" | "delete" | "remove" | "forget" | "keep";
  reason: string;
  /** Visualizations: the query they belong to. */
  queryId?: number;
  /** Queries: the IDs its SQL reads (query_<id>). */
  reads?: number[];
};

export type CleanupPlan = { track: string; items: CleanupItem[]; blockers: string[]; notes: string[] };

export async function planCleanup(
  track: string,
  preview: State,
  production: State,
  client: DuneClient,
  options: { team: string; protectedDashboards: string[] },
): Promise<CleanupPlan> {
  assertDisjoint(preview, production);
  const tag = previewTrackTag(track);
  const items: CleanupItem[] = [];
  const blockers: string[] = [];
  const notes: string[] = [];

  const guards: Guard[] = [productionGuard(production)];
  for (const ref of options.protectedDashboards) {
    const snap = await snapshotProtected(client, ref);
    if (!snap) {
      blockers.push(`protected dashboard ${ref} could not be read, so its resources cannot be excluded`);
      continue;
    }
    guards.push({
      label: `the protected dashboard ${ref}`,
      ids: { dashboards: new Set([snap.dashboard_id]), queries: new Set(snap.query_ids), visualizations: new Set(snap.visualization_ids) },
    });
  }
  const guarded = (kind: "queries" | "visualizations" | "dashboards", id: number) => guards.find((g) => g.ids[kind].has(id));

  // Queries
  const candidates = new Set<number>();
  for (const [key, t] of Object.entries(preview.queries)) {
    const g = guarded("queries", t.id);
    if (g) {
      blockers.push(`query ${key} (${t.id}) belongs to ${g.label}`);
      continue;
    }
    const q = await client.getQuery(t.id);
    if (!q || q.is_archived) {
      items.push({ resource: "query", key, id: t.id, action: "forget", reason: "already archived or gone in Dune" });
      continue;
    }
    if (q.name.startsWith(KEPT)) {
      items.push({ resource: "query", key, id: t.id, action: "forget", reason: "kept by an earlier cleanup: a dashboard outside the track uses it" });
      continue;
    }
    // Preview queries may be public (preview.yaml private_queries); a public one must also carry
    // the track's preview name.
    const prefix = previewQueryName(track, "");
    if (!(q.tags ?? []).includes(tag) || !(q.is_private || q.name.startsWith(prefix))) {
      blockers.push(`query ${key} (${t.id}) is not tagged ${tag} and private or named "${prefix}…"; not a preview resource of this track`);
      continue;
    }
    for (const field of ["schedule", "refresh_schedule", "schedules"])
      if ((q as Record<string, unknown>)[field])
        notes.push(`query ${key} (${t.id}) has a Dune-side ${field}; it stops with archiving, check it is gone in the Dune UI`);
    candidates.add(t.id);
    items.push({
      resource: "query",
      key,
      id: t.id,
      action: "archive",
      reason: `${q.is_private ? "private" : "preview name"}, tagged ${tag}`,
      reads: sqlQueryIds(q.query_sql ?? ""),
    });
  }

  // Visualizations
  for (const [key, t] of Object.entries(preview.visualizations)) {
    const g = guarded("visualizations", t.id);
    if (g) {
      blockers.push(`visualization ${key} (${t.id}) belongs to ${g.label}`);
      continue;
    }
    const v = await client.getVisualization(t.id);
    if (!v) {
      items.push({ resource: "visualization", key, id: t.id, action: "forget", reason: "already gone in Dune" });
      continue;
    }
    if (!candidates.has(v.query_id)) {
      if (items.some((i) => i.resource === "query" && i.id === v.query_id && i.action === "forget")) {
        items.push({ resource: "visualization", key, id: t.id, action: "forget", reason: "its query is archived" });
        continue;
      }
      blockers.push(`visualization ${key} (${t.id}) belongs to query ${v.query_id}, which is not a cleanup candidate`);
      continue;
    }
    items.push({ resource: "visualization", key, id: t.id, action: "delete", reason: `on preview query ${v.query_id}`, queryId: v.query_id });
  }

  // Dashboards
  const trackViz = new Set(Object.values(preview.visualizations).map((t) => t.id));
  for (const [key, t] of Object.entries(preview.dashboards)) {
    const id = t.id;
    const g = guarded("dashboards", id);
    const d = g ? null : await client.getDashboard(id);
    if (g) blockers.push(`dashboard ${key} (${id}) belongs to ${g.label}`);
    else if (!d) items.push({ resource: "dashboard", key: t.url, id, action: "forget", reason: "already gone in Dune" });
    else if (
      d.is_private &&
      !d.visualization_widgets?.length &&
      (isArchivedPreviewSlug(d.slug) || (d.name.startsWith(ARCHIVED) && !d.text_widgets?.length))
    )
      items.push({ resource: "dashboard", key: d.slug, id, action: "forget", reason: "already emptied and archived by an earlier cleanup" });
    else {
      // The track's own visualizations are not foreign, also those already handled by an earlier
      // run (whose query is archived or kept) that Dune still shows here.
      const foreign = (d.visualization_widgets ?? []).map((w) => w.visualization_id).filter((v) => !trackViz.has(v));
      if (!d.is_private) blockers.push(`dashboard ${d.slug} (${id}) is public; previews are private, check it is the right dashboard`);
      if (foreign.length) blockers.push(`dashboard ${d.slug} (${id}) shows visualizations that are not preview resources: ${foreign.join(", ")}`);
      if (!isPreviewSlug(d.slug) && !isArchivedPreviewSlug(d.slug)) blockers.push(`dashboard ${id} has slug ${d.slug}, not a preview slug`);
      items.push({ resource: "dashboard", key: d.slug, id, action: "remove", reason: "preview dashboard of this track" });
    }
  }

  // Dependencies: nothing outside the candidates may read them.
  if (candidates.size) {
    for (const o of await client.listQueries()) {
      if (candidates.has(o.id)) continue;
      const q: RemoteQuery | null = await client.getQuery(o.id);
      if (!q || q.is_archived) continue;
      const refs = sqlQueryIds(q.query_sql ?? "").filter((id) => candidates.has(id));
      if (refs.length) blockers.push(`query ${o.id} ("${q.name}") reads ${refs.map((r) => `query_${r}`).join(", ")}`);
    }
  }
  for (const [kind, label] of [
    ["queries", "production queries"],
    ["visualizations", "production and protected visualizations"],
  ] as const)
    notes.push(`kept: all ${label} (${guards.reduce((n, g) => n + g.ids[kind].size, 0)} IDs)`);
  notes.push("Dashboards cannot be listed through the API: a preview visualization added by hand to another dashboard is not detected.");
  return { track, items, blockers, notes };
}

export function formatCleanup(p: CleanupPlan): string {
  return [
    `Preview cleanup, track ${p.track}`,
    ...p.items.map((i) => `${i.action.padEnd(8)} ${i.resource.padEnd(13)} ${i.key} (${i.id}) - ${i.reason}`),
    ...(p.blockers.length ? ["", "Blocked, nothing will be changed:", ...p.blockers.map((b) => `  - ${b}`)] : []),
    "",
    ...p.notes.map((n) => `note: ${n}`),
  ].join("\n");
}

const ARCHIVED = "[Archived] ";
// Name prefix of a preview query a cleanup kept because a dashboard outside the track uses it. The
// new name also keeps later previews of the track from adopting it (they match by name).
export const KEPT = "[Kept] ";

// Dune's archive endpoint renames a dashboard's slug to archived-<slug> (seen on
// safenet-preview-sentinels in October 2026).
const isArchivedPreviewSlug = (slug: string) => slug.startsWith("archived-") && isPreviewSlug(slug.slice("archived-".length));

// Applies a plan without blockers: dashboards first (so they no longer show the visualizations),
// then visualizations, then queries. Returns the emptied preview state.
//
// Dune sometimes refuses to delete a visualization. Such a visualization is left in place and
// listed, and the run goes on, so a refused delete never leaves a track half cleaned up:
// - HTTP 5xx: it stays on its query, which is archived as usual.
// - HTTP 409, a dashboard still shows it. That may be one of the track's own dashboards (if Dune
//   kept widgets the emptying should have removed; each is read back and logged), but also one
//   outside the track (added by hand; dashboards cannot be listed), and the refusal cannot tell
//   which. So its query is kept, with every query that query reads, and renamed "[Kept] …": a
//   dashboard showing it keeps working, and later previews of the track do not adopt and
//   overwrite it. A rerun forgets kept queries.
export async function applyCleanup(
  p: CleanupPlan,
  client: DuneClient,
  log: (line: string) => void = console.log,
): Promise<{ state: State; manual: string[] }> {
  if (p.blockers.length) throw new Error("refusing to clean up: the plan has blockers");
  const manual: string[] = [];
  for (const i of p.items.filter((x) => x.resource === "dashboard" && x.action === "remove")) {
    await client.updateDashboard(i.id, {
      name: `${ARCHIVED}Safenet preview ${p.track}`,
      is_private: true,
      visualization_widgets: [],
      text_widgets: [],
    });
    const left = (await client.getDashboard(i.id))?.visualization_widgets ?? [];
    if (left.length) log(`Dune kept ${left.length} visualizations on dashboard ${i.key} (${i.id}) after emptying it`);
    if (await client.archiveDashboard(i.id)) log(`archived dashboard ${i.key} (${i.id})`);
    else {
      log(`emptied dashboard ${i.key} (${i.id}); the API cannot archive it`);
      manual.push(
        `Delete the emptied dashboard ${i.id} in Dune: open dune.com/safe/${i.key}, then dashboard settings, Delete (or Archive). ` +
          "It is private and has no widgets.",
      );
    }
  }
  const failed: CleanupItem[] = [];
  const inUse: CleanupItem[] = [];
  for (const i of p.items.filter((x) => x.resource === "visualization" && x.action === "delete")) {
    try {
      await client.deleteVisualization(i.id);
      log(`deleted visualization ${i.key} (${i.id})`);
    } catch (e) {
      if (!(e instanceof DuneApiError && (e.status >= 500 || e.status === 409))) throw e;
      if (e.status === 409) {
        inUse.push(i);
        log(`Dune refused to delete visualization ${i.key} (${i.id}): a dashboard still shows it; it and its query are kept`);
      } else {
        failed.push(i);
        log(`Dune refused to delete visualization ${i.key} (${i.id}): ${e.message}; it stays on its archived query`);
      }
    }
  }
  const queries = p.items.filter((x) => x.resource === "query" && x.action === "archive");
  const keep = keptQueries(queries, inUse);
  for (const i of queries) {
    if (keep.has(i.id)) {
      const q = await client.getQuery(i.id);
      if (q && !q.name.startsWith(KEPT))
        await client.updateQuery(i.id, {
          name: `${KEPT}${q.name}`,
          description: q.description ?? "",
          query_sql: q.query_sql,
          tags: q.tags ?? [],
          parameters: q.parameters ?? [],
        });
      log(`kept query ${i.key} (${i.id}) as "${KEPT}…": ${inUse.some((v) => v.queryId === i.id) ? "a dashboard shows a visualization of it" : "a kept query reads it"}`);
      continue;
    }
    await client.archiveQuery(i.id);
    log(`archived query ${i.key} (${i.id})`);
  }
  if (failed.length)
    manual.push(
      `Dune refused to delete ${failed.length} visualizations (${failed.map((i) => i.id).join(", ")}). They remain on their archived ` +
        "preview queries and are shown on no public dashboard; nothing needs to be done unless you want them gone (delete them in the Dune UI).",
    );
  if (inUse.length)
    manual.push(
      `Dune refused to delete ${inUse.length} preview visualizations (${inUse.map((i) => i.id).join(", ")}) because a dashboard still shows them. ` +
        `They and ${keep.size} queries (${[...keep].join(", ")}, renamed "${KEPT}…") were kept. If the run logged ` +
        '"Dune kept … visualizations on dashboard", that is the track\'s own archived dashboard. Otherwise find the dashboard in Dune, ' +
        "replace the preview visualizations there with production ones, then archive the kept queries in the Dune UI.",
    );
  return { state: emptyState(), manual };
}

/** Queries of visualizations a dashboard still shows, and every candidate query those read, transitively. */
function keptQueries(queries: CleanupItem[], inUse: CleanupItem[]): Set<number> {
  const reads = new Map(queries.map((q) => [q.id, q.reads ?? []]));
  const keep = new Set<number>();
  const todo = inUse.flatMap((v) => (v.queryId === undefined ? [] : [v.queryId]));
  for (let id = todo.pop(); id !== undefined; id = todo.pop()) {
    if (keep.has(id) || !reads.has(id)) continue;
    keep.add(id);
    todo.push(...reads.get(id)!);
  }
  return keep;
}
