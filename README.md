# Stripe Forge

Forge runs and compares coding agents, models, and plugins on versioned tasks.
Each evaluation runs in an isolated environment, checks the agent's output,
and saves results and transcripts for inspection. Claude Code, Codex, and an
experimental OpenCode Chat Completions adapter are built in.

Forge is in early development. See the
[architecture and current limitations](docs/architecture.md#current-limitations)
when designing a benchmark.

- [Concept](#concept)
- [Requirements & Credentials](#requirements--credentials)
- [Installation](#installation)
- [Running Experiments](#running-experiments)
- [Results and Scores](#results-and-scores)
- [Development](#development)

## Concept

| Concept | What it means |
| --- | --- |
| Case | One task, its shared setup, interaction mode, checks, and judging criteria. |
| Dataset | A versioned collection of cases and fixtures, with a manifest listing each case's ID, version, and path. |
| Treatment | Setup applied after case setup, such as installing a plugin. A baseline has no additional setup. |
| Experiment | A dataset pin, treatments, agents/models, runtime choices, and a matrix of cases to evaluate. |
| Experiment run | One resumable execution of the selected matrix, with a checkpoint and report. |
| Eval run | One execution attempt for one case, treatment, agent, and repetition. Retries receive new eval run IDs. |

A flat matrix runs every combination of its cases, treatments, and agents.
Grouped matrices let different cases use different treatments or models in
one experiment. Forge resolves each selection into an immutable plan before
execution; running the experiment again creates a separate experiment run.

One-shot cases send a task to the coding agent once. Multi-turn cases use Ava,
Forge's role player, to act as the developer talking to the agent. Ava and the
criterion judge use host-side models independently of the coding agent.

Forge aims to make runs auditable: plans record declared inputs and Forge
identity, setup receipts record selected execution-time resolutions, and
results bind those records to evidence and outcomes. These records do not
promise identical reruns or complete capture of external state.

## Requirements & Credentials

For the built-in CLI, you need:

- Node.js 22 or newer, npm, and Git for installation from source. Forge is ESM-only.
- Git access to this repository. If access is restricted, authenticate Git
  with your GitHub account before installation.
- A running Linux Docker server and Docker CLI supporting `linux/amd64` or
  `linux/arm64`. `platform: native` selects the server's architecture.
- Network access to GitHub and npm for installation, and Docker Hub and npm
  for the first runtime image build. Marketplace treatments also need access
  to their public GitHub marketplace and selected source.
- Capacity for each concurrent eval run. Default runtime limits are 4 GiB
  memory, 2 CPUs, and 512 processes.
- Credentials for the selected coding agent and any host completion models.
  Execution makes potentially billable model calls; ordinary validation does not.

| Workload | Coding-agent credential | Ava/judge credential |
| --- | --- | --- |
| Claude Code, one-shot with checks only | `ANTHROPIC_API_KEY` | None |
| Claude Code with Ava or judging criteria | `ANTHROPIC_API_KEY` | Selected host provider credential |
| Codex, one-shot with checks only | `CODEX_API_KEY`, or the named endpoint key below | None |
| Codex with Ava or judging criteria | `CODEX_API_KEY`, or the named endpoint key below | Selected host provider credential |
| OpenCode with an OpenAI-compatible endpoint | `OPENCODE_API_KEY` | Selected host provider credential when Ava or judging is used |
| Ordinary `validate` or `plan` | None | None |

Export the required variables in your shell or credential manager before
running or resuming pending work. Use restricted, short-lived keys with
appropriate account limits: the evaluated agent receives its credential and
outbound network access. Keep secrets outside dataset and experiment files.

Ava and the judge each default to `provider: openai`, `model: gpt-6.1-sol`
when their model is omitted. Override either independently with
`models.role_player` or `models.judge`; the other keeps its default. Both
accept `provider: anthropic` or `provider: openai`. Selecting a coding agent
does not change either host model. For example, to use Sonnet for both:

```yaml
models:
  role_player: { provider: anthropic, model: claude-sonnet-4-6 }
  judge: { provider: anthropic, model: claude-sonnet-4-6 }
```

`models.judge` also takes an optional `mode`, how the judge answers each
criterion: `direct`, `explained` (the default), `option-critique`, or
`verbalized-sampling` with an optional `candidates` count (2–10, default 5).
See [Regrade saved runs](#regrade-saved-runs) for what each mode writes. The method is part of the
plan: `explained` is omitted from it so plans that do not set a mode keep their
identity, and verbalized sampling records its candidate count.

```yaml
models:
  judge: { provider: openai, model: gpt-6.1-sol, mode: verbalized-sampling, candidates: 5 }
```

OpenAI host completions use the Responses API with strict JSON Schema,
`store: false`, and `OPENAI_API_KEY` (credential reference
`openai.completion-api-key`). `OPENAI_BASE_URL` optionally sets the complete
API root, including `/v1`; Forge appends `/responses`. Codex without a named
`endpoint` uses the same URL but its separate `CODEX_API_KEY` credential.
Neither key falls back to the other. GPT-5 and later and o-series model identifiers omit
`temperature` and receive an output budget of at least 16,000 tokens to allow
for reasoning. Reasoning blocks are excluded from completion text.

The Anthropic provider requires Claude 4.5-or-newer model identifiers with
strict structured-output support. Opus 4.7 and later
and the Claude 5 generation reject explicit sampling parameters, so Forge
omits Ava's and the judge's `temperature` for them and those models use their
default sampling. Claude 5 models always think and thinking counts toward
the output limit, so Forge raises Ava's and the judge's limits to at least
16,000 tokens for them and ignores the returned thinking blocks.

For an Anthropic-compatible service, set both `ANTHROPIC_BASE_URL` and
`ANTHROPIC_AUTH_TOKEN`. When the URL is present, the CLI requires that token
instead of selecting `ANTHROPIC_API_KEY`. The service must support the APIs
used by Claude Code and host-side `/v1/messages`, including structured output.

Codex without `endpoint` optionally accepts `OPENAI_BASE_URL`, a complete
Responses-compatible API root such as `https://gateway.example.com/v1`. The CLI
reads `CODEX_API_KEY`, without falling back to `OPENAI_API_KEY`.
To route Codex independently of Ava and the judge, select a named endpoint:

```yaml
matrix:
  agents:
    - { adapter: codex, provider: openai, model: openai/gpt-6.2-sol, endpoint: openrouter }
```

```sh
export CODEX_ENDPOINT_OPENROUTER_BASE_URL=https://openrouter.ai/api/v1
export CODEX_ENDPOINT_OPENROUTER_API_KEY=your-openrouter-key
```

Codex sends the exact model ID to that root plus `/responses`, using the
endpoint's key with `store: false`. Ava and the judge keep `OPENAI_BASE_URL`
and `OPENAI_API_KEY`; a named Codex selection needs no `CODEX_API_KEY`.
Names start with a lowercase letter and contain up to 63 lowercase letters,
digits, or underscores. The host variables uppercase the name. A missing
`CODEX_ENDPOINT_<NAME>_BASE_URL` fails pure preflight; a missing
`CODEX_ENDPOINT_<NAME>_API_KEY` fails credential lookup before allocation.
The credential reference is `codex.endpoint.<name>.api-key`, overridable with
`--credential-env codex.endpoint.openrouter.api-key=MY_ROUTER_KEY`.
Like [OpenCode endpoints](#opencode-setup), the name participates in selection
identity and reports; URLs and keys stay outside plan and result metadata.
Keep the same host mapping on resume. Claude Code rejects `endpoint`.
Responses compatibility, tool support, and model availability require an eval
smoke; unknown exact model IDs have a null cost estimate.

Remote endpoints must use HTTPS and be reachable from the container; host-side
completions must also reach their endpoint. A host loopback address points at the
container when used by the agent, including names ending in `.localhost`.
A successful host-side request does not prove coding-agent connectivity.
For coding-agent model endpoints, the CLI creates no host bridge; supply an
endpoint reachable from the container. The optional Forge search tool uses
its own [host listener](#host-web-search). The development live suite has separate
[gateway bridge support](docs/codebase-guide.md#opt-in-live-tests).

For the [Stripe plugin treatment](docs/plugin-action.md), use
`with: {plugin: stripe}` and export `STRIPE_API_KEY` with an Agent API key.
To use a different host variable, pass
`--credential-env env:STRIPE_API_KEY=STRIPE_TEST_KEY`. Forge keeps this key on
the host and routes the bundled MCP connection through a run-owned credential
relay. The container receives a temporary relay token. Plugin runs need a local
Docker daemon with host reachability; see the [relay contract](docs/plugin-action.md#credentials-and-limitations).
Prepare the account or merchant outside Forge.

OpenCode requires `OPENCODE_BASE_URL`, a Chat Completions API root such as
`https://gateway.example.com/v1`, and `OPENCODE_API_KEY`. This supports the
protocol used by LiteLLM and other compatible gateways; each selected model
must support the configured tools and capabilities. Responses endpoints use
the separate Codex route. See [OpenCode setup](#opencode-setup).

Claude gateways that reject experimental beta headers can opt in with
`CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1`. Forge records this as
`disable_experimental_betas: true` on each selected Claude agent, includes it
in resume checks, and passes the setting to Claude. `0` clears the override.
The gateway must still support the agent and host judge APIs; validate this
with a complete eval in that environment.

The runtime installs pinned Claude Code, Codex, and OpenCode CLI releases from npm.
Their use remains subject to their providers' terms.

### Additional API credentials

Use `forge/credentials` when agent code needs an API credential independently of
a plugin. Declare variable names in case setup when every treatment, including
baseline, needs them:

```yaml
# case.yaml excerpt
setup:
  - uses: forge/credentials
    with:
      env:
        - API_TOKEN
```

For access specific to one treatment, put the same action in the experiment:

```yaml
# experiment.yaml excerpt
treatments:
  baseline:
    setup: []
  authenticated-api:
    setup:
      - uses: forge/credentials
        with:
          env:
            - API_TOKEN
```

`env` accepts 1–128 unique names matching `[A-Za-z_][A-Za-z0-9_]*`, each at most
255 characters. Supply names only; values stay outside authored files and plans.
The CLI requires an explicit host binding for each additional credential, even
when the host and runtime names match:

```sh
npx --no-install forge run --experiment ./my-eval/experiment.yaml \
  --credential-env env:API_TOKEN=EVAL_API_TOKEN
```

Export `EVAL_API_TOKEN` before running. The agent and its child processes receive
the value as `API_TOKEN`; setup commands do not. Missing bindings or values fail
before runtime allocation. Ordinary `validate` and `plan` do not read secret values.
Embedding hosts resolve `env:API_TOKEN` through their credential resolver.

This action adds requirements without adding automatic host bindings. Existing
bindings still apply: selecting `forge/plugin` with `plugin: stripe` already
binds `STRIPE_API_KEY` for its host relay. Declaring that key for command
environments in the same run is rejected.

## Installation

Install Forge directly from GitHub source in your consuming project:

```sh
npm install --save-dev git+https://github.com/stripe/forge.git
```

The installation builds the package from source. Commit `package-lock.json`
to retain the resolved Git commit, or append `#<commit-sha>` to the source URL
to select an explicit revision. Keep the same Forge revision when comparing
runs or reading saved artifacts.

The examples below use the locally installed `npx --no-install forge` command.
We plan to publish Forge to npm so it can be installed by package name;
the supported installation path here is GitHub source.

For work on Forge itself, see [Development](#development).

## Running Experiments

### Run your first experiment

Datasets ship with an experiment that runs them. For a working example, copy
the [Stripe integration sample experiment](https://github.com/stripe/forge/tree/main/experiments/stripe-integration-public-evals)
and [dataset](https://github.com/stripe/forge/tree/main/datasets/stripe-integration-public-evals)
into `my-eval/` in the project where you installed Forge, keeping their
relative layout:

```text
my-eval/
├── experiments/stripe-integration-public-evals/experiment.yaml
└── datasets/stripe-integration-public-evals/
    ├── manifest.json
    └── cases/ (69 cases, including payments-onetime.case.yaml)
```

Copy the whole `cases/` directory — the manifest lists all 69 case paths and
`loadDataset` requires each to exist, so a partial copy fails validation even
though the bundled experiment only selects `payments-onetime`. The sample
evaluates a Stripe Checkout integration using Claude Code, Ava, and a
criterion judge. Claude Code uses the Anthropic credential; Ava and the
judge use the default Sol model and the OpenAI completion credential.
The dataset is separate from the installed Forge package; preserve its bytes.
The experiment's `dataset.path` resolves relative to the experiment file.

Validate without Docker allocation or model credentials, then run with your
Anthropic and OpenAI keys configured:

```sh
npx --no-install forge validate --experiment ./my-eval/experiments/stripe-integration-public-evals/experiment.yaml
export ANTHROPIC_API_KEY=your-restricted-key
export OPENAI_API_KEY=your-openai-key
npx --no-install forge run \
  --experiment ./my-eval/experiments/stripe-integration-public-evals/experiment.yaml \
  --output ./results --run-id payments-001 > run-summary.json
```

Execution uses Docker and makes model calls. Progress goes to stderr and the
experiment run's `events.jsonl`.
`run-summary.json` contains the experiment run ID, output location, and
checkpoint/report paths. Every invocation without `--resume` starts a new
experiment run. See [Results and Scores](#results-and-scores) to inspect it.

To inspect the resolved plan before execution:

```sh
npx --no-install forge plan --experiment ./my-eval/experiments/stripe-integration-public-evals/experiment.yaml
```

Planning with `platform: native` queries the Docker server's architecture
without building or allocating a runtime. `validate --host` additionally
builds and starts temporary runtimes, installs the selected setup, and checks
configured plugin MCP servers through each agent's native client. It initializes
MCP and discovers tools without invoking them or making model calls. It requires
the required MCP keys, and reports model authentication as untested. Failures
name the stage; temporary runtimes are disposed after success or failure.

Use `validate --probe-models` to test model IDs, keys, and host structured output
before starting an eval. It uses the same selection filters as `run` and prints
the full list of model names, providers, adapters, and roles to stderr before
sending them:

```sh
npx --no-install forge validate --probe-models --experiment ./my-eval/experiment.yaml
```

This opt-in check makes paid requests: one small request per distinct agent
adapter/provider/model, plus one strict structured-output request per used Ava
and judge model, separately for each role. It uses the same endpoint routing
and credential bindings as execution, including `--credential-env` overrides.
It sends fixed test prompts with no case content. JSON on stdout includes
`model_probes` with each `outcome`: `ok`, `unknown_model`, `auth`,
`missing_structured_output`, `rate_limited`, `timeout`, or `other`.
Failures may also include an allowlisted `reason` and `http_status`, never raw
provider errors or endpoint URLs. Only model-specific error signals produce
`unknown_model`; routing or parameter errors without such signals stay `other`.
Any failed probe sets `valid: false` and exits with status 1; probes do not retry.
A failed or unavailable probe does not stop the remaining models. Each probe has
a one-minute deadline, including key lookup, or a lower provider timeout.

This tests models from the host. It does not exercise an agent CLI, container,
setup, tools, or container connectivity. Use `validate --host` for runtime
readiness. The flags can be combined; host readiness runs first and must pass
before model requests start. A successful model probe does not prove
that an eval will succeed. Agent tests allow a truncated response from their
small token budget; host tests require a valid structured response. Host
providers may raise the output budget to allow for model reasoning.

For a payment case with Stripe MCP and both agents, use the portable
[plugin experiment](https://github.com/stripe/forge/blob/main/experiments/stripe-integration-public-evals/plugin-experiment.yaml);
its `dataset.path` locates the dataset relative to the experiment file:

```sh
export STRIPE_API_KEY=your-agent-api-key
npx --no-install forge validate --host --experiment ./my-eval/plugin-experiment.yaml
export ANTHROPIC_API_KEY=your-anthropic-key
export OPENAI_API_KEY=your-openai-key
export CODEX_API_KEY=your-codex-key
npx --no-install forge run --experiment ./my-eval/plugin-experiment.yaml --output ./results
```

Use `--agent claude-code` or `--agent codex` to select one adapter. Host-side Ava
and judging use the experiment’s `models` configuration for either agent.

### Docker networking

Docker's normal network is the default. To reach services bound to the host,
set `runtime.network: host` in the experiment, or export
`FORGE_DOCKER_NETWORK=host`. Image builds have a separate opt-in:
`runtime.build_network: host` or `FORGE_DOCKER_BUILD_NETWORK=host`. An explicit
`default` environment value clears the matching authored option.

Set `FORGE_HTTP_PROXY`, `FORGE_HTTPS_PROXY`, and `FORGE_NO_PROXY` when builds
and container commands need a proxy. Forge passes these explicit settings as
standard Docker proxy build args and command environment variables, without
changing image assets. Ambient host proxy variables are not forwarded. URL
credentials are unsupported; these nonsecret addresses are saved in the plan.
They can also be authored as `runtime.proxy.http`, `.https`, and `.no_proxy`.
An empty override clears that proxy field.

These effective settings are saved in the plan; changing them prevents resume
from reusing the old configuration. Host networking shares the host's network
namespace, including ports and loopback. It requires Linux Docker or Docker
Desktop 4.34+ with host networking enabled. Concurrent runs can compete for
ports. See the [runtime boundary](docs/architecture.md#built-in-docker-runtime).

### Select from an experiment

The bundled experiment defines the available cases, treatments, and agents.
CLI case filters use the IDs declared inside the released case files.
`dataset.path` resolves relative to the experiment file.

`run` and `validate` check every matching matrix selection. These optional filters
select existing combinations; `plan` requires exactly one match:

```text
--case <case-id>                 --case-file <path-to-listed-case-file>
--treatment <treatment-id>        --agent <adapter-id>
--provider <provider-id>          --model <model-id>
--repetition <zero-based-index>
--group <group-id>
```

`--case` and `--case-file` are mutually exclusive. For example:

```sh
npx --no-install forge run \
  --experiment ./my-eval/experiments/stripe-integration-public-evals/experiment.yaml \
  --case stripe-integration-public-evals/payments-onetime --treatment baseline --agent claude-code
```

Groups may declare a unique optional `id`; see the
[grouped matrix contract](docs/architecture.md#matrix-expansion-and-selection).
Use `--group <id>` to select that group's combinations, intersected with any
other filters. Unknown IDs and filters matching no combinations are errors.
Plans, results, checkpoints, and report run rows retain `selection.group_id`
for named groups. Omit `--group` on resume; the saved group scope is restored.

`--run-id` names an **eval run** and requires one matching selection. Omit it
for an automatically generated ID. Experiment runs receive their own IDs.

### OpenCode setup

OpenCode support is experimental. Select `adapter: opencode`,
`provider: openai-compatible`, and the exact gateway model alias in your
experiment matrix. Embedded slashes in the model name are preserved.

Declare the model's actual limits and capabilities once on the agent selection,
so every treatment uses the same definition:

```yaml
matrix:
  agents:
    - adapter: opencode
      provider: openai-compatible
      model: gateway-code
      model_profile:
        limit: { context: 32000, output: 4000 }
        reasoning: false
        temperature: true
        attachment: false
```

`model_profile` is required for OpenCode. Limits must be positive safe integers,
with output no greater than context; all three capabilities are explicit
booleans. Unknown fields are rejected. Claude Code and Codex reject this field.
The adapter sets `tool_call: true`, so the model must support tools. A workspace
`opencode.json` is ignored. API routing and credentials stay outside the
experiment:

```sh
export OPENCODE_BASE_URL=https://gateway.example.com/v1
export OPENCODE_API_KEY=your-restricted-key
npx --no-install forge run --experiment ./my-eval/experiment.yaml --agent opencode
```

For a plugin comparison, select `baseline` and `stripe-plugin` in the matrix.
Keep `baseline.setup: []`; add `uses: forge/plugin` with
`with: {plugin: stripe}` only to `stripe-plugin`. Both use the model profile
above. The plugin arm reaches Stripe through the host relay, so neither arm has
the key in its environment. Declaring `STRIPE_API_KEY` through
`forge/credentials` for direct API access would expose it to tool shells and is
rejected in a plugin run.

OpenCode loads skills and MCP from the same Claude-format Stripe plugin used
by Claude Code and Codex. It does not load Claude-specific hooks, commands, or
agents. As with Codex, the Stripe marketplace is the trust root: Forge fetches
its catalog at unpinned HEAD and trusts its source SHA. The bundle's MCP URL
must be the fixed Stripe endpoint, which the host relay forwards to with the
key. The receipt records the catalog commit and installed
contents, but does not pin future installs. See the
[plugin contract](docs/plugin-action.md) for installation provenance and source
selection.

To compare inference providers for a model, name an `endpoint` on the OpenCode
agent selection. The name is experiment config: arms that differ only by endpoint are
different selections, and the name is recorded in `plan.json` and the selection
copy in `result.json`. Routing stays on the host, which maps each name to an API
root and key. Forge does not write the URL or key into the plan, results, or
reports:

```yaml
matrix:
  agents:
    - { adapter: opencode, provider: openai-compatible, model: gateway-code,
        endpoint: openrouter, model_profile: { ... } }
```

```sh
export OPENCODE_ENDPOINT_OPENROUTER_BASE_URL=https://openrouter.ai/api/v1
export OPENCODE_ENDPOINT_OPENROUTER_API_KEY=your-openrouter-key
```

OpenRouter chooses the upstream provider for each request unless the request
pins one. To pin it, add one optional line, `upstream_providers`, a list of
provider slugs in preference order (1 to 16 unique slugs):

```yaml
- { adapter: opencode, provider: openai-compatible, model: vendor/model,
    endpoint: openrouter, upstream_providers: [google-vertex], model_profile: { ... } }
```

Requests then carry `provider: {order: [...], allow_fallbacks: false}`. Without
the field the request is unchanged. Claude Code and Codex reject it. Like
`endpoint`, it is experiment config: it is part of selection identity, so arms
that differ in providers or their order are separate selections and separate
report groups, and it is recorded in `plan.json` and the selection copy in
`result.json`. URLs and keys stay host-only.

To give an OpenRouter-served model OpenRouter's server-side web search, add
`web_search` to its `model_profile`:

```yaml
- { adapter: opencode, provider: openai-compatible, model: vendor/model,
    endpoint: openrouter,
    model_profile: { ..., web_search: { engine: native } } }
```

`engine` is `native` (the upstream provider's own search where it has one,
such as Gemini on Vertex or Grok on xAI) or `exa`; `auto`, other values, and
extra fields are rejected, as are Claude Code and Codex. The selection must
use an OpenRouter endpoint: Forge does not check this, and other gateways may
reject or ignore the tool. Forge installs a shipped request plugin that appends
one `openrouter:web_search` tool to each Chat Completions request. It composes
with `upstream_providers`; the request then carries both the `provider` pin and
the search tool. If the plugin fails to load, the request is not sent. The
engine is part of selection identity and is recorded in `plan.json` and the
selection copy in `result.json`. Inline citations in the assistant's text reach
the reply, trajectory, and judge. Forge captures raw provider search-query counts
and structured citation counts before the SDK drops them, under
`result.json.web_search` with `provider: "openrouter"`, the selected `engine`,
`usage`, and per-response records keyed by Forge turn. A positive
`usage.requests` confirms provider-reported search activity; missing counts stay
`null` with `usage.usage_complete: false`. Selecting search alone still does not
prove use. Citation contents remain unavailable to the judge, and Forge adds no
local search tool call. See the [adapter contract](docs/architecture.md#coding-agent-adapters)
for counting and capture limits. Selections without `web_search` are unchanged.

Names use lowercase letters, digits, and underscores; the credential reference
is `opencode.endpoint.<name>.api-key`. Selections without `endpoint` keep
`OPENCODE_BASE_URL` and `OPENCODE_API_KEY`. An endpoint name with no
`OPENCODE_ENDPOINT_<NAME>_BASE_URL` fails before any credential lookup. The
name does not capture where the host sends it, so use the same host mapping when
resuming. Two exceptions remain: if the agent echoes the URL in its own output,
that text is kept in the normalized transcript (`trajectory.json`,
`interaction.json`), and the restricted native artifact keeps raw agent output
unredacted.

The CLI credential reference is `opencode.api-key`; use
`--credential-env opencode.api-key=MY_GATEWAY_KEY` to bind another environment
variable. Ava and judging keep their independent `models` configuration.
See the [adapter contract and limitations](docs/architecture.md#coding-agent-adapters)
for configuration isolation and native evidence behavior.

### Host web search

Add `forge/web-search` to each compared treatment to give Claude Code, Codex,
and OpenCode the same host-run MCP tool. Use a named control treatment: the
reserved `baseline` requires empty setup.

```yaml
runtime:
  network: host
treatments:
  control:
    setup:
      - uses: forge/web-search
        with: {}
```

The action accepts no options. Put it after any setup that writes MCP or
OpenCode configuration, and include it in every treatment being compared.
Forge disables each harness's native search for these runs. OpenCode also keeps
its broad experimental flag off as part of this condition. Without the action,
existing search behavior is unchanged. `call_web_search` accepts `{query}` and
returns URLs and optional titles; open the returned URLs separately for content.
It uses `gpt-4.1-mini` with `external_web_access: false` and makes potentially
billable host-side requests.

Without `FORGE_WEB_SEARCH_BASE_URL`, search uses the same upstream and key as
Ava and the judge: the OpenAI completion provider's `OPENAI_BASE_URL` (a
trailing `/v1` is dropped, since Forge appends `/v1/responses`) and its
completion-key binding, or `https://api.openai.com` when `OPENAI_BASE_URL` is
unset. That URL gets the provider's transport rule: HTTPS, or HTTP only for a
loopback host such as `localhost` or `*.localhost`. When
`FORGE_WEB_SEARCH_BASE_URL` is set, it must use HTTPS (HTTP only for loopback
hosts, by the same rule), and the CLI binds `FORGE_WEB_SEARCH_API_KEY` with no
fallback to the completion key; an unset key fails credential lookup, only for
runs that use the action. An absent-URL run with `FORGE_WEB_SEARCH_API_KEY` set
uses that key instead of the completion key. Invalid settings fail pure
preflight without printing values.
`--credential-env forge.web-search-api-key=MY_SEARCH_KEY` is an explicit
override of that binding and is sent to whichever URL is configured. Keep the same host routing
when resuming; plans do not record the upstream endpoint.

Docker requires explicit `runtime.network: host` (or the existing
`FORGE_DOCKER_NETWORK=host` override). The per-eval listener binds host loopback
on a random port, reachable from the agent through host networking. Docker
Desktop must support and enable host networking. The Docker daemon must share
loopback with the Forge host; a remote daemon is unsupported for this action.
The upstream key stays in the host process. Only a random per-eval bearer enters the agent environment; MCP
files contain its environment reference. Forge closes the listener before
evidence selection and on failure.

Results record the condition and nullable usage under `web_search`, separately
from agent and Ava/judge usage. See the [search contract](docs/architecture.md#host-web-search)
for limits, accounting semantics, and provenance gaps.

### Concurrency and resume

New plans have separate time budgets for agent work and evaluation. Set them
in the experiment file (these are the defaults):

```yaml
limits:
  run_timeout_ms: 1800000
  evaluation_timeout_ms: 300000
```

The run budget covers preflight, setup, interaction (including Ava), and
quiescence. After mutation stops, the evaluation budget covers evidence
collection, judge calls and retries, file checks, and finalization up to the
start of atomic commit. Contributors share this deadline. Store calls and
runtime cleanup must settle before Forge handles expiry; a commit already in
progress is awaited. Both limits accept positive whole milliseconds, up to
24 hours each. Caller cancellation stays active across both budgets. Timeout
diagnostics name the budget and phase that expired.

Saved plans without `evaluation_timeout_ms` keep their shared run timeout.
Resolving an experiment with this build adds the new default to its plans,
changing their digests; resume needs the original plans and matching Forge
identity. See [timeout and cleanup semantics](docs/architecture.md#failure-cancellation-and-cleanup-semantics).

Use `--jobs <count>` (or `-j`) to limit concurrent eval runs; the default is 1:

```sh
npx --no-install forge run --experiment ./my-eval/experiments/stripe-integration-public-evals/experiment.yaml --jobs 4
```

Each run owns its runtime and artifacts. Size concurrency for host resources
and provider rate limits. A failed execution is recorded while other selections
continue. Each invocation attempts pending selections once; `matrix.retries`
does not schedule automatic retries.

To resume, use the printed experiment run ID and original output root, with
credentials configured again if work remains:

```sh
npx --no-install forge run \
  --experiment ./my-eval/experiments/stripe-integration-public-evals/experiment.yaml \
  --output ./results --resume EXPERIMENT_RUN_ID --jobs 2
```

Resume restores the saved selections and filters. Omit selection options and
`--run-id`; bare `--resume` is a usage error. The resolved plans and Forge
producer identity must match; operational concurrency may change.

Forge verifies completed artifacts before skipping them. Failed or partial
evaluations remain completed; execution errors and missing or invalid artifacts
are retried with fresh eval run IDs. Earlier attempts remain saved. Only one
process may execute an experiment run at a time. Resume can also rebuild a
missing or corrupt report without rerunning valid completed evals.

Exit code 0 means execution completed and the report was saved, regardless of
evaluation scores. Exit code 1 means execution errors remain or report generation
failed. See [recovery semantics](docs/architecture.md#failure-cancellation-and-cleanup-semantics)
for interruption and cleanup details.

## Results and Scores

Artifacts are saved under the experiment run ID:

```text
results/experiments/<experiment-run-id>/
├── experiment.json
├── events.jsonl
├── report.json
├── diagnostics/<eval-run-id>/attempt.json
└── runs/<eval-run-id>/
    ├── result.json
    ├── plan.json
    ├── setup.json
    ├── trajectory.json
    └── interaction.json
```

| File | Purpose |
| --- | --- |
| `experiment.json` | Checkpoint, selected plans, and attempt history used for resume. |
| `report.json` | Scorecard across the saved experiment selections. |
| `events.jsonl` | Timestamped progress history, appended on resume. |
| `diagnostics/<eval-run-id>/attempt.json` | Private attempt timing, failure, cleanup, and bounded completion metadata, even without a result. |
| `result.json` | Evaluation at `.evaluation`, provenance, and companion artifact descriptors. |
| `plan.json` | Resolved input for one eval run. |
| `setup.json` | Ordered, bounded setup receipts. |
| `trajectory.json` | Normalized, credential-redacted ATIF transcript. |
| `interaction.json` | Turn history and stop reason, including Ava's private audit data. |

Each line in `events.jsonl` is one canonical JSON progress event with an
`observed_at` UTC timestamp. Resume appends a `resumed` marker and further
events to the same file. `agent_usage` adds a record after each completed turn
with counters, in stderr progress and in this log. It also advances the last-event
time. Follow the log with `tail -f` while a run is active.
Recording runs in the background with bounded memory and waits. Disk errors,
slow writes, or a full queue can leave gaps: `run-summary.json` then includes
`progress_log` with `state: unavailable`, a reason, and the affected event count.
The next saved event carries `recording_gap` if recording recovers. A crash can
leave a partial line. The last event alone does not prove a run is alive or
finished. The log does not affect verification, scores, or regrade; older
experiment folders may have no log.

Inspect an active or saved experiment run without Docker or credentials:

```sh
npx --no-install forge status --experiment-run ./results/experiments/EXPERIMENT_RUN_ID
npx --no-install forge status --experiment-run ./results/experiments/EXPERIMENT_RUN_ID --json
```

Status counts selections by their latest checkpoint state (`pending`, `running`,
`completed`, or `errored`). It groups failures across all attempts by error code
and, when present, diagnostic phase, reason, and message. In-flight eval IDs
are grouped by agent adapter, provider, and model. The last-event time comes
from the last readable `events.jsonl` record. `event_log` reports whether it
is available, has an interrupted tail, or is unavailable with a fixed reason.
Missing, torn, unreadable, newer-format, or mismatched logs do not hide the
checkpoint summary; an unavailable event has a null `last_event_at`.

Status also shows agent tokens per minute from turn usage reported in the trailing
60 seconds. It adds input and output tokens; cached input and reasoning are
already included. Rates include attempts that later fail. Missing counters make
a model's rate unavailable with a reason. A model with no usage in the past
minute also shows unavailable; a recent report of zero tokens shows zero.
Missing, malformed, unreadable, or mismatched logs also make the rate unavailable,
as do an interrupted tail,
a bounded read that omits earlier records, and saved recording gaps. Without
usage events, no rate is inferred from completed evals. Undetected gaps can
undercount. Counters arrive when an agent invocation finishes, so long
invocations produce bursts.

Liveness checks the `.experiment.lock` owner PID on this host: alive, stale,
or no lock. An unreadable or invalid lock reports `unknown` with a fixed
reason. Run status on the host that owns the run. A live PID does not prove
progress, and PID reuse can make a stale lock appear alive. Status takes no
lock and writes nothing. Its file reads are separate observations, so they can
briefly disagree while work advances; a `running` checkpoint can remain after
a process dies. Status does not verify completed eval artifacts or scores.
`--json` prints the same summary as canonical JSON. Exit code 0 means it read
the checkpoint, even when observations are unavailable. An unreadable, invalid,
or identity-mismatched checkpoint returns 1; invalid arguments return 2.
File observations have bounded waits; a timed-out checkpoint read returns 1,
while an event or lock timeout leaves that observation unavailable or unknown.

For the first experiment, print its evaluation:

```sh
node --input-type=module <<'JS'
import {readFile} from 'node:fs/promises';
import * as path from 'node:path';
const summary = JSON.parse(await readFile('run-summary.json', 'utf8'));
const result = JSON.parse(await readFile(
  path.join(summary.location, 'runs', 'payments-001', 'result.json'), 'utf8',
));
console.log(result.evaluation);
JS
```

### Understand scores

The headline view is `must_should_average`: the mean of completed evaluations'
saved `score`, with one vote per evaluation. It appears first as `headline` in
the report summary and each case/configuration group, and in run and regrade
CLI summaries. Its `evaluations` count excludes null scores and execution errors;
its `score` is `null` when none qualify. Checks-only evaluations contribute
their saved score of `0`. All other score views remain available.

Numeric `score` is the fraction of valid MUST and SHOULD judgments that passed.
Judge errors are excluded; the score is `null` if every scored criterion errored.
`requirement_level` classifies each criterion as `MUST` (required),
`SHOULD` (recommended), or `OPTIONAL` (non-scoring telemetry). Omitted values
default to `SHOULD`. Both MUST and SHOULD contribute equally to the score;
OPTIONAL judgments are retained but affect neither score nor evaluation status.
File checks are additional pass/fail constraints and do not change the fraction.

Criteria may be strings or objects; a string becomes an unlabeled SHOULD
criterion. MUST criteria must use uppercase `MUST` or `MUST NOT` in their text.
This writing guardrail does not infer or change the requirement level. See
[criterion authoring](docs/architecture.md#criterion-judging) for the format.

| Outcome | Meaning |
| --- | --- |
| `passed` | All checks and scored criteria passed. A checks-only pass has score `0`. |
| `partial` | Some scored criteria passed, or checks passed while scored criteria did not all pass. |
| `failed` | The completed evaluation did not establish a pass or partial success. |
| `judge_error` | At least one scored criterion could not be judged; valid judgments and checks remain recorded. |
| Execution error | The selection did not complete successfully and can be retried. |

For nine scored criteria, six passes, two failures, and one judge error give a
score of `0.75` and status `judge_error`. Each errored criterion records
`passed: null` and an `error` with its type, attempt count, and diagnostic
message; `judging_criteria_errored` counts MUST and SHOULD errors.

New judgments also record a `decision`: the choice, normalized probabilities,
derived confidence and the rule used to flag weak verdicts. The choice sets
`passed`: a `met` choice at 0.75 still passes, while `insufficient_evidence`
counts as not passed inside the headline. For met and not-met choices,
`low_confidence` reports how many verdicts the judge gave with less than 0.80
probability. This count does not change the score. Judge errors remain separate.
See the [decision rule](docs/architecture.md#criterion-judging).

Each run's report evaluation also shows `mean_confidence` and experimental
`expected_score`. They average the saved MUST and SHOULD decisions: confidence
is the largest probability, and Expected score is P(met), the expected value
of a pass worth 1. A choice of `insufficient_evidence` contributes its P(met).
Judge errors, OPTIONAL criteria and judgments without decisions do not count.
Both means are `null` when no scored criterion has a decision, including older
results and all-error evaluations.

The summary and each case/configuration group average those per-evaluation
values, with one vote per evaluation that has a value. Each field has `mean`
and `evaluations`; `expected_score` also has `experimental: true`. A zero count
means a null mean. Expected score describes the judge's stated chances; it is
an experiment, not a claim that those chances match real outcomes. The headline
uses actual choice-based saved scores and stays first. These added views do
not change scoring. Regrade reports derive them from the saved regrade decisions.

Interaction stop reasons are separate from evaluation status: reaching
`max_turns` can still produce a pass.

`report.json` contains an overall `summary`. When detail fits its size limit,
it also has per-case/configuration `cases` and one `runs` row per saved
selection. Codex MCP dispatch refusals appear as
warnings in saved results and report rows, even when native evidence falls back.
Codex reports missing counts as unavailable. The absence of a warning does not
prove that tools work.
See the [artifact contract](docs/architecture.md) for scope and format.
Verified run rows retain optional
`plugin_installations` from the eval result, including in regrade reports.
`plugin_bundle_comparisons` groups saved-result rows within each treatment
across cases, repetitions, models, and adapters; it does not compare separate
treatments. `different` means at least one known bundle field differs, even if
other fields are missing. `same` means the compared fields match. Each entry's
optional `compared_fields` lists those fields by installation index. Fields
absent in every run are skipped; missing receipt sets or a field recorded in
only some runs yield `unknown` if no difference is known.
Native adapter IDs and catalog commits alone do not imply different bundles.
Readers recompute stored comparisons from run rows, while still checking scored
statistics. See the [receipt contract](docs/plugin-action.md#execution-and-receipt)
for identity fields and provenance limits. These fields do not change scores or
plan hashes.

With optional `jq`:

```sh
jq '.cases[] | {headline, mean_confidence, expected_score, case_id, treatment, agent, completed, errored, judge_errors, pass_rate, judging_score, criterion_scores, criteria_by_requirement}' \
  results/experiments/EXPERIMENT_RUN_ID/report.json
```

When an adapter reports tokens, `result.json` includes `agent.usage`. Its
input, cached input, cache-write, output, and reasoning counters are nullable;
input includes cache reads and writes, and output includes reasoning. Claude Code
also retains native cache-write TTL counts when available. An unknown counter
is not zero. Experiment reports retain each completed row's
`agent_usage` and sum it in `agent_usage_by_model`, grouped by adapter, provider,
and model across cases and treatments. These groups count evals with usage.
A counter stays unknown if any contributing eval lacks it. Old results and
reports without these fields still parse. Host role-player and judge tokens
remain separate in `completion_calls`.

New evals record `agent.estimated_cost_usd` and `agent.pricing_version` alongside
usage. This is an agent-only estimate at the bundled public list prices;
`agent.cost_usd` keeps the independent harness-reported cost. Unsupported models
or incomplete required counters give a null estimate. Reports preserve the saved
estimate and version in `runs[].agent_estimated_cost_usd` and
`agent_pricing_version`, and sum estimates in `agent_cost_by_model` and
`agent_cost_by_arm` (treatment plus complete agent configuration). Each sum has
`priced_evaluations` out of `evaluations`; read a partial sum as “priced N of M
evals,” not the full cost. A zero-cost eval counts as priced; no priced evals
gives a null sum. Old runs are not backfilled. Resume and regrade preserve the
saved estimates. See the [pricing policy and limitations](docs/architecture.md#agent-cost-estimates).

`coverage` is completed selections divided by all saved selections.
`pass_rate` is passed evaluations divided by completed evaluations without
scored judge errors, or `null` when none qualify. `judging_score.mean` includes
completed evaluations with at least one valid scored judgment; checks-only
runs contribute to pass rate. `judge_errors` separately counts affected
evaluations and errored criteria in the summary and each case/configuration,
including errors on OPTIONAL criteria.
These errors remain committed outcomes on resume; they do not rerun the coding
agent.

`insufficient_evidence` and `low_confidence` separately count affected
evaluations and criteria in the summary and case groups, including OPTIONAL
criteria. Run evaluations carry the same counts and bounded `criterion_failures`.
Failed criteria reference one shared list of evidence warnings per evaluation.
Warnings flag capture limits, not proof of failure; missing records show
completeness as unknown. Omitted failure details have an explicit count. If a
report cannot retain run and case details within its size limit, it marks them
as `details_unavailable` while keeping the summary. Saved runs and the checkpoint
remain complete. See [report bounds](docs/architecture.md#criterion-judging).
Ratios range from 0 to 1. Only the latest verified effective outcome
contributes for each selection, so retries do not add scores. Compare treatments
on matched cases and agent configurations. See
[scoring semantics](docs/architecture.md#evaluation-and-scoring).

`criterion_scores` reports Required and Recommended scores in each run's
`evaluation`, the overall summary, and each case/configuration group. These
views keep judge errors separate from failures through `judge_errors`. Strict
is `null` for an empty set or any errored judgment in that set. Avg uses only
valid pass/fail judgments and is `null` when none remain.
For fully judged, nonempty sets:

| Criteria set | `strict` | `avg` |
| --- | --- | --- |
| `required`: MUST | `1` if all MUST pass, else `0` | Passed MUST / total MUST |
| `recommended`: MUST + SHOULD | `1` if all MUST and SHOULD pass, else `0` | Passed MUST and SHOULD / total MUST and SHOULD |

For example, passing one MUST and failing one SHOULD gives Required Strict and
Avg of `1`, Recommended Strict of `0`, and Recommended Avg of `0.5`. OPTIONAL
and file checks do not affect these scores. An empty set has `null` scores.
For summary and case groups, `strict` is the fraction of fully judged, nonempty
evaluations where all relevant criteria passed. `avg` pools passed/valid counts,
including valid judgments from partly judged evaluations, so each criterion
result has equal weight across runs. The headline weights each evaluation
equally, while `criterion_scores.recommended.avg` pools MUST and SHOULD results
so each judged criterion has equal weight. Each set's `evaluations` counts completed
evaluations containing that set, including those with judge errors; it is not
the Strict or Avg denominator. Empty sets, pending runs, and execution errors
contribute to neither score. Each score is `null` when its denominator is zero.

`criterion_scores.blend.score` combines a hard MUST gate with the SHOULD average.
Any judged MUST failure gives `0`, even alongside MUST errors. Otherwise, any
MUST error leaves the gate unresolved and Blend is `null`. Once all MUST pass,
the score is passed SHOULD / valid SHOULD. For example, passing all MUST and
half the valid SHOULD gives `0.5`; failing one MUST gives `0` even if every
SHOULD passes. SHOULD-only cases use their valid pass fraction; MUST-only
cases get `1` when all MUST pass. After a passing MUST gate, a nonempty but
all-error SHOULD set gives `null`. An empty view is `null`. OPTIONAL criteria
and file checks do not affect Blend.

Summary and case groups average the non-null per-evaluation Blend scores with
equal weight, including zeros from failed MUST gates. Their `blend.evaluations`
counts those completed evaluations; unresolved scores, pending runs, and
execution errors are excluded. Blend is a report view; saved
evaluation `score`, `status`, and `pass_rate` retain the rules above.

`criteria_by_requirement` breaks out MUST, SHOULD, and OPTIONAL in the summary,
case groups, and run rows, retaining passed, total, and errored criterion counts.
Aggregate `evaluations` counts completed evaluations containing that group.
`fully_judged_evaluations` counts those with no errors in that group;
`strict_pass_rate` is the fraction of them where every criterion in the group
passed. `judged_evaluations` counts evaluations with at least one valid judgment
in the group; `average_pass_rate` is their mean fraction of valid judgments that
passed, giving each evaluation equal weight. Rates are `null` when no evaluations
qualify. These group rates ignore file checks. MUST failures identify unmet
requirements; SHOULD failures identify unmet recommendations. OPTIONAL
statistics are telemetry and do not enter either scored group.

Execution errors appear in the experiment's `experiment.json` attempt history
and `report.json` run rows. When available, `diagnostic` records the phase,
a timeout/cancellation/failure reason, and a bounded, credential-redacted message,
even if the run failed before saving artifacts. The same detail appears in
stderr progress events and `events.jsonl`. Older attempts and custom host
callback failures may have only `error_code`. For a committed Ava failure, `result.json.failure.message`
records the final request or output rejection reason; raw rejected responses
are not saved.

For an execution error, read `diagnostics/<eval-run-id>/attempt.json` under the
experiment run. It records reservation and execution start separately, the first
failure, cleanup outcome, and finish time. Checkpoint attempts and report rows
include known start/finish times and `diagnostics_status`. Missing times stay
unknown. A killed process may leave a `reserved` or `running` snapshot; resume
keeps it and checks its identity before retrying with a new ID. Unreadable or
unsupported diagnostics, including files moved with different owners or modes,
become `unavailable` without blocking resume. A readable identity conflict still
stops resume. Recording can fail or time out, so absence of detail does not
establish success. These records are owner-only and never enter scoring or regrade.

For the built-in agents, optional `agent_invocations` records retain process exit or command
failure details, typed stream rejections, and the last 20 structural event
summaries plus the first failure. Tool exit codes are observations; they do not
make a successful agent turn fail. HTTP statuses carry `agent_reported` origin.
These summaries contain no messages, commands, arguments, or output.

To retain redacted failure excerpts, pass `--restricted-diagnostic-excerpts` to
`forge run`, including on resume. It defaults to off and has no environment or
benchmark setting. Excerpts of CLI events and stderr live under
`diagnostics/<eval-run-id>/restricted/`; `attempt.json` names their size and
SHA-256. Failed attempts can also retain a bounded partial trajectory from completed
turns and a redacted native-session tail. `failure_evidence` records counts and
capture availability and typed failure reasons; text stays off unless excerpts
are enabled. OpenCode's native tail can come from an earlier completed export,
marked `completed_turn` with `through_turn` naming the last turn it covers,
since a later export or failed invocation may have no usable source. Only the latest saved failed
call has CLI-event and stderr references. Older
digest files can remain on disk for readers holding prior snapshots; hosts own
deletion. Excerpts stay out of reports and progress output. Treat them as sensitive:
exact credential redaction cannot remove all private data.
See the [capture contract](docs/architecture.md#attempt-diagnostics) for bounds,
embedding options, and capture gaps.

Ava and the judge back off through rate limits and temporary provider failures;
see the [host completion retry policy](docs/architecture.md#host-side-completion-providers).
`result.json.completion_calls` keeps bounded records of failed calls even when
retry succeeds. `completion_call_totals` continues counting after that cap.
When available, `report.json` includes `rate_limit_wait_ms` in run rows, case
groups, and the summary. It sums measured host-completion retry waits from the
latest verified results, including waits from calls omitted by the cap. Parallel
waits are added, so this total can exceed wall-clock run time. Older records and
report rows without a committed result have no measured value. Attempt diagnostics
retain their own bounded subattempt records and counters.

### Inspect evidence

Runs may also contain `workspace-evidence.json`, `judge-evidence.json`, and
`native/<adapter>/session.*` (JSON for OpenCode, JSONL for Claude Code and Codex).
The **native log is unredacted and restricted**;
preserve its access controls when copying or publishing artifacts. Normalized
transcripts redact exact resolved secret values, without detecting transformed
or partial leaks.

`result.json` is the atomic commit marker. Its descriptors identify companion
sizes and digests; programmatic consumers use `verifyCompletedRun(location)`
before trusting them. Saved artifacts record their producing Forge version:
official releases require an exact reader version, while development versions
use current strict schemas on a best-effort basis. Report readers and writers
must use matching shapes, including after a rollout or revert: readers that
require `criterion_scores` reject reports missing it, and earlier readers
reject the added fields. For compatible saved plans and results, `--resume`
regenerates the report without rerunning verified completed evals. Reports are
derived snapshots and can be stale after interruption.

See the [evidence and artifact architecture](docs/architecture.md#evidence-architecture)
for verification, judge-visible projections, and fidelity limits.

To find saved runs with no workspace text and an entry-limit warning, use
optional `jq`:

```sh
find results/experiments -name judge-evidence.json -exec jq -r \
  'select((.workspace.entries | length) == 0 and any(.workspace.warnings[]?; .code == "workspace_entry_limit_reached")) | input_filename' {} +
```

This query omits runs that hit the limit but kept some files. Drop the
`(.workspace.entries | length) == 0 and` condition to find all entry-limit runs.
Inspect their warnings before rerunning: shallow directories or other bounds
can still leave no eligible text. Capturing missing text requires a new
execution. Resume keeps completed scores, and regrade reuses saved evidence;
neither can recover text that was not captured.

### Regrade saved runs

`forge regrade` judges a saved experiment run again with a different judge,
without re-running any coding agent or Ava turn. Each completed run is verified
first. Its transcript is projected from the saved `trajectory.json`, and its
workspace text comes from the saved `judge-evidence.json`, so the new judge
receives the saved evidence under the current Forge judge contract:

```sh
npx --no-install forge regrade \
  --experiment-run ./results/experiments/EXPERIMENT_RUN_ID \
  --judge-provider anthropic --judge-model claude-opus-4-6 \
  --output ./regrades/opus-4-6 --jobs 4
```

The source experiment run is only read; `--output` must be a new location
outside it. Each regrade is written to `runs/<run-id>.json` there, with the
judge, the new evaluation, its completion calls, and digests of the saved
inputs. Regraded criteria use the same decision rule and warning fields as
new runs. `report.json` aggregates the regraded evaluations with the standard
report format, and `regrade.json` summarizes the invocation. For runs with
judging criteria, regrade reports count rate-limit waits from the new judge
calls only; they do not add waits from the source run. Reused older regrades
without wait records leave that value absent. Rerunning the same command
reuses regrades for the same judge and committed result, so an interrupted
regrade can be continued. An output that already holds regrades from another
judge reports those runs as failed instead of mixing judges.

`--judge-mode` selects how the judge answers each criterion:

| Mode | The judge writes |
| --- | --- |
| `direct` | One distribution over `met`, `not_met`, and `insufficient_evidence`; no explanation (the SystemOne decision-model shape). |
| `explained` (default) | One distribution and one explanation. |
| `option-critique` | For each option, the strongest evidence for and against it and a probability; the distribution is their normalization. |
| `verbalized-sampling` | `--judge-candidates` (2–10, default 5) complete candidate judgments, each with a reading of the criterion and evidence, a rationale, a label, and a probability. Each label's probability is the sum over its candidates, and the choice is the most probable label. |

The pass rule is unchanged: a criterion passes when the choice is `met`.
Saved decisions keep option-critique `assessments` or verbalized-sampling
`candidates`; a verbalized-sampling result's explanation is its most probable
candidate's rationale. Each regrade and `regrade.json` record `judge_mode` (and
`judge_candidates` for verbalized sampling). The method counts as part of the
judge, so methods are not mixed in one output; regrades recorded as `standard`
or `verbalized` before the rename read as `explained` and `option-critique`.
The longer instructions of the argued modes add about 100 bytes to the prompt;
a saved run whose evidence sits within that margin of the prompt limit fails
fast.

Deterministic file checks are not re-run, because the workspace is gone after
a run; each regrade keeps the run's original check results. The judge sees
only the bounded workspace excerpts captured at run time. Runs without judging
criteria keep their checks-only evaluation and source-run wait totals. Runs
that could not be regraded appear as pending in the regrade report, and the
command exits with status 1.

Compare saved verdicts and scores with the source run without model calls or
credentials:

```sh
npx --no-install forge regrade diff \
  --experiment-run ./results/experiments/EXPERIMENT_RUN_ID \
  --regrade ./regrades/opus-4-6
```

The diff prints verdict agreement overall and by MUST, SHOULD, and OPTIONAL,
each run's score and status changes, the mean score change (regrade minus
source), flipped criteria, and judge errors on either side. Agreement counts
only criteria with pass/fail verdicts on both sides; two errors do not count as
agreement. OPTIONAL verdicts count toward agreement but keep their usual
exclusion from scores. Null scores do not enter the mean change. Empty
denominators display as `n/a` (`null` in JSON). Add `--json` for structured
output. Criteria are identified by run ID and index; prompt text and raw error
messages stay in the saved artifacts.

The command reads the latest verified completed attempts, without using reports
that may be stale. Missing regrades are listed separately; checks-only runs are
not compared. Excluded sources include never-attempted selections (`pending`),
uncommitted attempts recorded as running (`pending`, in progress or interrupted),
execution failures (`errored`), and completed attempts that fail verification
(`invalid`). The command cannot establish whether a recorded running attempt is
still active. Each exclusion has a bounded reason in text and JSON.

Saved regrades must name a nonempty judge provider and model and match the source
result digest, ordered criterion definitions, and deterministic checks. Invalid
or unavailable records are excluded while valid pairs remain in the summary.
Pairs from different regrade judges are excluded rather than pooled. Coverage is
`incomplete` when there are excluded records, missing regrades, or judge errors.
The command exits 1 in that case, 0 for complete coverage (even when verdicts
differ), and 2 for usage errors. Read limits and failure handling are described
in the [architecture guide](docs/architecture.md#evaluation-and-scoring).

Library hosts can call `regradeCompletedRun`, `regradeExperimentRun`, and
`diffRegradeExperimentRun` from `@stripe/forge/regrade`. `compareRegradeResults`
provides the pure comparison over loaded source evaluations, result digests,
and regrades.

## Development

Development requires Node.js 22.12 or newer. From a source checkout with
dependencies installed, run tests, type-check, and run Biome:

```sh
pnpm test
pnpm run typecheck
pnpm biome check .
```

Use `pnpm test path/to/file.test.ts` to select tests or `pnpm test:watch`
for Vitest watch mode.

See [development and verification](docs/codebase-guide.md#development-and-verification)
for setup, tests, automatic fixes, and the full check suite.
