import { describe, expect, it } from 'vitest';
import type { GraphEdge, GraphNode } from '../../types.js';
import { materializeGraphPredictiveBatch } from './solidifyExecution.js';

describe('materializeGraphPredictiveBatch', () => {
  it('atomically solidifies multiple predictive ghosts and wires input/output edges without overwriting prior ghosts', () => {
    const existingNodes: GraphNode[] = [
      {
        id: 'selector-1',
        type: 'selector',
        label: 'Selector',
        position: { x: 100, y: 100 },
        inputs: [{ id: 'exec-in', label: 'In', type: 'input', dataType: 'EXECUTION' }],
        outputs: [
          { id: 'out-0', label: 'Out 0', type: 'output', dataType: 'EXECUTION' },
          { id: 'out-1', label: 'Out 1', type: 'output', dataType: 'EXECUTION' },
        ],
      },
    ];
    const existingEdges: GraphEdge[] = [];

    const ghosts = [
      {
        id: 'ghost-a',
        parentNodeId: 'selector-1',
        parentSocketId: 'out-0',
        parentSocketPolarity: 'output',
        parentSocketSignalType: 'EXECUTION',
        matchingSocketId: 'in-0',
        worldPosition: [320, 0, 80],
        prototypeNode: {
          id: 'song-a',
          type: 'sequence',
          label: 'Song A',
          position: { x: 320, y: 80 },
          inputs: [{ id: 'in-0', label: 'In', type: 'input', dataType: 'EXECUTION' }],
          outputs: [],
        },
      },
      {
        id: 'ghost-b',
        parentNodeId: 'selector-1',
        parentSocketId: 'exec-in',
        parentSocketPolarity: 'input',
        parentSocketSignalType: 'EXECUTION',
        matchingSocketId: 'out-a',
        worldPosition: [-120, 0, 100],
        prototypeNode: {
          id: 'trigger-b',
          type: 'sequence',
          label: 'Trigger B',
          position: { x: -120, y: 100 },
          inputs: [],
          outputs: [{ id: 'out-a', label: 'Out', type: 'output', dataType: 'EXECUTION' }],
        },
      },
    ];

    const result = materializeGraphPredictiveBatch(ghosts, existingNodes, existingEdges, () => 1700000000000);
    expect(result.addedNodes).toHaveLength(2);
    expect(result.nodes).toHaveLength(3);
    expect(result.addedEdges).toHaveLength(2);
    expect(result.edges).toHaveLength(2);

    expect(result.addedEdges[0]).toMatchObject({
      source: 'selector-1',
      sourceSocket: 'out-0',
      target: 'song-a',
      targetSocket: 'in-0',
      locked: true,
    });
    expect(result.addedEdges[1]).toMatchObject({
      source: 'trigger-b',
      sourceSocket: 'out-a',
      target: 'selector-1',
      targetSocket: 'exec-in',
      locked: true,
    });
  });

  it('deduplicates colliding node IDs when solidifying repeatedly', () => {
    const existingNodes: GraphNode[] = [
      { id: 'dup-node', type: 'sequence', label: 'Existing', position: { x: 0, y: 0 }, inputs: [], outputs: [] },
    ];
    const result = materializeGraphPredictiveBatch(
      [
        {
          id: 'ghost-dup',
          parentNodeId: 'dup-node',
          parentSocketId: 'out',
          parentSocketPolarity: 'output',
          matchingSocketId: 'in',
          prototypeNode: {
            id: 'dup-node',
            type: 'sequence',
            label: 'New',
            position: { x: 200, y: 0 },
            inputs: [{ id: 'in', label: 'In', type: 'input' }],
            outputs: [],
          },
        },
      ],
      existingNodes,
      [],
      () => 1700000000001
    );
    expect(result.nodes).toHaveLength(2);
    expect(result.addedNodes[0].id).toBe('dup-node-1700000000001-0');
    expect(result.addedEdges[0].target).toBe('dup-node-1700000000001-0');
  });
});
