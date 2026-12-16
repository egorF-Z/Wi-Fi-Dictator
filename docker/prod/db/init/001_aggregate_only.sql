CREATE EXTENSION IF NOT EXISTS timescaledb;

CREATE TABLE IF NOT EXISTS zone_occupancy_history (
    recorded_at timestamptz NOT NULL,
    site_id text NOT NULL CHECK (length(site_id) BETWEEN 1 AND 64),
    zone_id text NOT NULL CHECK (zone_id ~ '^[A-Za-z0-9_.-]{1,64}$'),
    room_id text CHECK (room_id IS NULL OR room_id ~ '^[A-Za-z0-9_.-]{1,64}$'),
    presence_probability real CHECK (presence_probability IS NULL OR presence_probability BETWEEN 0 AND 1),
    confidence real NOT NULL CHECK (confidence BETWEEN 0 AND 1),
    occupied boolean,
    estimated_person_count smallint CHECK (estimated_person_count IS NULL OR estimated_person_count BETWEEN 0 AND 200),
    evidence text NOT NULL CHECK (evidence IN ('MEASURED', 'CLAIMED', 'SYNTHETIC', 'NONE')),
    PRIMARY KEY (recorded_at, site_id, zone_id)
);
SELECT create_hypertable('zone_occupancy_history', 'recorded_at', if_not_exists => TRUE);

CREATE TABLE IF NOT EXISTS room_status_events (
    recorded_at timestamptz NOT NULL,
    site_id text NOT NULL CHECK (length(site_id) BETWEEN 1 AND 64),
    room_id text NOT NULL CHECK (room_id ~ '^[A-Za-z0-9_.-]{1,64}$'),
    event_type text NOT NULL CHECK (event_type IN ('room-occupied', 'room-free')),
    previous_status text NOT NULL CHECK (previous_status IN ('unknown', 'free', 'occupied')),
    status text NOT NULL CHECK (status IN ('free', 'occupied')),
    PRIMARY KEY (recorded_at, site_id, room_id)
);
SELECT create_hypertable('room_status_events', 'recorded_at', if_not_exists => TRUE);

CREATE TABLE IF NOT EXISTS node_health_metrics (
    recorded_at timestamptz NOT NULL,
    site_id text NOT NULL CHECK (length(site_id) BETWEEN 1 AND 64),
    node_id smallint NOT NULL CHECK (node_id BETWEEN 0 AND 255),
    zone_id text CHECK (zone_id IS NULL OR zone_id ~ '^[A-Za-z0-9_.-]{1,64}$'),
    rollout_group text NOT NULL CHECK (rollout_group IN ('canary', 'prod-group-1', 'prod-group-2')),
    online boolean NOT NULL,
    rssi_dbm real CHECK (rssi_dbm IS NULL OR rssi_dbm BETWEEN -127 AND 0),
    calibration_drift real,
    engine_error_count integer NOT NULL CHECK (engine_error_count >= 0),
    PRIMARY KEY (recorded_at, site_id, node_id)
);
SELECT create_hypertable('node_health_metrics', 'recorded_at', if_not_exists => TRUE);

-- Intentionally absent: CSI/IQ/phase/amplitude arrays, MAC addresses,
-- person identifiers, pose/vitals payloads, and raw datagram blobs.
