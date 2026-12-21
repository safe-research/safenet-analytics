// Fetches participant labels from safe-fndn/safenet-data at a commit (default: the latest commit
// on main), writes dune/data/participants.json and regenerates the safenet_participant_labels SQL,
// adding the labels in dune/data/participant-labels-local.json for addresses the source does not list.
//
//   node scripts/sync-participants.ts [--ref <commit>]

import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  LABELS_SQL_PATH,
  loadLocalLabels,
  normalize,
  PARTICIPANT_FILES,
  PARTICIPANT_SOURCE,
  PARTICIPANTS_PATH,
  participantLabelsSql,
  type ParticipantData,
  type Role,
  withLocalLabels,
} from "../src/participants.ts";

const { values } = parseArgs({ options: { ref: { type: "string" } } });

async function get(url: string) {
  const res = await fetch(url, { headers: { accept: "application/vnd.github+json" } });
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.json();
}

const ref =
  values.ref ?? ((await get(`https://api.github.com/repos/${PARTICIPANT_SOURCE}/commits/main`)) as { sha: string }).sha;
const participants = [];
for (const [role, file] of Object.entries(PARTICIPANT_FILES) as [Role, string][])
  participants.push(...normalize(role, await get(`https://raw.githubusercontent.com/${PARTICIPANT_SOURCE}/${ref}/${file}`)));

const data: ParticipantData = { source: PARTICIPANT_SOURCE, ref, participants };
await writeFile(PARTICIPANTS_PATH, `${JSON.stringify(data, null, 2)}\n`);
const merged = withLocalLabels(data, await loadLocalLabels());
await writeFile(LABELS_SQL_PATH, participantLabelsSql(merged.data));
console.log(`${participants.length} participants from ${PARTICIPANT_SOURCE}@${ref.slice(0, 7)}`);
const local = merged.data.participants.length - participants.length;
if (local) console.log(`${local} local label(s) for addresses the source does not list`);
for (const l of merged.shadowed)
  console.log(`local label "${l.label}" (${l.role} ${l.address}) is unused: the source now lists this address; remove it`);
