# Enterprise office deployment

This runbook deploys the current enterprise profile for a single office with
15–25 zones and 30–50 ESP32 nodes. It is an operational starting point, not a
certification of RF accuracy or full production acceptance. The automation is
privacy-bounded and fails closed when count history, credentials, or external
adapters are missing. See [the architecture plan](ENTERPRISE_ARCHITECTURE_PLAN.md)
and source contracts under `enterprise/`.

## Network and VLAN layout

```text
ESP32 sensor VLAN (UDP 5005 allowlisted; MQTT 8883 mTLS)
                │ firewall: sensor -> sensing only
                ▼
        sensing-server :3000 ───── office-service :8082
                ▲                            │
                │                            ├── TimescaleDB :5432 (aggregates only)
      Nginx :443│                            ├── MQTT TLS :8883 (BMS)
                │                            └── HTTPS adapters (SSO/calendar/OTA/SIEM)
     Authz sidecar                           │
                └── Prometheus/Grafana management VLAN
```

Expose only Nginx TCP/443 to the corporate network. Keep TimescaleDB, authz,
office-service, Prometheus, and Grafana on the private Compose network; publish
Grafana separately only through the organization's management ingress. Allow
UDP/5005 only from reserved sensor VLAN addresses. UDP source CIDR filtering is
not cryptographic device authentication. Use broker mTLS and per-client ACLs
for MQTT. Mosquitto's host binding defaults to loopback; set
`RUVIEW_MQTT_BIND_IP` to a BMS VLAN interface only when the firewall permits
TCP/8883 from approved BMS clients. The sensing API's TCP/3000 host binding is loopback-only for local
load simulation and must remain bound to `127.0.0.1`. Do not route the sensor
VLAN to employee or guest networks.

## Floor plan and 30–50 node placement

1. Divide the 1,500–2,500 m² plan into operational zones, not desks: open-space
   areas, each meeting room, kitchen, entrance, server room, accounting, and
   circulation areas. Use stable IDs matching `^[A-Za-z0-9_.-]{1,64}$`.
2. Start with 2 nodes per meeting room where feasible, 2–4 nodes per open-space
   zone, and coverage at entrances and restricted rooms. Place nodes above
   normal obstructions and avoid mounting all transmitters on one RF channel.
   A 30–50-node layout is a survey input; validate it on the actual floor plan.
3. Keep a private inventory mapping node ID, room/zone, switch/AP, VLAN address,
   firmware digest, channel, and TDM slot. Do not put employee identifiers in
   zone names or inventory exports.
4. For 40 nodes, assign unique TDM slots `0..39`, total `40`, and distribute
   channels 1/6/11 across adjacent coverage cells. Verify channel behavior for
   the exact board and ESP-IDF build; TDM/channel planning does not prove RF
   collision-free operation.

## Secrets and startup

Prepare an environment file outside version control with at least:

```dotenv
POSTGRES_PASSWORD=<long-random-secret>
GRAFANA_ADMIN_PASSWORD=<long-random-secret>
RUVIEW_API_TOKEN=<at-least-32-random-bytes>
RUVIEW_LOCAL_JWT_SECRET=<at-least-32-random-bytes-for-offline-tests>
RUVIEW_UDP_ALLOW=10.40.20.0/24
RUVIEW_OIDC_ISSUER=https://sso.example.com/realms/company
RUVIEW_OIDC_JWKS_URL=https://sso.example.com/realms/company/protocol/openid-connect/certs
RUVIEW_OIDC_AUDIENCE=ruview-enterprise
RUVIEW_TIMEZONE=Europe/Moscow
RUVIEW_MQTT_USERNAME=ruview-office
RUVIEW_MQTT_PASSWORD=<broker-password-from-password-file>
RUVIEW_BOOKING_WEBHOOK_SECRET=<at-least-32-random-bytes>
RUVIEW_SECURITY_WEBHOOK_SECRET=<at-least-32-random-bytes>
RUVIEW_EVENTS_WEBHOOK_SECRET=<at-least-32-random-bytes>
```

Provide the compose secret files referenced by `docker-compose.prod.yml`: OTA
Ed25519 public key, MQTT CA/client certificate/key, Syslog TLS CA, Nginx TLS
certificate/key, Mosquitto server certificate/key/CA, and Mosquitto password
file. Create broker users with `mosquitto_passwd`; assign only the ACL topics
needed by each client. Set these Compose path variables to the corresponding
existing files: `RUVIEW_OTA_PUBLIC_KEY_FILE`, `RUVIEW_SYSLOG_CA_FILE`,
`RUVIEW_MQTT_CA_FILE`, `RUVIEW_MQTT_CLIENT_CERT_FILE`, and
`RUVIEW_MQTT_CLIENT_KEY_FILE`. Nginx and Mosquitto certificates are mounted
from `docker/prod/nginx/certs/` and `docker/prod/mosquitto/certs/`; create
`docker/prod/mosquitto/passwords` before startup. Set file permissions so
private keys are readable by the container service account and not by general
users. Configure an HTTPS OTA
adapter and per-zone calibration adapter before enabling those features.

Then validate and start:

```bash
docker compose --env-file .env.enterprise -f docker-compose.prod.yml config
docker compose --env-file .env.enterprise -f docker-compose.prod.yml up -d --build
docker compose --env-file .env.enterprise -f docker-compose.prod.yml ps
```

Compose also requires `POSTGRES_PASSWORD`, `GRAFANA_ADMIN_PASSWORD`,
`RUVIEW_UDP_ALLOW`, `RUVIEW_OTA_PUBLIC_KEY_FILE`, `RUVIEW_SYSLOG_CA_FILE`,
`RUVIEW_MQTT_CA_FILE`, `RUVIEW_MQTT_CLIENT_CERT_FILE`, and
`RUVIEW_MQTT_CLIENT_KEY_FILE`. Keep `.env.enterprise` outside Git and restrict
its file permissions.

Confirm `/health/ready`, `/api/v1/zones/rooms`, `/api/v1/fleet/status`, and
`/api/v1/analytics/history` through Nginx. Confirm database tables contain only
the three aggregate schemas from `docker/prod/db/init/001_aggregate_only.sql`.
Run the synthetic simulator from the deployment host before admitting nodes.

## SSO and roles

Configure the OIDC provider to mint short-lived JWTs for this API audience and
include exactly one issuer-controlled `role`, `roles`, or `groups` value:
`Admin`, `FacilityManager`, `Security`, or `Viewer`. The authz sidecar verifies
issuer, audience, expiry, RS256 signature, and the issuer's JWKS key ID. The
local HS256 key is for isolated/offline tests only; do not issue it to employees.
After signing-key/JWKS changes, restart authz so it reloads the provider keys.
Keep user roles and route restrictions configured at the identity provider and
Nginx boundary; the dashboard hides controls for convenience but is not an
authorization boundary.

| Role | Intended access |
|---|---|
| Admin | Fleet status and OTA, calibration operations, all enterprise routes |
| FacilityManager | Zone view, room state, occupancy analytics and exports |
| Security | Room state and security alerts |
| Viewer | Meeting-room state only |

## OTA and night calibration

OTA request `POST /api/v1/fleet/ota` accepts the artifact bytes (base64), SHA-256,
Ed25519 signature, and node groups. The coordinator verifies the digest and
signature before sending anything, then deploys in canary → prod-group-1 →
prod-group-2 order. Each group must be online before deployment and remain
online with no increase in `engine_error_count` through the stabilization
window. A failing group is rolled back through the HTTPS fleet adapter. The
adapter must implement `/v1/ota/deploy` and `/v1/ota/rollback`, preserve the
previous signed image, authenticate with its bearer credential, and report
node health through `/api/v1/nodes`. A rollback adapter failure is surfaced as
`rollback_failed`; investigate before advancing any rollout.

Night calibration runs in the configured local timezone during the 03:00 hour.
Set `RUVIEW_CALIBRATION_ZONES` to the stable zone ID list and
`RUVIEW_NIGHT_GUARD_ZONES` to zones occupied by a known night guard. It requires
15 minutes of complete zero-count aggregate history with samples no more than
60 seconds apart; unknown or missing counts stop calibration. Guard zones are
skipped and logged. The HTTPS calibration adapter must implement
`/v1/calibration/zones` with a zone-scoped baseline and must never mutate other
zones. Current CSI snapshots do not populate `estimated_person_count`, so
calibration intentionally remains disabled until a trusted occupancy counter
and a zone-scoped calibration adapter are deployed.

## Calendar, HVAC, and security connectors

- Booking source sends a signed HMAC-SHA256 booking check to
  `/api/v1/office/bookings/check` with booking/event ID, room ID, provider, and
  start time, plus an Admin service bearer token. Send the check at or after
  start+10 minutes (or retry on a schedule). The service reads the 10-minute
  count history from TimescaleDB;
  it cancels only with continuous, known zero occupancy. Provider adapters use
  Google Calendar DELETE, Microsoft Graph event DELETE, or Bitrix24
  `calendar.event.delete`. Supply service credentials with calendar-specific
  least privilege and verify cancellation behavior in a test calendar first.
- HVAC publisher `POST /api/v1/office/occupancy` publishes a clamped aggregate
  ratio to `building/hvac/{zone_id}/occupancy_ratio` with MQTT mTLS and QoS 1.
  Configure `RUVIEW_ZONE_CAPACITIES` as a JSON map such as
  `{"open_a":75,"meeting_01":8}` to enable automatic publication from fresh
  (<45-second) known aggregate counts. Messages are not retained, so the BMS
  should treat missing updates as stale/unknown. Give its account read access
  only to these topics. Publishing requires a trusted aggregate count.
- Office mode is analytics on weekdays 08:00–21:00 local time and security
  otherwise. Presence in `server_room` or `accounting` is critical; other
  after-hours presence is warning. Configure one or more TLS webhook, Telegram,
  Slack, or Syslog TLS destinations. Alerts contain only zone, coarse count,
  type, severity, and timestamp.

## Dashboard and ongoing operations

Open `/enterprise-dashboard.html` through the authenticated site. The SVG map
refreshes every 10 seconds. Viewer sees room state only; Security sees room
state and alerts; FacilityManager sees zone occupancy history; Admin also sees
fleet group health and rollout progress. Historical CSV/JSON contains only
aggregated day-level ratios. A booking badge appears when the API supplies
booking state; do not interpret a free room without a connected calendar as
“booking released.”

Daily: inspect stale nodes, RSSI, and engine errors; confirm DB and MQTT
availability; review security delivery failures. Before OTA, check signed
artifact provenance, canary assignments, adapter reachability, and rollback
image. After any furniture change, wait for a verified empty 15-minute window
and review the calibration adapter audit. Quarterly, rotate broker/user,
OIDC-client, webhook, and adapter credentials and verify backups/restore.

Booking schedules and the current OTA progress snapshot are held in the
office-service process memory. Configure calendar-source replay after a service
restart and use the OTA adapter as the authoritative rollout record; inspect
node firmware versions before starting a new rollout after an interrupted
process. Do not treat a lost dashboard progress indicator as proof that an OTA
operation stopped on the device.

## Synthetic 40-node / 200-person exercise

```bash
python3 scripts/load-test-200-users.py \
  --host 127.0.0.1 --udp-port 5005 \
  --readiness-url http://127.0.0.1:3000/health/ready \
  --duration 300 --packet-hz 20
```

The output is synthetic and does not establish real occupancy accuracy, RF
collision rates, end-to-end memory behavior, or hardware latency. Record a
separate site acceptance run with firmware build, floor map, node placement,
packet loss, false positives/negatives, and latency percentiles before making
production performance claims.
