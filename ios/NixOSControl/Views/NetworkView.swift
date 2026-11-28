import SwiftUI

/// Host network architecture: uplink, interfaces, routes, VPN and the
/// point-to-point links to agent sandboxes.
struct NetworkView: View {
    @EnvironmentObject private var app: AppState

    var body: some View {
        Group {
            if let topology = app.network {
                ScrollView {
                    VStack(spacing: 16) {
                        if let error = app.lastError {
                            ErrorBanner(message: error)
                        }

                        pathCard(topology)
                        interfacesCard(topology)
                        sandboxesCard(topology)
                        routesCard(topology)
                        tailscaleCard(topology)
                    }
                    .padding(16)
                }
            } else if app.isLoadingNetwork {
                ProgressView("Mapping the host network…")
            } else {
                ContentUnavailableView(
                    "No network data",
                    systemImage: "network",
                    description: Text("Pull to refresh or check the connection.")
                )
            }
        }
        .appBackground()
        .navigationTitle("Network")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Task { await app.loadNetwork() }
                } label: {
                    if app.isLoadingNetwork {
                        ProgressView()
                    } else {
                        Image(systemName: "arrow.clockwise")
                    }
                }
                .disabled(app.isLoadingNetwork)
            }
        }
        .refreshable {
            await app.loadNetwork()
        }
        .task {
            if app.network == nil {
                await app.loadNetwork()
            }
        }
    }

    private func pathCard(_ topology: NetworkTopology) -> some View {
        Card("Path to the internet", systemImage: "network") {
            VStack(spacing: 4) {
                topologyNode(
                    icon: "cloud",
                    title: "Internet",
                    caption: "WAN / uplink",
                    tint: Theme.textMuted
                )
                flowArrow
                topologyNode(
                    icon: "point.3.connected.trianglepath.dotted",
                    title: topology.gateway ?? "No default route",
                    caption: topology.gatewayInterface.map { "via \($0)" }
                        ?? "directly attached",
                    tint: Theme.accent
                )
                flowArrow
                topologyNode(
                    icon: "server.rack",
                    title: topology.hostname,
                    caption: primaryAddresses(topology).joined(separator: " · "),
                    tint: Theme.success
                )
            }

            InfoRow(
                label: "DNS",
                value: topology.dnsServers.isEmpty
                    ? "not reported"
                    : topology.dnsServers.joined(separator: ", "),
                monospaced: true
            )
            if !topology.dnsSearch.isEmpty {
                InfoRow(
                    label: "Search",
                    value: topology.dnsSearch.joined(separator: ", ")
                )
            }
            InfoRow(
                label: "Tailscale",
                value: tailscaleLabel(topology)
            )
        }
    }

    private func interfacesCard(_ topology: NetworkTopology) -> some View {
        Card("Interfaces", systemImage: "network") {
            if topology.interfaces.isEmpty {
                Text("No interfaces reported.")
                    .font(.subheadline)
                    .foregroundStyle(Theme.textSecondary)
            } else {
                ForEach(topology.interfaces) { interface in
                    interfaceRow(interface)
                    if interface.id != topology.interfaces.last?.id {
                        Divider()
                    }
                }
            }
        }
    }

    private func sandboxesCard(_ topology: NetworkTopology) -> some View {
        Card("Sandbox links", systemImage: "shippingbox") {
            if topology.sandboxes.isEmpty {
                Text("No sandbox network namespaces are defined on this host.")
                    .font(.subheadline)
                    .foregroundStyle(Theme.textSecondary)
            } else {
                ForEach(topology.sandboxes) { sandbox in
                    sandboxRow(sandbox)
                    if sandbox.id != topology.sandboxes.last?.id {
                        Divider()
                    }
                }
            }
        }
    }

    private func routesCard(_ topology: NetworkTopology) -> some View {
        Card("Routing table", systemImage: "arrow.triangle.branch") {
            if topology.routes.isEmpty {
                Text("No routes reported.")
                    .font(.subheadline)
                    .foregroundStyle(Theme.textSecondary)
            } else {
                ForEach(topology.routes) { route in
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        VStack(alignment: .leading, spacing: 3) {
                            HStack(spacing: 6) {
                                Text(route.destination)
                                    .font(.system(.caption, design: .monospaced))
                                    .foregroundStyle(Theme.textPrimary)
                                if route.isDefault {
                                    StatusBadge(text: "default", tint: Theme.accent)
                                }
                            }
                            Text(route.family)
                                .font(.caption2)
                                .foregroundStyle(Theme.textMuted)
                        }
                        Spacer(minLength: 8)
                        VStack(alignment: .trailing, spacing: 3) {
                            Text(route.gateway ?? "on-link")
                                .font(.system(.caption, design: .monospaced))
                                .foregroundStyle(Theme.textSecondary)
                            Text(route.interface)
                                .font(.caption2)
                                .foregroundStyle(Theme.textMuted)
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func tailscaleCard(_ topology: NetworkTopology) -> some View {
        if let tailscale = topology.tailscale {
            Card("Tailscale", systemImage: "lock.shield") {
                InfoRow(
                    label: "Status",
                    value: tailscale.connected ? "connected" : tailscale.state
                )
                InfoRow(label: "Hostname", value: tailscale.hostname)
                InfoRow(label: "DNS name", value: tailscale.dnsName.isEmpty ? "—" : tailscale.dnsName)
                InfoRow(
                    label: "Addresses",
                    value: tailscale.ips.isEmpty ? "—" : tailscale.ips.joined(separator: ", "),
                    monospaced: true
                )
            }
        }
    }

    private func topologyNode(
        icon: String,
        title: String,
        caption: String,
        tint: Color
    ) -> some View {
        HStack(spacing: 12) {
            Image(systemName: icon)
                .font(.headline)
                .foregroundStyle(tint)
                .frame(width: 36, height: 36)
                .background(tint.opacity(0.12), in: RoundedRectangle(cornerRadius: 10, style: .continuous))

            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.subheadline.bold())
                    .foregroundStyle(Theme.textPrimary)
                Text(caption)
                    .font(.caption2)
                    .foregroundStyle(Theme.textMuted)
                    .lineLimit(2)
            }
            Spacer(minLength: 0)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.raised.opacity(0.5), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(Theme.border, lineWidth: 1)
        )
    }

    private var flowArrow: some View {
        Image(systemName: "arrow.down")
            .font(.caption2)
            .foregroundStyle(Theme.textMuted)
            .frame(height: 14)
    }

    private func interfaceRow(_ interface: NetworkInterfaceInfo) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Image(systemName: interface.icon)
                    .font(.caption)
                    .foregroundStyle(interface.isUp ? Theme.accent : Theme.textMuted)
                Text(interface.name)
                    .font(.subheadline.bold())
                    .foregroundStyle(Theme.textPrimary)
                Spacer(minLength: 8)
                StatusBadge(
                    text: interface.state,
                    tint: interface.isUp ? Theme.success : Theme.textMuted
                )
            }

            Text(interfaceSummary(interface))
                .font(.caption2)
                .foregroundStyle(Theme.textMuted)

            if !interface.addresses.isEmpty {
                Text(interface.addresses.joined(separator: "  "))
                    .font(.system(.caption2, design: .monospaced))
                    .foregroundStyle(Theme.textSecondary)
            }

            HStack(spacing: 10) {
                if let mac = interface.mac {
                    Text(mac)
                }
                if let mtu = interface.mtu {
                    Text("MTU \(mtu)")
                }
                if let speed = interface.speedMbps {
                    Text("\(speed) Mb/s")
                }
                Spacer(minLength: 8)
                if let sandbox = interface.sandbox {
                    StatusBadge(text: "sandbox \(sandbox)", tint: Theme.accent)
                }
            }
            .font(.caption2)
            .foregroundStyle(Theme.textMuted)
        }
        .opacity(interface.isUp ? 1 : 0.6)
    }

    private func interfaceSummary(_ interface: NetworkInterfaceInfo) -> String {
        var parts = [interface.kindLabel]
        if interface.kind != "virtual" {
            parts.append(interface.virtual ? "virtual" : "physical")
        }
        if let master = interface.master {
            parts.append("master \(master)")
        }
        return parts.joined(separator: " · ")
    }

    private func sandboxRow(_ sandbox: NetworkSandbox) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Image(systemName: "shippingbox")
                    .font(.caption)
                    .foregroundStyle(sandbox.running ? Theme.accent : Theme.textMuted)
                Text(sandbox.name)
                    .font(.subheadline.bold())
                    .foregroundStyle(Theme.textPrimary)
                Spacer(minLength: 8)
                StatusBadge(
                    text: sandbox.status,
                    tint: sandbox.running ? Theme.success : Theme.textMuted
                )
            }

            HStack(spacing: 8) {
                Text(sandbox.veth)
                Image(systemName: "arrow.right")
                Text(sandbox.guestIp)
            }
            .font(.system(.caption2, design: .monospaced))
            .foregroundStyle(Theme.textSecondary)

            HStack(spacing: 12) {
                Text("host \(sandbox.hostIp)")
                Text(sandbox.namespace)
                Text(sandbox.networkLabel)
                Spacer(minLength: 0)
            }
            .font(.caption2)
            .foregroundStyle(Theme.textMuted)

            if !sandbox.ports.isEmpty {
                Text(
                    sandbox.ports
                        .map { "\($0.address):\($0.host) → \($0.guest)" }
                        .joined(separator: "  ")
                )
                .font(.system(.caption2, design: .monospaced))
                .foregroundStyle(Theme.textMuted)
            }
        }
        .opacity(sandbox.running ? 1 : 0.6)
    }

    private func primaryAddresses(_ topology: NetworkTopology) -> [String] {
        let addresses = topology.interfaces
            .filter { $0.kind != "loopback" }
            .flatMap(\.addresses)
            .filter { !$0.hasPrefix("fe80:") && !$0.hasPrefix("::1") }
        let ipv4 = addresses.filter { !$0.contains(":") }
        return Array((ipv4.isEmpty ? addresses : ipv4).prefix(3))
    }

    private func tailscaleLabel(_ topology: NetworkTopology) -> String {
        guard let tailscale = topology.tailscale else {
            return "not installed"
        }
        if !tailscale.connected {
            return tailscale.state.isEmpty ? "offline" : tailscale.state
        }
        return tailscale.dnsName.isEmpty
            ? (tailscale.ips.first ?? "connected")
            : tailscale.dnsName
    }
}
