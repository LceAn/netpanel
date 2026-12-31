# NetPanel

> Self-hosted management plane for LAN switches: one panel for many devices, a modern interface, Prometheus metrics and a command-line tool.

[![CI](https://github.com/LceAn/netpanel/actions/workflows/ci.yml/badge.svg)](https://github.com/LceAn/netpanel/actions/workflows/ci.yml)
[![Version](https://img.shields.io/github/package-json/v/LceAn/netpanel?filename=app%2Fpackage.json&label=version)](app/package.json)
[![Node 20+](https://img.shields.io/badge/node-%E2%89%A520-339933)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](app/package.json)

English · [简体中文](README.zh-CN.md)

NetPanel manages LAN switches from one self-hosted panel. It does not flash firmware or change hardware; it talks to each switch's own web management interface, so you can always go back to the vendor page. The panel brings several switches into a single dashboard with polling, traffic history and health status, exposes Prometheus metrics, and ships a CLI (`switchctl`) that shares the same core. It is verified on the **TP-LINK TL-SG2008D**; newer JetStream interfaces (T1600G / T2600G class) are an experimental read-only adapter, see [Supported devices](#supported-devices). In a hurry? Jump to [Quick Start](#quick-start).

![All devices](docs/screenshots/dashboard.png)

> Unofficial project, not affiliated with TP-LINK. Changing configuration, rebooting or upgrading firmware affects live equipment; read [Verification status](#verification-status) first.

## Why NetPanel

Vendor web interfaces work, but they are painful: one device at a time, a device password on every login, a page design from a decade ago. NetPanel addresses exactly that:

- **One panel, many switches.** Bind each switch once; afterwards all of them live in one place with online status and traffic trends.
- **Zero dependencies.** Only Node.js 20 or newer is required. No `npm install`, no build step, no database.
- **Its own account.** The panel has an administrator account; switch passwords are stored encrypted in the panel's data directory, and the browser never needs to know them.
- **One model, four consumers.** The panel normalises switch data into a canonical model that the UI, HTTP API, metrics and CLI all share. Supporting a new device means adding one adapter.
- **No unnecessary risk.** Writes go through a whitelist with parameter validation before anything is sent; write requests are never retried automatically; dangerous actions require explicit confirmation; and if a switch says it did not accept an operation, the panel does not report success.
- **Nothing gets lost.** For switches that keep runtime configuration separate from saved configuration (the TL-SG2008D does), the panel tracks unsaved changes and reminds you in the UI, the CLI and the metrics until they are saved.

## Features

**Multiple devices**

- Bind, edit, disable and delete switches; adding a device automatically identifies vendor, model, firmware and port count.
- Overview page with one card per switch (status, port mini-map, RX / TX traffic and trend, uptime); search, status and tag filters, and a table view.
- The sidebar organises features per device; the top bar switches between devices while staying on the same feature page.
- The panel polls in the background and caches results, so opening more browser tabs does not add load to the switches.

**Device management** (for the supported TL-SG2008D, all 22 pages of the stock web UI are covered)

| Group | Pages |
| --- | --- |
| Overview | Device information, cloud management status, port panel (live rates and mini trends), traffic trends, per-port quick settings |
| System | System information, IP settings, fallback fixed IP, device accounts, cloud management, system tools (save configuration / backup / restore / reboot / factory reset), firmware upgrade (online and local) |
| Layer 2 switching | Port configuration, link aggregation, port isolation, MAC search |
| Monitoring | Port statistics (including per-port frame breakdown and live rates), port mirroring, cable diagnostics, loop prevention |
| VLAN | 802.1Q VLAN, PVID, port VLAN, MTU VLAN |
| QoS | QoS mode and port priority, bandwidth control, storm control |

**Operations**

- `switchctl` command-line tool: usable in scripts, scheduled tasks and over SSH; it can operate a switch directly without a running panel.
- Unsaved-change tracking: shown on the device page header, in the sidebar, on overview cards, via `switchctl unsaved`, and as the metric `switch_config_unsaved`.
- `/metrics`: Prometheus-format metrics (online status, port link and speed, traffic, error counters and more).

**Interface**

Light and dark themes, usable on narrow and mobile screens; dangerous actions require a second confirmation (factory reset requires typing `RESET`).

| Light | Dark |
| --- | --- |
| ![Device overview](docs/screenshots/device-overview.png) | ![Device overview (dark)](docs/screenshots/device-overview-dark.png) |

<details>
<summary>More screenshots: all devices (dark), device management, 802.1Q VLAN, mobile width</summary>

| All devices (dark) | Device management |
| --- | --- |
| ![All devices (dark)](docs/screenshots/dashboard-dark.png) | ![Device management](docs/screenshots/devices.png) |

| 802.1Q VLAN | Mobile width |
| --- | --- |
| ![802.1Q VLAN](docs/screenshots/vlans.png) | <img src="docs/screenshots/mobile.png" alt="Mobile width" width="390"> |

</details>

*The screenshots show the mock switch described under [Try it without a switch](#try-it-without-a-switch); device names, MAC addresses and IP addresses are fictional.*

## Supported devices

| Device | Adapter | Status |
| --- | --- | --- |
| TP-LINK **TL-SG2008D** (hardware 3.0, firmware 1.8.1) | `tplink-rpm` legacy web UI | **Verified**: every read checked item by item on real hardware; writes that do not change configuration were also executed on the device |
| Other TP-LINK switches serving the same `*Rpm.htm` pages | `tplink-rpm` | Same protocol, not individually verified |
| TP-LINK JetStream series with the newer web UI (e.g. T1600G / T2600G, firmware 3.x) | `tplink-json` | **Experimental, read-only**: implemented from public reverse-engineering notes, not verified on hardware |

The interface shows only the pages a device supports. Devices on an experimental adapter carry a prominent banner and can only be read.

## Quick Start

Requires Node.js 20 or newer.

```bash
git clone https://github.com/LceAn/netpanel.git
cd netpanel/app
node server.mjs
```

Open <http://127.0.0.1:8208>:

1. **Create the panel administrator account** (first run only).
2. Go to Device Management → Add device and enter the switch address and its own management account.
3. Click Test connection. The panel logs in to the switch and reads its model, firmware and port count. Save once the values are correct.

On Windows you can also double-click `app\start.cmd`.

By default the panel listens on `127.0.0.1` only, so only the local machine can reach it. To allow other computers on the LAN, see [Configuration](#configuration).

If a switch uses DHCP and its address changes, edit the device's address in Device Management; no configuration file edit and no restart is needed.

## Docker

```bash
docker build -t netpanel ./app
docker run -d --name netpanel --restart unless-stopped \
  -p 8208:8208 -v netpanel-data:/data netpanel
```

Open `http://<host>:8208`, create the account and add switches as above. `/data` is the data directory (device table, encryption key, panel account, settings, unsaved-change records); persist it with a named volume or your own directory. If you bind your own host directory, it must be writable by the container's `node` user (uid 1000).

The container must be able to reach the switches' network. The default bridge network usually works; if not, add `--network host`.

## Try it without a switch

The repository ships two mock switches (one legacy interface, one newer interface) with fictional data; write operations are safe to try:

```bash
# Terminal 1 and 2: the two mock switches
MOCK_PROFILE=lab node app/scripts/mock-switch.mjs 8269
node app/scripts/mock-json-switch.mjs 8280

# Terminal 3: the panel
PANEL_PORT=8210 node app/server.mjs
```

Open <http://127.0.0.1:8210>, create an account, then add `http://127.0.0.1:8269` and `http://127.0.0.1:8280` (username and password are `admin` / `admin` for both). The mocks print every write request they receive to the console.

Windows CMD has no `VAR=value command` syntax: run `set MOCK_PROFILE=lab` and `set PANEL_PORT=8210` first, then run the commands.

## CLI

```bash
cd app
node bin/switchctl.mjs help
```

To type `switchctl` directly, run `npm link` in `app/`, or create an alias.

**Two modes: operate devices already bound to the panel, or point at a switch directly.**

```bash
export NETPANEL_PASSWORD='...'            # switch password (prompted for, hidden, if omitted)

# Direct to a switch, bypassing the panel; the adapter is detected automatically
node bin/switchctl.mjs --url http://192.168.2.21 --user admin status

# Bound to the panel; afterwards refer to the device by name or id
node bin/switchctl.mjs devices add 客厅交换机 http://192.168.2.20 --user admin --tags 家里
node bin/switchctl.mjs --device 客厅交换机 port set --ports 5,6 --speed 100f
node bin/switchctl.mjs --device 客厅交换机 save
node bin/switchctl.mjs --device 客厅交换机 backup --out "客厅-$(date +%F).cfg"
```

In Windows PowerShell set the environment variable with `$env:NETPANEL_PASSWORD='...'`; the other arguments are unchanged.

Reads, configuration changes, backups, VLANs, QoS and firmware checks all support `--json` for use with `jq`. The CLI works while the panel is running; both operate on the same data. Exit codes are `0` success, `1` failure, `2` usage error. For the full command list, options and confirmation rules for dangerous operations, see **[docs/cli.md](docs/cli.md)**.

## Prometheus metrics

Overview and packet counters have independent sample times. An online switch can have stale readings. The dashboard marks these as **待更新** and excludes old rates from totals. Concurrent tabs share one in-flight read per switch and sample type. See [freshness metrics](docs/api.md).

```text
GET /metrics        requires a Bearer token (Settings → Show, or switchctl token)
```

```yaml
scrape_configs:
  - job_name: netpanel
    authorization:
      type: Bearer
      credentials: <access token>
    static_configs:
      - targets: ['panel.lan:8208']
```

Exporters include `netpanel_up`, `netpanel_devices`, `switch_up`, `switch_info`, `switch_uptime_seconds`, `switch_ports_up`, `switch_rx_rate_bytes` / `switch_tx_rate_bytes`, `switch_port_up`, `switch_port_speed_bytes`, `switch_port_rx_rate_bytes` / `switch_port_tx_rate_bytes`, `switch_port_rx_packets_total` / `switch_port_rx_errors_total`, `switch_cloud_connected`, `switch_config_unsaved` and `switch_config_unsaved_age_seconds`. Device and port metrics use the labels `device`, `name` and (on port series) `port`. Metrics are served from the background polling cache, so frequent scrapes never touch the switches. The full list and example queries are in **[docs/api.md](docs/api.md)**.

## Configuration

Environment variables take precedence, then `app/config.json` (see `app/config.example.json`), then defaults:

| Environment variable | `config.json` | Default | Meaning |
| --- | --- | --- | --- |
| `PANEL_HOST` | `host` | `127.0.0.1` | Listen address |
| `PANEL_PORT` | `port` | `8208` | Port |
| `PANEL_DATA_DIR` | `dataDir` | `app/data` | Data directory |
| `PANEL_CONFIG` | — | `app/config.json` | Path to the configuration file |

Switch addresses are **not** in the configuration file: they are added in the UI or CLI and stored in the data directory.

### Let other computers on the LAN connect

Set the listen address to `0.0.0.0` (`PANEL_HOST=0.0.0.0` or `"host": "0.0.0.0"` in `config.json`), then open `http://<this machine's IP>:8208`.

The panel itself serves plain HTTP, and switch management interfaces are plain HTTP too. **Only do this on a trusted LAN**; for access across the internet, place the panel behind a TLS reverse proxy or use a VPN.

## How it works

```mermaid
flowchart LR
  W[Browser] --> H[Panel HTTP API]
  C[switchctl] --> M
  P[Prometheus] -->|/metrics| H
  H --> M[Device manager<br/>background polling, cache, health]
  M --> A1[Adapter<br/>legacy web UI]
  M --> A2[Adapter<br/>newer web UI]
  A1 --> S1[Switch]
  A2 --> S2[Switch]
```

1. **The panel logs in with its own account.** Switch passwords are encrypted (AES-256-GCM) when a device is added and decrypted only in the panel process's memory.
2. **Adapters normalise device data into one model.** The UI, HTTP API, metrics and CLI only see that model, never raw device data. Adding a device type means adding an adapter.
3. **Writes go through a whitelist.** Every operation mirrors the vendor form submission (path, encoding, field names); parameters are validated before sending, and there is no generic "forward this request to the switch" channel. Write requests are not retried; if the connection drops, the panel reports clearly that the outcome is unknown.
4. **Clear security boundary.** Panel write endpoints require same-origin and a custom request header (CSRF protection); the UI never assembles HTML strings, so any text returned by a device is rendered as plain text; passwords are never returned to the browser.

Details: [architecture](docs/architecture.md) · [security model](docs/security.md) · [how the device protocol was reverse-engineered](docs/protocol.md)

## Project Structure

```
netpanel/
├─ app/                         The panel itself
│  ├─ server.mjs                Startup entry point
│  ├─ bin/switchctl.mjs         CLI entry point
│  ├─ src/
│  │  ├─ adapters/              One directory per device protocol (tplink-rpm / tplink-json)
│  │  ├─ core/                  Device-independent parts: models, operations, device manager, storage, metrics
│  │  ├─ http/                  HTTP server: routes, session, request parsing
│  │  └─ cli/                   switchctl implementation
│  ├─ web/                      Front end (native ES modules, no framework)
│  ├─ scripts/                  Mock switches
│  └─ test/                     Tests and synthetic fixtures
├─ docs/                        Documentation
├─ tools/                       Read-only probe scripts used while reverse-engineering
└─ .github/workflows/           CI: tests on Node 20 / 22 / 24 and Docker image build
```

## Testing

```bash
cd app && node --test
```

198 tests; no packages to install and no real switch required:

- Unit tests: parsers, models, operation validation and encoding, storage and encryption, metrics format.
- In-process integration: the device manager and HTTP endpoints driven through an in-memory fake adapter (offline, expired credentials, concurrent modification, and more).
- End-to-end: real adapters + mock switches + a real listening panel, covering setup, login, binding, polling, reads, writes, metrics and the CLI.
- Contract: every write operation is sent to the mock switch, which only accepts the vendor form submission style (and drops the connection otherwise, as real hardware does), so any encoding mistake is caught here.

## Verification status

An honest account of what has and has not been tested:

- **Reads**: checked item by item on real hardware (TL-SG2008D) and identical to the vendor pages.
- **Writes**: the submission format of every operation was checked against the vendor forms ([docs/protocol.md](docs/protocol.md)). The subset that does not change configuration was executed on the device, answered "operation successful", and left configuration unchanged: port settings, quick port settings, clear statistics, loop prevention, QoS mode, port priority, rate limiting, storm control, port mirroring, adding and removing 802.1Q VLANs, PVID, MAC search, cable diagnostics, configuration backup, and online firmware check and conflict detection.
- **Writes not executed on real hardware**: save configuration, reboot, factory reset, restore configuration, firmware upgrade, change IP, change accounts, cloud management — these alter a running device. Their request format comes from the same form families as the verified operations, but on first use **back up the configuration first** and start with a low-impact operation (for example, saving configuration or changing an unused port).
- **Multiple devices, metrics export, CLI**: fully tested in the mock environment (automated tests plus manual browser checks). Managing several real switches from one panel has not yet been exercised on hardware.
- **Adapter for the newer web UI**: not verified on hardware, therefore read-only. If you own such a device, [help verify it](docs/adapters.md); only read operations are needed.

## Known limitations and roadmap

- A single administrator account: no multi-user support, roles or audit log.
- The experimental `tplink-json` adapter is read-only.
- Unsaved-change tracking only records operations made through the panel; it does not know about changes made elsewhere (vendor page, vendor cloud app). If you saved there, click "I already saved elsewhere" (or run `switchctl unsaved dismiss`).
- The Status column of `switchctl devices list` does not reflect the panel's polling result yet; use `switchctl status` for the actual device state.
- PoE and SFP features: the TL-SG2008D does not have them, so the panel does not include those pages. Other models on the same page family that have them would need new fields in the canonical model and new pages.

Planned (contributions welcome): verifying device-modifying operations on hardware (save, reboot, restore, upgrade); adding write support to the newer-UI adapter (requires packet captures from such a device); adapters for more vendors; PoE / SFP pages.

## Contributing

Bug reports, new device support and UI changes are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md). Report security issues privately as described in [SECURITY.md](SECURITY.md).

**Documentation**: [architecture](docs/architecture.md) · [adapters and adding a new device](docs/adapters.md) · [device protocol](docs/protocol.md) · [HTTP API and metrics](docs/api.md) · [CLI](docs/cli.md) · [security model](docs/security.md) · [changelog](CHANGELOG.md)

## Upgrading from 1.x

Version 2.0 turned the panel from a single-device page into a multi-device panel, with these breaking changes:

- **The panel has its own account.** The first launch asks you to create an administrator account; switch credentials no longer log you in to the panel.
- **Switches are added in the UI.** The `SWITCH_URL` environment variable and `switchUrl` in `config.json` are no longer used.
- **Data lives in `app/data/`.** Do not commit it to version control.
- **HTTP API paths changed** (device endpoints now live under `/api/devices/<id>/...`), and the CSRF request header value changed from `switch-panel` to `netpanel`. If you wrote scripts against the API, adjust them according to [docs/api.md](docs/api.md).

### 2.0.0 → 2.0.1

2.0.0 sent 22 of the 33 write operations (plus configuration backup) as POST, while the vendor pages submit those forms with GET. The switch only accepts the vendor method and drops the connection otherwise, so those operations did not take effect on real hardware (the panel reported "outcome unknown"). Reads, the UI, metrics and the CLI were unaffected. Fixed in 2.0.1; upgrading only requires updating the code and restarting the panel — the data directory is unchanged.

### 2.0.1 → 2.1.0

No breaking changes; update the code and restart. 2.1.0 adds unsaved-change tracking (a new `unsaved.json` in the data directory) and fixes a misleading behaviour: when a switch explicitly said it had not accepted an operation, the old version still reported success; it now returns an error including the switch's own message. See the [changelog](CHANGELOG.md).

## License

MIT — see [LICENSE](LICENSE).

## Disclaimer

This project is provided "as is", without warranty of any kind. Network outages, lost configuration or device damage caused by using it to change configuration, reboot or upgrade firmware are the user's own responsibility. Back up configuration before making changes.
