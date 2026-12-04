import { Logger } from '@nestjs/common';

export type SearchDoc = { id: string; title: string; description: string; updatedAt: Date };

const log = new Logger('BookSearch');
let synced = ''; // signature of the books last written to the index

async function es(path: string, body: string, type = 'application/json', method = 'POST') {
  // Hosted services (e.g. Bonsai) hand out https://user:password@host, which fetch refuses: send it as a header.
  const url = new URL(process.env.ELASTICSEARCH_URL!);
  const headers: Record<string, string> = { 'Content-Type': type };
  if (process.env.ELASTICSEARCH_API_KEY) headers.Authorization = `ApiKey ${process.env.ELASTICSEARCH_API_KEY}`;
  else if (url.username) headers.Authorization = `Basic ${Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString('base64')}`;
  const res = await fetch(`${url.origin}${url.pathname.replace(/\/$/, '')}${path}`, { method, headers, body, signal: AbortSignal.timeout(3000) });
  if (method === 'PUT' && res.status === 400) return undefined; // the index already exists
  if (!res.ok) throw new Error(`Elasticsearch answered ${res.status}`);
  return res.json() as Promise<any>;
}

/**
 * Ids of the matching books, best match first. `books` is what the caller may show, so anything stale in the index
 * (hidden or deleted books) is dropped. The index is rewritten whenever that list has changed.
 */
export async function searchBooks(books: SearchDoc[], q: string): Promise<string[]> {
  if (process.env.ELASTICSEARCH_URL && books.length) {
    const index = process.env.ELASTICSEARCH_INDEX || 'books';
    try {
      const signature = books.map((b) => `${b.id}:${b.updatedAt.getTime()}`).join();
      if (signature !== synced) {
        const lines = books.flatMap((b) => [JSON.stringify({ index: { _id: b.id } }), JSON.stringify({ title: b.title, description: b.description })]);
        await es(`/${index}`, '{}', 'application/json', 'PUT'); // some hosts do not create indexes automatically
        const written = await es(`/${index}/_bulk?refresh=true`, `${lines.join('\n')}\n`, 'application/x-ndjson');
        if (written.errors) throw new Error('Indexing the books failed');
        synced = signature;
      }
      const fields = ['title^3', 'description'];
      const found = await es(`/${index}/_search`, JSON.stringify({
        size: 1000,
        _source: false,
        query: {
          bool: {
            should: [
              { multi_match: { query: q, fields, fuzziness: 'AUTO' } }, // typos
              { multi_match: { query: q, fields, type: 'bool_prefix' } }, // half-typed words
            ],
          },
        },
      }));
      const visible = new Set(books.map((b) => b.id));
      return found.hits.hits.map((h: any) => h._id as string).filter((id: string) => visible.has(id));
    } catch (e: any) {
      synced = ''; // the index may be gone (e.g. the cluster was wiped): rewrite it next time
      log.warn(`Falling back to plain matching: ${e?.message}`);
    }
  }
  // No Elasticsearch: every typed word must appear somewhere. This does not forgive typos.
  const words = q.toLowerCase().split(/\s+/);
  return books.filter((b) => words.every((w) => `${b.title} ${b.description}`.toLowerCase().includes(w))).map((b) => b.id);
}
