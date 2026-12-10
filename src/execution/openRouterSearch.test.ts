import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'vitest';
import {
  OPEN_CODE_MODEL_PROFILE,
  openCodeStream,
} from '../../test/support/opencode.ts';
import {
  createOpenCodeAdapter,
  OPENCODE_STATE_ID,
} from '../agents/opencode/index.ts';
import { WEB_SEARCH_USAGE_PATH } from '../agents/opencode/webSearchPlugin.ts';
import { credentialReference } from '../contracts/credentials.ts';
import {
  createArtifactStore,
  parseRunResult,
  verifyCompletedRun,
} from '../results/index.ts';
import {
  createFakeRuntimeAdapter,
  createMemoryRunInputProvider,
  createStaticCredentialResolver,
  createTestResolvedRunPlan,
} from '../testing/index.ts';
import { summarizeOpenRouterSearch } from '../webSearch/openRouterUsage.ts';
import { executeEval } from './execute.ts';

it('commits and verifies per-response OpenRouter search observations, preserving the host bridge shape', async () => {
  for (const bridge of [false, true]) {
    const root = await mkdtemp(path.join(tmpdir(), 'forge-router-result-'));
    try {
      const agent = createOpenCodeAdapter({
        baseUrl: 'https://openrouter.ai/api/v1',
      });
      const plan = createTestResolvedRunPlan({
        agent: {
          adapter: 'opencode',
          provider: 'openai-compatible',
          model: 'vendor/model',
          model_profile: {
            ...OPEN_CODE_MODEL_PROFILE,
            web_search: { engine: 'exa' },
          },
        },
        ...(bridge
          ? {
              treatmentSetup: [{ uses: 'forge/web-search' as const, with: {} }],
            }
          : {}),
        runtime: {
          adapter: 'docker',
          image: { kind: 'forge' },
          platform: 'linux/amd64',
          network: 'host',
          resources: {
            memory_bytes: 1024 ** 3,
            cpu_count: 1,
            process_count: 128,
          },
        },
      });
      const runtime = createFakeRuntimeAdapter({
        async command({ argv }) {
          if (argv.includes('--version'))
            return { stdout: '1.19.0', stderr: '', exitCode: 0, durationMs: 1 };
          if (argv.includes('export'))
            return { stdout: '', stderr: '', exitCode: 1, durationMs: 1 };
          const state =
            runtime.runs[0]!.stateDirectories.get(OPENCODE_STATE_ID)!.mutable;
          const receipt = JSON.parse(
            Buffer.from(await state.readFile(WEB_SEARCH_USAGE_PATH)).toString(),
          );
          await state.writeFile(
            WEB_SEARCH_USAGE_PATH,
            Buffer.from(
              JSON.stringify({
                ...receipt,
                responses: [
                  {
                    response: 1,
                    usage: { usage_complete: true, requests: 2, citations: 1 },
                  },
                  {
                    response: 2,
                    usage: {
                      usage_complete: false,
                      requests: null,
                      citations: 0,
                    },
                  },
                ],
              }),
            ),
          );
          return {
            stdout: openCodeStream({
              prompt: plan.interaction.effective_prompt,
              response: 'Done',
            }),
            stderr: '',
            exitCode: 0,
            durationMs: 1,
          };
        },
      });
      const completed = await executeEval({
        runId: 'router-search',
        plan,
        composition: {
          agents: new Map([[agent.id, agent]]),
          runtime: runtime.adapter,
          artifactStore: createArtifactStore({ root }),
          inputProvider: createMemoryRunInputProvider(),
          credentialResolver: createStaticCredentialResolver({
            'opencode.api-key': 'test-model-secret',
            'search-key': 'test-search-secret',
          }),
          webSearch: {
            baseUrl: 'http://127.0.0.1:1',
            credential: credentialReference('search-key'),
          },
        },
      });
      await verifyCompletedRun(completed.location);
      const search = completed.result.web_search!;
      const router =
        search.provider === 'openrouter' ? search : search.openrouter!;
      assert.equal(router.engine, 'exa');
      assert.deepEqual(router.usage, {
        usage_complete: false,
        requests: 2,
        citations: 1,
      });
      assert.deepEqual(
        router.responses.map(({ turn, response }) => [turn, response]),
        [
          [1, 1],
          [1, 2],
        ],
      );
      if (search.provider === 'forge/web-search') {
        assert.equal(search.native_search, 'disabled');
        assert.equal(search.usage.tool_calls, 0);
      }
      assert.throws(() =>
        parseRunResult({
          ...completed.result,
          web_search: { ...router, unknown: true },
        }),
      );
      assert.throws(() =>
        parseRunResult({
          ...completed.result,
          web_search: { ...router, usage: { ...router.usage, requests: -1 } },
        }),
      );
      const resultPath = path.join(completed.location, 'result.json');
      const saved = JSON.parse(await readFile(resultPath, 'utf8'));
      (bridge ? saved.web_search.openrouter : saved.web_search).engine =
        'native';
      await writeFile(resultPath, JSON.stringify(saved));
      await assert.rejects(
        verifyCompletedRun(completed.location),
        /OpenRouter search observation/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

it('keeps missing turns unknown and assigns response observations to each Forge turn', () => {
  const observed = [
    { response: 1, usage: { usage_complete: true, requests: 2, citations: 1 } },
  ];
  const summary = summarizeOpenRouterSearch('native', [
    observed,
    undefined,
    observed,
  ]);
  assert.deepEqual(summary.usage, {
    usage_complete: false,
    requests: 4,
    citations: 2,
  });
  assert.deepEqual(
    summary.responses.map(({ turn }) => turn),
    [1, 3],
  );
  assert.deepEqual(summarizeOpenRouterSearch('exa', [undefined]).usage, {
    usage_complete: false,
    requests: null,
    citations: null,
  });
});
