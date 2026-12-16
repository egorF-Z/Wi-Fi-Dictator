import { createHash, createPublicKey, verify as verifySignature } from 'node:crypto';

const GROUPS = ['canary', 'prod-group-1', 'prod-group-2'];

function verifyFirmwareArtifact({ bytes, sha256, signature, publicKey }) {
  if (!Buffer.isBuffer(bytes) || !/^[a-f0-9]{64}$/i.test(sha256 ?? '') || !signature || !publicKey) throw new Error('incomplete firmware attestation');
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== sha256.toLowerCase()) throw new Error('firmware SHA-256 mismatch');
  const key = publicKey?.type === 'public' ? publicKey : createPublicKey(publicKey);
  if (key.asymmetricKeyType !== 'ed25519' || !verifySignature(null, Buffer.from(actual, 'hex'), key, Buffer.from(signature, 'base64'))) throw new Error('firmware Ed25519 signature invalid');
  return Object.freeze({ sha256: actual, byteLength: bytes.length });
}

class FleetCoordinator {
  constructor({ adapter, stabilizationMs = 120_000, pollMs = 5_000, clock = () => Date.now() }) {
    if (!adapter || !Number.isSafeInteger(stabilizationMs) || stabilizationMs < 1_000 || !Number.isSafeInteger(pollMs) || pollMs < 100) throw new Error('invalid fleet coordinator configuration');
    this.adapter = adapter;
    this.stabilizationMs = stabilizationMs;
    this.pollMs = pollMs;
    this.clock = clock;
    this.state = { rolloutId: null, status: 'idle', group: null, completedGroups: [], error: null };
  }

  snapshot() { return structuredClone(this.state); }

  async rollout({ artifact, groups, publicKey, signal }) {
    if (this.state.status === 'running') throw new Error('rollout already running');
    const attestation = verifyFirmwareArtifact({ ...artifact, publicKey });
    const membership = Object.fromEntries(GROUPS.map(group => [group, groups?.[group]]));
    if (GROUPS.some(group => !Array.isArray(membership[group]) || membership[group].length === 0)) throw new Error('all rollout groups must have nodes');
    const nodeIds = GROUPS.flatMap(group => membership[group]);
    if (nodeIds.some(id => !Number.isInteger(id) || id < 0 || id > 255) || new Set(nodeIds).size !== nodeIds.length) throw new Error('invalid or duplicate fleet node assignment');
    const rolloutId = `${attestation.sha256.slice(0, 12)}-${this.clock()}`;
    this.state = { rolloutId, status: 'running', group: 'canary', completedGroups: [], error: null, sha256: attestation.sha256 };
    let activeGroup = null;
    let activeGroupDeployed = false;
    try {
      for (const group of GROUPS) {
        activeGroup = group;
        this.state.group = group;
        const ids = membership[group];
        const before = await this.adapter.health(ids);
        if (ids.some(id => before[id]?.online !== true || !Number.isFinite(before[id]?.engine_error_count))) throw new Error(`${group} has offline or unknown nodes before deployment`);
        activeGroupDeployed = true;
        await this.adapter.deploy({ group, nodeIds: ids, artifact, rolloutId, signal });
        const deadline = this.clock() + this.stabilizationMs;
        while (true) {
          if (signal?.aborted) throw new Error('rollout aborted');
          const current = await this.adapter.health(ids);
          const regression = ids.some(id => current[id]?.online !== true
            || !Number.isFinite(before[id]?.engine_error_count)
            || !Number.isFinite(current[id]?.engine_error_count)
            || current[id].engine_error_count > before[id].engine_error_count);
          if (regression) throw new Error(`${group} engine_error_count increased or health is unknown`);
          if (this.clock() >= deadline) break;
          await this.adapter.wait(Math.min(this.pollMs, Math.max(0, deadline - this.clock())), signal);
        }
        this.state.completedGroups.push(group);
        activeGroupDeployed = false;
      }
      this.state.status = 'complete';
      this.state.group = null;
      return this.snapshot();
    } catch (error) {
      let rolledBack = false;
      if (activeGroup && activeGroupDeployed) {
        try { await this.adapter.rollback({ group: activeGroup, nodeIds: membership[activeGroup], rolloutId, artifact, signal }); rolledBack = true; }
        catch (rollbackError) { this.state.error = `${error.message}; rollback failed: ${rollbackError.message}`; this.state.status = 'rollback_failed'; this.state.group = activeGroup; throw new Error(this.state.error); }
      }
      this.state.error = error.message;
      this.state.status = rolledBack ? 'rolled_back' : 'failed';
      this.state.group = activeGroup;
      throw error;
    }
  }
}

export { GROUPS, verifyFirmwareArtifact, FleetCoordinator };
