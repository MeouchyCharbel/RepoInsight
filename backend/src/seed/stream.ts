// Continuous-change simulation on the generated repositories (run after seed:scale): new comments,
// issue relabels and reopens, and access grants/revocations, all through the normal store and ACL
// paths so each change produces a real outbox event. Deterministic (seeded PRNG).
// Usage: npm run seed:stream -- [--target 25000]   (stops when the outbox holds the target total)
import { AclService } from '../acl/service.js';
import { loadConfig } from '../config.js';
import { connectMongo } from '../db.js';
import { IngestStore } from '../ingest/store.js';
import type { IssueDoc } from '../types.js';

const arg = (name: string, def: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : def;
};
const TARGET = arg('target', 25_000);

let seed = 2026;
const rand = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!;
const LABELS = ['bug', 'docs', 'security', 'performance', 'question', 'enhancement', 'needs-triage', 'regression'] as const;
const KEYS = ['cache.ttl', 'http.timeout', 'proxy.max_conns', 'retry.max_attempts', 'log.level', 'pool.size'] as const;

const config = loadConfig();
const client = await connectMongo(config.MONGO_URL);
const t0 = Date.now();
try {
  const db = client.db(config.MONGO_DB);
  const store = new IngestStore(db, client);
  const acl = new AclService(db, client);
  const outbox = db.collection('outbox');
  const repos = (await db.collection('repositories').find({ repo_id: /^gen-/ }, { projection: { repo_id: 1 } }).toArray()).map((r) => r.repo_id as string);
  if (!repos.length) throw new Error('Run npm run seed:scale first');
  const counts = { comments: 0, relabels: 0, reopens: 0, grants: 0, revokes: 0 };
  let clock = Date.UTC(2026, 10, 1); // simulated source time, strictly increasing
  const next = () => new Date((clock += 60_000));
  let seq = Date.now();
  const members = new Map<string, Set<string>>();

  while ((await outbox.countDocuments()) < TARGET) {
    for (let k = 0; k < 200; k++) {
      const repo = pick(repos);
      const r = rand();
      if (r < 0.35) {
        const n = 1 + Math.floor(rand() * 18);
        const at = next();
        await store.upsertComment({
          repo_id: repo, thread_key: `issue:${n}`, comment_id: `s${seq++}`, kind: 'issue_comment', author_id: 'u_gen',
          body: `Follow-up: setting \`${pick(KEYS)}\` to ${Math.floor(rand() * 900)} changes the behaviour.`, created_at: at, source_updated_at: at,
        });
        counts.comments++;
      } else if (r < 0.6) {
        const n = 1 + Math.floor(rand() * 18);
        const cur = await db.collection<IssueDoc>('issues').findOne({ repo_id: repo, number: n });
        if (!cur) continue;
        const reopen = cur.state === 'closed' && rand() < 0.3;
        const labels = reopen ? cur.labels : [...new Set([...cur.labels.filter(() => rand() < 0.7), pick(LABELS)])];
        const at = next();
        await store.upsertIssue({
          repo_id: repo, number: n, title: cur.title, body: cur.body, labels, author_id: cur.author_id, created_at: cur.created_at,
          state: reopen ? 'open' : cur.state, closed_at: reopen ? null : (cur.closed_at ?? null), source_updated_at: at,
        });
        if (reopen) counts.reopens++;
        else counts.relabels++;
      } else {
        // Access churn for synthetic members (never touches the demo users).
        const set = members.get(repo) ?? new Set<string>();
        members.set(repo, set);
        const principal = `u_member_${1 + Math.floor(rand() * 40)}`;
        if (set.has(principal) && rand() < 0.5) {
          await acl.applyProviderPermission(repo, principal, null, seq++);
          set.delete(principal);
          counts.revokes++;
        } else {
          await acl.applyProviderPermission(repo, principal, pick(['read', 'write'] as const), seq++);
          set.add(principal);
          counts.grants++;
        }
      }
    }
    console.log(`  outbox events: ${await outbox.countDocuments()} (${Math.round((Date.now() - t0) / 1000)} s)`);
  }
  console.log(JSON.stringify({ simulated: counts, outbox_events: await outbox.countDocuments(), chunks: await db.collection('chunks').countDocuments(), seconds: Math.round((Date.now() - t0) / 1000) }));
} finally {
  await client.close();
}
