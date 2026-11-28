// Measures how long the running worker takes to process everything currently in Kafka.
// Completion for a consumer group = committed offset equals the log-end offset on every
// partition it consumes (Kafka-reported lag 0). Start it together with `npm run worker`.
// Usage: npm run bench:drain [-- --label replay]
import { performance } from 'node:perf_hooks';
import { loadConfig } from '../config.js';
import { connectMongo } from '../db.js';
import { kafkaClient, TOPICS } from '../stream/kafka.js';
import { environment, services, writeResult } from './common.js';

const label = process.argv.includes('--label') ? process.argv[process.argv.indexOf('--label') + 1] : 'backlog';
const config = loadConfig();
const client = await connectMongo(config.MONGO_URL);
const kafka = kafkaClient(config, 'ri-drain-meter');
const admin = kafka.admin();
await admin.connect();
try {
  const db = client.db(config.MONGO_DB);
  const { os } = services(config, db, client);
  const groups: Record<string, string[]> = {
    'ri-search-projector': [TOPICS.changes, TOPICS.permissions],
    'ri-activity-projector': [TOPICS.changes],
    'ri-graph-projector': [TOPICS.changes],
  };
  const lagOf = async (group: string, topics: string[]) => {
    let lag = 0;
    const committed = await admin.fetchOffsets({ groupId: group, topics });
    for (const t of committed) {
      const ends = new Map((await admin.fetchTopicOffsets(t.topic)).map((p) => [p.partition, Number(p.high)]));
      for (const p of t.partitions) lag += Math.max(0, (ends.get(p.partition) ?? 0) - Math.max(0, Number(p.offset)));
    }
    return lag;
  };
  const initial: Record<string, number> = {};
  for (const [g, t] of Object.entries(groups)) initial[g] = await lagOf(g, t);
  const unpublished0 = await db.collection('outbox').countDocuments({ published_at: null });
  const start = performance.now();
  const done: Record<string, number | null> = { relay: unpublished0 ? null : 0, ...Object.fromEntries(Object.keys(groups).map((g) => [g, null])) };
  const samples: { t_s: number; lag: Record<string, number>; index_docs: number }[] = [];

  for (;;) {
    const t = (performance.now() - start) / 1000;
    if (done.relay === null && (await db.collection('outbox').countDocuments({ published_at: null })) === 0) done.relay = t;
    const lag: Record<string, number> = {};
    for (const [g, topics] of Object.entries(groups)) {
      lag[g] = await lagOf(g, topics);
      if (done[g] === null && lag[g] === 0 && t > 3) done[g] = t; // t > 3: let the worker join its groups first
    }
    if (!samples.length || t - samples.at(-1)!.t_s >= 15) samples.push({ t_s: Math.round(t), lag, index_docs: Number((await os.count({ index: 'ri-chunks' })).body.count) });
    if (Object.values(done).every((v) => v !== null) || t > 3600) break;
    await new Promise((r) => setTimeout(r, 1000));
  }

  const env = await environment(db, os);
  const round = (v: number | null) => (v === null ? null : Math.round(v * 10) / 10);
  const result = {
    kind: `projection-drain-${label}`,
    run_at: new Date().toISOString(),
    methodology: 'Completion per consumer group = Kafka-reported lag 0 on every partition it consumes (committed offset = log-end offset), polled every second. One consumer per group; ri.changes has 6 partitions, ri.permissions 3.',
    environment: env,
    initial_lag_events: initial,
    unpublished_outbox_at_start: unpublished0,
    seconds_to_catch_up: Object.fromEntries(Object.entries(done).map(([k, v]) => [k, round(v)])),
    events_per_second: Object.fromEntries(Object.entries(initial).map(([g, n]) => [g, done[g] ? Math.round(n / done[g]!) : null])),
    index_matches_mongodb: env.dataset.index_documents === env.dataset.chunks,
    samples,
  };
  console.log(JSON.stringify({ initial_lag: initial, seconds: result.seconds_to_catch_up, eps: result.events_per_second, index_matches_mongodb: result.index_matches_mongodb }, null, 2));
  console.log(`Saved ${writeResult('drain', result)}`);
} finally {
  await admin.disconnect();
  await client.close();
}
