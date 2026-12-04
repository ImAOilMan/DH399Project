// Job receipt signing: helpers sign each result, the server verifies it as proof the helper did the job.
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils';
import nacl from 'tweetnacl';
import type { JobType } from './types';

export { bytesToHex, hexToBytes };

/** receiptMessage = sha256(`${jobId}|${type}|${workUnits}|${outputHash}`) */
export function receiptMessage(jobId: string, type: JobType, workUnits: number, outputHash: string): Uint8Array {
  return sha256(utf8ToBytes(`${jobId}|${type}|${workUnits}|${outputHash}`));
}

export function newKeypair(): { publicKey: string; secretKey: string } {
  const kp = nacl.sign.keyPair();
  return { publicKey: bytesToHex(kp.publicKey), secretKey: bytesToHex(kp.secretKey) };
}

export function signMessage(msg: Uint8Array, secretKeyHex: string): string {
  return bytesToHex(nacl.sign.detached(msg, hexToBytes(secretKeyHex)));
}

export function verifyMessage(msg: Uint8Array, sigHex: string, publicKeyHex: string): boolean {
  try {
    return nacl.sign.detached.verify(msg, hexToBytes(sigHex), hexToBytes(publicKeyHex));
  } catch {
    return false;
  }
}
