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
    items.push({ resource: "query", key, id: t.id, action: "archive", reason: `${q.is_private ? "private" : "preview name"}, tagged ${tag}` });
  }

  // Visualizations
  const vizCandidates = new Set<number>();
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
    vizCandidates.add(t.id);
    items.push({ resource: "visualization", key, id: t.id, action: "delete", reason: `on preview query ${v.query_id}`, queryId: v.query_id });
  }

  // Dashboards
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
      const foreign = (d.visualization_widgets ?? []).map((w) => w.visualization_id).filter((v) => !vizCandidates.has(v));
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

// Dune's archive endpoint renames a dashboard's slug to archived-<slug> (seen on
// safenet-preview-sentinels in October 2026).
const isArchivedPreviewSlug = (slug: string) => slug.startsWith("archived-") && isPreviewSlug(slug.slice("archived-".length));

// Applies a plan without blockers: dashboards first (so they no longer show the visualizations),
// then visualizations, then queries. Returns the emptied preview state.
//
// Dune sometimes refuses to delete a visualization: HTTP 5xx, or 409 while a dashboard still shows
// it. Such a visualization is left in place and listed, and the run goes on, so a refused delete
// never leaves a track half cleaned up:
// - still on one of the track's own dashboards (Dune kept widgets the emptying should have
//   removed; that dashboard is private and archived): its query is archived as usual;
// - on a dashboard outside the track (added by hand; dashboards cannot be listed, so the plan
//   cannot see this): its query is kept too, so that dashboard keeps working.
export async function applyCleanup(
  p: CleanupPlan,
  client: DuneClient,
  log: (line: string) => void = console.log,
): Promise<{ state: State; manual: string[] }> {
  if (p.blockers.length) throw new Error("refusing to clean up: the plan has blockers");
  const manual: string[] = [];
  // Visualizations Dune still shows on the track's own dashboards after emptying them.
  const onOwnDashboards = new Map<number, string>();
  for (const i of p.items.filter((x) => x.resource === "dashboard" && x.action === "remove")) {
    await client.updateDashboard(i.id, {
      name: `${ARCHIVED}Safenet preview ${p.track}`,
      is_private: true,
      visualization_widgets: [],
      text_widgets: [],
    });
    const left = (await client.getDashboard(i.id))?.visualization_widgets ?? [];
    if (left.length) {
      log(`Dune kept ${left.length} visualizations on dashboard ${i.key} (${i.id}) after emptying it`);
      for (const w of left) onOwnDashboards.set(w.visualization_id, i.key);
    }
    if (await client.archiveDashboard(i.id)) log(`archived dashboard ${i.key} (${i.id})`);
    else {
      log(`emptied dashboard ${i.key} (${i.id}); the API cannot archive it`);
      manual.push(
        `Delete the emptied dashboard ${i.id} in Dune: open dune.com/safe/${i.key}, then dashboard settings, Delete (or Archive). ` +
          "It is private and has no widgets.",
      );
    }
  }
  const kept: CleanupItem[] = [];
  const inUse: CleanupItem[] = [];
  const keptQueries = new Set<number>();
  for (const i of p.items.filter((x) => x.resource === "visualization" && x.action === "delete")) {
    try {
      await client.deleteVisualization(i.id);
      log(`deleted visualization ${i.key} (${i.id})`);
    } catch (e) {
      if (!(e instanceof DuneApiError && (e.status >= 500 || e.status === 409))) throw e;
      if (e.status === 409 && !onOwnDashboards.has(i.id)) {
        inUse.push(i);
        if (i.queryId !== undefined) keptQueries.add(i.queryId);
        log(`Dune refused to delete visualization ${i.key} (${i.id}): a dashboard outside this track shows it; it and its query are kept`);
        continue;
      }
      kept.push(i);
      log(`Dune refused to delete visualization ${i.key} (${i.id}): ${e.message}; it stays on its archived query`);
    }
  }
  for (const i of p.items.filter((x) => x.resource === "query" && x.action === "archive")) {
    if (keptQueries.has(i.id)) {
      log(`kept query ${i.key} (${i.id}): a visualization of it is shown outside this track`);
      continue;
    }
    await client.archiveQuery(i.id);
    log(`archived query ${i.key} (${i.id})`);
  }
  if (kept.length)
    manual.push(
      `Dune refused to delete ${kept.length} visualizations (${kept.map((i) => i.id).join(", ")}). They remain on their archived ` +
        "preview queries and are shown on no public dashboard; nothing needs to be done unless you want them gone (delete them in the Dune UI).",
    );
  if (inUse.length)
    manual.push(
      `${inUse.length} preview visualizations (${inUse.map((i) => i.id).join(", ")}) are shown on a dashboard outside this track, ` +
        "so they and their queries were kept. Find that dashboard in Dune (open each visualization's query, then its dashboards), " +
        "replace the preview visualization there with the production one, then delete the preview query in the Dune UI.",
    );
  return { state: emptyState(), manual };
}
