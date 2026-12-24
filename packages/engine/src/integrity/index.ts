export {
  type CandidateIntegrity,
  checkCandidateIntegrity,
  completedCandidateIntact,
  INVALIDATING,
} from './approval.js';
export { type PreexistingChange, preexistingChanges } from './baseline-gate.js';
export { canonicalDigest, canonicalJson, compareBytes, sha256 } from './canonical.js';
export {
  ATTESTATION_SCHEMA,
  COMMIT_HOOKS,
  type CommitAttestation,
  type CommitOptions,
  type CommitResult,
  NOTES_REF,
  presentHooks,
  readAttestation,
} from './commit.js';
export {
  materializeSnapshot,
  removeOrphanSnapshots,
  removeSnapshot,
  SNAPSHOT_PREFIX,
  type SnapshotDrift,
  type SnapshotEnvironment,
  snapshotDigest,
  verifySnapshot,
} from './environment.js';
export {
  EVIDENCE_SCHEMA,
  incompleteRevisions,
  loadSealed,
  sealEvidence,
  stableFinding,
  verifySealedEvidence,
} from './evidence.js';
export { gitOptional, gitText } from './git-io.js';
export {
  compareManifests,
  loadManifest,
  type ManifestCheck,
  type ManifestDiff,
  storeManifest,
  verifyManifest,
} from './manifest.js';
export { classifyProtected, type ProtectedOptions } from './protected.js';
export {
  blobOid,
  type CandidateSnapshot,
  type CaptureOptions,
  captureCandidate,
  linesDigest,
  removeOrphanIndexes,
} from './snapshot.js';
export { type CommitCheck, type CommitVerification, verifyCommit } from './verify-commit.js';
