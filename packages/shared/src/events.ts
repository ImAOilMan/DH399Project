// Socket.IO event names. Spec section 6. Keep exactly these names.
import type { Dispatch, HelperCaps, Job, JobResult, RosterEntry } from './types';

export const EV = {
  // Game -> server
  ROOM_JOIN: 'room:join',
  JOB_SUBMIT: 'job:submit',
  // Server -> game
  ROOM_ROSTER: 'room:roster',
  JOB_CHUNK: 'job:chunk',
  JOB_RESULT: 'job:result',
  JOB_FAILED: 'job:failed',
  DISPATCH_UPDATE: 'dispatch:update',
  // Helper -> server
  HELPER_HELLO: 'helper:hello',
  // Server -> helper
  JOB_ASSIGN: 'job:assign',
  HELPER_PAUSED: 'helper:paused',
} as const;

export interface RoomJoinPayload { roomCode: string; /** from POST /api/rooms; proves this client created the room */ pairSecret: string; gamePubKey: string }
export interface JobChunkPayload { jobId: string; text: string }
export interface JobFailedPayload { jobId: string; reason: 'no-helper' | 'timeout' | 'error' | string }
export interface HelperHelloPayload { helperToken: string; caps: HelperCaps }
export interface HelperHelloAck { ok: boolean; helperId?: string; error?: string }

export interface ServerToGameEvents {
  'room:roster': (p: { helpers: RosterEntry[] }) => void;
  'job:chunk': (p: JobChunkPayload) => void;
  'job:result': (p: JobResult) => void;
  'job:failed': (p: JobFailedPayload) => void;
  'dispatch:update': (p: Dispatch) => void;
}
export interface GameToServerEvents {
  'room:join': (p: RoomJoinPayload, ack?: (r: { ok: boolean; error?: string }) => void) => void;
  'job:submit': (p: Job) => void;
}
export interface HelperToServerEvents {
  'helper:hello': (p: HelperHelloPayload, ack?: (r: HelperHelloAck) => void) => void;
  'job:chunk': (p: JobChunkPayload) => void;
  'job:result': (p: JobResult) => void;
}
export interface ServerToHelperEvents {
  'job:assign': (p: Job) => void;
  'helper:paused': (p: { paused: boolean }) => void;
}
