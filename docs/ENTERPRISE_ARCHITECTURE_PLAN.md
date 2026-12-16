# Enterprise office deployment plan

## Scope and evidence

Target deployment: one office, up to 200 occupants, 15–25 operational zones,
and 30–50 ESP32-S3/C6 nodes. The first rollout should provide room occupancy,
aggregate zone counts, sensor health, and privacy-preserving operational
metrics. WiFi sensing performance and any pose estimate remain evidence-bound:
this plan does not assert camera-grade counting accuracy or production
readiness without a site survey and measured acceptance run.

The repository already contains several relevant controls. `v2/crates/ruview-auth`
verifies OAuth JWTs and scopes; `wifi-densepose-sensing-server` has an
operator-configured UDP CIDR allowlist, MQTT TLS-capable client configuration,
and a privacy filter. `ruview-ontology` already models sites, floors, zones,
and sensors. The Safetensors converter trims NUL header padding and has a
regression test. The pose-estimation Cog still contains a centred-skeleton
fallback with zero confidence and is marked experimental in its own README.
Enterprise work should extend these contracts rather than duplicate them.

## Target architecture

```text
ESP32 fleet (provisioned identity, zone assignment, signed OTA)
    │ local UDP ingest allowlist or TLS MQTT gateway
    ▼
Rust sensing server ── transient CSI decode ──> occupancy state machine
    │                                          │
    │                                          ├── debounced room events
    │                                          └── aggregate zone metrics
    ▼
RBAC/OIDC API + metrics + bounded webhooks
    │
    ├── PostgreSQL/TimescaleDB: aggregates and operational audit only
    ├── MQTT/TLS: controlled BMS and event integration
    └── Dashboard: floorplan, room status, aggregate history
```

Raw CSI should be processed in memory at the edge/server boundary and discarded
after feature extraction. Persistence schemas and outbound events must contain
only zone IDs, bounded occupancy counts, occupied/free state, timestamps,
calibration version, and node health. Any capture/recording endpoint remains an
explicitly privileged diagnostic path, disabled in the production profile.

## Work phases and candidate files

| Phase | Change | Candidate source and tests |
|---|---|---|
| 1. Hardening | Make pose experimental and opt-in; remove the no-model stub as a valid inference result; retain the Safetensors padding regression and validate variance/phase fallback behavior. | `v2/crates/cog-pose-estimation/{Cargo.toml,src/main.rs,src/inference.rs,tests/smoke.rs}`, `v2/crates/wifi-densepose-sensing-server/src/{inference,model_format}.rs` |
| 2. Zones/fleet | Define stable zone assignment and sensor health contract; expose online/offline, RSSI, calibration drift, error counters; constrain TDM/channel assignments; staged OTA uses signed image metadata, canary health gate, and rollback. | `v2/crates/ruview-ontology/src/{entity,graph}.rs`, `v2/crates/wifi-densepose-sensing-server/src/edge_registry.rs`, sensing-server integration tests, `firmware/esp32-csi-node/main/{nvs_config,config_rules,csi_collector,node_log}.c`; provisioning and OTA tests |
| 3. Security/privacy | Map OIDC verified scopes to `Admin`, `FacilityManager`, `Security`, and `Viewer` permissions; Viewer sees meeting room state only. Enforce no raw CSI persistence/export; require TLS for production MQTT/API and use VLAN CIDRs for UDP. | `v2/crates/ruview-auth/src/{principal,verify}.rs`, `wifi-densepose-sensing-server/src/{bearer_auth,privacy_filter,mqtt/security,udp_bind}.rs`, `tests/{auth_wiring,mqtt_integration}.rs`, `docker/` |
| 4. Office logic | Add occupancy debounce, calendar no-show webhook events, office-hours/security policy, and bounded BMS/SIEM adapters. External actions require idempotency, timeout/retry limits, audit records, and explicit connector configuration. | New sensing-server modules and integration tests; extend `src/semantic/meeting.rs`, route wiring in `src/main.rs`, `integrations/`, UI API consumers |
| 5. Ops/analytics | Production compose with PostgreSQL/TimescaleDB, MQTT TLS, Prometheus/Grafana, and reverse proxy; load simulator for 40 nodes/200 synthetic occupants; deployment and VLAN/calibration guide; dashboard floorplan and aggregates. | `docker/docker-compose.prod.yml` (or root `docker-compose.prod.yml` after compose conventions review), `docker/`, `scripts/load-test-200-users.py`, `dashboard/` or `ui/`, `docs/ENTERPRISE_DEPLOYMENT.md`, `README.md` |

## Delivery order and acceptance

1. Establish a clean source baseline and run focused existing tests for the
   selected crates. Do not mix in generated artifacts or firmware binaries.
2. Land phase 1 with a test proving the default CLI rejects pose execution and
   a test proving explicit opt-in still requires a real model. NUL-padded
   Safetensors must continue converting; fallback tests must produce only
   presence/occupancy outputs, never pose or vitals claims.
3. Add ontology-backed zone and node health types with bounded input parsing;
   test duplicate IDs, unknown zones, stale heartbeat, counter overflow, and
   schedule collision behavior. Confirm hardware-specific channel switching
   semantics before claiming RF collision avoidance.
4. Add least-privilege route tests for all four roles and privacy tests asserting
   serialized aggregate/API records contain no CSI arrays, MAC addresses, or
   person identity. Confirm TLS is required by the production configuration.
5. Add room debounce, after-start no-show event, office-hours policy, and
   webhook retry/idempotency tests. Calendar cancellation remains an external
   adapter action and must not be inferred from occupancy alone without the
   configured booking source.
6. Validate compose config, API contract, simulator behavior, and relevant Rust,
   Python, TypeScript, and firmware host tests. Performance results from the
   simulator are labelled `SYNTHETIC`; hardware claims require real fleet logs.

## Known blockers and limits

- The repository is a large multi-workspace monorepo. The initial download is a
  source archive, so this checkout has no upstream history; the local baseline
  commit is not an upstream commit.
- UDP source CIDR filtering is not sender authentication. Enterprise deployment
  must isolate the sensor VLAN and should prefer authenticated TLS MQTT or add a
  provisioned per-node message-authentication protocol before untrusted LAN use.
- The ESP32 firmware already has node health logging, channel hopping, TDM
  fields, and OTA first-boot validation. The enterprise coordinator now checks
  signed artifacts and gates groups, but physical OTA still depends on a
  separately deployed HTTPS fleet adapter and hardware validation.
- Existing `ruview-auth` scopes are OAuth scopes, not the four requested
  business roles. Role mapping must use issuer-controlled claims or an explicit
  server-side group mapping, never a caller-provided role header.
- A load simulator cannot establish RF accuracy, node collision rates, or
  <500 ms end-to-end latency on real hardware. Those require a measured,
  reproducible site test.

## Implementation progress (2026-12-16)

### Completed in this pass

- Added root `docker-compose.prod.yml` with the Rust sensing server, TimescaleDB,
  TLS-only Mosquitto, Prometheus, Grafana, an authorization sidecar, an
  aggregate writer, and Nginx as the only externally reachable HTTP(S) ingress.
  The server API has a host-loopback-only port for load testing. Sensor UDP is
  separately published and must be restricted to the configured VLAN
  CIDRs. Certificates, broker password file, and secrets are deployment inputs.
- Added `docker/prod/db/init/001_aggregate_only.sql` with only the three
  aggregate/health hypertables. The sensing server has no database connection;
  the writer explicitly selects allowlisted scalar fields and never binds CSI,
  MAC, identity, pose, or vitals data into SQL.
- Added JWT authorization for issuer/audience-checked local HS256 test tokens
  and OIDC RS256/JWKS tokens. The role claim must resolve to exactly one
  configured role. Authorization is enforced at the Nginx `auth_request`
  boundary; client-supplied role headers are ignored. Added the minimal
  `/api/v1/zones/rooms` response, containing only room ID and status.
- Added a two-minute occupancy debounce for persisted room transition events,
  aggregate snapshot writer, fleet group assignments (`canary`,
  `prod-group-1`, `prod-group-2`), and policy/handler tests.
- `node --test enterprise/*.test.mjs`: 28 tests, 28 passed.
- Ruby's standard YAML parser accepts `docker-compose.prod.yml`.

### Not yet complete / acceptance blockers

- The requested `docker compose -f docker-compose.prod.yml config` could not be
  run in this environment because Docker Compose is not installed. YAML parsing
  is not equivalent to Compose interpolation/schema validation. Runtime startup
  also requires operator-provided TLS certificates and Mosquitto credentials.
- Fleet and calibration workflows are now wired through `office-service.mjs`.
  Real OTA requires an HTTPS adapter that can deploy and restore signed images;
  calibration requires an HTTPS zone-scoped adapter. Neither can be replaced
  safely by the current interactive single-model Rust calibration endpoint.
- Night calibration is scheduled for the 03:00 local hour and requires
  complete, known-zero per-zone counts at <=60-second intervals over 15
  minutes. The current aggregate writer stores `estimated_person_count` as
  NULL because the sensing server does not establish a validated count, so the
  scheduler correctly fails closed until a trusted counter is connected.
- Calendar cancellation has provider adapters and a signed booking-check
  webhook. The booking system must deliver authenticated booking metadata, and
  TimescaleDB must contain trusted room count history; without it the event
  remains unchanged.
- The floor plan and role-aware dashboard are implemented. The sensing server
  does not yet expose calendar booking state, so “Бронь без людей” is shown only
  if a booking adapter supplies that field. Node calibration timestamps and
  drift are also absent from the source health API.
- The current node API supplies activity, RSSI, and engine error count, but not
  zone assignment or calibration drift. Missing drift remains NULL; provision
  node-to-zone configuration and calibrated drift telemetry before claiming
  complete health coverage.
- The aggregate-writer integration test uses a recording database adapter to
  assert SQL column allowlisting. A live TimescaleDB migration/insert test has
  not run because Docker and a database are unavailable.
- The REST auth boundary protects requests routed through Nginx. Keep sensing
  API ports private on the backend network; direct access to the Rust server
  uses its internal service token and does not independently map OIDC roles.

## Stage 4 implementation progress (2026-12-16)

- `enterprise/fleet-coordinator.mjs` validates SHA-256 and Ed25519 signatures,
  rejects offline/unknown nodes, stages the three configured groups, watches
  error-counter growth throughout stabilization, and invokes rollback for a
  failing deployed group. `office-service.mjs` exposes Admin-only rollout and
  fleet-status routes through Nginx.
- `enterprise/nightly-calibration.mjs` schedules once per local date during
  03:00, validates continuous empty history for the site and each zone, skips
  configured night-guard zones, and logs skips/failures. The service uses the
  aggregate DB and a separate zone-calibration adapter.
- `enterprise/office-integrations.mjs` includes signed outgoing webhooks,
  Google Calendar, Microsoft Graph and Bitrix24 cancellation adapters, a
  ten-minute no-show rule, MQTT/TLS occupancy publishing, office-hours policy,
  and webhook/Telegram/Slack/Syslog-TLS alert delivery.
- `ui/enterprise-dashboard.html` provides a 20-zone SVG map, role-specific
  sections, fleet health and rollout progress, weekday/hour analytics, and
  aggregate CSV/JSON export.
- New workflow and service tests cover OTA verification/rollback, calibration
  gates, ghost bookings, night alerts, HMAC, MQTT topic values, and API bounds.
  The full Node suite passes 28 tests. YAML parsing and JS syntax checks pass;
  Docker Compose schema validation and live adapter/database tests remain
  unrun because Docker and external systems are unavailable here.
