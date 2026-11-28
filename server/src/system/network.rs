use std::collections::HashMap;
use std::fs;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::path::Path;

use chrono::{SecondsFormat, Utc};

use crate::commands::CommandRunner;
use crate::models::{NetworkInterface, NetworkRoute, NetworkTopology};

use super::{addresses, tailscale, SystemPaths};

/// Collect the host network architecture. Interfaces are read from sysfs,
/// routes from `/proc`, DNS from `resolv.conf` and Tailscale from its CLI.
pub fn collect_network(runner: &dyn CommandRunner, paths: &SystemPaths) -> NetworkTopology {
    let address_map = addresses::collect_interface_addresses();
    collect_network_with(runner, paths, &address_map)
}

/// Same as [`collect_network`] with injected interface addresses so the parser
/// can be tested without depending on the machine running the tests.
pub fn collect_network_with(
    runner: &dyn CommandRunner,
    paths: &SystemPaths,
    address_map: &HashMap<String, Vec<String>>,
) -> NetworkTopology {
    let interfaces = collect_interfaces(&paths.sys_dir, address_map);
    let mut routes = collect_routes(&paths.proc_dir);
    routes.sort_by(|left, right| {
        left.default
            .cmp(&right.default)
            .reverse()
            .then_with(|| left.family.cmp(&right.family))
            .then_with(|| left.metric.cmp(&right.metric))
            .then_with(|| left.destination.cmp(&right.destination))
    });
    let (gateway, gateway_interface) = default_route(&routes);
    let (dns_servers, dns_search) = collect_dns(&paths.etc_dir, &paths.run_dir);

    NetworkTopology {
        hostname: gethostname::gethostname().to_string_lossy().to_string(),
        generated_at: Utc::now().to_rfc3339_opts(SecondsFormat::Secs, true),
        gateway,
        gateway_interface,
        dns_servers,
        dns_search,
        interfaces,
        routes,
        tailscale: Some(tailscale::collect_tailscale(runner)),
        sandboxes: Vec::new(),
    }
}

fn collect_interfaces(
    sys_dir: &Path,
    address_map: &HashMap<String, Vec<String>>,
) -> Vec<NetworkInterface> {
    let net_dir = sys_dir.join("class/net");
    let Ok(entries) = fs::read_dir(&net_dir) else {
        return Vec::new();
    };

    let mut interfaces = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let path = net_dir.join(&name);
        if !path.is_dir() {
            continue;
        }

        let interface_type = read_trim(&path.join("type")).parse::<i32>().unwrap_or(0);
        let kind = classify(&name, &path, interface_type);
        let mut state = {
            let value = read_trim(&path.join("operstate"));
            if value.is_empty() {
                "unknown".to_string()
            } else {
                value
            }
        };
        if kind == "loopback" && state == "unknown" {
            state = "up".to_string();
        }

        let mac = read_trim(&path.join("address"));
        let mac = if mac.is_empty() || mac == "00:00:00:00:00:00" {
            None
        } else {
            Some(mac)
        };

        let mtu = read_trim(&path.join("mtu")).parse::<u32>().ok();
        let speed_mbps = read_trim(&path.join("speed"))
            .parse::<i64>()
            .ok()
            .and_then(|value| if value > 0 { Some(value as u64) } else { None });
        let rx_bytes = read_trim(&path.join("statistics/rx_bytes"))
            .parse::<u64>()
            .unwrap_or(0);
        let tx_bytes = read_trim(&path.join("statistics/tx_bytes"))
            .parse::<u64>()
            .unwrap_or(0);

        interfaces.push(NetworkInterface {
            name: name.clone(),
            kind,
            state,
            mac,
            mtu,
            addresses: address_map.get(&name).cloned().unwrap_or_default(),
            master: read_master(&path),
            virtual_: !path.join("device").exists(),
            speed_mbps,
            rx_bytes,
            tx_bytes,
            sandbox: None,
        });
    }

    interfaces.sort_by(|left, right| {
        interface_rank(&left.kind)
            .cmp(&interface_rank(&right.kind))
            .then_with(|| left.name.cmp(&right.name))
    });
    interfaces
}

fn classify(name: &str, path: &Path, interface_type: i32) -> String {
    if name == "lo" || interface_type == 772 {
        return "loopback".to_string();
    }
    if path.join("bridge").exists() {
        return "bridge".to_string();
    }
    if path.join("bonding").exists() {
        return "bond".to_string();
    }
    if path.join("wireless").exists() {
        return "wifi".to_string();
    }
    if name.starts_with("wg") {
        return "wireguard".to_string();
    }
    if name.starts_with("tailscale") || name.starts_with("tun") || name.starts_with("tap") {
        return "vpn".to_string();
    }
    if name.starts_with("veth") {
        return "veth".to_string();
    }
    let uevent = fs::read_to_string(path.join("uevent")).unwrap_or_default();
    if uevent.contains("DEVTYPE=vlan") || name.contains('.') {
        return "vlan".to_string();
    }
    if path.join("device").exists() {
        return if interface_type == 1 {
            "ethernet".to_string()
        } else {
            "other".to_string()
        };
    }
    "virtual".to_string()
}

fn interface_rank(kind: &str) -> u8 {
    match kind {
        "wifi" | "ethernet" => 0,
        "bridge" => 1,
        "bond" => 2,
        "vlan" => 3,
        "wireguard" | "vpn" => 4,
        "veth" => 5,
        "virtual" => 6,
        "loopback" => 7,
        _ => 8,
    }
}

fn read_master(path: &Path) -> Option<String> {
    fs::read_link(path.join("master")).ok().and_then(|target| {
        target
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
    })
}

fn read_trim(path: &Path) -> String {
    fs::read_to_string(path)
        .map(|value| value.trim().to_string())
        .unwrap_or_default()
}

fn collect_routes(proc_dir: &Path) -> Vec<NetworkRoute> {
    let mut routes = parse_ipv4_routes(&read_trim(&proc_dir.join("net/route")));
    routes.extend(parse_ipv6_routes(&read_trim(
        &proc_dir.join("net/ipv6_route"),
    )));
    routes
}

fn parse_ipv4_routes(content: &str) -> Vec<NetworkRoute> {
    let mut routes = Vec::new();
    for line in content.lines().skip(1) {
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.len() < 11 {
            continue;
        }
        let flags = u32::from_str_radix(fields[3], 16).unwrap_or(0);
        if flags & 0x1 == 0 {
            // RTF_UP
            continue;
        }
        let Some(destination) = parse_hex_ipv4(fields[1]) else {
            continue;
        };
        let Some(gateway) = parse_hex_ipv4(fields[2]) else {
            continue;
        };
        let Some(mask) = parse_hex_ipv4(fields[7]) else {
            continue;
        };
        let prefix = u32::from(mask).count_ones();
        let network = Ipv4Addr::from(u32::from(destination) & u32::from(mask));
        let default = prefix == 0 && network.is_unspecified();
        routes.push(NetworkRoute {
            destination: format!("{network}/{prefix}"),
            gateway: if gateway.is_unspecified() {
                None
            } else {
                Some(gateway.to_string())
            },
            interface: fields[0].to_string(),
            metric: fields[6].parse::<u32>().ok(),
            family: "ipv4".to_string(),
            default,
        });
    }
    routes
}

fn parse_ipv6_routes(content: &str) -> Vec<NetworkRoute> {
    let mut routes = Vec::new();
    for line in content.lines() {
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.len() < 10 {
            continue;
        }
        let flags = u32::from_str_radix(fields[8], 16).unwrap_or(0);
        if flags & 0x1 == 0 {
            // RTF_UP
            continue;
        }
        let Some(destination) = parse_hex_ipv6(fields[0]) else {
            continue;
        };
        let Some(gateway) = parse_hex_ipv6(fields[4]) else {
            continue;
        };
        let prefix = u8::from_str_radix(fields[1], 16).unwrap_or(0);
        let default = prefix == 0 && destination.is_unspecified();
        routes.push(NetworkRoute {
            destination: format!("{destination}/{prefix}"),
            gateway: if gateway.is_unspecified() {
                None
            } else {
                Some(gateway.to_string())
            },
            interface: fields[9].to_string(),
            metric: u32::from_str_radix(fields[5], 16).ok(),
            family: "ipv6".to_string(),
            default,
        });
    }
    routes
}

fn parse_hex_ipv4(value: &str) -> Option<Ipv4Addr> {
    let raw = u32::from_str_radix(value, 16).ok()?;
    Some(Ipv4Addr::from(raw.to_le_bytes()))
}

fn parse_hex_ipv6(value: &str) -> Option<Ipv6Addr> {
    let raw = u128::from_str_radix(value, 16).ok()?;
    Some(Ipv6Addr::from(raw.to_be_bytes()))
}

fn default_route(routes: &[NetworkRoute]) -> (Option<String>, Option<String>) {
    let mut defaults: Vec<&NetworkRoute> = routes.iter().filter(|route| route.default).collect();
    defaults.sort_by_key(|route| route.metric.unwrap_or(u32::MAX));
    match defaults.first() {
        Some(route) => (route.gateway.clone(), Some(route.interface.clone())),
        None => (None, None),
    }
}

fn collect_dns(etc_dir: &Path, run_dir: &Path) -> (Vec<String>, Vec<String>) {
    let candidates = [
        etc_dir.join("resolv.conf"),
        run_dir.join("systemd/resolve/resolv.conf"),
        run_dir.join("NetworkManager/resolv.conf"),
    ];

    let mut fallback = (Vec::new(), Vec::new());
    for path in candidates {
        let Ok(content) = fs::read_to_string(path) else {
            continue;
        };
        let parsed = parse_resolv_conf(&content);
        if fallback.0.is_empty() {
            fallback = parsed.clone();
        }
        if !parsed.0.is_empty() && !parsed.0.iter().all(|server| is_stub_resolver(server)) {
            return parsed;
        }
    }
    fallback
}

fn is_stub_resolver(server: &str) -> bool {
    matches!(server, "127.0.0.53" | "127.0.0.1" | "::1")
}

fn parse_resolv_conf(content: &str) -> (Vec<String>, Vec<String>) {
    let mut servers = Vec::new();
    let mut search = Vec::new();
    for line in content.lines() {
        let line = line.split('#').next().unwrap_or("").trim();
        let Some((key, value)) = line.split_once(char::is_whitespace) else {
            continue;
        };
        match key {
            "nameserver" => {
                let server = value.trim();
                if !server.is_empty() {
                    servers.push(server.to_string());
                }
            }
            "search" | "domain" => {
                search.extend(
                    value
                        .split_whitespace()
                        .filter(|entry| {
                            !entry.is_empty() && *entry != "." && !entry.starts_with('~')
                        })
                        .map(str::to_string),
                );
            }
            _ => {}
        }
    }
    servers.sort();
    servers.dedup();
    search.dedup();
    (servers, search)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::CommandOutput;
    use std::time::Duration;

    struct QuietRunner;

    impl CommandRunner for QuietRunner {
        fn run(&self, _program: &str, _args: &[&str], _timeout: Duration) -> CommandOutput {
            CommandOutput::failure("", "not installed")
        }
        fn exists(&self, _program: &str) -> bool {
            false
        }
    }

    fn write(path: &Path, value: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, value).unwrap();
    }

    #[test]
    fn parses_ipv4_routes_and_finds_the_default_gateway() {
        let routes = parse_ipv4_routes(
            "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n\
             enp5s0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0\n\
             enp5s0\t0001A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0\n\
             lo\t0000007F\t00000000\t0001\t0\t0\t0\t000000FF\t0\t0\t0\n",
        );
        assert_eq!(routes.len(), 3);
        assert_eq!(routes[0].destination, "0.0.0.0/0");
        assert_eq!(routes[0].gateway.as_deref(), Some("192.168.1.1"));
        assert!(routes[0].default);
        assert_eq!(routes[1].destination, "192.168.1.0/24");
        assert!(!routes[1].default);
    }

    #[test]
    fn parses_ipv6_routes() {
        let routes = parse_ipv6_routes(
            "00000000000000000000000000000000 00 00000000000000000000000000000000 00 00000000000000000000000000000000 00000400 00000001 00000000 00000003 enp5s0\n\
             fd000000000000000000000000000000 08 00000000000000000000000000000000 00 00000000000000000000000000000000 00000000 00000001 00000000 00000001 enp5s0\n",
        );
        assert_eq!(routes.len(), 2);
        assert!(routes[0].default);
        assert_eq!(routes[0].destination, "::/0");
        assert_eq!(routes[0].interface, "enp5s0");
        assert_eq!(routes[1].destination, "fd00::/8");
    }

    #[test]
    fn parses_resolv_conf() {
        let (servers, search) = parse_resolv_conf(
            "# comment\nnameserver 192.168.178.1\nnameserver 1.1.1.1 # public\nsearch lan.example tailnet.ts.net\n",
        );
        assert_eq!(servers, vec!["1.1.1.1", "192.168.178.1"]);
        assert_eq!(search, vec!["lan.example", "tailnet.ts.net"]);
    }

    #[test]
    fn classifies_and_orders_interfaces_from_a_sysfs_fixture() {
        let directory = tempfile::tempdir().unwrap();
        let sys = directory.path().join("sys");
        let net = sys.join("class/net");

        let physical = net.join("enp5s0");
        fs::create_dir_all(physical.join("device")).unwrap();
        write(&physical.join("type"), "1\n");
        write(&physical.join("operstate"), "up\n");
        write(&physical.join("address"), "aa:bb:cc:dd:ee:ff\n");
        write(&physical.join("mtu"), "1500\n");
        write(&physical.join("speed"), "1000\n");
        write(&physical.join("statistics/rx_bytes"), "10\n");
        write(&physical.join("statistics/tx_bytes"), "20\n");

        let bridge = net.join("br0");
        fs::create_dir_all(bridge.join("bridge")).unwrap();
        write(&bridge.join("type"), "1\n");
        write(&bridge.join("operstate"), "up\n");

        let veth = net.join("veth9");
        fs::create_dir_all(&veth).unwrap();
        write(&veth.join("type"), "1\n");
        write(&veth.join("operstate"), "up\n");
        std::os::unix::fs::symlink("../../br0", veth.join("master")).unwrap();

        let loopback = net.join("lo");
        fs::create_dir_all(&loopback).unwrap();
        write(&loopback.join("type"), "772\n");
        write(&loopback.join("operstate"), "unknown\n");

        let mut addresses = HashMap::new();
        addresses.insert(
            "enp5s0".to_string(),
            vec!["192.168.178.10/24".to_string(), "fe80::1/64".to_string()],
        );
        addresses.insert("br0".to_string(), vec!["10.0.0.1/24".to_string()]);

        let interfaces = collect_interfaces(&sys, &addresses);
        let names: Vec<&str> = interfaces.iter().map(|iface| iface.name.as_str()).collect();
        assert_eq!(names, vec!["enp5s0", "br0", "veth9", "lo"]);
        assert_eq!(interfaces[0].kind, "ethernet");
        assert!(!interfaces[0].virtual_);
        assert_eq!(interfaces[0].speed_mbps, Some(1000));
        assert_eq!(interfaces[0].addresses.len(), 2);
        assert_eq!(interfaces[1].kind, "bridge");
        assert!(interfaces[1].virtual_);
        assert_eq!(interfaces[2].kind, "veth");
        assert_eq!(interfaces[2].master.as_deref(), Some("br0"));
        assert_eq!(interfaces[3].kind, "loopback");
    }

    #[test]
    fn collects_a_topology_from_fixture_paths() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let paths = SystemPaths {
            proc_dir: root.join("proc"),
            sys_dir: root.join("sys"),
            etc_dir: root.join("etc"),
            run_dir: root.join("run"),
            nix_profiles: root.join("nix/var/nix/profiles"),
        };
        write(&paths.proc_dir.join("net/route"), "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\nenp5s0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0\n");
        write(
            &paths.etc_dir.join("resolv.conf"),
            "nameserver 1.1.1.1\nsearch lan\n",
        );
        write(&paths.sys_dir.join("class/net/enp5s0/operstate"), "up\n");

        let mut addresses = HashMap::new();
        addresses.insert("enp5s0".to_string(), vec!["192.168.1.10/24".to_string()]);
        let topology = collect_network_with(&QuietRunner, &paths, &addresses);
        assert_eq!(topology.gateway.as_deref(), Some("192.168.1.1"));
        assert_eq!(topology.gateway_interface.as_deref(), Some("enp5s0"));
        assert_eq!(topology.dns_servers, vec!["1.1.1.1"]);
        assert_eq!(topology.dns_search, vec!["lan"]);
        assert_eq!(topology.interfaces.len(), 1);
        assert_eq!(topology.routes.len(), 1);
        assert!(topology.sandboxes.is_empty());
    }
}
