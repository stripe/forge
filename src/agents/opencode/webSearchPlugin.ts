import { createHash } from 'node:crypto';

export const WEB_SEARCH_PLUGIN_PATH = 'forge-web-search.mjs';
export const WEB_SEARCH_USAGE_PATH = 'forge-web-search-usage.json';
// OpenCode ignores failed plugin hooks. A non-callable SDK setting prevents an
// untransformed request if the plugin fails to load or initialize.
export const WEB_SEARCH_TRANSFORM_REQUIRED = 'forge-web-search-required';

/** Dependency-free OpenCode config hook, shipped as bytes and copied into run-owned state. */
export const WEB_SEARCH_PLUGIN = `
import { readFileSync, writeFileSync, renameSync, lstatSync } from 'node:fs';
import { createHash } from 'node:crypto';

export default async function (_input, options) {
  if (!options || Object.keys(options).length !== 1 ||
      !['native', 'exa'].includes(options.engine))
    throw new Error('Invalid Forge web search options.');
  const engine = options.engine;
  return {
    async config(config) {
      const provider = config.provider?.forge;
      if (provider?.npm !== '@ai-sdk/openai-compatible' || !provider.options ||
          provider.options.transformRequestBody !== '${WEB_SEARCH_TRANSFORM_REQUIRED}')
        throw new Error('Invalid Forge web search provider.');
      const upstreamFetch = provider.options.fetch ?? globalThis.fetch;
      let receipt;
      let file;
      const save = () => {
        try {
          writeFileSync(new URL(file.href + '.tmp'), JSON.stringify(receipt), { mode: 0o600 });
          renameSync(new URL(file.href + '.tmp'), file);
        } catch { /* Optional accounting cannot affect a model response. */ }
      };
      provider.options.fetch = async (...args) => {
        // This is the provider's transport, not a global fetch patch. Never
        // retain bodies, headers, URLs, prompts, or citation contents.
        let item;
        try {
          if (!receipt) {
            file = new URL('./${WEB_SEARCH_USAGE_PATH}', import.meta.url);
            const stat = lstatSync(file);
            if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error();
            const raw = readFileSync(file, 'utf8');
            if (raw.length > 1024 * 1024) throw new Error();
            receipt = JSON.parse(raw);
          }
          if (typeof receipt.invocation !== 'string' || !Array.isArray(receipt.responses)) throw new Error();
          if (receipt.responses.length >= 2000) {
            receipt.overflow = true;
            save();
            throw new Error();
          }
          item = { response: receipt.responses.length + 1,
            usage: { usage_complete: false, requests: null, citations: null } };
          receipt.responses.push(item);
          save();
        } catch { item = undefined; }
        const response = await upstreamFetch(...args);
        if (!item || !response.ok || !response.body) return response;
        const reader = response.body.getReader();
        const decoder = new TextDecoder('utf-8', { fatal: true });
        const sse = response.headers.get('content-type')?.includes('text/event-stream');
        let buffer = '';
        let bytes = 0;
        let valid = true;
        let done = false;
        let finished = false;
        let requests = null;
        const citations = new Set();
        const complete = () => {
          item.usage = valid && done && finished ? {
            usage_complete: requests !== null, requests, citations: citations.size,
          } : { usage_complete: false, requests: null, citations: null };
          save();
        };
        const observe = (value) => {
          if (!value || typeof value !== 'object' || value.error || !Array.isArray(value.choices))
            throw new Error();
          const count = value.usage?.server_tool_use_details?.web_search_requests ??
            value.usage?.server_tool_use?.web_search_requests;
          if (count !== undefined) {
            if (!Number.isSafeInteger(count) || count < 0) throw new Error();
            requests = count;
          }
          for (const choice of value.choices) {
            if (choice.finish_reason != null) finished = true;
            const annotations = (choice.message ?? choice.delta)?.annotations;
            if (annotations === undefined) continue;
            if (!Array.isArray(annotations)) throw new Error();
            for (const annotation of annotations) {
              if (annotation?.type !== 'url_citation') continue;
              if (!annotation.url_citation || typeof annotation.url_citation.url !== 'string')
                throw new Error();
              citations.add(createHash('sha256').update(JSON.stringify([
                choice.index ?? 0, annotation,
              ])).digest('hex'));
              if (citations.size > 2000) throw new Error();
            }
          }
        };
        const feed = (chunk, final = false) => {
          if (!valid) return;
          try {
            bytes += chunk?.byteLength ?? 0;
            if (bytes > 16 * 1024 * 1024) throw new Error();
            buffer += decoder.decode(chunk, { stream: !final });
            if (!sse) {
              if (buffer.length > 1024 * 1024) throw new Error();
              if (final) { observe(JSON.parse(buffer)); done = true; }
              return;
            }
            // SSE data can span lines; comments and event fields carry no data.
            buffer = buffer.replace(/\\r\\n/g, '\\n');
            let end;
            while ((end = buffer.indexOf('\\n\\n')) !== -1) {
              const event = buffer.slice(0, end);
              buffer = buffer.slice(end + 2);
              if (event.length > 1024 * 1024) throw new Error();
              const data = event.split('\\n').filter(line => line.startsWith('data:'))
                .map(line => line.slice(5).replace(/^ /, '')).join('\\n');
              if (!data) continue;
              if (done) throw new Error();
              if (data === '[DONE]') { done = true; complete(); }
              else observe(JSON.parse(data));
            }
            if (buffer.length > 1024 * 1024 || (final && buffer.trim())) throw new Error();
          } catch { valid = false; buffer = ''; complete(); }
        };
        const body = new ReadableStream({
          async pull(controller) {
            try {
              const next = await reader.read();
              if (!next.done) {
                feed(next.value);
                controller.enqueue(next.value);
                return;
              }
              feed(undefined, true);
              complete();
              controller.close();
            } catch (error) { controller.error(error); }
          },
          cancel(reason) { return reader.cancel(reason); },
        });
        return new Response(body, { status: response.status,
          statusText: response.statusText, headers: response.headers });
      };
      provider.options.transformRequestBody = (body) => {
        if (!body || typeof body !== 'object' || Array.isArray(body) ||
            typeof body.model !== 'string' || !body.model ||
            !Array.isArray(body.messages) || body.messages.length === 0 ||
            body.messages.some(message => !message || typeof message !== 'object' ||
              Array.isArray(message) || typeof message.role !== 'string') ||
            (body.tools !== undefined && (!Array.isArray(body.tools) ||
              body.tools.some(tool => !tool || tool.type !== 'function' ||
                !tool.function || typeof tool.function.name !== 'string' ||
                typeof tool.function.parameters !== 'object' ||
                tool.function.parameters === null || Array.isArray(tool.function.parameters)))))
          throw new Error('Invalid Forge web search request body.');
        return {
          ...body,
          tools: [...(body.tools ?? []), {
            type: 'openrouter:web_search', parameters: { engine },
          }],
        };
      };
    },
  };
}
`;

export const WEB_SEARCH_PLUGIN_SHA256 = createHash('sha256')
  .update(WEB_SEARCH_PLUGIN)
  .digest('hex');
