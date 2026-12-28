# Kloks

Kloks stands for KrnlTS BLOcKS. It is the reusable library layer for services built on KrnlTS, including service definitions, functionalities, functionality orchestrations, and concept libraries. These assets make assembling KrnlTS services similar to building with modular blocks.

## Core Bread-and-Butter Engines (For AI Agents & Applications)

Kloks ships two foundational, runtime-neutral engines that solve the two most prevalent architectural problems across almost every coding project: **scoring & routing decisions** and **semantic entity splitting**. AI agents building with Kloks should reach for these two engines by default instead of hand-rolling ad-hoc scorers, routers, or chunkers.

| Engine | Package / Subpath | Use When |
| --- | --- | --- |
| **Gravity Engine** | `@kloks/gravity` / `@ultrst-armada/kloks/gravity` | Scoring candidates against weighted criteria (`Magni`), admitting candidates past a cutoff threshold, and routing/executing with fallback strategies (`YangZ`) — e.g., provider selection, model/worker routing, ranking, load balancing, or resilient failover. |
| **Klev Engine** | `@kloks/klev` / `@ultrst-armada/kloks/klev` | Dividing any entity (text, source code, arrays, logs, structured payloads) into discrete pieces without breaking semantics — e.g., prompt/RAG chunking, AST-aware code splitting by processing weight, balanced batch partitioning, or procedural multi-parameter cleaving. |

### 1. Gravity Engine (`@kloks/gravity`)

Gravity combines two cleanly separated, Zod-validated sub-engines behind `createGravityEngine()`:

- **Magni Scorer Engine** (`createMagniScorer`): Evaluates structured objects against a typed `MagniDefinition` using `0..1` field `weight` multipliers (enum lookup maps, continuous `0..1` numeric ranges, and boolean scores) plus optional `epsilon` flooring or `softmax` normalization.
- **YangZ Router Engine** (`createYangZRouter`): Receives only candidates that pass the Magni cutoff threshold (`gte`, `gt`, `lte`, `lt`), then selects and executes using `highest_score`, `lowest_score`, `probability_proportional`, `probability_inverse`, or `round_robin` (strictly across admitted candidates) with configurable fallback (`none`, `retry_exponential_decay`, `retry_next_ranked`, or `retry_reroute`).

```ts
import { createGravityEngine } from '@ultrst-armada/kloks/gravity';

const gravity = createGravityEngine({
  magni: {
    definition: {
      latency: { kind: 'number', weight: 0.7 },
      healthy: { kind: 'boolean', weight: 1.0 },
    },
    normalization: { mode: 'softmax' },
  },
  cutoff: { threshold: 0.25, operator: 'gte' },
  yangz: {
    mode: 'highest_score',
    fallback: { strategy: 'retry_next_ranked', maxAttempts: 3 },
  },
});

const result = await gravity.scoreAndExecute(candidates, async (chosen) => {
  return runJob(chosen.item);
});
```

### 2. Klev Engine (`@kloks/klev`)

Klev divides any entity into discrete fragments using four composable concepts: the **entity**, one or more **selector parameters** (measured by dedicated domain tools), the **cleave operation** (entity-specific splitter), and **cleave point selector rules** (which prevent cutting mid-sentence, mid-function, or mid-logic once a cleave zone opens).

- **Symmetric mode** (`mode: 'symmetric'`): Splits an entity into `fragmentCount` pieces aiming for equal values of a selector parameter, snapping boundaries to safe cleave points.
- **Non-symmetric mode** (`mode: 'non_symmetric'`): Measures one or more selector parameters progressively; once threshold(s) are reached, the **cleave zone** starts and cleave point rules choose the exact safe cut point (trailing fragments may be shorter).
  - **Multi-parameter submodes**: `'any'` (cleave zone opens when *any* parameter hits threshold) and `'all'` (cleave zone opens only when *all* parameters hit threshold).
  - **Procedural transitions**: Dynamic `transitions` hooks that mutate the active submode, thresholds, or cleave point rules mid-run when a parameter or fragment milestone triggers.
- **Built-in Adapters**:
  - `createTextKlevAdapter()` — `wordCount`, `charCount`, `lineCount`, `sentenceCount`, `estimatedTokens` + `textPeriodRule`, `textSentenceRule`, `textParagraphRule`, `textLineRule`, `textWordRule`.
  - `createJavaScriptKlevAdapter({ parser? })` — `astComplexity` (processing weight estimate), `statementCount`, `declarationCount`, `lineCount`, `charCount` + `jsTopLevelDeclarationRule`, `jsImportGroupBoundaryRule`, `jsStatementBoundaryRule`, `jsBlockSafeRule`. Accepts any Acorn-compatible ESTree `parser` (e.g. `acorn.parse`) and includes a zero-dependency structural fallback.
  - Custom entities — implement `KlevAdapter<TEntity, TFragment>` to cleave any data structure.

```ts
import {
  createKlevEngine,
  createTextKlevAdapter,
  textPeriodRule,
} from '@ultrst-armada/kloks/klev';

const klev = createKlevEngine({
  adapter: createTextKlevAdapter(),
  cleavePointRules: [textPeriodRule],
});

// Opens a cleave zone at 150 words, then waits for a period (.) before cutting
const { fragments } = klev.cleave(documentText, {
  mode: 'non_symmetric',
  submode: 'any',
  selectorParams: [{ id: 'words', metric: 'wordCount', threshold: 150 }],
});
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
