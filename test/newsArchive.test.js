import test from 'node:test';
import assert from 'node:assert/strict';
import { existingNewsIds, recentNewsArticles } from '../server/newsArchive.js';
import { buildConviction } from '../server/evidence.js';

test('archive keeps the 30-day boundary and the 21-day analysis window, rejects expired/invalid dated news', () => {
  const now = Date.parse('2026-12-05T12:00:00Z');
  const rows = [
    { id: 'boundary', publishedAt: '2026-11-05T12:00:00Z' },
    { id: 'old', publishedAt: '2026-11-05T11:59:59Z' },
    { id: 'analysis-window', publishedAt: '2026-11-14T12:00:00Z' },
    { id: 'fresh', publishedAt: '2026-12-05T10:00:00Z' },
    { id: 'undated', publishedAt: null },
    { id: 'invalid', publishedAt: 'not a date' },
  ];
  assert.deepEqual(recentNewsArticles(rows, now).map((row) => row.id), ['boundary', 'analysis-window', 'fresh', 'undated']);
});

test('retention preserves a two-week-old negative analyst warning in the evidence engine', () => {
  const now = Date.parse('2026-12-05T12:00:00Z');
  const newsRows = [{
    id: 'downgrade', title: 'Broker downgrades company to sell',
    publisher: 'Reuters', reliability: 9, published_at: '2026-11-21T12:00:00Z',
  }];
  const retained = new Set(recentNewsArticles(newsRows.map((row) => ({
    id: row.id, publishedAt: row.published_at,
  })), now).map((article) => article.id));
  const input = { referenceMs: now, metrics: {}, tech: null, price: 100 };
  const baseline = buildConviction({ ...input, newsRows });
  const afterRetention = buildConviction({ ...input, newsRows: newsRows.filter((row) => retained.has(row.id)) });
  assert.equal(baseline.contradictions[0].type, 'Analist indirimi');
  assert.deepEqual(afterRetention, baseline);
});

test('duplicate checks request only incoming IDs and escape PostgREST string values', async () => {
  const special = 'https://news.example/a,(b)?q="hello"&path=\\foo';
  let calls = 0;
  const known = await existingNewsIds(async (path) => {
    calls++;
    const params = new URLSearchParams(path.slice('news?'.length));
    assert.equal(params.get('select'), 'id');
    assert.equal(params.get('limit'), '2');
    assert.equal(params.get('id'), 'in.("simple","https://news.example/a,(b)?q=\\"hello\\"&path=\\\\foo")');
    return [{ id: special }, { id: 'unrequested-archive-row' }];
  }, [{ id: 'simple' }, { id: special }, { id: special }]);
  assert.equal(calls, 1);
  assert.deepEqual([...known], [special]);
});

test('long RSS links are split into bounded queries without omitting IDs', async () => {
  const ids = Array.from({ length: 205 }, (_, index) => `https://news.example/${index}-${'x'.repeat(300)}`);
  const paths = [];
  const known = await existingNewsIds(async (path) => {
    paths.push(path);
    assert.ok(path.length <= 6000);
    const params = new URLSearchParams(path.slice(5));
    const literals = params.get('id').slice(4, -1);
    const entries = [...literals.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    assert.equal(Number(params.get('limit')), entries.length);
    assert.ok(entries.length <= 100);
    return entries.map((id) => ({ id }));
  }, ids.map((id) => ({ id })));
  assert.ok(paths.length > 1);
  assert.deepEqual([...known], ids);
});

test('empty input does not query; failed lookups do not imply every article is new', async () => {
  assert.equal((await existingNewsIds(() => assert.fail('No request expected'), [])).size, 0);
  await assert.rejects(existingNewsIds(async () => { throw new Error('offline'); }, [{ id: 'a' }]), /offline/);
  await assert.rejects(existingNewsIds(async () => null, [{ id: 'a' }]), /doğrulanamadı/);
  await assert.rejects(existingNewsIds(() => assert.fail('Oversize ID must not be sent'), [{ id: 'x'.repeat(7000) }]), /sorgu sınırını/);
});
