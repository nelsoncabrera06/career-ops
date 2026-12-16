// tests/providers/joppy.test.mjs — provider-contract tests for the Joppy MCP
// provider (providers/joppy.mjs). Stubs the MCP transport; no network, no db.
import { pass, fail, ROOT } from '../helpers.mjs';
import { join } from 'path';
import { pathToFileURL } from 'url';

console.log('\nProvider — joppy');

try {
  const mod = await import(pathToFileURL(join(ROOT, 'providers/joppy.mjs')).href);
  const joppy = mod.default;

  if (joppy.id === 'joppy') pass('joppy.id is "joppy"');
  else fail(`joppy.id is ${JSON.stringify(joppy.id)}`);

  if (joppy.detect({ provider: 'joppy' })?.url === 'https://mcp.joppy.me/mcp/candidates') {
    pass('joppy.detect() claims explicit provider:joppy');
  } else {
    fail(`joppy.detect() explicit = ${JSON.stringify(joppy.detect({ provider: 'joppy' }))}`);
  }
  if (joppy.detect({ name: 'Joppy' }) === null) pass('joppy.detect() returns null without provider:joppy');
  else fail('joppy.detect() should require provider:joppy');

  process.env.JOPPY_ACCESS_TOKEN = 'test-token';
  let calls = [];
  let page = 0;

  const jsonResponse = (body, headers = {}) => ({
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    text: async () => JSON.stringify(body),
  });

  const ctx = {
    async fetchResponse(url, opts) {
      const body = JSON.parse(opts.body);
      calls.push({ method: body.method, name: body.params?.name, args: body.params?.arguments });
      if (body.method === 'initialize') return jsonResponse({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } }, { 'mcp-session-id': 'sess-1' });
      if (body.method === 'notifications/initialized') return { headers: { get: () => null }, text: async () => '' };
      if (body.method === 'tools/call' && body.params.name === 'list_opportunities') {
        page += 1;
        if (page === 1) {
          return jsonResponse({
            jsonrpc: '2.0', id: body.id, result: {
              structuredContent: {
                opportunities: [
                  { jobUid: 'uid-1', title: 'DevOps Engineer', company: 'Acme', source: 'joppy', salaryPublished: true, salaryMin: 50000, salaryMax: 65000, workModels: ['hybrid'], cities: ['Madrid, Spain'], publishedAt: '2026-12-14T11:04:14.453Z' },
                  { jobUid: 'uid-2', title: 'Backend Engineer', company: 'Globex', source: 'joppy', workModels: ['remote', 'hybrid'], cities: [], publishedAt: 'bad-date' },
                ],
                hasMore: true, nextCursor: 'cur-2',
              },
            },
          });
        }
        return jsonResponse({
          jsonrpc: '2.0', id: body.id, result: {
            structuredContent: {
              opportunities: [
                { jobUid: 'uid-3', title: 'Platform Engineer', company: 'Elastic', source: 'external', cities: ['Spain'], publishedAt: '2026-12-15T10:00:00.000Z' },
              ],
              hasMore: false, nextCursor: null,
            },
          },
        });
      }
      if (body.method === 'tools/call' && body.params.name === 'get_apply_link') {
        return jsonResponse({
          jsonrpc: '2.0', id: body.id, result: {
            content: [{ type: 'text', text: 'Application link: https://jobs.example.com/role/42).' }],
          },
        });
      }
      throw new Error(`unexpected MCP call ${body.method} ${body.params?.name || ''}`);
    },
    async fetchJson() { throw new Error('fetchJson should not be called with JOPPY_ACCESS_TOKEN set'); },
  };

  const jobs = await joppy.fetch({ name: 'Joppy', provider: 'joppy' }, ctx);
  if (jobs.length === 3) pass('joppy.fetch() returns both pages (2 + 1 jobs)');
  else fail(`joppy.fetch() returned ${jobs.length} jobs: ${JSON.stringify(jobs)}`);

  if (calls.some((c) => c.name === 'list_opportunities' && c.args?.cursor === 'cur-2')) {
    pass('joppy.fetch() follows nextCursor');
  } else {
    fail('joppy.fetch() did not request the second page cursor');
  }

  const [a, b, c] = jobs;
  if (a?.url === 'https://app.joppy.me/job/uid-1/web' && a.title === 'DevOps Engineer' && a.company === 'Acme'
      && a.location === 'Madrid, Spain' && a.workplaceType === 'hybrid'
      && a.postedAt === Date.parse('2026-12-14T11:04:14.453Z')
      && a.salary?.min === 50000 && a.salary?.max === 65000) {
    pass('joppy job maps title/company/location/url/salary/postedAt/workplaceType');
  } else {
    fail(`joppy job mapping = ${JSON.stringify(a)}`);
  }
  if (b?.url === 'https://app.joppy.me/job/uid-2/web' && b.location === 'remote, hybrid'
      && b.workplaceType === undefined && b.postedAt === undefined) {
    pass('joppy job tolerates multi work models, empty cities and bad dates');
  } else {
    fail(`joppy fallback job = ${JSON.stringify(b)}`);
  }
  if (c?.url === 'https://jobs.example.com/role/42' && c.company === 'Elastic') {
    pass('external job uses get_apply_link URL (trailing punctuation stripped)');
  } else {
    fail(`joppy external job = ${JSON.stringify(c)}`);
  }

  // Probe mode: ctx.maxPages=1 stops after the first page and skips apply links.
  calls = [];
  page = 0;
  const probeCtx = { ...ctx, maxPages: 1 };
  const probeJobs = await joppy.fetch({ name: 'Joppy', provider: 'joppy' }, probeCtx);
  if (probeJobs.length === 2 && !calls.some((c) => c.name === 'get_apply_link')) {
    pass('probe (ctx.maxPages=1) reads only page 1 and skips external apply-link lookups');
  } else {
    fail(`probe result: ${probeJobs.length} jobs, calls=${JSON.stringify(calls.map((c) => c.name))}`);
  }

  delete process.env.JOPPY_ACCESS_TOKEN;
} catch (err) {
  fail(`joppy provider test crashed: ${err?.stack || err}`);
}
