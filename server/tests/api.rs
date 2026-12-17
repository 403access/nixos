use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use axum::body::Body;
use axum::http::{HeaderMap, Method, Request, StatusCode};
use axum::Router;
use http_body_util::BodyExt;
use nixos_control::activity::ActivityStore;
use nixos_control::api::{build_router, AppState};
use nixos_control::config::AppConfig;
use nixos_control::files::{
    FileBrowseError, FileBrowser, FileEntry, FileFilter, FileListing, FileOptions, FileOrder,
    FileRequest, FileSort,
};
use nixos_control::history::StatusHistory;
use nixos_control::jobs::{Job, JobLauncher};
use nixos_control::mail::{
    MailAnalysis, MailHourBucket, MailInsight, MailQueueItem, MailQueueRecipient, MailRelayProbe,
    MailRelaySnapshot, MailRelaySummary,
};
use nixos_control::models::{
    CpuInfo, DatasetInfo, FilesystemInfo, Generation, GenerationDiff, GenerationDiffEntry,
    HistoryEntry, LogEntry, LoginSession, LogsResponse, NetworkInterface, NetworkRoute,
    NetworkSandbox, NetworkTopology, PoolInfo, ServiceUnit, Status, StorageSnapshot,
};
use nixos_control::peripherals::{
    BatteryInfo, DeviceInfo, FirmwareEntry, PeripheralProbe, ProbeReport, ReceiverInfo, SignalInfo,
};
use nixos_control::rdp::{RdpReset, RdpResetResult};
use nixos_control::resources::{
    CoreUsage, ProcessEntry, ResourceEntry, ResourceHistory, ResourceProbe, ResourceSeries,
    ResourceSeriesPoint, ResourceUsage,
};
use nixos_control::sandboxes::{
    Sandbox, SandboxCreateRequest, SandboxList, SandboxPort, SandboxProbe, SandboxShare,
};
use nixos_control::system::SystemProbe;
use tempfile::TempDir;
use tower::ServiceExt;

#[derive(Debug, Clone, PartialEq)]
struct StartedJob {
    kind: String,
    program: String,
    args: Vec<String>,
    dir: Option<PathBuf>,
}

#[derive(Clone, Default)]
struct FakeJobs {
    jobs: Arc<Mutex<Vec<Job>>>,
    started: Arc<Mutex<Vec<StartedJob>>>,
}

impl FakeJobs {
    fn started(&self) -> Vec<StartedJob> {
        self.started.lock().unwrap().clone()
    }
}

impl JobLauncher for FakeJobs {
    fn start(&self, kind: &str, program: &str, args: Vec<String>, dir: Option<PathBuf>) -> Job {
        let mut jobs = self.jobs.lock().unwrap();
        let job = Job {
            id: format!("job-{}", jobs.len() + 1),
            kind: kind.to_string(),
            status: "running".to_string(),
            started_at: "2026-01-01T00:00:00Z".to_string(),
            finished_at: None,
            exit_code: None,
            output: String::new(),
            error: None,
        };
        jobs.push(job.clone());
        self.started.lock().unwrap().push(StartedJob {
            kind: kind.to_string(),
            program: program.to_string(),
            args,
            dir,
        });
        job
    }

    fn snapshot(&self, id: &str) -> Option<Job> {
        self.jobs
            .lock()
            .unwrap()
            .iter()
            .find(|job| job.id == id)
            .cloned()
    }

    fn cancel(&self, id: &str) -> Option<Job> {
        let mut jobs = self.jobs.lock().unwrap();
        let job = jobs.iter_mut().find(|job| job.id == id)?;
        job.status = "cancelled".to_string();
        job.error = Some("cancelled".to_string());
        Some(job.clone())
    }

    fn list(&self) -> Vec<Job> {
        self.jobs.lock().unwrap().clone()
    }
}

#[derive(Clone, Default)]
struct MockSandboxes {
    calls: Arc<Mutex<Vec<String>>>,
}

impl MockSandboxes {
    fn record(&self, call: impl Into<String>) {
        self.calls.lock().unwrap().push(call.into());
    }

    fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }
}

impl SandboxProbe for MockSandboxes {
    fn list(&self) -> SandboxList {
        SandboxList {
            available: true,
            workspace_root: "/var/lib/agent-workspaces".to_string(),
            shared_root: "/var/lib/agent-shares".to_string(),
            sandboxes: vec![Sandbox {
                name: "demo".to_string(),
                status: "running".to_string(),
                running: true,
                image: "docker.io/library/alpine:latest".to_string(),
                cpus: 2,
                memory: 512,
                dns: "1.1.1.1".to_string(),
                online: true,
                lan: false,
                ephemeral: false,
                docker: true,
                workspace: "/var/lib/agent-workspaces/demo".to_string(),
                created: "2026-01-01T00:00:00Z".to_string(),
                pid: Some(42),
                ports: vec![SandboxPort {
                    address: "127.0.0.1".to_string(),
                    host: 8080,
                    guest: 80,
                }],
                shares: vec![SandboxShare {
                    name: "team".to_string(),
                    path: "/var/lib/agent-shares/team".to_string(),
                    read_only: true,
                }],
            }],
        }
    }

    fn network_links(&self) -> Vec<NetworkSandbox> {
        vec![NetworkSandbox {
            name: "demo".to_string(),
            status: "running".to_string(),
            running: true,
            index: 2,
            namespace: "sbx-demo".to_string(),
            veth: "sbxh002".to_string(),
            host_ip: "10.213.2.1".to_string(),
            guest_ip: "10.213.2.2".to_string(),
            online: true,
            lan: false,
            ports: vec![SandboxPort {
                address: "127.0.0.1".to_string(),
                host: 8080,
                guest: 80,
            }],
        }]
    }

    fn logs(&self, name: &str, lines: usize) -> Result<LogsResponse, String> {
        self.record(format!("logs {name} {lines}"));
        Ok(LogsResponse {
            lines: vec![
                "sandbox line one".to_string(),
                "sandbox line two".to_string(),
            ],
            entries: Vec::new(),
        })
    }

    fn start(&self, name: &str) -> Result<(), String> {
        self.record(format!("start {name}"));
        Ok(())
    }

    fn stop(&self, name: &str) -> Result<(), String> {
        self.record(format!("stop {name}"));
        Ok(())
    }

    fn remove(&self, name: &str) -> Result<(), String> {
        self.record(format!("remove {name}"));
        Ok(())
    }

    fn create_args(&self, request: &SandboxCreateRequest) -> Result<Vec<String>, String> {
        self.record(format!("create {}", request.name));
        Ok(vec![
            "run".to_string(),
            "--detach".to_string(),
            "--name".to_string(),
            request.name.clone(),
        ])
    }
}

#[derive(Clone, Default)]
struct FakeFiles {
    requests: Arc<Mutex<Vec<FileRequest>>>,
}

impl FakeFiles {
    fn requests(&self) -> Vec<FileRequest> {
        self.requests.lock().unwrap().clone()
    }
}

impl FileBrowser for FakeFiles {
    fn browse(&self, request: FileRequest) -> Result<FileListing, FileBrowseError> {
        self.requests.lock().unwrap().push(request);
        Ok(FileListing {
            root: "/".to_string(),
            path: "/home".to_string(),
            parent: Some("/".to_string()),
            total: 2,
            truncated: false,
            entries: vec![
                FileEntry {
                    name: "nixos".to_string(),
                    path: "/home/nixos".to_string(),
                    kind: "dir".to_string(),
                    size: 0,
                    modified: Some("2026-01-01T00:00:00Z".to_string()),
                    hidden: false,
                },
                FileEntry {
                    name: "notes.txt".to_string(),
                    path: "/home/notes.txt".to_string(),
                    kind: "file".to_string(),
                    size: 128,
                    modified: None,
                    hidden: false,
                },
            ],
        })
    }
}

#[derive(Clone, Default)]
struct FakeRdp {
    calls: Arc<Mutex<Vec<bool>>>,
}

impl FakeRdp {
    fn calls(&self) -> Vec<bool> {
        self.calls.lock().unwrap().clone()
    }
}

impl RdpReset for FakeRdp {
    fn reset(&self, force: bool) -> RdpResetResult {
        self.calls.lock().unwrap().push(force);
        RdpResetResult {
            status: "ok".to_string(),
            force,
            exit_code: Some(0),
            output: "reset complete".to_string(),
        }
    }
}

#[derive(Clone)]
struct MockMailRelay {
    snapshot: MailRelaySnapshot,
}

impl MockMailRelay {
    fn sample() -> Self {
        Self {
            snapshot: MailRelaySnapshot {
                available: true,
                generated_at: "2026-01-01T00:00:00Z".to_string(),
                window_hours: 24,
                service_state: "active".to_string(),
                relayhost: "[smtp.strato.de]:587".to_string(),
                summary: MailRelaySummary {
                    queued: 1,
                    queue_bytes: 2048,
                    oldest_queue_age_seconds: 30,
                    sent: 2,
                    deferred: 1,
                    bounced: 0,
                    rejected: 1,
                    other: 0,
                    total_events: 4,
                    success_rate: 50.0,
                },
                queue: vec![MailQueueItem {
                    queue_id: "ABC123DEF456".to_string(),
                    queue_name: "deferred".to_string(),
                    arrival_time: 1_700_000_000,
                    arrival_at: "2023-11-14T22:13:20Z".to_string(),
                    age_seconds: 30,
                    message_size: 2048,
                    sender: "alerts@olimo.me".to_string(),
                    forced_expire: false,
                    recipients: vec![MailQueueRecipient {
                        address: "user@example.org".to_string(),
                        delay_reason: "Connection timed out".to_string(),
                    }],
                }],
                events: vec![],
                analysis: MailAnalysis {
                    status_counts: vec![],
                    top_senders: vec![],
                    top_recipient_domains: vec![],
                    hourly: vec![MailHourBucket {
                        hour: "2026-01-01T00:00:00Z".to_string(),
                        sent: 1,
                        ..MailHourBucket::default()
                    }],
                    insights: vec![MailInsight {
                        tone: "warn".to_string(),
                        title: "1 message(s) queued".to_string(),
                        detail: "Inspect the queue".to_string(),
                    }],
                },
            },
        }
    }
}

impl MailRelayProbe for MockMailRelay {
    fn snapshot(&self, hours: u32) -> MailRelaySnapshot {
        let mut snapshot = self.snapshot.clone();
        snapshot.window_hours = hours;
        snapshot
    }
}

struct MockPeripherals {
    report: Option<ProbeReport>,
    error: Option<String>,
}

impl MockPeripherals {
    fn report() -> Self {
        Self {
            report: Some(sample_peripherals()),
            error: None,
        }
    }

    fn error(message: &str) -> Self {
        Self {
            report: None,
            error: Some(message.to_string()),
        }
    }
}

impl PeripheralProbe for MockPeripherals {
    fn snapshot(&self) -> Result<ProbeReport, String> {
        match (&self.report, &self.error) {
            (_, Some(error)) => Err(error.clone()),
            (Some(report), None) => Ok(report.clone()),
            (None, None) => Err("no receiver".to_string()),
        }
    }
}

#[derive(Clone)]
struct MockResources {
    usage: Option<ResourceUsage>,
}

impl MockResources {
    fn sample() -> Self {
        Self {
            usage: Some(ResourceUsage {
                at: "2026-01-01T00:00:00Z".to_string(),
                interval_ms: 5000,
                cpu_count: 8,
                memory_total: 32 * 1024 * 1024 * 1024,
                total_cpu_percent: 42.5,
                total_memory_bytes: 3 * 1024 * 1024 * 1024,
                total_read_bps: 1024.0,
                total_write_bps: 2048.0,
                total_network_rx_bps: 4096.0,
                total_network_tx_bps: 8192.0,
                services: vec![ResourceEntry {
                    name: "nixos-control".to_string(),
                    kind: "service".to_string(),
                    unit: "nixos-control.service".to_string(),
                    tasks: 5,
                    cpu_percent: 12.5,
                    memory_bytes: 16 * 1024 * 1024,
                    read_bps: 100.0,
                    write_bps: 200.0,
                    network_rx_bps: 300.0,
                    network_tx_bps: 400.0,
                }],
                apps: vec![ResourceEntry {
                    name: "qemu-system-x86_64".to_string(),
                    kind: "app".to_string(),
                    unit: "machine-qemu-8-win11-stock.scope".to_string(),
                    tasks: 17,
                    cpu_percent: 30.0,
                    memory_bytes: 2 * 1024 * 1024 * 1024,
                    read_bps: 900.0,
                    write_bps: 1800.0,
                    network_rx_bps: 3500.0,
                    network_tx_bps: 7000.0,
                }],
                sandboxes: vec![ResourceEntry {
                    name: "mailr-opencode".to_string(),
                    kind: "sandbox".to_string(),
                    unit: "sandbox:mailr-opencode".to_string(),
                    tasks: 1,
                    cpu_percent: 5.0,
                    memory_bytes: 1024 * 1024 * 1024,
                    read_bps: 50.0,
                    write_bps: 60.0,
                    network_rx_bps: 70.0,
                    network_tx_bps: 80.0,
                }],
                processes: vec![ProcessEntry {
                    pid: 54655,
                    name: "qemu-system-x86_64".to_string(),
                    command: "qemu-system-x86_64 -name guest=win11-stock".to_string(),
                    unit: "machine-qemu-8-win11-stock.scope".to_string(),
                    kind: "machine".to_string(),
                    sandbox: None,
                    cpu_percent: 30.0,
                    memory_bytes: 2 * 1024 * 1024 * 1024,
                    read_bps: 900.0,
                    write_bps: 1800.0,
                    network_rx_bps: 3500.0,
                    network_tx_bps: 7000.0,
                }],
                cores: vec![
                    CoreUsage {
                        id: 0,
                        usage_percent: 12.5,
                    },
                    CoreUsage {
                        id: 1,
                        usage_percent: 30.0,
                    },
                ],
            }),
        }
    }

    fn empty() -> Self {
        Self { usage: None }
    }
}

impl ResourceProbe for MockResources {
    fn snapshot(&self) -> Option<ResourceUsage> {
        self.usage.clone()
    }

    fn history(
        &self,
        kind: &str,
        _minutes: i64,
        _metric: &str,
        _entities: &[String],
        _top: usize,
    ) -> ResourceHistory {
        ResourceHistory {
            from: "2026-01-01T00:00:00Z".to_string(),
            to: "2026-01-01T00:00:10Z".to_string(),
            kind: kind.to_string(),
            series: vec![ResourceSeries {
                key: "nixos-control.service".to_string(),
                name: "nixos-control".to_string(),
                kind: "service".to_string(),
                points: vec![
                    ResourceSeriesPoint {
                        at: "2026-01-01T00:00:00Z".to_string(),
                        cpu_percent: 10.0,
                        memory_bytes: 16 * 1024 * 1024,
                        read_bps: 1.0,
                        write_bps: 2.0,
                        network_rx_bps: 5.0,
                        network_tx_bps: 6.0,
                    },
                    ResourceSeriesPoint {
                        at: "2026-01-01T00:00:10Z".to_string(),
                        cpu_percent: 20.0,
                        memory_bytes: 18 * 1024 * 1024,
                        read_bps: 3.0,
                        write_bps: 4.0,
                        network_rx_bps: 7.0,
                        network_tx_bps: 8.0,
                    },
                ],
            }],
            totals: vec![
                ResourceSeriesPoint {
                    at: "2026-01-01T00:00:00Z".to_string(),
                    cpu_percent: 40.0,
                    memory_bytes: 1024 * 1024 * 1024,
                    read_bps: 10.0,
                    write_bps: 20.0,
                    network_rx_bps: 50.0,
                    network_tx_bps: 60.0,
                },
                ResourceSeriesPoint {
                    at: "2026-01-01T00:00:10Z".to_string(),
                    cpu_percent: 41.0,
                    memory_bytes: 1024 * 1024 * 1024,
                    read_bps: 11.0,
                    write_bps: 21.0,
                    network_rx_bps: 51.0,
                    network_tx_bps: 61.0,
                },
            ],
        }
    }
}

fn sample_peripherals() -> ProbeReport {
    ProbeReport {
        receiver: ReceiverInfo {
            product: Some("USB Receiver".to_string()),
            manufacturer: Some("Logitech".to_string()),
            vendor_id: 0x046D,
            product_id: 0xC52B,
            path: "/dev/hidraw2".to_string(),
            serial: Some("A1B2C3D4".to_string()),
            kind: "unifying".to_string(),
            max_devices: 6,
            paired_devices: 2,
            remaining_pairings: Some(4),
            firmware: vec![FirmwareEntry {
                kind: "firmware".to_string(),
                name: String::new(),
                version: "12.01.B0052".to_string(),
            }],
        },
        devices: vec![
            DeviceInfo {
                slot: 1,
                online: true,
                kind: Some("keyboard".to_string()),
                wpid: Some("2010".to_string()),
                serial: Some("BD09F60A".to_string()),
                name: Some("Logitech K800".to_string()),
                firmware: vec![FirmwareEntry {
                    kind: "firmware".to_string(),
                    name: String::new(),
                    version: "09.01.B0010".to_string(),
                }],
                battery: Some(BatteryInfo {
                    percent: Some(80),
                    next_percent: None,
                    status: Some("discharging".to_string()),
                    voltage_mv: None,
                }),
                signal: None,
            },
            DeviceInfo {
                slot: 2,
                online: true,
                kind: Some("mouse".to_string()),
                wpid: Some("4041".to_string()),
                serial: Some("448F2E60".to_string()),
                name: Some("MX Master".to_string()),
                firmware: vec![FirmwareEntry {
                    kind: "firmware".to_string(),
                    name: "MPM".to_string(),
                    version: "12.01.B0052".to_string(),
                }],
                battery: Some(BatteryInfo {
                    percent: Some(55),
                    next_percent: Some(50),
                    status: Some("discharging".to_string()),
                    voltage_mv: Some(3811),
                }),
                signal: Some(SignalInfo {
                    raw: 90,
                    percent: Some(90),
                }),
            },
        ],
    }
}

#[derive(Clone, Default)]
struct MockSystem {
    calls: Arc<Mutex<Vec<String>>>,
    action_error: Option<String>,
    logs_error: Option<String>,
}

impl MockSystem {
    fn record(&self, call: impl Into<String>) {
        self.calls.lock().unwrap().push(call.into());
    }

    fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }
}

impl SystemProbe for MockSystem {
    fn collect_status(&self) -> Status {
        let mut status = empty_status();
        status.server_version = "test-version".to_string();
        status.hostname = "fixture-host".to_string();
        status.os = "NixOS 25.05 (Xantusia)".to_string();
        status.nixos_version = "25.05".to_string();
        status.generation = 12;
        status.capabilities.rebuild = true;
        status.capabilities.power = true;
        status
    }

    fn collect_services(&self) -> Vec<ServiceUnit> {
        vec![ServiceUnit {
            unit: "nginx.service".to_string(),
            load: "loaded".to_string(),
            active: "active".to_string(),
            sub: "running".to_string(),
            description: "Web server".to_string(),
        }]
    }

    fn collect_storage(&self) -> StorageSnapshot {
        StorageSnapshot {
            pools: vec![PoolInfo {
                name: "tank".to_string(),
                size: 1000,
                allocated: 400,
                free: 600,
                health: "ONLINE".to_string(),
                fragmentation: "5".to_string(),
            }],
            datasets: vec![DatasetInfo {
                name: "tank/data".to_string(),
                used: 10,
                available: 600,
                refer: 10,
                mountpoint: "/tank/data".to_string(),
            }],
            filesystems: vec![FilesystemInfo {
                source: "/dev/sda1".to_string(),
                fstype: "ext4".to_string(),
                size: 1000,
                used: 400,
                available: 600,
                use_percent: 40.0,
                mountpoint: "/".to_string(),
            }],
        }
    }

    fn collect_network(&self) -> NetworkTopology {
        NetworkTopology {
            hostname: "fixture-host".to_string(),
            generated_at: "2026-01-01T00:00:00Z".to_string(),
            gateway: Some("192.168.1.1".to_string()),
            gateway_interface: Some("enp5s0".to_string()),
            dns_servers: vec!["1.1.1.1".to_string()],
            dns_search: vec!["lan".to_string()],
            interfaces: vec![
                NetworkInterface {
                    name: "enp5s0".to_string(),
                    kind: "ethernet".to_string(),
                    state: "up".to_string(),
                    mac: Some("aa:bb:cc:dd:ee:ff".to_string()),
                    mtu: Some(1500),
                    addresses: vec!["192.168.1.10/24".to_string()],
                    master: None,
                    virtual_: false,
                    speed_mbps: Some(1000),
                    rx_bytes: 10,
                    tx_bytes: 20,
                    sandbox: None,
                },
                NetworkInterface {
                    name: "sbxh002".to_string(),
                    kind: "veth".to_string(),
                    state: "up".to_string(),
                    mac: None,
                    mtu: Some(1500),
                    addresses: vec!["10.213.2.1/30".to_string()],
                    master: None,
                    virtual_: true,
                    speed_mbps: None,
                    rx_bytes: 0,
                    tx_bytes: 0,
                    sandbox: None,
                },
            ],
            routes: vec![NetworkRoute {
                destination: "0.0.0.0/0".to_string(),
                gateway: Some("192.168.1.1".to_string()),
                interface: "enp5s0".to_string(),
                metric: Some(100),
                family: "ipv4".to_string(),
                default: true,
            }],
            tailscale: None,
            sandboxes: Vec::new(),
        }
    }

    fn collect_generations(&self) -> Vec<Generation> {
        vec![Generation {
            number: 12,
            date: "2026-01-01 00:00:00".to_string(),
            current: true,
        }]
    }

    fn generation_diff(&self, from: i32, to: i32) -> Result<GenerationDiff, String> {
        self.record(format!("generation diff {from} {to}"));
        Ok(GenerationDiff {
            from,
            to,
            entries: vec![
                GenerationDiffEntry {
                    name: "glibc".to_string(),
                    change: "changed".to_string(),
                    before: Some("2.39-52".to_string()),
                    after: Some("2.39-66".to_string()),
                    size: Some("+12.0 KiB".to_string()),
                    line: "glibc: 2.39-52 → 2.39-66, +12.0 KiB".to_string(),
                },
                GenerationDiffEntry {
                    name: "kdeconnect".to_string(),
                    change: "removed".to_string(),
                    before: Some("20.08.2".to_string()),
                    after: None,
                    size: Some("-6597.8 KiB".to_string()),
                    line: "kdeconnect: 20.08.2 → ∅, -6597.8 KiB".to_string(),
                },
            ],
            lines: vec![
                "glibc: 2.39-52 → 2.39-66, +12.0 KiB".to_string(),
                "kdeconnect: 20.08.2 → ∅, -6597.8 KiB".to_string(),
            ],
            added: 0,
            removed: 1,
            changed: 1,
            truncated: false,
        })
    }

    fn service_action(&self, unit: &str, action: &str) -> Result<(), String> {
        self.record(format!("{action} {unit}"));
        match &self.action_error {
            Some(error) => Err(error.clone()),
            None => Ok(()),
        }
    }

    fn service_logs(&self, unit: &str, lines: usize) -> Result<LogsResponse, String> {
        self.record(format!("logs {unit} {lines}"));
        match &self.logs_error {
            Some(error) => Err(error.clone()),
            None => Ok(LogsResponse {
                lines: vec![
                    "2026-01-01 line one".to_string(),
                    "2026-01-01 line two".to_string(),
                ],
                entries: vec![
                    LogEntry {
                        timestamp: "2026-01-01T00:00:00Z".to_string(),
                        priority: 6,
                        level: "info".to_string(),
                        message: "line one".to_string(),
                        identifier: Some("nginx".to_string()),
                        unit: Some(unit.to_string()),
                        ..LogEntry::default()
                    },
                    LogEntry {
                        timestamp: "2026-01-01T00:00:01Z".to_string(),
                        priority: 6,
                        level: "info".to_string(),
                        message: "line two".to_string(),
                        identifier: Some("nginx".to_string()),
                        unit: Some(unit.to_string()),
                        ..LogEntry::default()
                    },
                ],
            }),
        }
    }

    fn system_logs(&self, lines: usize) -> Result<LogsResponse, String> {
        self.record(format!("system logs {lines}"));
        Ok(LogsResponse {
            lines: vec!["system line".to_string()],
            entries: vec![LogEntry {
                timestamp: "2026-01-01T00:00:00Z".to_string(),
                priority: 6,
                level: "info".to_string(),
                message: "system line".to_string(),
                identifier: Some("systemd".to_string()),
                ..LogEntry::default()
            }],
        })
    }

    fn pool_status(&self, name: &str) -> Result<String, String> {
        self.record(format!("pool {name}"));
        Ok("pool is healthy".to_string())
    }

    fn power(&self, action: &str) -> Result<(), String> {
        self.record(format!("power {action}"));
        Ok(())
    }

    fn login_sessions(&self) -> Vec<LoginSession> {
        vec![LoginSession {
            id: "2".to_string(),
            user: "oliver".to_string(),
            uid: Some(1000),
            seat: Some("seat0".to_string()),
            tty: Some("tty1".to_string()),
            remote: false,
            remote_host: None,
            service: "login".to_string(),
            kind: "tty".to_string(),
            class: "user".to_string(),
            state: "active".to_string(),
            active: true,
            started_at: "2026-01-01T00:00:00Z".to_string(),
        }]
    }

    fn login_session_logs(&self, id: &str, lines: usize) -> Result<Vec<String>, String> {
        self.record(format!("session logs {id} {lines}"));
        Ok(vec!["2026-01-01 session line".to_string()])
    }

    fn login_session_history(
        &self,
        user: &str,
        _tty: Option<&str>,
        _since_epoch: Option<i64>,
        _limit: usize,
    ) -> Vec<HistoryEntry> {
        self.record(format!("session history {user}"));
        vec![HistoryEntry {
            at: Some("2026-01-01T00:01:00Z".to_string()),
            command: "nixos-rebuild switch".to_string(),
            duration_ms: Some(1234),
            exit_code: Some(0),
            status: "ok".to_string(),
            cwd: Some("/etc/nixos".to_string()),
            source: "log".to_string(),
        }]
    }
}

struct Fixture {
    _directory: TempDir,
    state: AppState,
    system: MockSystem,
    sandboxes: MockSandboxes,
    jobs: FakeJobs,
    rdp: FakeRdp,
    files: FakeFiles,
}

fn fixture() -> Fixture {
    fixture_with(|config| {
        config.allow_rebuild = true;
        config.allow_power = true;
    })
}

fn fixture_with(configure: impl FnOnce(&mut AppConfig)) -> Fixture {
    let directory = tempfile::tempdir().expect("tempdir");
    let token = directory.path().join("token");
    std::fs::write(&token, "secret\n").unwrap();

    let system = MockSystem::default();
    let sandboxes = MockSandboxes::default();
    let jobs = FakeJobs::default();
    let rdp = FakeRdp::default();
    let files = FakeFiles::default();
    let peripherals = MockPeripherals::report();
    let mut config = AppConfig::new(token, None, true, true);
    configure(&mut config);

    Fixture {
        _directory: directory,
        state: AppState {
            config,
            system: Arc::new(system.clone()),
            sandboxes: Arc::new(sandboxes.clone()),
            jobs: Arc::new(jobs.clone()),
            peripherals: Arc::new(peripherals),
            activity: Arc::new(ActivityStore::new(None)),
            history: Arc::new(StatusHistory::new(10)),
            resources: Arc::new(MockResources::sample()),
            rdp: Arc::new(rdp.clone()),
            files: Arc::new(files.clone()),
            mail_relay: Arc::new(MockMailRelay::sample()),
            version: "test-version".to_string(),
        },
        system,
        sandboxes,
        jobs,
        rdp,
        files,
    }
}

async fn send(
    app: Router,
    method: Method,
    uri: &str,
    token: Option<&str>,
    body: Option<&str>,
) -> (StatusCode, HeaderMap, String) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(token) = token {
        builder = builder.header("Authorization", format!("Bearer {token}"));
    }
    let body = body
        .map(|value| Body::from(value.to_string()))
        .unwrap_or_else(Body::empty);
    let response = app
        .oneshot(builder.body(body).expect("request"))
        .await
        .expect("response");
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("body")
        .to_bytes();
    (
        status,
        headers,
        String::from_utf8(bytes.to_vec()).expect("utf8 body"),
    )
}

async fn get(fixture: &Fixture, uri: &str) -> (StatusCode, HeaderMap, String) {
    send(
        build_router(fixture.state.clone()),
        Method::GET,
        uri,
        Some("secret"),
        None,
    )
    .await
}

async fn post(fixture: &Fixture, uri: &str, body: Option<&str>) -> (StatusCode, HeaderMap, String) {
    send(
        build_router(fixture.state.clone()),
        Method::POST,
        uri,
        Some("secret"),
        body,
    )
    .await
}

fn json(body: &str) -> serde_json::Value {
    serde_json::from_str(body).expect("valid JSON")
}

fn empty_status() -> Status {
    Status {
        server_version: "dev".to_string(),
        hostname: "test".to_string(),
        os: String::new(),
        kernel: String::new(),
        nixos_version: String::new(),
        uptime_seconds: 0,
        boot_time: String::new(),
        load: vec![0.0, 0.0, 0.0],
        cpu: CpuInfo {
            model: "Unknown CPU".to_string(),
            cores: 1,
            usage_percent: 0.0,
        },
        memory: Default::default(),
        root_disk: Default::default(),
        pools: Vec::new(),
        temperatures: Vec::new(),
        addresses: Vec::new(),
        generation: 0,
        tailscale: None,
        services: Default::default(),
        capabilities: Default::default(),
    }
}

#[tokio::test]
async fn health_requires_a_bearer_token() {
    let fixture = fixture();
    let (status, headers, body) = send(
        build_router(fixture.state.clone()),
        Method::GET,
        "/api/health",
        None,
        None,
    )
    .await;

    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(
        headers
            .get("WWW-Authenticate")
            .and_then(|value| value.to_str().ok()),
        Some("Bearer realm=\"nixos-control\"")
    );
    assert_eq!(json(&body)["error"], "unauthorized");
}

#[tokio::test]
async fn health_rejects_a_wrong_token() {
    let fixture = fixture();
    let (status, _, _) = send(
        build_router(fixture.state.clone()),
        Method::GET,
        "/api/health",
        Some("wrong"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn health_rejects_non_bearer_authorization() {
    let fixture = fixture();
    let request = Request::builder()
        .method(Method::GET)
        .uri("/api/health")
        .header("Authorization", "Basic abc")
        .body(Body::empty())
        .unwrap();
    let response = build_router(fixture.state.clone())
        .oneshot(request)
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn health_succeeds_with_the_token() {
    let fixture = fixture();
    let (status, _, body) = get(&fixture, "/api/health").await;
    assert_eq!(status, StatusCode::OK);
    let value = json(&body);
    assert_eq!(value["ok"], true);
    assert_eq!(value["version"], "test-version");
    assert!(value["hostname"]
        .as_str()
        .is_some_and(|value| !value.is_empty()));
    assert!(value["time"]
        .as_str()
        .is_some_and(|value| value.ends_with('Z')));
}

#[tokio::test]
async fn missing_token_file_returns_service_unavailable() {
    let mut fixture = fixture();
    fixture.state.config.token_file = fixture._directory.path().join("missing");
    let (status, _, body) = get(&fixture, "/api/health").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(json(&body)["error"], "API token is not available");
}

#[tokio::test]
async fn security_headers_are_present_on_success_and_failure() {
    let fixture = fixture();
    let (_, headers, _) = get(&fixture, "/api/health").await;
    assert_eq!(headers.get("X-Content-Type-Options").unwrap(), "nosniff");
    assert_eq!(headers.get("X-Frame-Options").unwrap(), "DENY");
    assert_eq!(headers.get("Cache-Control").unwrap(), "no-store");

    let (_, headers, _) = send(
        build_router(fixture.state.clone()),
        Method::GET,
        "/api/health",
        None,
        None,
    )
    .await;
    assert_eq!(headers.get("X-Content-Type-Options").unwrap(), "nosniff");
    assert_eq!(headers.get("Cache-Control").unwrap(), "no-store");
}

#[tokio::test]
async fn unknown_routes_return_not_found() {
    let fixture = fixture();
    let (status, _, body) = get(&fixture, "/api/nope").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body, "404 page not found\n");
}

#[tokio::test]
async fn status_returns_the_system_snapshot() {
    let fixture = fixture();
    let (status, _, body) = get(&fixture, "/api/status").await;
    assert_eq!(status, StatusCode::OK);
    let value = json(&body);
    assert_eq!(value["server_version"], "test-version");
    assert_eq!(value["hostname"], "fixture-host");
    assert_eq!(value["generation"], 12);
    assert_eq!(value["capabilities"]["rebuild"], true);
    assert!(value.get("tailscale").is_none());
}

#[tokio::test]
async fn network_returns_the_host_topology() {
    let fixture = fixture();
    let (status, _, body) = get(&fixture, "/api/network").await;
    assert_eq!(status, StatusCode::OK);
    let value = json(&body);
    assert_eq!(value["hostname"], "fixture-host");
    assert_eq!(value["gateway"], "192.168.1.1");
    assert_eq!(value["gateway_interface"], "enp5s0");
    assert_eq!(value["dns_servers"][0], "1.1.1.1");
    assert_eq!(value["interfaces"][0]["name"], "enp5s0");
    assert_eq!(value["interfaces"][0]["kind"], "ethernet");
    assert_eq!(value["routes"][0]["destination"], "0.0.0.0/0");
    // Sandboxes are attached and the host veth is labelled with the sandbox.
    assert_eq!(value["sandboxes"][0]["name"], "demo");
    assert_eq!(value["sandboxes"][0]["veth"], "sbxh002");
    assert_eq!(value["sandboxes"][0]["host_ip"], "10.213.2.1");
    assert_eq!(value["sandboxes"][0]["guest_ip"], "10.213.2.2");
    assert_eq!(value["interfaces"][1]["sandbox"], "demo");
}

#[tokio::test]
async fn status_history_returns_samples() {
    let fixture = fixture();
    fixture
        .state
        .history
        .record(&fixture.system.collect_status());

    let (status, _, body) = get(&fixture, "/api/status/history?minutes=60").await;
    assert_eq!(status, StatusCode::OK);
    let samples = json(&body)["samples"].as_array().unwrap().clone();
    assert_eq!(samples.len(), 1);
    assert_eq!(samples[0]["generation"], 12);
    assert!(samples[0]["at"].as_str().unwrap().contains('T'));
    assert!(samples[0]["cpu"].is_object());
    assert!(samples[0]["memory"].is_object());
}

#[tokio::test]
async fn status_history_clamps_query_parameters() {
    let fixture = fixture();
    fixture
        .state
        .history
        .record(&fixture.system.collect_status());

    let (status, _, body) = get(
        &fixture,
        "/api/status/history?minutes=not-a-number&limit=99999",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json(&body)["samples"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn resources_are_returned() {
    let fixture = fixture();
    let (status, _, body) = get(&fixture, "/api/resources").await;
    assert_eq!(status, StatusCode::OK);
    let value = json(&body);
    assert_eq!(value["cpu_count"], 8);
    assert_eq!(value["services"][0]["name"], "nixos-control");
    assert_eq!(value["apps"][0]["name"], "qemu-system-x86_64");
    assert_eq!(value["processes"][0]["pid"], 54655);
    assert_eq!(value["services"][0]["cpu_percent"], 12.5);
    assert_eq!(value["cores"][0]["id"], 0);
    assert_eq!(value["cores"][1]["usage_percent"], 30.0);
}

#[tokio::test]
async fn resources_report_a_starting_sampler() {
    let mut fixture = fixture();
    fixture.state.resources = Arc::new(MockResources::empty());
    let (status, _, body) = get(&fixture, "/api/resources").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(json(&body)["error"], "resource sampler is starting");
}

#[tokio::test]
async fn services_are_listed() {
    let fixture = fixture();
    let (status, _, body) = get(&fixture, "/api/services").await;
    assert_eq!(status, StatusCode::OK);
    let value = json(&body);
    assert_eq!(value[0]["unit"], "nginx.service");
    assert_eq!(value[0]["active"], "active");
}

#[tokio::test]
async fn sandboxes_are_listed() {
    let fixture = fixture();
    let (status, _, body) = get(&fixture, "/api/sandboxes").await;
    assert_eq!(status, StatusCode::OK);
    let value = json(&body);
    assert_eq!(value["available"], true);
    assert_eq!(value["workspace_root"], "/var/lib/agent-workspaces");
    assert_eq!(value["sandboxes"][0]["name"], "demo");
    assert_eq!(value["sandboxes"][0]["running"], true);
    assert_eq!(value["sandboxes"][0]["ports"][0]["host"], 8080);
    assert_eq!(value["sandboxes"][0]["shares"][0]["read_only"], true);
}

#[tokio::test]
async fn sandbox_actions_are_forwarded() {
    let fixture = fixture();
    for action in ["start", "stop", "remove"] {
        let (status, _, body) =
            post(&fixture, &format!("/api/sandboxes/demo/{action}"), None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(json(&body)["ok"], true);
    }
    assert_eq!(
        fixture.sandboxes.calls(),
        vec!["start demo", "stop demo", "remove demo"]
    );
}

#[tokio::test]
async fn sandbox_logs_use_the_default_line_count() {
    let fixture = fixture();
    let (status, _, body) = get(&fixture, "/api/sandboxes/demo/logs").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json(&body)["lines"][0], "sandbox line one");
    assert_eq!(fixture.sandboxes.calls(), vec!["logs demo 200"]);
}

#[tokio::test]
async fn sandbox_create_starts_a_job() {
    let fixture = fixture();
    let (status, _, body) = post(
        &fixture,
        "/api/sandboxes",
        Some(r#"{"name":"demo","image":"alpine","workspace":"demo"}"#),
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    assert_eq!(json(&body)["kind"], "sandbox-create");
    assert_eq!(fixture.sandboxes.calls(), vec!["create demo"]);
    let started = fixture.jobs.started();
    assert_eq!(started.len(), 1);
    assert_eq!(started[0].kind, "sandbox-create");
    assert_eq!(started[0].program, "agent-vm");
    assert_eq!(started[0].args, vec!["run", "--detach", "--name", "demo"]);
}

#[tokio::test]
async fn sandboxes_can_be_disabled() {
    let fixture = fixture_with(|config| {
        config.allow_sandboxes = false;
    });
    let (status, _, body) = get(&fixture, "/api/sandboxes").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json(&body)["available"], false);

    let (status, _, body) = post(&fixture, "/api/sandboxes/demo/start", None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json(&body)["error"], "sandbox support is disabled");
}

#[tokio::test]
async fn sandbox_actions_reject_unknown_actions() {
    let fixture = fixture();
    let (status, _, body) = post(&fixture, "/api/sandboxes/demo/explode", None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        json(&body)["error"],
        "action must be start, stop, remove or restart"
    );
    assert!(fixture.sandboxes.calls().is_empty());
}

#[tokio::test]
async fn service_actions_are_forwarded() {
    let fixture = fixture();
    let (status, _, body) = post(&fixture, "/api/services/nginx.service/restart", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json(&body)["ok"], true);
    assert_eq!(fixture.system.calls(), vec!["restart nginx.service"]);
}

#[tokio::test]
async fn service_actions_reject_invalid_units_and_actions() {
    let fixture = fixture();
    let (status, _, body) = post(&fixture, "/api/services/nginx/restart", None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json(&body)["error"], "invalid service unit name");

    let (status, _, body) = post(&fixture, "/api/services/nginx.service/explode", None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json(&body)["error"], "unsupported action");
    assert!(fixture.system.calls().is_empty());
}

#[tokio::test]
async fn service_action_failures_are_reported() {
    let fixture = {
        let mut fixture = fixture();
        fixture.state.system = Arc::new(MockSystem {
            action_error: Some("unit is masked".to_string()),
            ..MockSystem::default()
        });
        fixture
    };
    let (status, _, body) = post(&fixture, "/api/services/nginx.service/start", None).await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(json(&body)["error"], "unit is masked");
}

#[tokio::test]
async fn service_logs_use_the_default_line_count() {
    let fixture = fixture();
    let (status, _, body) = get(&fixture, "/api/services/nginx.service/logs").await;
    assert_eq!(status, StatusCode::OK);
    let value = json(&body);
    assert_eq!(value["unit"], "nginx.service");
    assert_eq!(value["lines"][0], "2026-01-01 line one");
    assert_eq!(value["entries"][0]["level"], "info");
    assert_eq!(value["entries"][0]["message"], "line one");
    assert_eq!(value["entries"][0]["unit"], "nginx.service");
    assert_eq!(fixture.system.calls(), vec!["logs nginx.service 200"]);
}

#[tokio::test]
async fn service_logs_clamp_the_line_count() {
    let fixture = fixture();
    let _ = get(&fixture, "/api/services/nginx.service/logs?lines=1").await;
    let _ = get(&fixture, "/api/services/nginx.service/logs?lines=99999").await;
    let _ = get(&fixture, "/api/services/nginx.service/logs?lines=nope").await;
    assert_eq!(
        fixture.system.calls(),
        vec![
            "logs nginx.service 10",
            "logs nginx.service 2000",
            "logs nginx.service 200"
        ]
    );
}

#[tokio::test]
async fn service_logs_report_command_failures() {
    let fixture = {
        let mut fixture = fixture();
        fixture.state.system = Arc::new(MockSystem {
            logs_error: Some("journal unavailable".to_string()),
            ..MockSystem::default()
        });
        fixture
    };
    let (status, _, body) = get(&fixture, "/api/services/nginx.service/logs").await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(json(&body)["error"], "journal unavailable");
}

#[tokio::test]
async fn system_logs_use_the_default_line_count() {
    let fixture = fixture();
    let (status, _, body) = get(&fixture, "/api/logs").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json(&body)["lines"][0], "system line");
    assert_eq!(json(&body)["entries"][0]["identifier"], "systemd");
    assert_eq!(fixture.system.calls(), vec!["system logs 300"]);
}

#[tokio::test]
async fn storage_returns_pools_datasets_and_filesystems() {
    let fixture = fixture();
    let (status, _, body) = get(&fixture, "/api/storage").await;
    assert_eq!(status, StatusCode::OK);
    let value = json(&body);
    assert_eq!(value["pools"][0]["name"], "tank");
    assert_eq!(value["datasets"][0]["name"], "tank/data");
    assert_eq!(value["filesystems"][0]["mountpoint"], "/");
}

#[tokio::test]
async fn storage_files_lists_and_passes_options() {
    let fixture = fixture();
    let (status, _, body) = get(
        &fixture,
        "/api/storage/files?root=%2F&path=%2Fhome&q=txt&sort=size&order=desc&filter=files&hidden=true",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let value = json(&body);
    assert_eq!(value["path"], "/home");
    assert_eq!(value["total"], 2);
    assert_eq!(value["entries"][0]["name"], "nixos");
    assert_eq!(value["entries"][1]["size"], 128);

    let requests = fixture.files.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].root, PathBuf::from("/"));
    assert_eq!(requests[0].path, PathBuf::from("/home"));
    assert_eq!(
        requests[0].options,
        FileOptions {
            query: Some("txt".to_string()),
            sort: FileSort::Size,
            order: FileOrder::Desc,
            filter: FileFilter::Files,
            hidden: true,
        }
    );
}

#[tokio::test]
async fn storage_files_validates_query_parameters() {
    let fixture = fixture();
    let (status, _, body) = get(&fixture, "/api/storage/files").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json(&body)["error"], "root is required");

    let (status, _, body) = get(&fixture, "/api/storage/files?root=%2F&sort=nope").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        json(&body)["error"],
        "sort must be name, size, modified or type"
    );

    let (status, _, body) = get(&fixture, "/api/storage/files?root=%2F&filter=nope").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json(&body)["error"], "filter must be all, files or dirs");
}

#[tokio::test]
async fn pool_status_validates_the_name() {
    let fixture = fixture();
    let (status, _, body) = get(&fixture, "/api/storage/pools/tank").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json(&body)["name"], "tank");
    assert_eq!(json(&body)["status"], "pool is healthy");
    assert_eq!(fixture.system.calls(), vec!["pool tank"]);

    let (status, _, body) = get(&fixture, "/api/storage/pools/-tank").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json(&body)["error"], "invalid pool name");
}

#[tokio::test]
async fn generations_are_returned() {
    let fixture = fixture();
    let (status, _, body) = get(&fixture, "/api/system/generations").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json(&body)["generations"][0]["number"], 12);
    assert_eq!(json(&body)["generations"][0]["current"], true);
}

#[tokio::test]
async fn generation_diff_is_returned() {
    let fixture = fixture();
    let (status, _, body) = get(&fixture, "/api/system/generations/diff?from=10&to=12").await;
    assert_eq!(status, StatusCode::OK);
    let value = json(&body);
    assert_eq!(value["from"], 10);
    assert_eq!(value["to"], 12);
    assert_eq!(value["changed"], 1);
    assert_eq!(value["removed"], 1);
    assert_eq!(value["entries"][0]["name"], "glibc");
    assert_eq!(value["entries"][0]["before"], "2.39-52");
    assert_eq!(value["entries"][0]["after"], "2.39-66");
    assert_eq!(fixture.system.calls(), vec!["generation diff 10 12"]);
}

#[tokio::test]
async fn generation_diff_validates_parameters() {
    let fixture = fixture();
    let (status, _, body) = get(&fixture, "/api/system/generations/diff?from=10").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json(&body)["error"], "to is required");

    let (status, _, body) = get(&fixture, "/api/system/generations/diff?from=x&to=12").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json(&body)["error"], "invalid from generation");

    let (status, _, body) = get(&fixture, "/api/system/generations/diff?from=10&to=0").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json(&body)["error"], "invalid to generation");
}

#[tokio::test]
async fn rebuild_can_be_disabled() {
    let fixture = fixture_with(|config| {
        config.allow_rebuild = false;
    });
    let (status, _, body) = post(
        &fixture,
        "/api/system/rebuild",
        Some(r#"{"action":"switch"}"#),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(
        json(&body)["error"],
        "rebuild actions are disabled on this server"
    );
    assert!(fixture.jobs.started().is_empty());
}

#[tokio::test]
async fn rebuild_rejects_invalid_json_and_unknown_fields() {
    let fixture = fixture();
    let (status, _, body) = post(&fixture, "/api/system/rebuild", Some("not json")).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(json(&body)["error"]
        .as_str()
        .unwrap()
        .starts_with("invalid JSON body:"));

    let (status, _, body) = post(
        &fixture,
        "/api/system/rebuild",
        Some(r#"{"action":"switch","extra":true}"#),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(json(&body)["error"]
        .as_str()
        .unwrap()
        .starts_with("invalid JSON body:"));
}

#[tokio::test]
async fn rebuild_rejects_unsupported_actions() {
    let fixture = fixture();
    let (status, _, body) = post(
        &fixture,
        "/api/system/rebuild",
        Some(r#"{"action":"explode"}"#),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        json(&body)["error"],
        "action must be one of switch, boot, test, dry-activate, dry-build"
    );
}

#[tokio::test]
async fn rebuild_starts_a_job_with_flake_and_working_directory() {
    let mut fixture = fixture();
    let nixos_dir = fixture._directory.path().join("etc-nixos");
    std::fs::create_dir_all(&nixos_dir).unwrap();
    let mut config = fixture.state.config.clone();
    config.flake = Some("/etc/nixos#nixos".to_string());
    config.nixos_dir = nixos_dir.clone();
    fixture.state.config = config;

    let (status, _, body) = post(
        &fixture,
        "/api/system/rebuild",
        Some(r#"{"action":"switch"}"#),
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    let value = json(&body);
    assert_eq!(value["status"], "running");
    assert_eq!(value["kind"], "nixos-rebuild switch");

    let started = fixture.jobs.started();
    assert_eq!(started.len(), 1);
    assert_eq!(started[0].program, "nixos-rebuild");
    assert_eq!(
        started[0].args,
        vec![
            "switch".to_string(),
            "--flake".to_string(),
            "/etc/nixos#nixos".to_string()
        ]
    );
    assert_eq!(started[0].dir.as_deref(), Some(nixos_dir.as_path()));
}

#[tokio::test]
async fn rebuild_without_existing_nixos_directory_uses_no_working_directory() {
    let fixture = fixture_with(|config| {
        config.nixos_dir = PathBuf::from("/definitely/not/here");
    });
    let (status, _, _) = post(
        &fixture,
        "/api/system/rebuild",
        Some(r#"{"action":"dry-build"}"#),
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    assert_eq!(fixture.jobs.started()[0].dir, None);
}

#[tokio::test]
async fn rebuild_request_bodies_are_limited() {
    let fixture = fixture();
    let big = format!(r#"{{"action":"{}"}}"#, "x".repeat(1024 * 1024 + 10));
    let (status, _, _) = post(&fixture, "/api/system/rebuild", Some(&big)).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn power_can_be_disabled() {
    let fixture = fixture_with(|config| {
        config.allow_power = false;
    });
    let (status, _, body) = post(
        &fixture,
        "/api/system/power",
        Some(r#"{"action":"reboot"}"#),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(
        json(&body)["error"],
        "power actions are disabled on this server"
    );
    assert!(fixture.system.calls().is_empty());
}

#[tokio::test]
async fn power_maps_shutdown_and_poweroff_to_poweroff() {
    let fixture = fixture();
    let (status, _, _) = post(
        &fixture,
        "/api/system/power",
        Some(r#"{"action":"shutdown"}"#),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, _) = post(
        &fixture,
        "/api/system/power",
        Some(r#"{"action":"poweroff"}"#),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, _) = post(
        &fixture,
        "/api/system/power",
        Some(r#"{"action":"reboot"}"#),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        fixture.system.calls(),
        vec!["power poweroff", "power poweroff", "power reboot"]
    );
}

#[tokio::test]
async fn power_rejects_unknown_actions() {
    let fixture = fixture();
    let (status, _, body) =
        post(&fixture, "/api/system/power", Some(r#"{"action":"sleep"}"#)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        json(&body)["error"],
        "action must be reboot, shutdown or poweroff"
    );
}

#[tokio::test]
async fn job_endpoints_list_look_up_and_cancel() {
    let fixture = fixture();
    let (status, _, body) = get(&fixture, "/api/jobs").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json(&body), serde_json::json!([]));

    let (status, _, _) = post(
        &fixture,
        "/api/system/rebuild",
        Some(r#"{"action":"test"}"#),
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);

    let (status, _, body) = get(&fixture, "/api/jobs").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json(&body)[0]["id"], "job-1");

    let (status, _, body) = get(&fixture, "/api/jobs/job-1").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json(&body)["kind"], "nixos-rebuild test");

    let (status, _, body) = post(&fixture, "/api/jobs/job-1/cancel", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json(&body)["status"], "cancelled");

    let (status, _, body) = get(&fixture, "/api/jobs/missing").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json(&body)["error"], "job not found");

    let (status, _, _) = post(&fixture, "/api/jobs/missing/cancel", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn response_bodies_are_json_with_a_trailing_newline() {
    let fixture = fixture();
    let (_, headers, body) = get(&fixture, "/api/health").await;
    assert_eq!(
        headers.get("Content-Type").unwrap(),
        "application/json; charset=utf-8"
    );
    assert!(body.ends_with('\n'));
}

#[tokio::test]
async fn peripherals_returns_the_receiver_and_devices() {
    let fixture = fixture();
    let (status, headers, body) = get(&fixture, "/api/peripherals").await;

    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        headers
            .get("Access-Control-Allow-Origin")
            .and_then(|value| value.to_str().ok()),
        Some("*")
    );

    let value = json(&body);
    assert_eq!(value["receiver"]["product"], "USB Receiver");
    assert_eq!(value["receiver"]["kind"], "unifying");
    assert_eq!(value["receiver"]["max_devices"], 6);
    assert_eq!(value["receiver"]["paired_devices"], 2);
    assert_eq!(value["devices"].as_array().unwrap().len(), 2);
    assert_eq!(value["devices"][0]["name"], "Logitech K800");
    assert_eq!(value["devices"][1]["name"], "MX Master");
    assert_eq!(value["devices"][1]["battery"]["percent"], 55);
}

#[tokio::test]
async fn peripherals_reports_a_missing_receiver() {
    let mut fixture = fixture();
    fixture.state.peripherals = Arc::new(MockPeripherals::error("no Logitech receiver found"));

    let (status, _, body) = get(&fixture, "/api/peripherals").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(json(&body)["error"], "no Logitech receiver found");
}

#[tokio::test]
async fn peripherals_allows_a_cors_preflight_without_a_token() {
    let fixture = fixture();
    let request = Request::builder()
        .method(Method::OPTIONS)
        .uri("/api/peripherals")
        .header("Origin", "http://localhost:5173")
        .header("Access-Control-Request-Method", "GET")
        .body(Body::empty())
        .unwrap();

    let response = build_router(fixture.state.clone())
        .oneshot(request)
        .await
        .unwrap();

    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        response
            .headers()
            .get("Access-Control-Allow-Origin")
            .and_then(|value| value.to_str().ok()),
        Some("*")
    );
}

#[tokio::test]
async fn records_service_actions_in_a_session() {
    let fixture = fixture();
    let (status, _, _) = post(&fixture, "/api/services/nginx.service/restart", None).await;
    assert_eq!(status, StatusCode::OK);

    let (status, _, body) = get(&fixture, "/api/sessions").await;
    assert_eq!(status, StatusCode::OK);
    let value = json(&body);
    let sessions = value["sessions"].as_array().unwrap();
    let app = sessions
        .iter()
        .find(|session| session["kind"] == "app")
        .expect("app session");
    assert_eq!(app["action_count"], 1);
    assert_eq!(app["status"], "ok");
    assert_eq!(app["source"], "api");
    assert!(app["summary"]
        .as_str()
        .unwrap()
        .contains("restart nginx.service"));

    let id = app["id"].as_str().unwrap();
    let (status, _, detail) = get(&fixture, &format!("/api/sessions/{id}")).await;
    assert_eq!(status, StatusCode::OK);
    let detail = json(&detail);
    assert_eq!(detail["actions"][0]["action"], "restart");
    assert_eq!(detail["actions"][0]["target"], "nginx.service");
}

#[tokio::test]
async fn marks_failed_actions_in_a_session() {
    let mut fixture = fixture();
    fixture.state.system = Arc::new(MockSystem {
        action_error: Some("unit is masked".to_string()),
        ..Default::default()
    });

    let (status, _, _) = post(&fixture, "/api/services/nginx.service/start", None).await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);

    let (_, _, body) = get(&fixture, "/api/sessions").await;
    let value = json(&body);
    let app = value["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|session| session["kind"] == "app")
        .expect("app session");
    assert_eq!(app["status"], "failed");
    assert_eq!(app["action_count"], 1);
}

#[tokio::test]
async fn lists_login_sessions_with_logs_and_history() {
    let fixture = fixture();

    let (status, _, body) = get(&fixture, "/api/sessions").await;
    assert_eq!(status, StatusCode::OK);
    let value = json(&body);
    let login = value["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|session| session["kind"] == "login")
        .expect("login session");
    assert_eq!(login["id"], "login-2");
    assert_eq!(login["user"], "oliver");
    assert_eq!(login["source"], "console");

    let (status, _, detail) = get(&fixture, "/api/sessions/login-2?lines=50").await;
    assert_eq!(status, StatusCode::OK);
    let detail = json(&detail);
    assert_eq!(detail["logs"][0], "2026-01-01 session line");
    assert_eq!(detail["commands"][0]["command"], "nixos-rebuild switch");
    assert_eq!(detail["commands"][0]["status"], "ok");
    assert_eq!(detail["commands"][0]["duration_ms"], 1234);
    assert_eq!(detail["commands"][0]["exit_code"], 0);
    assert_eq!(detail["commands"][0]["cwd"], "/etc/nixos");
    assert_eq!(detail["commands"][0]["source"], "log");
    assert_eq!(detail["action_count"], 1);
}

#[tokio::test]
async fn unknown_sessions_return_not_found() {
    let fixture = fixture();
    let (status, _, body) = get(&fixture, "/api/sessions/app-does-not-exist").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json(&body)["error"], "session not found");
}

#[tokio::test]
async fn sessions_endpoint_requires_a_token() {
    let fixture = fixture();
    let (status, _, _) = send(
        build_router(fixture.state.clone()),
        Method::GET,
        "/api/sessions",
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn themes_catalog_lists_profiles_and_gtk_themes() {
    let fixture = fixture();
    let (status, _, body) = get(&fixture, "/api/themes").await;
    assert_eq!(status, StatusCode::OK);
    let value = json(&body);
    assert_eq!(value["current"]["profile"], "xfce");
    assert_eq!(value["profiles"].as_array().unwrap().len(), 5);
    assert_eq!(value["gtkThemes"].as_array().unwrap().len(), 2);
    assert_eq!(value["profiles"][1]["screenshot"], "desktop-rice");
}

#[tokio::test]
async fn applying_a_theme_writes_selection_and_starts_a_rebuild() {
    let directory = tempfile::tempdir().unwrap();
    let mut fixture = fixture();
    fixture.state.config.nixos_dir = directory.path().join("nixos");
    fixture.state.config.theme_file = directory.path().join("theme.json");
    std::fs::create_dir_all(&fixture.state.config.nixos_dir).unwrap();

    let (status, _, body) = post(
        &fixture,
        "/api/themes/apply",
        Some(r#"{"profile":"plasma","gtkTheme":"whitesur"}"#),
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    let value = json(&body);
    assert_eq!(value["theme"]["profile"], "plasma");
    assert_eq!(value["theme"]["gtkTheme"], "whitesur");
    assert_eq!(value["job"]["status"], "running");

    let started = fixture.jobs.started();
    assert_eq!(started.len(), 1);
    assert_eq!(started[0].program, "nixos-rebuild");
    assert_eq!(started[0].args, vec!["switch".to_string()]);

    let selected =
        std::fs::read_to_string(directory.path().join("nixos/desktop/selected.nix")).unwrap();
    assert!(selected.contains("myDesktop.profile = lib.mkForce \"plasma\";"));
    assert!(selected.contains("myDesktop.gtkTheme = lib.mkForce \"whitesur\";"));
}

#[tokio::test]
async fn theme_apply_validates_and_respects_allow_rebuild() {
    let directory = tempfile::tempdir().unwrap();
    let mut fixture = fixture();
    fixture.state.config.nixos_dir = directory.path().join("nixos");
    fixture.state.config.theme_file = directory.path().join("theme.json");

    let (status, _, body) = post(
        &fixture,
        "/api/themes/apply",
        Some(r#"{"profile":"windows"}"#),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(json(&body)["error"]
        .as_str()
        .unwrap()
        .contains("unknown desktop profile"));

    fixture.state.config.allow_rebuild = false;
    let (status, _, body) = post(
        &fixture,
        "/api/themes/apply",
        Some(r#"{"profile":"plasma"}"#),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(
        json(&body)["error"],
        "theme changes are disabled on this server"
    );
}

#[tokio::test]
async fn rdp_reset_endpoint_runs_cleanup() {
    let fixture = fixture();

    let (status, _, body) = post(&fixture, "/api/rdp/reset", Some(r#"{"force":true}"#)).await;
    assert_eq!(status, StatusCode::OK);
    let value = json(&body);
    assert_eq!(value["status"], "ok");
    assert_eq!(value["force"], true);
    assert_eq!(value["output"], "reset complete");

    let (status, _, _) = post(&fixture, "/api/rdp/reset", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(fixture.rdp.calls(), vec![true, true]);
}

#[tokio::test]
async fn resource_history_is_returned() {
    let fixture = fixture();
    let (status, _, body) = get(
        &fixture,
        "/api/resources/history?kind=services&minutes=15&metric=cpu&top=6",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let value = json(&body);
    assert_eq!(value["kind"], "services");
    assert_eq!(value["series"][0]["name"], "nixos-control");
    assert_eq!(value["series"][0]["points"].as_array().unwrap().len(), 2);
    assert_eq!(value["series"][0]["points"][1]["cpu_percent"], 20.0);
    assert_eq!(value["totals"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn resource_history_validates_parameters() {
    let fixture = fixture();
    let (status, _, body) = get(&fixture, "/api/resources/history?kind=processes").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        json(&body)["error"],
        "kind must be services, apps or sandboxes"
    );

    let (status, _, body) = get(&fixture, "/api/resources/history?metric=nope").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        json(&body)["error"],
        "metric must be cpu, memory, read, write, rx or tx"
    );
}

#[tokio::test]
async fn resource_history_accepts_network_metrics() {
    let fixture = fixture();
    let (status, _, body) = get(
        &fixture,
        "/api/resources/history?kind=apps&minutes=15&metric=rx&top=6",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json(&body)["kind"], "apps");
}

#[tokio::test]
async fn mail_relay_dashboard_reports_queue_events_and_analysis() {
    let fixture = fixture();
    let (status, _, body) = get(&fixture, "/api/mail-relay?hours=6").await;
    assert_eq!(status, StatusCode::OK);
    let value = json(&body);
    assert_eq!(value["available"], true);
    assert_eq!(value["window_hours"], 6);
    assert_eq!(value["service_state"], "active");
    assert_eq!(value["relayhost"], "[smtp.strato.de]:587");
    assert_eq!(value["summary"]["queued"], 1);
    assert_eq!(value["summary"]["sent"], 2);
    assert_eq!(value["queue"][0]["queue_id"], "ABC123DEF456");
    assert_eq!(
        value["queue"][0]["recipients"][0]["delay_reason"],
        "Connection timed out"
    );
    assert_eq!(value["analysis"]["insights"][0]["tone"], "warn");
    assert_eq!(value["analysis"]["hourly"][0]["sent"], 1);

    let (status, _, body) = get(&fixture, "/api/mail-relay?hours=999").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json(&body)["window_hours"], 168);
}
