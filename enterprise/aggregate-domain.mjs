const EVIDENCE = new Set(['MEASURED', 'CLAIMED', 'SYNTHETIC', 'NONE']);
const MAX_ZONE_ID_BYTES = 64;
const MAX_PERSON_COUNT = 200;

function safeId(value) {
  return typeof value === 'string'
    && Buffer.byteLength(value) > 0
    && Buffer.byteLength(value) <= MAX_ZONE_ID_BYTES
    && /^[A-Za-z0-9_.-]+$/.test(value);
}

function zoneAggregate(zone, recordedAt = new Date()) {
  if (!zone || !safeId(zone.zone) || (zone.room != null && !safeId(zone.room))) throw new Error('invalid zone identity');
  const probability = zone.presence_probability;
  const confidence = zone.confidence;
  if (probability != null && (!Number.isFinite(probability) || probability < 0 || probability > 1)) throw new Error('invalid occupancy probability');
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) throw new Error('invalid confidence');
  const evidence = EVIDENCE.has(zone.evidence) ? zone.evidence : 'NONE';
  return Object.freeze({
    zoneId: zone.zone,
    roomId: zone.room ?? null,
    recordedAt: new Date(recordedAt),
    probability: probability ?? null,
    confidence,
    evidence,
    // The sensing API reports a probability, not a validated head count.
    estimatedPersonCount: null,
  });
}

function nodeHealthAggregate(node, { group = 'prod-group-1', recordedAt = new Date() } = {}) {
  if (!node || !Number.isInteger(node.node_id) || node.node_id < 0 || node.node_id > 255) throw new Error('invalid node id');
  if (!['canary', 'prod-group-1', 'prod-group-2'].includes(group)) throw new Error('invalid rollout group');
  const rssi = node.rssi_dbm;
  if (rssi != null && (!Number.isFinite(rssi) || rssi < -127 || rssi > 0)) throw new Error('invalid RSSI');
  const errors = node.engine_error_count ?? 0;
  if (!Number.isSafeInteger(errors) || errors < 0 || errors > 0x7fffffff) throw new Error('invalid engine error count');
  return Object.freeze({
    nodeId: node.node_id,
    zoneId: safeId(node.zone_id) ? node.zone_id : null,
    rolloutGroup: group,
    recordedAt: new Date(recordedAt),
    online: node.status ? node.status === 'active' : node.stale !== true,
    rssiDbm: rssi ?? null,
    calibrationDrift: Number.isFinite(node.calibration_drift) ? node.calibration_drift : null,
    engineErrorCount: errors,
  });
}

class RoomDebouncer {
  constructor({ debounceMs = 120_000, occupiedThreshold = 0.65, freeThreshold = 0.35 } = {}) {
    if (!Number.isSafeInteger(debounceMs) || debounceMs < 1_000) throw new Error('invalid debounce interval');
    if (!(freeThreshold >= 0 && freeThreshold < occupiedThreshold && occupiedThreshold <= 1)) throw new Error('invalid hysteresis thresholds');
    this.debounceMs = debounceMs;
    this.occupiedThreshold = occupiedThreshold;
    this.freeThreshold = freeThreshold;
    this.rooms = new Map();
  }

  observe(zone, nowMs) {
    if (!safeId(zone?.zone) || !Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error('invalid room observation');
    const probability = zone.presence_probability;
    const observed = probability == null || !Number.isFinite(probability)
      ? null
      : probability >= this.occupiedThreshold ? 'occupied'
        : probability <= this.freeThreshold ? 'free' : null;
    const state = this.rooms.get(zone.zone) ?? { status: 'unknown', candidate: null, candidateSince: null };
    if (observed === null || observed === state.status) {
      state.candidate = null;
      state.candidateSince = null;
      this.rooms.set(zone.zone, state);
      return null;
    }
    if (state.candidate !== observed) {
      state.candidate = observed;
      state.candidateSince = nowMs;
    }
    if (nowMs - state.candidateSince < this.debounceMs) {
      this.rooms.set(zone.zone, state);
      return null;
    }
    const previous = state.status;
    state.status = observed;
    state.candidate = null;
    state.candidateSince = null;
    this.rooms.set(zone.zone, state);
    return Object.freeze({
      roomId: zone.room ?? zone.zone,
      zoneId: zone.zone,
      previous,
      status: observed,
      eventType: observed === 'occupied' ? 'room-occupied' : 'room-free',
      occurredAt: new Date(nowMs),
    });
  }

  status(zoneId) {
    return this.rooms.get(zoneId)?.status ?? 'unknown';
  }
}

function assignFleetGroup(nodeId, groups) {
  if (!Number.isInteger(nodeId) || nodeId < 0 || nodeId > 255 || !groups || typeof groups !== 'object') throw new Error('invalid fleet assignment');
  for (const group of ['canary', 'prod-group-1', 'prod-group-2']) {
    const ids = groups[group];
    if (Array.isArray(ids) && ids.includes(nodeId)) return group;
  }
  return 'prod-group-1';
}

export { safeId, zoneAggregate, nodeHealthAggregate, RoomDebouncer, assignFleetGroup, MAX_PERSON_COUNT };
