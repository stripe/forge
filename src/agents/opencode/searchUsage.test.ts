import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { it } from 'vitest';
import type { OpenRouterSearchResponse } from '../../webSearch/openRouterUsage.ts';
import {
  WEB_SEARCH_PLUGIN,
  WEB_SEARCH_PLUGIN_PATH,
  WEB_SEARCH_TRANSFORM_REQUIRED,
  WEB_SEARCH_USAGE_PATH,
} from './webSearchPlugin.ts';

async function capture(
  fetcher: typeof fetch,
  check: (
    transport: typeof fetch,
    read: () => Promise<{ responses: OpenRouterSearchResponse[] }>,
  ) => Promise<void>,
) {
  const root = await mkdtemp(path.join(tmpdir(), 'forge-search-usage-'));
  try {
    const pluginPath = path.join(root, WEB_SEARCH_PLUGIN_PATH);
    await writeFile(pluginPath, WEB_SEARCH_PLUGIN);
    const receipt = path.join(root, WEB_SEARCH_USAGE_PATH);
    await writeFile(
      receipt,
      JSON.stringify({ invocation: 'test-invocation', responses: [] }),
    );
    const plugin = await import(pathToFileURL(pluginPath).href);
    const config = {
      provider: {
        forge: {
          npm: '@ai-sdk/openai-compatible',
          options: {
            transformRequestBody: WEB_SEARCH_TRANSFORM_REQUIRED,
            fetch: fetcher,
          },
        },
      },
    };
    await (await plugin.default({}, { engine: 'exa' })).config(config);
    await check(config.provider.forge.options.fetch, async () =>
      JSON.parse(await readFile(receipt, 'utf8')),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

it('captures raw streaming and non-streaming OpenRouter usage without changing response bytes', async () => {
  for (const streaming of [false, true]) {
    const body = await readFile(
      new URL(
        `../../../test/fixtures/opencode/openrouter-search.${streaming ? 'sse' : 'json'}`,
        import.meta.url,
      ),
      'utf8',
    );
    await capture(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              // Split CRLF separators and JSON across arbitrary transport chunks.
              const bytes = Buffer.from(
                streaming ? body.replace(/\n/g, '\r\n') : body,
              );
              for (let index = 0; index < bytes.length; index += 7)
                controller.enqueue(bytes.subarray(index, index + 7));
              controller.close();
            },
          }),
          {
            headers: {
              'content-type': streaming
                ? 'text/event-stream'
                : 'application/json',
            },
          },
        ),
      async (transport, read) => {
        const response = await transport(
          'https://example.com/chat/completions',
        );
        assert.equal(
          await response.text(),
          streaming ? body.replace(/\n/g, '\r\n') : body,
        );
        assert.deepEqual((await read()).responses, [
          {
            response: 1,
            usage: {
              usage_complete: true,
              requests: 2,
              citations: 1,
            },
          },
        ]);
        assert.equal(JSON.stringify(await read()).includes('https:'), false);
        assert.equal(
          JSON.stringify(await read()).includes('Found a source'),
          false,
        );
      },
    );
  }
});

it('keeps omitted or malformed counts unknown, and accepts explicit zero', async () => {
  for (const count of [undefined, null, -1, 1.5, '2', 0, 2]) {
    await capture(
      async () =>
        Response.json({
          choices: [
            {
              message: { role: 'assistant', content: 'Done' },
              finish_reason: 'stop',
            },
          ],
          usage: { server_tool_use_details: { web_search_requests: count } },
        }),
      async (transport, read) => {
        await (await transport('https://example.com')).text();
        const usage = (await read()).responses[0]!.usage;
        if (count === 0 || count === 2)
          assert.deepEqual(usage, {
            usage_complete: true,
            requests: count,
            citations: 0,
          });
        else {
          assert.equal(usage.requests, null);
          assert.equal(usage.usage_complete, false);
        }
      },
    );
  }
});

it('keeps counts unknown when the final SSE event has no terminating blank line', async () => {
  const fixture = await readFile(
    new URL(
      '../../../test/fixtures/opencode/openrouter-search.sse',
      import.meta.url,
    ),
    'utf8',
  );
  const body = fixture.trimEnd();
  assert.ok(body.endsWith('data: [DONE]'));
  await capture(
    async () =>
      new Response(body, {
        headers: { 'content-type': 'text/event-stream' },
      }),
    async (transport, read) => {
      const response = await transport('https://example.com');
      assert.equal(await response.text(), body);
      assert.deepEqual((await read()).responses, [
        {
          response: 1,
          usage: { usage_complete: false, requests: null, citations: null },
        },
      ]);
    },
  );
});

it('leaves interrupted streams and failed requests unknown and preserves concurrent responses', async () => {
  const fixture = await readFile(
    new URL(
      '../../../test/fixtures/opencode/openrouter-search.sse',
      import.meta.url,
    ),
    'utf8',
  );
  await capture(
    async () =>
      new Response(fixture.replace('data: [DONE]', ''), {
        headers: { 'content-type': 'text/event-stream' },
      }),
    async (transport, read) => {
      await (await transport('https://example.com')).text();
      assert.deepEqual((await read()).responses[0]!.usage, {
        usage_complete: false,
        requests: null,
        citations: null,
      });
    },
  );
  const body = await readFile(
    new URL(
      '../../../test/fixtures/opencode/openrouter-search.json',
      import.meta.url,
    ),
    'utf8',
  );
  await capture(
    async () => new Response(body),
    async (transport, read) => {
      const first = await transport('https://example.com');
      const second = await transport('https://example.com');
      await second.text();
      await first.text();
      assert.deepEqual(
        (await read()).responses.map((item) => item.usage.requests),
        [2, 2],
      );
    },
  );
  await capture(
    async () => {
      throw new Error('transport failure');
    },
    async (transport, read) => {
      await assert.rejects(transport('https://example.com'));
      assert.equal((await read()).responses[0]!.usage.requests, null);
    },
  );
});
