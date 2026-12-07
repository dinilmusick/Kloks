// ════ PREDICTIVEGRAPHENGINE IMPLEMENTATION ═════════════════════════════════════════
// ══════════════════════════════════════════════════════════════════════════════════════════
import { SpaceNode, NodeConnection } from '../../types/legacyTypes.js';
import { getNodeSockets } from '../../core/nodeSocketRegistry.js';
import { getCompatibleNodesForSocket } from '../../functions/socketCompatibilitySpawner.js';
import { createNodeFromSpawnType } from '../../functions/spawnNodeFactory.js';
import { ConnectionRuleStore } from '../../../rules/ConnectionRuleStore.js';
import type { NodeDefinition } from '../../../domain/BaseNode.js';
import { PredictiveGhostNode, PredictiveTrace, PredictiveSelectionResult } from '../types.js';

const TRACE_COLORS: Record<string, string> = {
  AUDIO_STEREO: '#00ffff',
  AUDIO_MONO: '#38bdf8',
  AUDIO_PACKET: '#818cf8',
  TRIGGER: '#eab308',
  MIDI_STREAM: '#ec4899',
  MIDI_PACKET: '#f43f5e',
  CURVE_STREAM: '#10b981',
  CURVE_PACKET: '#34d399',
  COMPONENT: '#a855f7',
  DEFAULT: '#38bdf8',
};

function resolveTraceColor(signalType: string): string {
  const normalized = signalType.toUpperCase();
  return TRACE_COLORS[normalized] || TRACE_COLORS.DEFAULT;
}

/**
 * Computes predictive ghost nodes and connecting traces for the currently selected nodes.
 */
export function computePredictiveGraph(
  selectedNodes: SpaceNode[],
  connections: NodeConnection[],
  scenarioIndex = 0,
  availableNodeTypes?: NodeDefinition[]
): PredictiveSelectionResult {
  const ghostNodes: PredictiveGhostNode[] = [];
  const traces: PredictiveTrace[] = [];
  const selectedNodesWithGhosts = new Map<string, PredictiveGhostNode[]>();

  if (!selectedNodes || selectedNodes.length === 0) {
    return { ghostNodes, traces, selectedNodesWithGhosts };
  }

  // Pre-index existing connections by socket for fast lookups
  const outgoingConnectionCount = new Map<string, number>(); 
  const incomingConnectionCount = new Map<string, number>();

  connections.forEach((c: any) => {
    const fromNodeId = c.fromNodeId ?? c.source ?? '';
    const toNodeId = c.toNodeId ?? c.target ?? '';
    const fromSock = c.fromSocketId || c.fromPort || c.sourceSocket || '';
    const toSock = c.toSocketId || c.toPort || c.targetSocket || '';
    const fromKey = `${fromNodeId}:${fromSock}`;
    const toKey = `${toNodeId}:${toSock}`;
    outgoingConnectionCount.set(fromKey, (outgoingConnectionCount.get(fromKey) || 0) + 1);
    incomingConnectionCount.set(toKey, (incomingConnectionCount.get(toKey) || 0) + 1);
  });

  const candidateNodeDefs = (availableNodeTypes && availableNodeTypes.length > 0)
    ? availableNodeTypes
    : ConnectionRuleStore.listNodeTypes();

  selectedNodes.forEach((parent: any) => {
    const parentGhosts: PredictiveGhostNode[] = [];
    const registrySockets = getNodeSockets(parent);
    const inputs = registrySockets.inputs?.length > 0
      ? registrySockets.inputs
      : (parent.inputs ?? []).map((s: any, idx: number) => ({
          socketId: s.socketId ?? s.id,
          socketIndex: idx,
          label: s.label ?? s.id,
          signalType: s.signalType ?? s.dataType ?? 'ANY',
          dataType: s.dataType ?? 'ANY',
          connectivity: s.connectivity ?? 'single',
        }));
    const outputs = registrySockets.outputs?.length > 0
      ? registrySockets.outputs
      : (parent.outputs ?? []).map((s: any, idx: number) => ({
          socketId: s.socketId ?? s.id,
          socketIndex: idx,
          label: s.label ?? s.id,
          signalType: s.signalType ?? s.dataType ?? 'ANY',
          dataType: s.dataType ?? 'ANY',
          connectivity: s.connectivity ?? 'single',
        }));

    const leftGhostSpecs: Array<{
      socket: any;
      polarity: 'input';
      candidate: any;
      slotIndex: number;
      candIndex: number;
      totalCands: number;
    }> = [];

    const rightGhostSpecs: Array<{
      socket: any;
      polarity: 'output';
      candidate: any;
      slotIndex: number;
      candIndex: number;
      totalCands: number;
    }> = [];

    // 1. Evaluate INPUT sockets
    inputs.forEach((inputSocket) => {
      const socketKey = `${parent.id}:${inputSocket.socketId}`;
      const existingCount = incomingConnectionCount.get(socketKey) || 0;
      const isMulti = inputSocket.connectivity === 'multi';

      if (!isMulti && existingCount > 0) return;
      const countNeeded = isMulti ? 2 : 1;

      const compatible = getCompatibleNodesForSocket(
        parent,
        'in',
        inputSocket.socketId,
        inputSocket.socketIndex,
        inputSocket.signalType
      );

      let options: any[] = compatible.options || [];
      if (options.length === 0 && candidateNodeDefs.length > 0) {
        const sDataType = String(inputSocket.dataType || inputSocket.signalType || 'ANY').toUpperCase();
        options = candidateNodeDefs
          .filter((def) => def.type !== parent.type)
          .flatMap((def) => {
            const matchOut = (def.outputs || []).find((o: any) =>
              ConnectionRuleStore.canConnect(
                { handleCategory: 'DATA', dataType: String(o.dataType || 'ANY').toUpperCase(), direction: 'OUTPUT' },
                { handleCategory: 'DATA', dataType: sDataType, direction: 'INPUT' }
              )
            );
            if (!matchOut) return [];
            return [{
              id: `def-${def.type}-${matchOut.id}`,
              category: def.category || 'node',
              label: def.label || def.type,
              description: def.description || '',
              iconName: 'box',
              colorHex: '#38bdf8',
              badge: def.category || 'NODE',
              matchingSocketId: matchOut.id,
              matchingSocketIndex: 0,
              spawnType: def.type,
              definition: def,
            }];
          });
      }

      if (options.length === 0) return;

      const totalCands = options.length;
      for (let slot = 0; slot < countNeeded; slot++) {
        const candIndex = (Math.abs(scenarioIndex) + slot) % totalCands;
        const candidate = options[candIndex];
        leftGhostSpecs.push({
          socket: inputSocket,
          polarity: 'input',
          candidate,
          slotIndex: slot,
          candIndex,
          totalCands,
        });
      }
    });

    // 2. Evaluate OUTPUT sockets
    outputs.forEach((outputSocket) => {
      const socketKey = `${parent.id}:${outputSocket.socketId}`;
      const existingCount = outgoingConnectionCount.get(socketKey) || 0;
      const isMulti = outputSocket.connectivity === 'multi';

      if (!isMulti && existingCount > 0) return;
      const countNeeded = isMulti ? 2 : 1;

      const compatible = getCompatibleNodesForSocket(
        parent,
        'out',
        outputSocket.socketId,
        outputSocket.socketIndex,
        outputSocket.signalType
      );

      let options: any[] = compatible.options || [];
      if (options.length === 0 && candidateNodeDefs.length > 0) {
        const sDataType = String(outputSocket.dataType || outputSocket.signalType || 'ANY').toUpperCase();
        options = candidateNodeDefs
          .filter((def) => def.type !== parent.type)
          .flatMap((def) => {
            const matchIn = (def.inputs || []).find((inp: any) =>
              ConnectionRuleStore.canConnect(
                { handleCategory: 'DATA', dataType: sDataType, direction: 'OUTPUT' },
                { handleCategory: 'DATA', dataType: String(inp.dataType || 'ANY').toUpperCase(), direction: 'INPUT' }
              )
            );
            if (!matchIn) return [];
            return [{
              id: `def-${def.type}-${matchIn.id}`,
              category: def.category || 'node',
              label: def.label || def.type,
              description: def.description || '',
              iconName: 'box',
              colorHex: '#38bdf8',
              badge: def.category || 'NODE',
              matchingSocketId: matchIn.id,
              matchingSocketIndex: 0,
              spawnType: def.type,
              definition: def,
            }];
          });
      }

      if (options.length === 0) return;

      const totalCands = options.length;
      for (let slot = 0; slot < countNeeded; slot++) {
        const candIndex = (Math.abs(scenarioIndex) + slot) % totalCands;
        const candidate = options[candIndex];
        rightGhostSpecs.push({
          socket: outputSocket,
          polarity: 'output',
          candidate,
          slotIndex: slot,
          candIndex,
          totalCands,
        });
      }
    });

    // 3. Compute spatial placement
    const rawPos: any = parent.position;
    const is2DPos = !Array.isArray(rawPos);
    const px = is2DPos ? Number(rawPos?.x ?? 0) : Number(rawPos[0] ?? 0);
    const pz = is2DPos ? Number(rawPos?.y ?? 0) : Number(rawPos[2] ?? rawPos[1] ?? 0);
    const horizontalGap = is2DPos ? 220 : 5.0;
    const verticalGap = is2DPos ? 140 : 2.6;

    // Position Left
    const leftCount = leftGhostSpecs.length;
    leftGhostSpecs.forEach((spec, index) => {
      const zOffset = (index - (leftCount - 1) / 2) * verticalGap;
      const ghostId = `ghost-${parent.id}-in-${spec.socket.socketId}-${spec.slotIndex}`;
      const worldPos: [number, number, number] = [px - horizontalGap, 0, pz + zOffset];
      const def = spec.candidate.definition;
      const proto = createNodeFromSpawnType(spec.candidate.spawnType, 999, 120, worldPos) || {
        id: ghostId,
        type: spec.candidate.spawnType,
        label: spec.candidate.label,
        position: is2DPos ? { x: worldPos[0], y: worldPos[2] } : worldPos,
        inputs: (def?.inputs || []).map((i: any) => ({ id: i.id, label: i.label || i.name || i.id, type: 'input', dataType: i.dataType })),
        outputs: (def?.outputs || []).map((o: any) => ({ id: o.id, label: o.label || o.name || o.id, type: 'output', dataType: o.dataType })),
      };

      const ghost: PredictiveGhostNode = {
        id: ghostId,
        parentNodeId: parent.id,
        parentSocketId: spec.socket.socketId,
        parentSocketPolarity: 'input',
        parentSocketSignalType: spec.socket.signalType,
        parentSocketLabel: spec.socket.label,
        archetypeId: spec.candidate.id,
        category: spec.candidate.category,
        label: spec.candidate.label,
        description: spec.candidate.description,
        iconName: spec.candidate.iconName,
        colorHex: spec.candidate.colorHex,
        badge: spec.candidate.badge,
        matchingSocketId: spec.candidate.matchingSocketId,
        matchingSocketIndex: spec.candidate.matchingSocketIndex,
        spawnType: spec.candidate.spawnType,
        worldPosition: worldPos,
        slotIndex: spec.slotIndex,
        candidateIndex: spec.candIndex,
        totalCandidates: spec.totalCands,
        prototypeNode: proto as any,
      };

      parentGhosts.push(ghost);
      ghostNodes.push(ghost);

      traces.push({
        id: `ptrace-${ghost.id}->${parent.id}:${spec.socket.socketId}`,
        ghostNodeId: ghost.id,
        sourceNodeId: ghost.id,
        sourceHandleId: spec.candidate.matchingSocketId,
        targetNodeId: parent.id,
        targetHandleId: spec.socket.socketId,
        wireType: spec.socket.signalType,
        isFromGhostToParent: true,
        color: resolveTraceColor(spec.socket.signalType),
      });
    });

    // Position Right
    const rightCount = rightGhostSpecs.length;
    rightGhostSpecs.forEach((spec, index) => {
      const zOffset = (index - (rightCount - 1) / 2) * verticalGap;
      const ghostId = `ghost-${parent.id}-out-${spec.socket.socketId}-${spec.slotIndex}`;
      const worldPos: [number, number, number] = [px + horizontalGap, 0, pz + zOffset];
      const def = spec.candidate.definition;
      const proto = createNodeFromSpawnType(spec.candidate.spawnType, 999, 120, worldPos) || {
        id: ghostId,
        type: spec.candidate.spawnType,
        label: spec.candidate.label,
        position: is2DPos ? { x: worldPos[0], y: worldPos[2] } : worldPos,
        inputs: (def?.inputs || []).map((i: any) => ({ id: i.id, label: i.label || i.name || i.id, type: 'input', dataType: i.dataType })),
        outputs: (def?.outputs || []).map((o: any) => ({ id: o.id, label: o.label || o.name || o.id, type: 'output', dataType: o.dataType })),
      };

      const ghost: PredictiveGhostNode = {
        id: ghostId,
        parentNodeId: parent.id,
        parentSocketId: spec.socket.socketId,
        parentSocketPolarity: 'output',
        parentSocketSignalType: spec.socket.signalType,
        parentSocketLabel: spec.socket.label,
        archetypeId: spec.candidate.id,
        category: spec.candidate.category,
        label: spec.candidate.label,
        description: spec.candidate.description,
        iconName: spec.candidate.iconName,
        colorHex: spec.candidate.colorHex,
        badge: spec.candidate.badge,
        matchingSocketId: spec.candidate.matchingSocketId,
        matchingSocketIndex: spec.candidate.matchingSocketIndex,
        spawnType: spec.candidate.spawnType,
        worldPosition: worldPos,
        slotIndex: spec.slotIndex,
        candidateIndex: spec.candIndex,
        totalCandidates: spec.totalCands,
        prototypeNode: proto as any,
      };

      parentGhosts.push(ghost);
      ghostNodes.push(ghost);

      traces.push({
        id: `ptrace-${parent.id}:${spec.socket.socketId}->${ghost.id}`,
        ghostNodeId: ghost.id,
        sourceNodeId: parent.id,
        sourceHandleId: spec.socket.socketId,
        targetNodeId: ghost.id,
        targetHandleId: spec.candidate.matchingSocketId,
        wireType: spec.socket.signalType,
        isFromGhostToParent: false,
        color: resolveTraceColor(spec.socket.signalType),
      });
    });

    if (parentGhosts.length > 0) {
      selectedNodesWithGhosts.set(parent.id, parentGhosts);
    }
  });

  return { ghostNodes, traces, selectedNodesWithGhosts };
}
