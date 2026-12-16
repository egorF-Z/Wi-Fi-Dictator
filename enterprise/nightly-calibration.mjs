function localClockParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  return Object.fromEntries(parts.map(part => [part.type, part.value]));
}

class NightlyCalibrationScheduler {
  constructor({ zones, occupancy, calibrate, log = () => {}, timeZone, hour = 3, minute = 0, windowMs = 15 * 60_000, maxSampleAgeMs = 60_000 }) {
    if (!timeZone || !Array.isArray(zones) || !zones.length || typeof occupancy !== 'function' || typeof calibrate !== 'function') throw new Error('scheduler needs timezone, zones, occupancy reader, and calibration adapter');
    this.zones = zones;
    this.occupancy = occupancy;
    this.calibrate = calibrate;
    this.log = log;
    this.timeZone = timeZone;
    this.hour = hour;
    this.minute = minute;
    this.windowMs = windowMs;
    this.maxSampleAgeMs = maxSampleAgeMs;
    this.runs = new Set();
  }

  async tick(now = new Date()) {
    const parts = localClockParts(now, this.timeZone);
    if (Number(parts.hour) !== this.hour || Number(parts.minute) < this.minute) return { status: 'not_due' };
    const runKey = `${parts.year}-${parts.month}-${parts.day}`;
    if (this.runs.has(runKey)) return { status: 'already_ran' };
    this.runs.add(runKey);
    const end = now.getTime();
    const start = end - this.windowMs;
    const site = await this.occupancy({ scope: 'site', start, end });
    if (!this.#isContinuouslyEmpty(site, start, end)) {
      this.log({ event: 'nightly_calibration_skipped', reason: 'site_not_verified_empty', runKey });
      return { status: 'skipped', reason: 'site_not_verified_empty' };
    }
    const results = [];
    for (const zoneId of this.zones) {
      const zone = await this.occupancy({ scope: 'zone', zoneId, start, end });
      if (zone?.night_guard_present === true) {
        this.log({ event: 'nightly_calibration_skipped', zoneId, reason: 'night_guard_present', runKey });
        results.push({ zoneId, status: 'skipped_guard_present' });
        continue;
      }
      if (!this.#isContinuouslyEmpty(zone, start, end)) {
        this.log({ event: 'nightly_calibration_skipped', zoneId, reason: 'zone_not_verified_empty', runKey });
        results.push({ zoneId, status: 'skipped_not_empty' });
        continue;
      }
      try {
        await this.calibrate({ zoneId, reason: 'scheduled_empty_baseline', runKey });
        results.push({ zoneId, status: 'calibrated' });
      } catch (error) {
        this.log({ event: 'nightly_calibration_failed', zoneId, reason: error.message, runKey });
        results.push({ zoneId, status: 'failed' });
      }
    }
    this.log({ event: 'nightly_calibration_complete', runKey, results });
    return { status: 'complete', results };
  }

  #isContinuouslyEmpty(sample, start, end) {
    if (!sample || !Array.isArray(sample.samples) || sample.samples.length < 2) return false;
    const samples = sample.samples.slice().sort((a, b) => a.timestamp - b.timestamp);
    if (samples[0].timestamp > start + this.maxSampleAgeMs || samples.at(-1).timestamp < end - this.maxSampleAgeMs) return false;
    let last = start;
    for (const item of samples) {
      if (!Number.isFinite(item.timestamp) || item.timestamp - last > this.maxSampleAgeMs || item.count !== 0) return false;
      last = item.timestamp;
    }
    return end - last <= this.maxSampleAgeMs;
  }
}

export { NightlyCalibrationScheduler };
