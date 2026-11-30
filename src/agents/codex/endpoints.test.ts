import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'vitest';
import { createDefaultCliComposition } from '../../cli.ts';
import type { CompletionProvider } from '../../contracts/completion.ts';
import { credentialReference } from '../../contracts/credentials.ts';
import {
  codexEndpointCredentialEnvironment,
  parseCodexEndpoints,
} from './endpoints.ts';

describe('Codex endpoint host mapping', () => {
  it('parses only its API roots into frozen mappings, without reading keys', () => {
    assert.deepEqual(parseCodexEndpoints({ OPENAI_BASE_URL: 'x' }), {});
    const endpoints = parseCodexEndpoints({
      CODEX_ENDPOINT_OPENROUTER_BASE_URL: 'https://openrouter.ai/api/v1',
      CODEX_ENDPOINT_GATEWAY_2_BASE_URL: 'https://gateway.example/v1',
      CODEX_ENDPOINT_UNSET_BASE_URL: '',
      OPENCODE_ENDPOINT_OTHER_BASE_URL: 'https://other.example/v1',
      get CODEX_ENDPOINT_OPENROUTER_API_KEY(): string {
        throw new Error('Endpoint parsing must not read credentials.');
      },
    });
    assert.deepEqual(endpoints, {
      openrouter: {
        baseUrl: 'https://openrouter.ai/api/v1',
        credential: 'codex.endpoint.openrouter.api-key',
      },
      gateway_2: {
        baseUrl: 'https://gateway.example/v1',
        credential: 'codex.endpoint.gateway_2.api-key',
      },
    });
    assert.ok(Object.isFrozen(endpoints));
    assert.ok(Object.isFrozen(endpoints.openrouter));
    for (const variable of [
      'CODEX_ENDPOINT__BASE_URL',
      'CODEX_ENDPOINT_bad_BASE_URL',
      'CODEX_ENDPOINT_1X_BASE_URL',
    ])
      assert.throws(
        () => parseCodexEndpoints({ [variable]: 'https://x.example' }),
        /does not name an endpoint/,
      );
    assert.equal(
      codexEndpointCredentialEnvironment('codex.endpoint.openrouter.api-key'),
      'CODEX_ENDPOINT_OPENROUTER_API_KEY',
    );
    for (const reference of [
      'openai.api-key',
      'opencode.endpoint.openrouter.api-key',
      'codex.endpoint.Bad.api-key',
    ])
      assert.equal(codexEndpointCredentialEnvironment(reference), undefined);
  });

  it('resolves named keys independently of Codex defaults, host completions, and OpenCode', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'forge-codex-endpoints-'));
    try {
      const environment = {
        OPENAI_BASE_URL: 'https://host.example/v1',
        OPENAI_API_KEY: 'host-key',
        CODEX_API_KEY: 'default-agent-key',
        CODEX_ENDPOINT_OPENROUTER_BASE_URL: 'https://openrouter.example/api/v1',
        CODEX_ENDPOINT_OPENROUTER_API_KEY: 'named-agent-key',
        OPENCODE_ENDPOINT_OPENROUTER_BASE_URL: 'https://other.example/v1',
        OPENCODE_ENDPOINT_OPENROUTER_API_KEY: 'other-key',
        MY_ROUTER_KEY: 'override-key',
      };
      const scope = {
        runId: 'endpoint-test',
        purpose: 'agent',
        signal: new AbortController().signal,
      };
      const selection = {
        adapter: 'codex',
        provider: 'openai',
        model: 'openai/gpt-6.2-sol',
        endpoint: 'openrouter',
      };
      for (const override of [false, true]) {
        const composition = await createDefaultCliComposition({
          datasetRoot: root,
          resultsRoot: root,
          environment,
          ...(override
            ? {
                credentialBindings: {
                  'codex.endpoint.openrouter.api-key': 'MY_ROUTER_KEY',
                },
              }
            : {}),
        });
        const codex = composition.agents.get('codex')!;
        const reference =
          codex.requirements(selection).environment.credentials!.CODEX_API_KEY!
            .reference;
        assert.equal(reference, 'codex.endpoint.openrouter.api-key');
        assert.equal(
          await composition.credentialResolver.resolve(reference, scope),
          override ? 'override-key' : 'named-agent-key',
        );
        assert.equal(
          codex.probeModel!(selection).endpoint,
          'https://openrouter.example/api/v1/responses',
        );
        const { endpoint: _endpoint, ...defaultSelection } = selection;
        assert.equal(
          codex.probeModel!(defaultSelection).endpoint,
          'https://host.example/v1/responses',
        );
        assert.equal(
          await composition.credentialResolver.resolve(
            credentialReference('openai.api-key'),
            scope,
          ),
          'default-agent-key',
        );
        const host = (
          composition.completionProviders as ReadonlyMap<
            string,
            CompletionProvider
          >
        ).get('openai')!;
        for (const purpose of ['judge', 'role_player'] as const) {
          const model = { provider: 'openai', model: 'gpt-6.1-sol' };
          assert.equal(
            host.probeModel!({ model, purpose }).endpoint,
            'https://host.example/v1/responses',
          );
          const key = host.requirements({ model, purpose }).credentials.apiKey!
            .reference;
          assert.equal(
            await composition.credentialResolver.resolve(key, {
              ...scope,
              purpose,
            }),
            'host-key',
          );
        }
      }
      for (const missing of ['baseUrl', 'key'] as const) {
        const composition = await createDefaultCliComposition({
          datasetRoot: root,
          resultsRoot: root,
          environment: {
            ...environment,
            ...(missing === 'baseUrl'
              ? { CODEX_ENDPOINT_OPENROUTER_BASE_URL: undefined }
              : { CODEX_ENDPOINT_OPENROUTER_API_KEY: undefined }),
          },
        });
        const codex = composition.agents.get('codex')!;
        if (missing === 'baseUrl')
          assert.throws(
            () => codex.requirements(selection),
            /set CODEX_ENDPOINT_OPENROUTER_BASE_URL/,
          );
        else
          await assert.rejects(
            composition.credentialResolver.resolve(
              codex.requirements(selection).environment.credentials!
                .CODEX_API_KEY!.reference,
              scope,
            ),
            /Set CODEX_ENDPOINT_OPENROUTER_API_KEY/,
          );
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
