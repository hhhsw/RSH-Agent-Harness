import type { AgentMessage } from './messages';
import type {
  ActiveBranchRef,
  NodeReceipt,
  SessionAppendOptions,
  SessionPort,
  StoredMessage,
} from './ports';

export const SessionStoreService = 'harness.sessionStore';

export interface BranchView {
  id: string;
  sessionId: string;
  name: string;
  forkNodeId: string | null;
  headNodeId: string | null;
  version: number;
  active: boolean;
}

export interface ConversationView {
  sessionId: string;
  scopeId: string;
  activeBranchId: string | null;
  version: number;
  branches: readonly BranchView[];
}

export interface BranchPreview {
  nodeId: string;
  messages: readonly StoredMessage[];
}

function updateOpenToolCalls(unresolved: Set<string>, node: StoredMessage) {
  for (const block of node.message.content) {
    if (block.type === 'tool-call') unresolved.add(block.callId);
    if (block.type === 'tool-result') unresolved.delete(block.callId);
  }
}

// 从分支链选择最近的稳定节点。仍有工具调用待结算的节点不能作为稳定恢复点。
export function stableConversationNode(messages: readonly StoredMessage[]): string | null {
  const unresolved = new Set<string>();
  let stable: string | null = null;
  for (const stored of messages) {
    updateOpenToolCalls(unresolved, stored);
    if (!unresolved.size) stable = stored.nodeId;
  }
  return stable;
}

// 沿树传播未结算的调用集合，每条分支单独继承，兄弟分支的结果互不抵销。
export function nodesWithOpenToolCalls(messages: readonly StoredMessage[]): Set<string> {
  const children = new Map<string | null, StoredMessage[]>();
  for (const node of messages) {
    const siblings = children.get(node.parentNodeId) ?? [];
    siblings.push(node);
    children.set(node.parentNodeId, siblings);
  }
  const incomplete = new Set<string>();
  const empty = new Set<string>();
  const stack = (children.get(null) ?? []).map(node => ({ node, inherited: empty }));
  while (stack.length) {
    const { node, inherited } = stack.pop()!;
    let unresolved = inherited;
    if (node.message.content.some(block => block.type === 'tool-call' || block.type === 'tool-result')) {
      unresolved = new Set(inherited);
      updateOpenToolCalls(unresolved, node);
    }
    if (unresolved.size) incomplete.add(node.nodeId);
    for (const child of children.get(node.nodeId) ?? []) stack.push({ node: child, inherited: unresolved });
  }
  return incomplete;
}

export interface ForkSessionInput {
  name: string;
  fromNodeId: string | null;
  mode?: 'continue' | 'rewrite';
  activate?: boolean;
}

export interface ForkSessionResult {
  branch: BranchView;
  draft?: string;
  resumeNodeId?: string | null;
}

export interface CommitNodeInput {
  branchId: string;
  requestId: string;
  expectedVersion: number;
  parentNodeId?: string | null;
  message: AgentMessage;
}

export interface CommitNodeResult {
  nodeId: string;
  parentNodeId: string | null;
  branchId: string;
  branchVersion: number;
  headNodeId: string | null;
  replayed: boolean;
}

export interface SessionHandlePort extends SessionPort {
  initialize(options?: { branchName?: string }): Promise<ConversationView>;
  state(): Promise<ConversationView>;
  preview(nodeId: string): Promise<BranchPreview>;
  fork(input: ForkSessionInput): Promise<ForkSessionResult>;
  activate(branch: string): Promise<ConversationView>;
  commit(input: CommitNodeInput): Promise<CommitNodeResult>;
  activeBranch(): Promise<ActiveBranchRef | null>;
}

export interface OpenConversationInput {
  sessionId: string;
  scopeId: string;
  branchName?: string;
}

export interface StoreForkInput extends OpenConversationInput {
  name: string;
  fromNodeId: string | null;
  mode?: 'continue' | 'rewrite';
  activate?: boolean;
}

export interface StoreAppendInput {
  sessionId: string;
  scopeId: string;
  parentNodeId: string | null;
  message: AgentMessage;
  options?: SessionAppendOptions;
}

export interface StoreCommitInput {
  sessionId: string;
  scopeId: string;
  branchId: string;
  requestId: string;
  expectedVersion: number;
  parentNodeId: string | null;
  message: AgentMessage;
}

export interface SessionStorePort {
  open(input: OpenConversationInput): Promise<ConversationView>;
  state(sessionId: string, scopeId: string): Promise<ConversationView>;
  preview(sessionId: string, scopeId: string, nodeId: string): Promise<BranchPreview>;
  fork(input: StoreForkInput): Promise<ForkSessionResult>;
  activate(sessionId: string, scopeId: string, branch: string): Promise<ConversationView>;
  read(sessionId: string, scopeId: string, nodeId: string | null): Promise<readonly StoredMessage[]>;
  activeBranch(sessionId: string, scopeId: string): Promise<ActiveBranchRef | null>;
  branchForNode(sessionId: string, scopeId: string, nodeId: string): Promise<ActiveBranchRef | null>;
  append(input: StoreAppendInput): Promise<NodeReceipt>;
  commit(input: StoreCommitInput): Promise<CommitNodeResult>;
}
