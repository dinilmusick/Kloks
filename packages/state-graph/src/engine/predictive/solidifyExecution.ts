import type { GraphEdge, GraphNode } from '../../types.js';
import { SpaceNode, NodeConnection, ContainerNode, ArrangementNode } from '../types/legacyTypes.js';
import { PredictiveGhostNode } from './types.js';
import { createNodeFromSpawnType } from '../functions/spawnNodeFactory.js';
import { validateUniversalConnection } from '../functions/universalConnectionEngine.js';
import { ingestContainerIntoArrangement } from '../functions/containerClipSync.js';
import { getNodeSockets } from '../core/nodeSocketRegistry.js';

export interface MaterializeResult {
  updatedNodes: SpaceNode[];
  createdConnections: NodeConnection[];
}

export interface GraphPredictiveBatchResult {
  nodes: GraphNode[];
  edges: GraphEdge[];
  addedNodes: GraphNode[];
  addedEdges: GraphEdge[];
}

let configuredSolidifySynthEngine: any = null;
export function configureSolidifyExecution(synthEngineInstance: any): void {
  configuredSolidifySynthEngine = synthEngineInstance;
}
export function getSolidifySynthEngine(): any {
  return configuredSolidifySynthEngine || (globalThis as any).__KLOKS_SYNTH_ENGINE__;
}

/**
 * Atomically materializes a batch of predictive ghost nodes and creates their
 * respective wire connections to parent handles.
 */
export function materializePredictiveGhostBatch(
  ghosts: PredictiveGhostNode[],
  existingNodes: SpaceNode[],
  bpm: number,
  existingConnections: NodeConnection[]
): MaterializeResult {
  if (!ghosts || ghosts.length === 0) {
    return { updatedNodes: existingNodes, createdConnections: [] };
  }

  let currentNodes = [...existingNodes];
  const createdConnections: NodeConnection[] = [];

  ghosts.forEach((ghost, idx) => {
    const spawned = createNodeFromSpawnType(
      ghost.spawnType,
      currentNodes.length + 1,
      bpm,
      ghost.worldPosition
    );
    const newNode = spawned ?? (ghost.prototypeNode
      ? ({
          ...ghost.prototypeNode,
          id: currentNodes.some((n) => n.id === ghost.prototypeNode.id)
            ? `${ghost.prototypeNode.id}-${Date.now()}-${idx}`
            : ghost.prototypeNode.id,
        } as SpaceNode)
      : null);
    if (!newNode) return;

    currentNodes = [...currentNodes, newNode];

    const parentNode = currentNodes.find((n) => n.id === ghost.parentNodeId);
    if (!parentNode) return;

    let fromNode: SpaceNode;
    let toNode: SpaceNode;
    let fromPort: string | undefined;
    let toPort: string | undefined;
    let toIndex: number | undefined;

    if (ghost.parentSocketPolarity === 'output') {
      fromNode = parentNode;
      toNode = newNode;
      fromPort = ghost.parentSocketId;
      toPort = ghost.matchingSocketId;
      toIndex = ghost.matchingSocketIndex;
    } else {
      fromNode = newNode;
      toNode = parentNode;
      fromPort = ghost.matchingSocketId;
      toPort = ghost.parentSocketId;
    }

    const allConns = [...existingConnections, ...createdConnections];
    const validation = validateUniversalConnection(fromNode, fromPort, toNode, toPort, allConns);

    if (validation.isCompatible && validation.sourceSocket && validation.targetSocket) {
      const srcSock = validation.sourceSocket;
      const tgtSock = validation.targetSocket;

      createdConnections.push({
        id: `conn-pred-${Date.now()}-${Math.random().toString(36).substring(2, 6)}-${idx}`,
        fromNodeId: fromNode.id,
        toNodeId: toNode.id,
        fromSocketId: srcSock.socketId,
        toSocketId: tgtSock.socketId,
        fromPort: srcSock.socketId,
        toPort: tgtSock.socketId,
        toSocketIndex: tgtSock.socketIndex ?? toIndex,
        signalType: validation.canonicalSignalType,
        signalDataType: srcSock.dataType,
        signalMedium: srcSock.medium,
        latencyBeats: 0,
      });

      if (toNode.type === 'arrangement' && fromNode.type === 'container') {
        const targetTrackId = tgtSock.customMeta?.trackId;
        const updatedArr = ingestContainerIntoArrangement(
          toNode as ArrangementNode,
          fromNode as ContainerNode,
          targetTrackId
        );
        currentNodes = currentNodes.map((n) => (n.id === toNode.id ? updatedArr : n));
      }
    } else {
      // Fallback: guaranteed connection creation matching target sockets
      const srcSock = validation.sourceSocket || getNodeSockets(fromNode).outputs.find((s) => s.socketId === fromPort) || getNodeSockets(fromNode).outputs[0];
      const tgtSock = validation.targetSocket || getNodeSockets(toNode).inputs.find((s) => s.socketId === toPort) || getNodeSockets(toNode).inputs[0];

      if (srcSock && tgtSock) {
        createdConnections.push({
          id: `conn-pred-${Date.now()}-${Math.random().toString(36).substring(2, 6)}-${idx}`,
          fromNodeId: fromNode.id,
          toNodeId: toNode.id,
          fromSocketId: srcSock.socketId,
          toSocketId: tgtSock.socketId,
          fromPort: srcSock.socketId,
          toPort: tgtSock.socketId,
          toSocketIndex: tgtSock.socketIndex ?? toIndex,
          signalType: validation.canonicalSignalType || srcSock.signalType || 'trigger',
          signalDataType: srcSock.dataType,
          signalMedium: srcSock.medium,
          latencyBeats: 0,
        });
      }
    }
  });

  return {
    updatedNodes: currentNodes,
    createdConnections,
  };
}

/**
 * Atomically materializes a batch of 2D predictive ghost nodes and their
 * connecting edges against canonical GraphNode[] / GraphEdge[] arrays.
 * Used by FrnlEditableNodeGraph "Solidify all" and "Solidify all for <node>".
 */
export function materializeGraphPredictiveBatch(
  ghosts: ReadonlyArray<PredictiveGhostNode | Record<string, any>>,
  existingNodes: ReadonlyArray<GraphNode>,
  existingEdges: ReadonlyArray<GraphEdge>,
  now: () => number = () => Date.now()
): GraphPredictiveBatchResult {
  if (!ghosts || ghosts.length === 0) {
    return {
      nodes: [...existingNodes],
      edges: [...existingEdges],
      addedNodes: [],
      addedEdges: [],
    };
  }

  const nextNodes: GraphNode[] = [...existingNodes];
  const nextEdges: GraphEdge[] = [...existingEdges];
  const addedNodes: GraphNode[] = [];
  const addedEdges: GraphEdge[] = [];
  const existingNodeIds = new Set<string>(existingNodes.map((n) => n.id));
  const existingEdgeKeys = new Set<string>(
    existingEdges.map((e) => `${e.source}:${e.sourceSocket}->${e.target}:${e.targetSocket}`)
  );

  const stamp = now();

  ghosts.forEach((rawGhost, idx) => {
    const ghost = rawGhost as any;
    const proto = ghost?.prototypeNode as GraphNode | undefined;
    if (!proto) return;

    const rawId = typeof proto.id === 'string' && proto.id.trim().length > 0
      ? proto.id
      : `pred-node-${stamp}-${idx}`;
    const nodeId = existingNodeIds.has(rawId)
      ? `${rawId}-${stamp}-${idx}`
      : rawId;

    const worldPos = Array.isArray(ghost.worldPosition) ? ghost.worldPosition : undefined;
    const position = proto.position
      ? { x: Number(proto.position.x) || 0, y: Number(proto.position.y) || 0 }
      : {
          x: Number(worldPos?.[0] ?? 0),
          y: Number(worldPos?.[2] ?? worldPos?.[1] ?? 0),
        };

    const materializedNode: GraphNode = {
      ...proto,
      id: nodeId,
      position,
    };

    existingNodeIds.add(nodeId);
    nextNodes.push(materializedNode);
    addedNodes.push(materializedNode);

    const parentNodeId = typeof ghost.parentNodeId === 'string' ? ghost.parentNodeId : undefined;
    const parentSocketId = typeof ghost.parentSocketId === 'string' ? ghost.parentSocketId : undefined;
    const matchingSocketId = typeof ghost.matchingSocketId === 'string' ? ghost.matchingSocketId : undefined;

    if (parentNodeId && parentSocketId && matchingSocketId) {
      const isGhostToParent = ghost.parentSocketPolarity === 'input';
      const source = isGhostToParent ? nodeId : parentNodeId;
      const sourceSocket = isGhostToParent ? matchingSocketId : parentSocketId;
      const target = isGhostToParent ? parentNodeId : nodeId;
      const targetSocket = isGhostToParent ? parentSocketId : matchingSocketId;
      const edgeKey = `${source}:${sourceSocket}->${target}:${targetSocket}`;

      if (!existingEdgeKeys.has(edgeKey)) {
        const edge: GraphEdge = {
          id: `edge-pred-${stamp}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
          source,
          sourceSocket,
          target,
          targetSocket,
          wireType: typeof ghost.parentSocketSignalType === 'string' ? ghost.parentSocketSignalType : undefined,
          locked: true,
        };
        existingEdgeKeys.add(edgeKey);
        nextEdges.push(edge);
        addedEdges.push(edge);
      }
    }
  });

  return {
    nodes: nextNodes,
    edges: nextEdges,
    addedNodes,
    addedEdges,
  };
}
