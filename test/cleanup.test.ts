import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { applyCleanup, planCleanup } from "../src/cleanup.ts";
import { loadConfig } from "../src/config.ts";
import { runDeploy } from "../src/deploy.ts";
import { loadPreviewSettings, productionGuard, toPreview } from "../src/preview.ts";
import { emptyState, type State } from "../src/state.ts";
import { FakeDune } from "./fake-dune.ts";

const quiet = () => {};
const config = await loadConfig();
const settings = await loadPreviewSettings();
const options = { team: "safe", protectedDashboards: config.project.protectedDashboards };

describe("preview cleanup", () => {
  let fake: FakeDune;
  let production: State;
  let preview: State;
  let beta: { queryId: number; vizId: number; dashboardId: number };

  const snapshot = () =>
    JSON.stringify({
      production: [
        ...Object.values(production.queries).map((t) => fake.queries.get(t.id)),
        ...Object.values(production.visualizations).map((t) => fake.visualizations.get(t.id)),
        ...Object.values(production.dashboards).map((t) => fake.dashboards.get(t.id)),
      ],
      beta: [fake.queries.get(beta.queryId), fake.visualizations.get(beta.vizId), fake.dashboards.get(beta.dashboardId)],
    });

  beforeEach(async () => {
    fake = new FakeDune();
    const q = fake.seedQuery({ name: "Safenet Beta: staking", tags: [] });
    const v = fake.seedVisualization({ query_id: q.query_id, name: "Beta chart", description: "", type: "chart", options: {} });
    const d = fake.seedDashboard({ name: "Safenet Beta", slug: "safenet-beta", vizIds: [v.id] });
    beta = { queryId: q.query_id, vizId: v.id, dashboardId: d.dashboard_id };
    production = (await runDeploy(config, emptyState(), fake.client(), { log: quiet })).state;
    preview = (
      await runDeploy(toPreview(config, settings, { sha: "a".repeat(40) }), emptyState(), fake.client(), {
        log: quiet,
        force: true,
        guards: [productionGuard(production)],
        requirePrivate: true,
      })
    ).state;
  });

  test("plans removal of exactly the track's preview resources, without writing", async () => {
    const writes = fake.writes().length;
    const p = await planCleanup(settings.track, preview, production, fake.client(), options);
    assert.deepEqual(p.blockers, []);
    assert.equal(fake.writes().length, writes);
    const ids = (r: string) => p.items.filter((i) => i.resource === r).map((i) => i.id).sort();
    assert.deepEqual(ids("query"), Object.values(preview.queries).map((t) => t.id).sort());
    assert.deepEqual(ids("visualization"), Object.values(preview.visualizations).map((t) => t.id).sort());
    assert.deepEqual(ids("dashboard"), Object.values(preview.dashboards).map((t) => t.id).sort());
  });

  test("archives queries, deletes visualizations, empties the dashboard and clears the mapping", async () => {
    const before = snapshot();
    const p = await planCleanup(settings.track, preview, production, fake.client(), options);
    const { state, manual } = await applyCleanup(p, fake.client(), quiet);
    for (const t of Object.values(preview.queries)) assert.equal(fake.queries.get(t.id)!.is_archived, true);
    for (const t of Object.values(preview.visualizations)) assert.equal(fake.visualizations.has(t.id), false);
    for (const t of Object.values(preview.dashboards)) {
      const dash = fake.dashboards.get(t.id)!;
      assert.equal(dash.visualization_widgets.length + dash.text_widgets.length, 0);
      assert.equal(dash.is_private, true);
    }
    // The API cannot archive dashboards in this fake: one manual step per dashboard.
    assert.equal(manual.length, Object.keys(preview.dashboards).length);
    assert.deepEqual(state, emptyState());
    assert.equal(snapshot(), before, "production and Beta are unchanged");
  });

  test("archives the dashboard where the API supports it", async () => {
    fake.dashboardArchive = true;
    const p = await planCleanup(settings.track, preview, production, fake.client(), options);
    const { manual } = await applyCleanup(p, fake.client(), quiet);
    for (const t of Object.values(preview.dashboards)) assert.equal(fake.dashboards.has(t.id), false);
    assert.deepEqual(manual, []);
  });

  test("a visualization Dune refuses to delete does not stop the cleanup, and a rerun completes it", async () => {
    const vizIds = Object.values(preview.visualizations).map((t) => t.id);
    for (const id of vizIds) fake.failingVisualizationDeletes.add(id);
    const p = await planCleanup(settings.track, preview, production, fake.client(), options);
    const first = await applyCleanup(p, fake.client(), quiet);
    for (const t of Object.values(preview.queries)) assert.equal(fake.queries.get(t.id)!.is_archived, true);
    assert.ok(first.manual.some((m) => m.startsWith(`Dune refused to delete ${vizIds.length} visualizations`)), first.manual.join("\n"));
    // The run that failed partway (before this fix) archived the dashboard and nothing else: a
    // rerun from the unchanged mapping must not try to configure the archived dashboard again.
    const again = await planCleanup(settings.track, preview, production, fake.client(), options);
    assert.deepEqual(again.blockers, []);
    assert.ok(again.items.filter((i) => i.resource === "dashboard").every((i) => i.action === "forget"), JSON.stringify(again.items));
    assert.ok(again.items.filter((i) => i.resource === "query").every((i) => i.action === "forget"));
  });

  test("visualizations Dune keeps on the track's own dashboards after emptying them do not stop the cleanup", async () => {
    // Dune refuses to delete a visualization a dashboard still shows (409). If the emptying PATCH
    // left the widgets in place, the track's own private dashboards are what still show them.
    fake.emptyWidgetArraysIgnored = true;
    const vizIds = Object.values(preview.visualizations).map((t) => t.id);
    const lines: string[] = [];
    const p = await planCleanup(settings.track, preview, production, fake.client(), options);
    const { manual } = await applyCleanup(p, fake.client(), (l) => lines.push(l));
    assert.ok(lines.some((l) => /^Dune kept \d+ visualizations on dashboard/.test(l)), lines.join("\n"));
    for (const t of Object.values(preview.queries)) assert.equal(fake.queries.get(t.id)!.is_archived, true);
    for (const t of Object.values(preview.dashboards)) assert.equal(fake.dashboards.get(t.id)!.is_private, true);
    assert.ok(manual.some((m) => m.startsWith(`Dune refused to delete ${vizIds.length} visualizations`)), manual.join("\n"));
  });

  test("a preview visualization shown on a dashboard outside the track is kept, with its query", async () => {
    const [vizKey, viz] = Object.entries(preview.visualizations)[0];
    const queryId = fake.visualizations.get(viz.id)!.query_id;
    const other = fake.seedDashboard({ name: "Someone's dashboard", slug: "someones-dashboard", vizIds: [viz.id] });
    const p = await planCleanup(settings.track, preview, production, fake.client(), options);
    assert.deepEqual(p.blockers, []);
    const { manual } = await applyCleanup(p, fake.client(), quiet);
    assert.ok(fake.visualizations.has(viz.id), vizKey);
    assert.equal(fake.queries.get(queryId)!.is_archived, false);
    assert.deepEqual(fake.dashboards.get(other.dashboard_id)!.visualization_widgets.map((w) => w.visualization_id), [viz.id]);
    // Everything else of the track is removed.
    for (const [key, t] of Object.entries(preview.visualizations)) if (key !== vizKey) assert.ok(!fake.visualizations.has(t.id), key);
    for (const t of Object.values(preview.queries)) if (t.id !== queryId) assert.equal(fake.queries.get(t.id)!.is_archived, true);
    assert.ok(manual.some((m) => m.includes(`(${viz.id}) are shown on a dashboard outside this track`)), manual.join("\n"));
  });

  test("a dashboard Dune archived as archived-<slug> by an earlier cleanup is left alone", async () => {
    // As safenet-preview-sentinels: emptied and archived, then the cleanup stopped. Dune renamed the
    // slug on archiving; the name no longer starts with [Archived].
    const [key, t] = Object.entries(preview.dashboards)[0];
    const d = fake.dashboards.get(t.id)!;
    Object.assign(d, { slug: `archived-${d.slug}`, visualization_widgets: [], text_widgets: [] });
    const p = await planCleanup(settings.track, preview, production, fake.client(), options);
    assert.deepEqual(p.blockers, []);
    const item = p.items.find((i) => i.resource === "dashboard" && i.id === t.id)!;
    assert.equal(item.action, "forget", key);
    const writes = fake.writes().length;
    await applyCleanup(p, fake.client(), quiet);
    assert.ok(!fake.writes().slice(writes).some((w) => w.includes(`/dashboards/${t.id}`)));
  });

  test("an archived- slug that is not a preview slug still blocks", async () => {
    const [, t] = Object.entries(preview.dashboards)[0];
    Object.assign(fake.dashboards.get(t.id)!, { slug: "archived-safenet" });
    const p = await planCleanup(settings.track, preview, production, fake.client(), options);
    assert.ok(p.blockers.some((b) => b.includes("has slug archived-safenet, not a preview slug")), p.blockers.join("\n"));
  });

  test("refuses while another query reads a preview query", async () => {
    const id = preview.queries.safenet_events.id;
    fake.seedQuery({ name: "Someone's analysis", query_sql: `select * from query_${id}` });
    const p = await planCleanup(settings.track, preview, production, fake.client(), options);
    assert.ok(p.blockers.some((b) => b.includes(`reads query_${id}`)), p.blockers.join("\n"));
    await assert.rejects(applyCleanup(p, fake.client(), quiet), /blockers/);
    assert.equal(fake.queries.get(id)!.is_archived, false);
  });

  test("refuses resources that are not preview resources of the track", async () => {
    const tampered = structuredClone(preview);
    tampered.queries.extra = { id: beta.queryId, desired: "", remote: "" };
    const p = await planCleanup(settings.track, tampered, production, fake.client(), options);
    assert.ok(p.blockers.some((b) => b.includes("protected dashboard safe/safenet-beta")), p.blockers.join("\n"));
    const otherTrack = await planCleanup("other", preview, production, fake.client(), options);
    assert.ok(otherTrack.blockers.some((b) => b.includes('is not tagged safenet-preview-other and private or named "[Preview other] …"')));
    // A public query with the track's tag but without the preview name is not a candidate either.
    const id = preview.queries.safenet_events.id;
    fake.queries.get(id)!.name = "Someone's query";
    const renamed = await planCleanup(settings.track, preview, production, fake.client(), options);
    assert.ok(renamed.blockers.some((b) => b.startsWith(`query safenet_events (${id}) is not tagged`)), renamed.blockers.join("\n"));
  });

  test("refuses a preview state that contains production IDs", async () => {
    const tampered = structuredClone(preview);
    tampered.queries.extra = { id: production.queries.transaction_checks_daily.id, desired: "", remote: "" };
    await assert.rejects(planCleanup(settings.track, tampered, production, fake.client(), options), /contains production resources/);
  });

  test("forgets resources already gone in Dune", async () => {
    const first = await applyCleanup(await planCleanup(settings.track, preview, production, fake.client(), options), fake.client(), quiet);
    assert.deepEqual(first.state, emptyState());
    const again = await planCleanup(settings.track, preview, production, fake.client(), options);
    assert.deepEqual(again.blockers.filter((b) => !b.includes("dashboard")), []);
    assert.ok(again.items.filter((i) => i.resource !== "dashboard").every((i) => i.action === "forget"));
  });
});
