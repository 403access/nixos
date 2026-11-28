use std::collections::HashMap;
use std::net::IpAddr;

use nix::ifaddrs::getifaddrs;
use nix::net::if_::InterfaceFlags;

/// Per-interface addresses with their prefix length, for the network topology
/// page. Loopback and link-local addresses are included because they are part
/// of the host's network architecture.
pub fn collect_interface_addresses() -> HashMap<String, Vec<String>> {
    let mut addresses: HashMap<String, Vec<String>> = HashMap::new();
    let Ok(interfaces) = getifaddrs() else {
        return addresses;
    };

    for interface in interfaces {
        let Some(address) = interface.address else {
            continue;
        };

        let entry = if let Some(inet) = address.as_sockaddr_in() {
            let prefix = interface
                .netmask
                .as_ref()
                .and_then(|mask| mask.as_sockaddr_in())
                .map(|mask| u32::from(mask.ip()).count_ones())
                .unwrap_or(32);
            Some((IpAddr::V4(inet.ip()), prefix))
        } else {
            interface
                .netmask
                .as_ref()
                .and_then(|mask| mask.as_sockaddr_in6())
                .and_then(|_| address.as_sockaddr_in6())
                .map(|inet| {
                    let prefix = interface
                        .netmask
                        .as_ref()
                        .and_then(|mask| mask.as_sockaddr_in6())
                        .map(|mask| u128::from(mask.ip()).count_ones())
                        .unwrap_or(128);
                    (IpAddr::V6(inet.ip()), prefix)
                })
        };

        if let Some((ip, prefix)) = entry {
            addresses
                .entry(interface.interface_name)
                .or_default()
                .push(format!("{ip}/{prefix}"));
        }
    }

    for values in addresses.values_mut() {
        values.sort_by(|left, right| {
            let left_ipv6 = left.contains(':');
            let right_ipv6 = right.contains(':');
            match left_ipv6.cmp(&right_ipv6) {
                std::cmp::Ordering::Equal => left.cmp(right),
                other => other,
            }
        });
        values.dedup();
    }

    addresses
}

/// Enumerate non-loopback, non-link-local addresses on interfaces that are up.
/// IPv4 addresses are sorted before IPv6 addresses, matching the Go server.
pub fn collect_addresses() -> Vec<String> {
    let mut addresses = Vec::new();
    let Ok(interfaces) = getifaddrs() else {
        return addresses;
    };

    for interface in interfaces {
        if !interface.flags.contains(InterfaceFlags::IFF_UP)
            || interface.flags.contains(InterfaceFlags::IFF_LOOPBACK)
        {
            continue;
        }

        let Some(address) = interface.address else {
            continue;
        };

        let ip: Option<IpAddr> = if let Some(inet) = address.as_sockaddr_in() {
            Some(IpAddr::V4(inet.ip()))
        } else {
            address.as_sockaddr_in6().map(|inet| IpAddr::V6(inet.ip()))
        };

        let Some(ip) = ip else {
            continue;
        };
        if ip.is_loopback() {
            continue;
        }
        let link_local = match ip {
            IpAddr::V4(ipv4) => ipv4.is_link_local(),
            IpAddr::V6(ipv6) => ipv6.is_unicast_link_local(),
        };
        if link_local {
            continue;
        }
        addresses.push(ip.to_string());
    }

    addresses.sort_by(|left, right| {
        let left_ipv6 = left.contains(':');
        let right_ipv6 = right.contains(':');
        match left_ipv6.cmp(&right_ipv6) {
            std::cmp::Ordering::Equal => left.cmp(right),
            other => other,
        }
    });
    addresses
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collected_addresses_have_no_loopback_or_link_local_entries() {
        for address in collect_addresses() {
            let ip: IpAddr = address.parse().expect("valid IP string");
            assert!(!ip.is_loopback());
            match ip {
                IpAddr::V4(ipv4) => assert!(!ipv4.is_link_local()),
                IpAddr::V6(ipv6) => assert!(!ipv6.is_unicast_link_local()),
            }
        }
    }
}
