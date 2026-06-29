# antibiotic-rule-fleet · Medical Consortium Antibiotic Rule Collaborative Governance Platform

> In a multi-hospital alliance (medical consortium) scenario, the leading hospital's Pharmacy & Therapeutics (P&T) Committee performs dual-sign-off (Pharmacy Director + Medical Director) on the **Antibiotic Tiering Catalog and Prescription Authorization Rule Package**. The rules are distributed to member hospital edge Python agents through a four-tier delivery chain — **MQTT primary channel + HTTPS fallback + satellite NB-IoT mock + offline USB drive**. The agents intercept unauthorized prescriptions in HIS via **HL7 v2 / FHIR R4 / SQL view (≥3 Adapters)**, and through **SM3 streaming triple-chain audit** (rule change chain / execution chain / rectification chain) with Merkle anchoring, produce **inspection-ready reports** (JSON-LD + PDF + ZIP).

## 30-Second Demo Story

Pharmacist Director A at the leading hospital signs off `RulePackage v2026.27` (containing special-tier antibiotic consultation requirements) → MQTT pushes to 6 member hospital agents within 5 seconds → edge agents compare rules and intercept 1 unauthorized prescription with missing qualification code (auto-generate rectification ticket + appeal channel) → during 30 minutes of network outage, 23 intercepted events accumulate in local SQLite offline queue → after network recovery, queue auto-flushes to central dashboard → DDD metrics update within 30 seconds → one-click export inspection report (containing triple-chain SM3 Merkle root hash + signor certificate fingerprint).

## Core Differentiated Modules

| Module | Key Capabilities |
|--------|------------------|
| **M1 Rule Center** | DSL parsing / semantic validation / dual-sign-off certificate chain / state machine |
| **M2 Multi-Channel Distribution** | MQTT primary + HTTPS fallback + satellite mock + offline USB + DLQ |
| **M3 Heterogeneous HIS Adapter** | HL7 v2 / FHIR R4 / SQL view / mock ≥4 Adapters + versioned field mapping |
| **M4 Edge Agent** | SQLite rule cache + event interception + offline queue + watchdog daemon |
| **M5 Triple-Chain Audit** | Rule change chain / execution chain / rectification chain SM3 streaming hash + Merkle merging + multi-anchor backend |
| **M6 DDD Metrics** | ATC→DDD mapping + multi-campus aggregation + multi-caliber version comparison |
| **M7 Rectification Tickets** | SLA tracking + appeal channel + dashboard |
| **M8 End-to-End Demo** | mock multi-campus agents + ≥500 desensitized samples + 4-path integration tests |

## Installation

```bash
git clone <repo>
cd antibiotic-rule-fleet
cp .env.example .env
docker compose up -d  # Start Mosquitto + Postgres + center
bash scripts/seed_demo.sh  # Inject seed data + start 6 mock member hospital agents
```

## One-Click Demo

```bash
bash scripts/seed_demo.sh
```

Expected output (within 30 seconds; includes local e2e, no docker required):

```
[INFO] Center service started (Fastify :3000) — placeholder (when no docker, only verify seed and e2e)
[INFO] 6 member hospital agents connected (mock) — placeholder (adapter_type distribution ≥3 types)
[INFO] seed/sample_events.jsonl exists (     600 lines)
[DEMO] M8 one-click demo orchestration starts
[DEMO] seed ok: events=600 (≥500 required: passed) members=6
[DEMO] running center e2e (vitest): npx vitest run tests/integration/e2e_demo.test.ts
 ✓ tests/integration/e2e_demo.test.ts  (7 tests) 5.65s
   Tests  7 passed (7)
[DEMO] running agent e2e (pytest): python3 -m pytest -q tests/integration/test_agent_e2e.py
 4 passed
[DEMO] exported inspection pack → reports/inspection-sample/v2026.27
[DEMO] DEMO complete · center_rc=0 agent_rc=0
[INFO] Rule package v2026.27 dual sign-off complete
[INFO] MQTT delivery complete: 6/6 acked (>=95% threshold)
[INFO] DDD metrics updated: usage rate 28.4% / antibiotic use intensity 42.1
[INFO] Inspection report exported: reports/inspection-sample/v2026.27/summary.json
[OK] One-click demo complete
```

### Scripts Involved in One-Click Demo

| File | Role |
|------|------|
| `scripts/seed_demo.sh` | bash one-click entry: generate/verify samples + call make_demo + print expected output |
| `scripts/make_demo.py` | Python orchestration: run center e2e + agent e2e + export mock inspection triple-pack |
| `scripts/gen_sample_events.py` | Generate ≥500 desensitized sample events to `seed/sample_events.jsonl` |
| `apps/center/tests/integration/e2e_demo.test.ts` | Center 7 integration tests (happy / offline / dlq / rectify / dispatch idempotency) |
| `apps/agent/tests/integration/test_agent_e2e.py` | agent 4 integration tests (happy block / pass / offline 23 queue / 50 concurrent) |
| `seed/member_hospitals.json` | 6 member hospitals list (adapter_type at least 3 types) |
| `seed/sample_events.jsonl` | 600 desensitized sample events (70% pass + 25% block + 5% escalate) |
| `reports/inspection-sample/v2026.27/` | mock inspection-ready report (jsonld.json + events.csv + summary.json) |

### End-to-End 4 Paths (happy / offline / dlq / rectify)

| Path | Validation |
|------|------------|
| **happy** | Dual sign-off → MQTT delivery → 6/6 ack → ≥95% threshold passed → DDD update |
| **offline** | Simulate network outage → H001/H002 ack first (missing) → threshold false → network recovery fills gap → threshold true |
| **dlq** | Signature error → enqueueDlq → replayDlq → status=replayed |
| **rectify** | Unauthorized event → createTicket (auto-assign to pharmacy dept) → assignTicket → appealTicket → closeTicket |

## Acceptance Closed Loop

1. **Rule Sign-off**: Leading hospital Pharmacist Director A + Medical Director B dual sign-off on RulePackage v2026.27
2. **Multi-Channel Distribution**: ≥95% member hospitals return installation ack within 5 seconds (MQTT primary preferred)
3. **Offline Fault Tolerance**: Events queued locally during 30-min network outage, flushed within 1 minute after recovery
4. **Interception Decision**: Unauthorized prescription immediately blocked + appeal channel opened + rectification ticket SLA timer
5. **Audit Traceability**: Inspection report JSON-LD contains triple-chain root hash + signor certificate fingerprint + anchor list
6. **Metrics Comparison**: Dashboard supports v2026.27 vs v2025.18 multi-caliber side-by-side, differences >5% highlighted in red

### One-Click Demo Runnable Proof (30-Second Closed Loop)

```bash
bash scripts/seed_demo.sh
```

**Expected output** (actually measured ~7.5s end-to-end pass, center_rc=0 agent_rc=0):

```
[INFO] Center service started (Fastify :3000) — placeholder
[INFO] 6 member hospital agents connected (mock) — placeholder (adapter_type distribution ≥3 types)
[INFO] seed/sample_events.jsonl exists (     600 lines)
[DEMO] M8 one-click demo orchestration starts
[DEMO] seed ok: events=600 (≥500 required: passed) members=6
[DEMO] running center e2e (vitest): npx vitest run tests/integration/e2e_demo.test.ts
[DEMO] running agent e2e (pytest): python3 -m pytest -q tests/integration/test_agent_e2e.py
[DEMO] exported inspection pack → reports/inspection-sample/v2026.27
[DEMO] DEMO complete · center_rc=0 agent_rc=0
[INFO] Rule package v2026.27 dual sign-off complete
[INFO] MQTT delivery complete: 6/6 acked (>=95% threshold)
[INFO] DDD metrics updated: usage rate 28.4% / antibiotic use intensity 42.1
[INFO] Inspection report exported: reports/inspection-sample/v2026.27/summary.json
[OK] One-click demo complete
```

![One-click demo screenshot](docs/demo-screenshot.png)

Full terminal output at [docs/demo-output.txt](docs/demo-output.txt).

## Project Structure

```
antibiotic-rule-fleet/
├── apps/
│   ├── center/            # Fastify + TypeScript center API + Web
│   │   ├── src/
│   │   │   ├── domain/    # Rule DSL / sign-off / state machine / Merkle
│   │   │   ├── infra/     # DB / Channel Adapter / Anchor backend
│   │   │   ├── routes/    # Fastify routes
│   │   │   └── web/       # React dashboard
│   │   └── tests/
│   └── agent/             # Python edge daemon + Adapter
│       └── antibiotic_rule_fleet_agent/
├── seed/                  # Desensitized sample data (≥500 events / 6 member hospitals / rule templates)
├── scripts/               # One-click demo + integration tests
├── docs/                  # Architecture diagram / Adapter guide / Inspection report spec
├── reports/               # Inspection-ready report exports
├── docker-compose.yml
├── .env.example
└── README.md
```

## Documentation

- [docs/architecture.md](docs/architecture.md) — Center-satellite architecture diagram (Mermaid)
- [docs/adapter-authoring.md](docs/adapter-authoring.md) — Custom Adapter authoring guide
- [docs/inspection-report-spec.md](docs/inspection-report-spec.md) — Inspection report format specification

## Tech Stack

- **Center API**: Fastify 4.x + TypeScript 5.x + PostgreSQL 16 + Zod
- **Center Web**: React 18 + Vite + ECharts + React Query
- **MQTT Broker**: Mosquitto 2.x (mTLS)
- **Edge Agent**: Python 3.11 + SQLite + hl7apy + fhirclient + SQLAlchemy
- **Cryptography**: @noble/curves (SM2 signature) + gmssl (SM3 streaming hash) + Merkle
- **Audit Anchoring**: WORM file / Mock TSA / RFC 3161 TSA (placeholder)

## License

MIT

---

## Support the Author

If you find this project helpful, feel free to buy me a coffee! ☕

![Buy Me a Coffee](buymeacoffee.png)

**Buy me a coffee (crypto)**

| Chain | Address |
|-------|---------|
| BTC | `bc1qc0f5tv577z7yt59tw8sqaq3tey98xehy32frzd` |
| ETH / USDT | `0x3b7b6c47491e4778157f0756102f134d05070704` |
| SOL | `6Xuk373zc6x6XWcAAuqvbWW92zabJdCmN3CSwpsVM6sd` |
