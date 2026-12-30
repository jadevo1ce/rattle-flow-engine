// Material and driver identities are opaque to the engine. The host adds
// its own configuration, topology and presentation-specific diagnostics.
import type { SolverConstraintRef } from '../contract';
import type { CountGap } from './countGap';

export type FlowDiagnosticCode =
  | 'solver.cycle-needs-balance'
  | 'solver.cycle-zero-only'
  | 'solver.processing-blocked'
  | 'solver.material-shortage'
  | 'solver.material-surplus'
  | 'solver.capacity-insufficient'
  | 'solver.boundary-direction'
  | 'solver.integer-infeasible'
  | 'solver.fixed-targets-incompatible'
  | 'solver.input-underutilized'
  | 'solver.unknown-infeasible';

export type DiagnosticSubjectRole =
  | 'cause'
  | 'imbalanced-material'
  | 'cycle-member'
  | 'repair-target'
  | 'affected';

export interface DiagnosticSubject {
  nodeId: string;
  role: DiagnosticSubjectRole;
}

export type FlowEvidence =
  | CountGap
  | {
      kind: 'processing-blocker';
      materialNodeId: string;
      producerDriverIds: string[];
    }
  | {
      kind: 'constraints';
      constraints: SolverConstraintRef[];
    }
  | {
      kind: 'material-balance';
      materialNodeId: string;
      supply: number;
      demand: number;
      externalFlow: number;
    }
  | {
      kind: 'cycle';
      materialNodeIds: string[];
      driverIds: string[];
    }
  | {
      kind: 'capacity';
      processNodeId: string;
      capacity: number;
      required: number;
    }
  | {
      kind: 'boundary-direction';
      materialNodeId: string;
      configured: 'input' | 'output';
      required: 'input' | 'output';
      value?: number;
    }
  | {
      kind: 'integer';
      processNodeIds: string[];
    }
  | {
      kind: 'supply-utilization';
      materialNodeId: string;
      target: number;
      actual: number;
    };

export type DiagnosticRemedyAction =
  | { kind: 'set-material-balance'; materialNodeId: string; direction: 'input' | 'output' }
  | { kind: 'release-process-count'; processNodeId: string }
  | { kind: 'release-boundary-pin'; materialNodeId: string; direction: 'input' | 'output' }
  | { kind: 'relax-boundary-direction'; materialNodeId: string; direction: 'input' | 'output' };

export interface DiagnosticRemedy {
  id: string;
  action: DiagnosticRemedyAction;
  verification: 'resolves' | 'improves' | 'unverified';
  rank: number;
  prediction?: {
    externalFlow?: {
      materialNodeId: string;
      direction: 'input' | 'output';
      value: number;
    };
    processScale?: {
      processNodeId: string;
      value: number;
    };
  };
}

export interface FlowDiagnostic {
  id: string;
  code: FlowDiagnosticCode;
  source: 'solver';
  severity: 'info' | 'warning' | 'error';
  blocking: boolean;
  subjects: DiagnosticSubject[];
  evidence: FlowEvidence[];
  remedies: DiagnosticRemedy[];
  /** Navigation and inspection are not claims that changing this setting resolves the graph. */
  checks?: Array<{
    nodeId: string;
    setting: 'all' | 'supply' | 'demand' | 'direction' | 'quantity';
    confidence: 'confirmed' | 'review';
  }>;
}
