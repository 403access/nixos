import { useEffect } from "react";

import {
  Card,
  EmptyState,
  ErrorBanner,
  Spinner,
  StatusBadge,
  formatBytes,
  formatTime,
  type Tone,
} from "../components";
import { useNixOSControl } from "../store";
import type {
  NetworkInterface,
  NetworkSandbox,
  NetworkTopology,
} from "../types";

export default function NetworkView() {
  const { network, loading, error, loadNetwork } = useNixOSControl();

  useEffect(() => {
    if (!network) {
      void loadNetwork();
    }
  }, [network, loadNetwork]);

  if (!network && loading.network) {
    return <Spinner label="Mapping the host network…" />;
  }

  if (!network) {
    return (
      <>
        {error ? <ErrorBanner message={error} /> : null}
        <EmptyState
          icon="⇄"
          title="No network data yet"
          description="Check the connection and refresh."
          action={
            <button
              type="button"
              className="button primary"
              onClick={() => void loadNetwork()}
            >
              Refresh
            </button>
          }
        />
      </>
    );
  }

  const uplink = network.interfaces.find(
    (iface) =>
      iface.name === network.gateway_interface &&
      iface.kind !== "loopback",
  );
  const primary = primaryAddresses(network);

  return (
    <div className="view-stack">
      {error ? <ErrorBanner message={error} /> : null}

      <Card
        title="Path to the internet"
        subtitle={`${network.hostname} · updated ${formatTime(
          new Date(network.generated_at),
        )}`}
      >
        <div className="topology-flow">
          <TopologyNode
            icon="☁"
            label="Internet"
            caption="WAN / uplink"
            tone="muted"
          />
          <span className="topology-arrow" aria-hidden="true">
            →
          </span>
          <TopologyNode
            icon="⌁"
            label={network.gateway ?? "No default route"}
            caption={
              network.gateway_interface
                ? `via ${network.gateway_interface}`
                : "directly attached"
            }
            tone={network.gateway ? "accent" : "muted"}
          />
          <span className="topology-arrow" aria-hidden="true">
            →
          </span>
          <TopologyNode
            icon="◉"
            label={network.hostname}
            caption={primary.join(" · ") || "no host address"}
            tone="good"
          />
        </div>

        {uplink ? (
          <div className="topology-uplink">
            <span>
              Uplink <strong>{uplink.name}</strong> · {uplink.kind}
            </span>
            <span>{uplink.addresses.join(" · ") || "no address"}</span>
          </div>
        ) : null}

        <div className="topology-meta">
          <div>
            <span>DNS</span>
            <strong>
              {network.dns_servers.length
                ? network.dns_servers.join(", ")
                : "not reported"}
            </strong>
          </div>
          {network.dns_search.length ? (
            <div>
              <span>Search domains</span>
              <strong>{network.dns_search.join(", ")}</strong>
            </div>
          ) : null}
          <div>
            <span>Tailscale</span>
            <strong>{tailscaleLabel(network)}</strong>
          </div>
        </div>
      </Card>

      <div className="two-column">
        <Card
          title="Interfaces"
          subtitle={`${network.interfaces.length} devices on the host`}
        >
          <div className="topology-interface-list">
            {network.interfaces.map((iface) => (
              <InterfaceRow key={iface.name} iface={iface} />
            ))}
          </div>
        </Card>

        <Card
          title="Sandbox links"
          subtitle={`${network.sandboxes.filter((sandbox) => sandbox.running).length} running`}
        >
          {network.sandboxes.length ? (
            <div className="topology-sandboxes">
              {network.sandboxes.map((sandbox) => (
                <SandboxRow key={sandbox.name} sandbox={sandbox} />
              ))}
            </div>
          ) : (
            <p className="muted">
              No sandbox network namespaces are defined on this host.
            </p>
          )}
        </Card>
      </div>

      <Card
        title="Routing table"
        subtitle={`${network.routes.length} kernel routes`}
      >
        {network.routes.length ? (
          <div className="topology-route-scroll">
            <table className="topology-route-table">
              <thead>
                <tr>
                  <th>Destination</th>
                  <th>Gateway</th>
                  <th>Interface</th>
                  <th>Metric</th>
                </tr>
              </thead>
              <tbody>
                {network.routes.map((route) => (
                  <tr
                    key={`${route.family}-${route.destination}-${route.interface}`}
                    className={route.default ? "default-route" : undefined}
                  >
                    <td>
                      <code>{route.destination}</code>
                      {route.default ? (
                        <span className="route-default">default</span>
                      ) : null}
                    </td>
                    <td>{route.gateway ?? "on-link"}</td>
                    <td>{route.interface}</td>
                    <td>{route.metric ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted">No routes reported.</p>
        )}
      </Card>

      <Card title="Tailscale" subtitle="VPN overlay and tailnet identity">
        {network.tailscale ? (
          <div className="topology-tailscale">
            <StatusBadge
              text={network.tailscale.connected ? "connected" : network.tailscale.state}
              tone={network.tailscale.connected ? "good" : "muted"}
            />
            <div className="info-row">
              <span>Hostname</span>
              <strong>{network.tailscale.hostname || network.hostname}</strong>
            </div>
            <div className="info-row">
              <span>DNS name</span>
              <strong>{network.tailscale.dns_name || "—"}</strong>
            </div>
            <div className="info-row">
              <span>Addresses</span>
              <strong>
                {network.tailscale.ips.length
                  ? network.tailscale.ips.join(", ")
                  : "—"}
              </strong>
            </div>
          </div>
        ) : (
          <p className="muted">Tailscale is not installed on the host.</p>
        )}
      </Card>
    </div>
  );
}

function TopologyNode({
  icon,
  label,
  caption,
  tone,
}: {
  icon: string;
  label: string;
  caption: string;
  tone: Tone;
}) {
  return (
    <div className={`topology-node topology-node-${tone}`}>
      <span className="topology-node-icon" aria-hidden="true">
        {icon}
      </span>
      <strong>{label}</strong>
      <span>{caption}</span>
    </div>
  );
}

function InterfaceRow({ iface }: { iface: NetworkInterface }) {
  return (
    <div className={`topology-interface${iface.state === "up" ? "" : " is-down"}`}>
      <div className="topology-interface-head">
        <span className="topology-interface-icon" aria-hidden="true">
          {interfaceIcon(iface.kind)}
        </span>
        <div>
          <strong>{iface.name}</strong>
          <span>
            {interfaceDescription(iface)}
          </span>
        </div>
        <StatusBadge
          text={iface.state || "unknown"}
          tone={iface.state === "up" ? "good" : "muted"}
        />
      </div>
      <div className="topology-addresses">
        {iface.addresses.length ? (
          iface.addresses.map((address) => (
            <code key={address}>{address}</code>
          ))
        ) : (
          <span className="muted">no address</span>
        )}
      </div>
      <div className="topology-interface-meta">
        {iface.mac ? <span>{iface.mac}</span> : null}
        {iface.mtu ? <span>MTU {iface.mtu}</span> : null}
        {iface.speed_mbps ? <span>{iface.speed_mbps} Mb/s</span> : null}
        <span>
          ↓ {formatBytes(iface.rx_bytes)} ↑ {formatBytes(iface.tx_bytes)}
        </span>
        {iface.sandbox ? (
          <span className="topology-sandbox-tag">sandbox {iface.sandbox}</span>
        ) : null}
      </div>
    </div>
  );
}

function SandboxRow({ sandbox }: { sandbox: NetworkSandbox }) {
  return (
    <div
      className={`topology-sandbox${sandbox.running ? "" : " is-down"}`}
    >
      <div className="topology-sandbox-head">
        <strong>{sandbox.name}</strong>
        <StatusBadge
          text={sandbox.status}
          tone={sandbox.running ? "good" : "muted"}
        />
      </div>
      <div className="topology-sandbox-link">
        <code>{sandbox.veth}</code>
        <span aria-hidden="true">→</span>
        <code>{sandbox.guest_ip}</code>
      </div>
      <div className="topology-sandbox-meta">
        <span>host {sandbox.host_ip}</span>
        <span>{sandbox.namespace}</span>
        <span>
          {sandbox.online ? (sandbox.lan ? "internet + LAN" : "internet") : "offline"}
        </span>
      </div>
      {sandbox.ports.length ? (
        <div className="topology-sandbox-ports">
          {sandbox.ports.map((port) => (
            <code key={`${port.address}-${port.host}`}>
              {port.address}:{port.host} → {port.guest}
            </code>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function primaryAddresses(network: NetworkTopology): string[] {
  const addresses = network.interfaces
    .filter((iface) => iface.kind !== "loopback")
    .flatMap((iface) => iface.addresses)
    .filter((address) => !address.startsWith("fe80:") && !address.startsWith("::1"));
  const ipv4 = addresses.filter((address) => !address.includes(":"));
  return (ipv4.length ? ipv4 : addresses).slice(0, 3);
}

function tailscaleLabel(network: NetworkTopology): string {
  const tailscale = network.tailscale;
  if (!tailscale) {
    return "not installed";
  }
  if (!tailscale.connected) {
    return tailscale.state || "offline";
  }
  return tailscale.dns_name || tailscale.ips[0] || "connected";
}

function interfaceIcon(kind: string): string {
  switch (kind) {
    case "wifi":
      return "≈";
    case "ethernet":
      return "⇄";
    case "bridge":
      return "⌁";
    case "bond":
      return "⛓";
    case "vlan":
      return "⋔";
    case "veth":
      return "⧉";
    case "wireguard":
    case "vpn":
      return "⛨";
    case "loopback":
      return "◉";
    default:
      return "◇";
  }
}

function kindLabel(kind: string): string {
  switch (kind) {
    case "wireguard":
      return "wireguard";
    case "vpn":
      return "tunnel";
    default:
      return kind;
  }
}

function interfaceDescription(iface: NetworkInterface): string {
  const parts = [kindLabel(iface.kind)];
  if (iface.kind !== "virtual") {
    parts.push(iface.virtual ? "virtual" : "physical");
  }
  if (iface.master) {
    parts.push(`master ${iface.master}`);
  }
  return parts.join(" · ");
}
