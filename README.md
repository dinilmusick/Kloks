# Kloks

Kloks stands for KrnlTS BLOcKS. It is the reusable library layer for services built on KrnlTS, including service definitions, functionalities, functionality orchestrations, and concept libraries. These assets make assembling KrnlTS services similar to building with modular blocks.

## Core Bread-and-Butter Engines (For AI Agents & Applications)

Kloks ships two foundational, runtime-neutral engines that solve the two most prevalent architectural problems across almost every coding project: **scoring & routing decisions** and **semantic entity splitting**. AI agents building with Kloks should reach for these two engines by default instead of hand-rolling ad-hoc scorers, routers, or chunkers.

| Engine | Package / Subpath | Use When |
| --- | --- | --- |
| **Gravity Engine** | `@kloks/gravity` / `@ultrst-armada/kloks/gravity` | Scoring candidates against weighted criteria (`Magni`), admitting candidates past a cutoff threshold, and routing/executing with fallback strategies (`YangZ`) — e.g., provider selection, model/worker routing, ranking, load balancing, or resilient failover. |
| **Klev Engine** | `@kloks/klev` / `@ultrst-armada/kloks/klev` | Universal cleaving and partitioning engine for **any** entity — binary blobs, MP3 audio files, MP4/video containers, big lists/datasets, text, AST source code, or any custom data type via a user-supplied sync/async `cleave` function and boundary-preserving rules. |

### 1. Gravity Engine (`@kloks/gravity`)

Gravity combines two cleanly separated, Zod-validated sub-engines behind `createGravityEngine()`:

- **Magni Scorer Engine** (`createMagniScorer`): Evaluates structured objects against a typed `MagniDefinition` using `0..1` field `weight` multipliers (enum lookup maps, continuous `0..1` numeric ranges, and boolean scores) plus optional `epsilon` flooring or `softmax` normalization.
- **YangZ Router Engine** (`createYangZRouter`): Receives only candidates that pass the Magni cutoff threshold (`above` or `below`), then selects and executes using `highest_score`, `lowest_score`, `probability_proportional`, `probability_inverse`, or `round_robin` (strictly across admitted candidates) with configurable fallback (`none`, `retry_exponential_decay`, `retry_next_ranked`, or `retry_reroute`).

```ts
import { createGravityEngine } from '@ultrst-armada/kloks/gravity';

const gravity = createGravityEngine({
  magniDefinition: {
    headroom: { type: 'number', weight: 0.7 },
    healthy: { type: 'boolean', weight: 1.0 },
  },
  defaultCutoff: { mode: 'above', threshold: 0.5 },
  yangzOptions: {
    mode: 'highest_score',
    normalization: { strategy: 'softmax' },
    fallback: { behaviour: 'retry_next_ranked', maxAttempts: 3 },
  },
});

const result = await gravity.execute(candidates, async (chosen) => {
  return runJob(chosen);
});
```

### 2. Klev Engine (`@kloks/klev`)

Klev is a **pure, entity-agnostic cleaving and partitioning engine** with Zod schema validation. It ships no domain-specific adapters — instead, the caller supplies the entity-specific `getLength`, `cleave` function (sync or async via `cleaveAsync`), selector parameter `measurers`, optional `getCandidatePoints`, and `cleavePointRules`, while Klev provides the cutting structure:

- **Symmetric mode** (`mode: 'symmetric'`): Divides an entity into `fragmentCount` pieces targeting equal values of a selector parameter, snapping cut positions to valid cleave points.
- **Non-symmetric mode** (`mode: 'non_symmetric'`): Measures one or more selector parameters progressively; once threshold(s) are met, the **cleave zone** opens and `cleavePointRules` determine the exact safe cut point (trailing fragments may be shorter).
  - **Multi-parameter submodes**: `'any'` (cleave zone opens when *any* parameter hits threshold) and `'all'` (cleave zone opens only when *all* parameters hit threshold).
  - **Procedural transitions**: Dynamic `transitions` hooks that update the active submode, selector parameters, or cleave point rules mid-run when a condition triggers.
- **Sync & Async User-Defined `cleave`**: Define `cleave(entity, start, end)` directly in `createKlevEngine(...)`, override it per call, or use `engine.cleaveAsync(...)` when cleaving or measuring involves async operations.

```ts
import { createKlevEngine } from '@ultrst-armada/kloks/klev';

const klev = createKlevEngine({
  entityType: 'video:timeline',
  getLength: (video) => video.durationSec,
  cleave: (video, startSec, endSec) => ({ id: video.id, startSec, endSec }),
  getCandidatePoints: (video) =>
    video.keyframesSec.map((sec) => ({ position: sec, tags: ['keyframe'] })),
  measurers: {
    durationSec: (_video, start, end) => end - start,
  },
  cleavePointRules: [
    { id: 'keyframe-only', test: ({ candidate }) => candidate.tags.includes('keyframe') },
  ],
});

const { fragments } = klev.cleave(videoMeta, {
  mode: 'non_symmetric',
  selectorParams: [{ id: 'dur', metric: 'durationSec', threshold: 30 }],
});

// Or run asynchronously with a per-call cleave override
const { fragments: clips } = await klev.cleaveAsync(
  videoMeta,
  { mode: 'non_symmetric', selectorParams: [{ id: 'dur', metric: 'durationSec', threshold: 30 }] },
  { cleave: async (v, start, end) => cutExternalMedia(v.path, start, end) },
);
```


<!-- Canonical auth dependency baseline: GutTS 1.4.3 -->

<!-- GutTS 1.4.3 registry propagation check 2026-11-04 -->

<!-- auth consolidation retry 1793797410196 -->

<!-- canonical auth build retry -->

<!-- canonical auth test contract -->

## Backend runtime entrypoints

The default backend entrypoints are runtime-neutral and intended for browser/Worker-compatible consumers:

- `@kloks/backend`
- `@ultrst-armada/kloks/backend`

Node-only filesystem, database, server, and service-engine implementations are exposed through explicit adapters:

- `@kloks/backend/node` or `@ultrst-armada/kloks/backend/node`
- `@kloks/backend/storage/node` or `@ultrst-armada/kloks/backend/storage/node`
- `@kloks/backend/workspace/node` or `@ultrst-armada/kloks/backend/workspace/node`
- `@kloks/backend/services/node` or `@ultrst-armada/kloks/backend/services/node`

**Migration:** consumers that previously imported Node implementations (for example, `LocalFSAdapter`, `StorageAdapterFactory`, `WorkingWorkspaceService`, database or server services) from the default backend or storage/workspace/services barrels should change those imports to the corresponding `/node` adapter. Portable contracts and Fetch-based APIs remain on the default entrypoints. The Node adapter preserves the previous aggregate backend exports.


## Portable functions and Node adapters

The runtime-neutral utility surface is explicit:

- `@kloks/functions/portable`
- `@ultrst-armada/kloks/functions/portable`
- `@kloks/functions/base`
- `@ultrst-armada/kloks/functions/base`

The compatibility `@kloks/functions` entrypoint also exposes the KrnlTS FunctionsServiceFacade and therefore uses the optional `@ultrst-armada/krnl` peer. The `/portable` and `/base` subpaths do not require that peer. Portable environment helpers accept an explicit environment object for Worker bindings; filesystem-backed `.env` loading is available from `/node`.

Node filesystem, persistent `FileCache`, `.env` file loading, file-locking, and shell/process utilities are explicit Node adapters:

- `@kloks/functions/node`
- `@ultrst-armada/kloks/functions/node`

**Important:** the package root remains a legacy all-capabilities aggregate. For generic Node, Vercel, Cloud Run, or Cloudflare Worker backends, import the explicit `/backend` entrypoint rather than the aggregate root. Audio/MIDI remains available through `/audio-midi`, `/clock`, `/midi`, and `/osc`.

## Audio/MIDI runtime initialization

Importing the audio/MIDI package does not initialize Web Audio, enumerate hardware, read browser storage, or wire global state-graph bridges. Browser hardware access is deferred until an explicit initialization operation. Service facades initialize the state-graph bridges when started; direct engine consumers can call `initializeAudioMidiEngineBridges()` explicitly. No Node compatibility shims are installed.
