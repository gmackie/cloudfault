# CloudFault

**Jepsen-lite for Cloudflare Workers.**

CloudFault systematically tests whether a Worker application remains logically correct when Cloudflare primitives, external APIs, retries, concurrency, stale observations, duplicate delivery, backend degradation, and ambiguous side effects interact.

It is not a random “make 5% of requests fail” chaos library. CloudFault builds logical histories, explores bounded and coverage-guided perturbation combinations, checks business invariants, and reduces failures into two independent witnesses:

1. the **Minimal Failure Set** — the smallest set of perturbations required to reproduce the bug; and
2. the **minimal workload** — the smallest client/event sequence that still exposes it.

<p align="center">
  <img src="docs/media/search-pipeline.svg" width="880" alt="CloudFault's pipeline: a fault space of legal and degraded perturbations is planned into bounded scenarios, executed in real workerd, recorded as Jepsen-style histories, checked against business invariants, and minimized to the smallest fault set and workload that still fail.">
</p>

The bug class it looks for is the one no single fault produces. In the [checkout fixture](examples/checkout), a legal stale KV read alone is harmless and a lost payment response alone is harmless; together, with the application's retry, they charge the customer twice:

<p align="center">
  <img src="docs/media/duplicate-charge.svg" width="880" alt="Sequence diagram: the Worker reads a stale PENDING order from KV, charges with key A, the charge commits but the response is lost, the Worker retries with a fresh key B and a second charge commits. at-most-one-new-charge fails with 2 charges; the Minimal Failure Set is the stale read plus the lost response.">
</p>

The outcome model is deliberately three-valued — `SUCCESS | DEFINITE FAILURE | INDETERMINATE`:

<p align="center">
  <img src="docs/media/outcomes.svg" width="880" alt="An operation completes as SUCCESS (ok), DEFINITE FAILURE (fail), or INDETERMINATE (info). For indeterminate operations CloudFault asks the OutcomeOracle and records actual committed, observed indeterminate, actualSource oracle; an oracle that cannot answer yields unknown, never a guess.">
</p>

An indeterminate operation becomes a Jepsen-style `info` completion. When a stateful emulator/test backend has privileged knowledge, CloudFault **asks it** — through the `OutcomeOracle` seam — and records the provider’s actual outcome separately from what the application observed. Every recorded outcome carries an `actualSource` (`oracle` / `declared` / `inferred` / `unknown`) so an answer is never mistaken for a deduction, and an oracle that cannot answer degrades to `unknown` rather than to a guess.

## What a report looks like

`cloudfault run` against the checkout fixture, in real workerd: three scenarios, one invariant failure, the two-fault Minimal Failure Set, the causal timeline, and a deterministic replay.

<p align="center">
  <a href="docs/media/report.webm?raw=true"><img src="docs/media/report.png" width="880" alt="Terminal output of cloudfault run ./examples/checkout/scenario.mjs: FAIL at-most-one-new-charge, expected at most 1 new charge, observed 2; Minimal Failure Set of the stale ORDER_STATE read and the PAYMENTS commit-timeout; a four-event timeline; then cloudfault replay printing REPRODUCED."></a>
  <br>
  <sub>▶ <a href="docs/media/report.webm?raw=true">Watch the recording (report.webm, 27 s)</a></sub>
</p>

The recording and the diagrams live in [`docs/media`](docs/media). The diagrams are animated SVGs that hold still under `prefers-reduced-motion: reduce`. Regenerate the recording with `npm run media:report` (needs [VHS](https://github.com/charmbracelet/vhs) and ffmpeg).

## Current status

CloudFault is an experimental but executable framework. The repository currently includes:

- Jepsen-style `invoke` / `ok` / `fail` / `info` histories;
- parent/child operation lineage and context-relative execution indexing;
- systematic depth-N, pairwise, feedback-guided, **coverage-guided**, incident, and hybrid search;
- lineage-driven fault-space discovery from calls actually reached by executions;
- persistent scenario-result caching;
- 1-minimal fault-set reduction;
- independent workload delta-debugging and combined counterexample shrinking;
- synchronous invariants, state-machine checking, cardinality/idempotency checks, convergence polling, conservation, uniqueness, monotonicity, implication, and orphan detection;
- causal failure graphs and witness extraction;
- JSON, JUnit, GitHub Actions, text timeline, and HTML reports;
- portable local/remote execution backends and a versioned remote-agent protocol;
- Cloudflare KV, D1, R2, Hyperdrive, Images, Queue, Durable Object, Workflow, Scheduled, Service Binding, and observer-region semantics, with every other binding type still recorded as a coverage gap;
- shape-preserving D1 and R2 degradation proxies, including committed-write/lost-response ambiguity;
- **`D1Database.batch()` interposition** with statement-level selectors, and contract probes that are refused unless explicitly enabled;
- **Hyperdrive and Images interposition** — a Postgres-driver proxy (`pg` methods and postgres.js tagged templates) with origin-unavailable, pool-exhausted, query-timeout and commit-then-timeout faults plus the legal cached-read variation, and an Images proxy over `info()` and `input()…output()` chains;
- **R2 multipart interposition** — `createMultipartUpload`/`resumeMultipartUpload` hand back a wrapped upload whose `uploadPart`/`complete`/`abort` are instrumented, with part-scoped selectors and the same refused-by-default contract probes;
- a **privileged `OutcomeOracle`** asked by caller-minted token, with `oracle` / `declared` / `inferred` / `unknown` provenance on every recorded outcome;
- **multi-event workloads** with per-event delivery faults and order/uniqueness/completeness checkers;
- **bounded deterministic interleaving exploration** over declared suspension points;
- direct Miniflare Queue/Scheduled lifecycle control including retries and DLQ transitions;
- real workerd/Vitest/Miniflare integration fixtures;
- a public semantic provider adapter/plugin SDK;
- adapter conformance/maturity checks and versioned semantic-contract snapshots;
- stateful Stripe ambiguity testing;
- shared webhook, OAuth, streaming, async-job, and rate-limit capability models;
- provider-shaped signed webhook helpers;
- **25 bundled unofficial provider adapters** with capability-aware semantic overlays; and
- a **ForgeGraph evidence adapter** that publishes static coverage, baseline plans, and executed searches as delivery evidence, plus a fleet sweep over every ForgeGraph Cloudflare Workers app;
- project discovery (monorepos and `wrangler.toml` included), `init`, `doctor`, planning, recommendations, semantic registry output, replay, and reporting from the CLI.

Bundled adapters model a useful semantic subset. They do **not** claim to be complete provider emulators. An adapter can use synthetic responses, proxy a real sandbox/test API, sit over a stateful emulator such as `emulate`, or use a purpose-built backend such as the included Stripe fixture.

## Install

CloudFault ships as a single package on npm:

```bash
npm install --save-dev @gmacko/cloudfault
```

```ts
import { defineCloudFault } from "@gmacko/cloudfault";                 // core
import { staleKvRead } from "@gmacko/cloudfault/cloudflare";
import { stripeAdapter } from "@gmacko/cloudfault/stripe";
import { defineRulesAdapter } from "@gmacko/cloudfault/adapter-sdk";
import { firstPartyAdapters } from "@gmacko/cloudfault/adapters";
import { findScenarioCounterexample } from "@gmacko/cloudfault/fast-check";
import { runEvidence, ForgeGraphClient } from "@gmacko/cloudfault/forgegraph";
```

## Repository layout

This is an npm workspace. Only `packages/cloudfault` (`@gmacko/cloudfault`) is
published; the `@cloudfault/*` packages below are private and are folded into
its `dist/` at build time by `scripts/build-package.mjs`, which rewrites their
cross-package specifiers to relative paths.

```text
packages/cloudfault      @gmacko/cloudfault — THE published package
packages/core            history, lineage, search, MFS, oracles, diagnostics, reports, backends   -> "."
packages/adapter-sdk     semantic adapter API, capability packs, conformance, contracts, signers  -> "./adapter-sdk"
packages/cloudflare      Cloudflare semantics and workerd/Miniflare/MSW runtime bridges           -> "./cloudflare"
packages/stripe          Stripe semantic adapter + stateful in-memory payment backend             -> "./stripe"
packages/adapters        bundled unofficial provider catalog + executable semantic overlays       -> "./adapters"
packages/fast-check      property-testing bridge + workload/counterexample shrinking              -> "./fast-check"
packages/forgegraph      ForgeGraph delivery-evidence mapping + API client                        -> "./forgegraph"
packages/cli             developer CLI                                                            -> the `cloudfault` bin
```

Repo-internal code (tests, examples) imports the workspace names directly.
Anything a consumer sees — the README, `docs/`, and the config that
`cloudfault init` generates — uses the published `@gmacko/cloudfault` names.

## Development

Use npm 11 or newer (`npm install --global npm@11` on Node 20/22): npm 10 crashes resolving this workspace's dev dependencies.

```bash
npm install
npm test              # build + unit + workerd integration + Workers Vitest
npm run build         # tsc -b, then assemble packages/cloudfault/dist
npm run pack          # build + npm pack the publishable package
npm run sync-versions # propagate packages/cloudfault's version everywhere
```

See [Durable writes and runtime fault tests](docs/durable-faults.md) for native D1 rollback, restart witnesses, and checked histories.

Releases are published by hand with npm 2FA; CI only builds, tests, and packs the tarball. See [docs/releasing.md](docs/releasing.md).

The CI suite intentionally includes real runtime fixtures against the currently pinned Wrangler/workerd stack so Cloudflare testing-runtime drift is caught rather than hidden behind unit mocks.

## CLI

```bash
# inspect bindings + provider usage and recommend correctness tests
npm run cloudfault -- inspect ./wrangler.jsonc ./src

# generate a project-aware starter config
npm run cloudfault -- init

# verify dependencies, topology, and semantic coverage
npm run cloudfault -- doctor

# print a scenario plan without executing it
npm run cloudfault -- plan ./cloudfault.config.mjs

# execute the configured systematic search
npm run cloudfault -- run ./cloudfault.config.mjs

# replay a minimized failure
npm run cloudfault -- replay .cloudfault/failures/<failure>.json

# pin it so every `ci` run replays it as a regression
npm run cloudfault -- pin .cloudfault/failures/<failure>.json

# CI gate: replay pinned regressions, run every config, write summary/JUnit
npm run cloudfault -- ci --seed 42 --time-budget 10m --strict

# render a saved history
npm run cloudfault -- timeline .cloudfault/failures/<failure>.json

# inspect bundled provider support
npm run cloudfault -- adapters
npm run cloudfault -- lifecycle stripe

# emit versioned executable semantics artifacts
npm run cloudfault -- semantics .cloudfault/provider-semantics.json
npm run cloudfault -- contracts .cloudfault/semantic-contracts.json
npm run cloudfault -- contract shopify
```

## CI

`cloudfault ci` replays the pinned regression corpus (`cloudfault-regressions/`), runs every config, writes `summary.json`, `summary.md`, and a combined `junit.xml`, appends the job summary on GitHub Actions, and exits `0` pass, `1` invariant failure or reproduced regression, `2` incomplete under `--strict`, or `3` config/tool error. The repository is also a composite action:

```yaml
- uses: gmackie/cloudfault@v0.3.0
  with:
    seed: ${{ github.run_number }}
    time-budget: 10m
    strict: "true"
```

[docs/ci.md](docs/ci.md) covers the options, outputs, the regression corpus, caching guidance between runs, Forgejo, and ForgeGraph evidence.

## Generated smoke execute()

`cloudfault init` writes a config that runs. Its `execute` is `createSmokeExecute()` from `@gmacko/cloudfault/cloudflare/smoke` (Node-only, so the main `./cloudflare` entry stays Workers-safe). It:

1. starts the Worker from its Wrangler config with Wrangler's test harness;
2. reroutes KV namespaces and Queue producers through nemesis Workers, so stale KV reads (for any key) and duplicated or failed queue sends really happen;
3. sends the configured requests (default `GET /`) and fires the config's cron triggers; and
4. checks for unexpected responses (5xx unless `expectStatus` says otherwise) and failed scheduled runs.

D1, R2, Hyperdrive, Images, Durable Object and Workflow faults need CloudFault's proxies inside the Worker, which a generated config cannot add without changing application code. So `applicableFaultPoints()` drops them, and the generated config says so. Replace the smoke requests with production-shaped traffic, and wrap the smoke execute in your own when you need domain invariants.

## ForgeGraph evidence

`@gmacko/cloudfault/forgegraph` maps CloudFault results to ForgeGraph `test_run` evidence and posts it to a changeset:

| suite | source | status | counts |
|-------|--------|--------|--------|
| `cloudfault:static` | Wrangler bindings + detected provider adapters | `passed`; `cancelled` when no Worker is found | covered bindings and adapters pass, bindings without a semantic pack are skipped |
| `cloudfault:baseline` | the starter fault plan (`hybrid`, depth 2, ≤100 scenarios per Worker), run through the generated smoke `execute()` | `passed` / `failed` when it ran; `queued` when nothing could start or execution was off | scenarios whose faults can be applied from outside the Worker run; the rest, and every scenario of a Worker that cannot start, are skipped |
| `cloudfault:<name>` | an executed config (`evidence run`) | `passed` / `failed` | one test per scenario, baseline included; budget-skipped scenarios are skipped |

```bash
# credentials: FORGEGRAPH_TOKEN (+ FORGEGRAPH_SERVER) in CI, else `forge login`
cloudfault evidence static . --app my-app            # changeset resolved from HEAD's SHA
cloudfault evidence baseline . --app my-app --dry-run   # executes; --no-execute for plan-only
cloudfault evidence run ./cloudfault.config.mjs --app my-app --changeset <id>

# every ForgeGraph cloudflare-workers app, checked out at its default-branch head in a scratch dir
cloudfault fleet                 # dry run: prints the table, writes fleet-results.json
cloudfault fleet --push          # posts evidence to each app's main-head changeset
cloudfault fleet --execute       # also runs baselines (only Workers that start without install/build)
```

Run IDs are `<suite>:<app>:<sha12>`, so rerunning a suite against the same commit updates its test run instead of adding one.

Posting is guarded. ForgeGraph re-evaluates every non-manual delivery lane when a `passed`/`failed` run lands, so on a **merged** changeset whose repository has an `auto` or `approval_gated` lane, a push could create a deployment or an approval request for already-shipped code. `cloudfault evidence` refuses those pushes (exit code 2) unless given `--allow-dispatch`, and `fleet --push` holds every suite for such an app. Open changesets push normally: feeding their gates is the point.

## Search strategies

A normal config can choose:

```js
export default {
  strategy: "coverage-guided", // exhaustive | pairwise | guided | coverage-guided | incidents | hybrid
  maxDepth: 3,
  maxScenarios: 250,
  previousRuns,
  faultPoints,
  execute,
};
```

`coverage-guided` scores candidate scenarios using what previous histories already exercised. Unseen perturbations and unseen perturbation pairs are preferred; failure-associated perturbations receive a smaller exploitation bonus. `hybrid` layers cheap depth-1 cases, curated correlated incidents, pairwise coverage, coverage-guided candidates, and feedback-guided candidates.

For adaptive callers that want to update guidance after every execution, `@gmacko/cloudfault` also exposes `CoverageGuidance`, `coverageGuidedScenarios()`, and `exploreCoverageGuided()` directly.

## A CloudFault test

```js
import { defineCloudFault, invariant, runCheckers } from "@gmacko/cloudfault";
import { staleKvRead, serviceTimeout } from "@gmacko/cloudfault/cloudflare";

export const cloudfault = defineCloudFault({
  name: "checkout-correctness",
  strategy: "hybrid",
  maxDepth: 2,

  faultPoints: [
    {
      id: "order-visibility",
      target: "ORDER_STATE",
      choices: [staleKvRead("ORDER_STATE", {
        key: "order:812",
        region: "FRA",
        versionsBehind: 1,
      })],
    },
    {
      id: "payment-service",
      target: "PAYMENTS",
      choices: [serviceTimeout("PAYMENTS", "payment.confirm")],
    },
  ],

  async execute(scenario) {
    // Configure the real Worker/runtime boundary for scenario.perturbations,
    // exercise the workload, inspect privileged state, and return history/checks.
  },
});
```

The oracle is the application’s logical state, not the top-level HTTP status:

```text
at-most-one-charge(order)
fulfilled => paid
one-fulfillment-per-order
no-orphan-object-metadata
total-ledger-balance-conserved
versions-never-regress
eventually(all-paid-orders-converge)
```

## Runtime interception

CloudFault deliberately uses several interception layers rather than pretending one shim can impersonate every Workers binding:

```text
                           application Worker
                                  |
              +-------------------+-------------------+
              |                   |                   |
       service bindings      native storage        public APIs
              |                   |                   |
      auxiliary Worker       shape-preserving      MSW / proxy
      fetch boundaries       D1/R2 wrappers             |
              |                   |              semantic adapter
       local dependency      local D1/R2/etc.        backend
```

For Queue and Scheduled lifecycle testing, the lower-level Miniflare bridge can dispatch and transform events directly. Durable Object and Workflow fixtures use the Workers testing facilities appropriate to those primitives.

Control-plane configuration is kept separate from production application behavior. Test helpers configure Nemesis Workers through private control routes while the application continues to use ordinary Worker/service interfaces.

## Cloud semantics vs degradation

CloudFault keeps **legal distributed behavior** separate from **provider degradation**.

```text
LEGAL / CONTRACT SEMANTICS               DEGRADATION / FAILURE
--------------------------               ---------------------
KV observer lag                          D1 transient backend errors
KV stale negative observations           D1 committed-write response loss
Queue duplicate delivery                 R2 transient capacity errors
Queue rebatching                         R2 committed-write response loss
                                         R2 multipart part-upload rejection
                                         R2 multipart completion response loss
D1 session/replica visibility            Service Binding timeout/unavailability
Workflow/DO retry behavior               public API 429/5xx/disconnect
Scheduled duplicate/delay                provider commit -> lost response
```

A stale KV observation is not labeled “Cloudflare broke.” The question is whether the application remains correct while using the consistency model it selected.

`@gmacko/cloudfault/cloudflare` also includes observer traces/checkers for:

- future/impossible reads;
- monotonic observer reads;
- read-your-writes expectations;
- sequential session bookmarks; and
- cross-observer version divergence.

Logical region profiles are test models, not claims to reproduce Cloudflare’s physical POP topology.

## Provider semantics

Generic HTTP sabotage is the floor, not the goal. `semanticFirstPartyAdapters` overlays provider/capability-specific behavior on the bundled catalog. Examples include:

- Anthropic overload responses;
- GitHub secondary rate-limit behavior;
- Slack Web API HTTP-200 application errors;
- Shopify GraphQL HTTP-200 error/throttle payloads;
- streaming interruption for streaming providers;
- OAuth token expiry/revocation for OAuth-backed providers;
- regional-unavailability cases for regional cloud APIs; and
- webhook / asynchronous-job lifecycle perturbations independent of one request/response.

Adapter semantics are versionable executable artifacts:

```bash
cloudfault contracts semantic-contracts.json
cloudfault contract stripe
cloudfault semantics provider-registry.json
```

Breaking changes to a semantic contract can be detected separately from additive fault coverage. The registry records maturity/evidence so “semantic classifier” is not confused with “complete emulator.”

## Causal failure reports

Failure reports now combine:

```text
checker failures
      +
Minimal Failure Set
      +
indeterminate outcomes
      +
operation lineage
      +
process/resource ordering
      +
retry edges
      =
causal witness
```

The HTML report includes the causal edge set, indeterminate operations with actual vs observed outcome, dependency coverage, MFS, history table, and text timeline.

## Remote/staging execution

Search is runtime-agnostic. `FunctionExecutionBackend` runs locally; `RemoteHttpBackend` sends the same `Scenario` to a remote endpoint. `createRemoteExecutionHandler()` implements the versioned `cloudfault.remote-execution` protocol and exposes an optional capabilities document.

That lets the same planner/search/checker stack target a local workerd fixture, a staging proxy, or another controlled runner without changing the scenario model.

## Counterexample shrinking

Fault-set and workload minimization are intentionally distinct:

```js
const result = await shrinkCounterexample(
  perturbations,
  workload,
  ({ perturbations, workload }) => reproducesBug(perturbations, workload),
);
```

CloudFault alternates MFS reduction and sequence delta-debugging until neither witness becomes smaller. The result answers both “which failures matter?” and “what is the smallest workload that exposes them?”

## Principles

1. **Correctness, not merely uptime.** A 200 response can still leave impossible state.
2. **Legal semantics are not faults.** Consistency and delivery contracts are modeled explicitly.
3. **Indeterminate outcomes are first-class.** “Maybe committed” is different from failure.
4. **Systematic before random.** Random fuzzing complements bounded correctness search.
5. **Search the interactions.** Multi-fault combinations matter more than isolated failure injection.
6. **Minimize both witnesses.** Reduce the failure set and the workload independently.
7. **Provider semantics belong in adapters.** Business-side commit boundaries are not generic HTTP behavior.
8. **Evidence matters.** Provider semantics have maturity and contract-evidence metadata.
9. **Keep production code production-shaped.** Prefer runtime boundaries over application test branches.
10. **Do not fork workerd.** Build above Cloudflare-maintained execution wherever possible.

See [Architecture](docs/architecture.md), [Adapter Authoring](docs/adapter-authoring.md), [Concurrency](docs/concurrency.md), [Provider Support](docs/provider-support.md), [Research](docs/research.md), and [Roadmap](ROADMAP.md).
