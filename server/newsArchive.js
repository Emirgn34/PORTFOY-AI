export const NEWS_RETENTION_DAYS = 30;
const RETENTION_MS = NEWS_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const MAX_QUERY_LENGTH = 6000;
const MAX_IDS_PER_QUERY = 100;

/** Dated articles older than the archive window must not be fetched back after cleanup. */
export function recentNewsArticles(articles, now = Date.now()) {
  const cutoff = Number(now) - RETENTION_MS;
  return articles.filter((article) => {
    if (!article.publishedAt) return true; // The DB uses created_at for undated news.
    const published = Date.parse(article.publishedAt);
    return Number.isFinite(published) && published >= cutoff;
  });
}

function lookupPath(ids) {
  const literals = ids.map((id) => `"${id.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);
  const query = new URLSearchParams({
    select: 'id',
    id: `in.(${literals.join(',')})`,
    limit: String(ids.length),
  });
  return `news?${query}`;
}

/** Check only incoming IDs, rather than downloading the symbol's entire archive. */
export async function existingNewsIds(request, articles) {
  const ids = [...new Set(articles.map((article) => article.id))];
  const batches = [];
  let batch = [];
  for (const id of ids) {
    if (typeof id !== 'string' || !id) throw new Error('Haber kimliği geçersiz.');
    const next = [...batch, id];
    if (next.length > MAX_IDS_PER_QUERY || lookupPath(next).length > MAX_QUERY_LENGTH) {
      if (batch.length) batches.push(batch);
      batch = [];
    }
    batch.push(id);
    if (lookupPath(batch).length > MAX_QUERY_LENGTH) throw new Error('Haber kimliği sorgu sınırını aşıyor.');
  }
  if (batch.length) batches.push(batch);

  const known = new Set();
  for (const entries of batches) {
    const rows = await request(lookupPath(entries));
    if (!Array.isArray(rows)) throw new Error('Haber kimlikleri doğrulanamadı.');
    const requested = new Set(entries);
    for (const row of rows) if (requested.has(row.id)) known.add(row.id);
  }
  return known;
}
