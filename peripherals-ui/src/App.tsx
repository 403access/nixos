import { useCallback, useEffect, useState } from "react";

import { formatTime } from "./components";
import { PanelHost } from "./panel";
import { NixOSControlProvider, useNixOSControl } from "./store";
import type { AppTab } from "./types";
import DashboardView from "./views/DashboardView";
import LogsView from "./views/LogsView";
import MailRelayView from "./views/MailRelayView";
import NetworkView from "./views/NetworkView";
import PeripheralsView from "./views/PeripheralsView";
import ResourcesView from "./views/ResourcesView";
import SandboxesView from "./views/SandboxesView";
import ServicesView from "./views/ServicesView";
import SessionsView from "./views/SessionsView";
import SettingsView from "./views/SettingsView";
import StorageView from "./views/StorageView";
import SystemView from "./views/SystemView";
import ThemesView from "./views/ThemesView";

const NAV: Array<{ id: AppTab; label: string; icon: string }> = [
  { id: "dashboard", label: "Dashboard", icon: "◈" },
  { id: "sessions", label: "Sessions", icon: "◷" },
  { id: "services", label: "Services", icon: "⚙" },
  { id: "sandboxes", label: "Sandboxes", icon: "▣" },
  { id: "mail", label: "Mail relay", icon: "✉" },
  { id: "network", label: "Network", icon: "⇄" },
  { id: "resources", label: "Resources", icon: "▥" },
  { id: "logs", label: "Logs", icon: "≣" },
  { id: "themes", label: "Themes", icon: "◑" },
  { id: "storage", label: "Storage", icon: "▤" },
  { id: "system", label: "System", icon: "⌁" },
  { id: "peripherals", label: "Peripherals", icon: "⌨" },
  { id: "settings", label: "Settings", icon: "☰" },
];

export default function App() {
  return (
    <NixOSControlProvider>
      <Shell />
    </NixOSControlProvider>
  );
}

const NAV_IDS = NAV.map((item) => item.id);

const SIDEBAR_STORAGE_KEY = "nixos-control.sidebar-collapsed";

function loadSidebarCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

// Deep links: /#peripherals opens the receiver view directly.
function tabFromHash(): AppTab | null {
  const id = window.location.hash.replace(/^#\/?/, "").split(/[?&]/)[0];
  return (NAV_IDS as string[]).includes(id) ? (id as AppTab) : null;
}

function Shell() {
  const store = useNixOSControl();
  const [tab, setTabState] = useState<AppTab>(
    () => tabFromHash() ?? (store.settings ? "dashboard" : "settings"),
  );
  const [sidebarCollapsed, setSidebarCollapsed] = useState(loadSidebarCollapsed);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        SIDEBAR_STORAGE_KEY,
        sidebarCollapsed ? "1" : "0",
      );
    } catch {
      // Ignore storage failures; the sidebar still works for this session.
    }
  }, [sidebarCollapsed]);

  const setTab = useCallback((next: AppTab) => {
    setTabState(next);
    if (window.location.hash !== `#${next}`) {
      window.history.replaceState(null, "", `#${next}`);
    }
  }, []);

  useEffect(() => {
    if (!store.settings) {
      setTab("settings");
    }
  }, [store.settings, setTab]);

  const active = NAV.find((item) => item.id === tab) ?? NAV[0];
  const connectionTone =
    store.connectionState === "online"
      ? "good"
      : store.connectionState === "connecting"
        ? "warn"
        : store.connectionState === "offline"
          ? "bad"
          : "muted";

  function refreshCurrent() {
    switch (tab) {
      case "dashboard":
        void store.refreshStatus();
        break;
      case "sessions":
        void store.loadSessions();
        break;
      case "services":
        void store.loadServices();
        break;
      case "sandboxes":
        void store.loadSandboxes();
        break;
      case "mail":
        void store.loadMailRelay();
        break;
      case "network":
        void store.loadNetwork();
        break;
      case "storage":
        void store.loadStorage();
        break;
      case "system":
        void store.refreshStatus();
        void store.loadGenerations();
        void store.loadJobs();
        break;
      case "peripherals":
        void store.loadPeripherals();
        break;
      default:
        break;
    }
  }

  return (
    <div className={`shell${sidebarCollapsed ? " sidebar-collapsed" : ""}`}>
      <aside className="sidebar" id="app-sidebar">
        <div className="sidebar-brand">
          <div className="brand-mark" aria-hidden="true">
            ◉
          </div>
          <div className="sidebar-brand-text">
            <strong>NixOS Control</strong>
            <span>web console</span>
          </div>
        </div>

        <button
          type="button"
          className="sidebar-toggle"
          aria-label={sidebarCollapsed ? "Expand navigation" : "Collapse navigation"}
          aria-expanded={!sidebarCollapsed}
          aria-controls="app-sidebar"
          title={sidebarCollapsed ? "Expand navigation" : "Collapse navigation"}
          onClick={() => setSidebarCollapsed((value) => !value)}
        >
          <span className="sidebar-toggle-icon" aria-hidden="true">
            {sidebarCollapsed ? "»" : "«"}
          </span>
          <span className="sidebar-toggle-label">Collapse</span>
        </button>

        <nav className="nav" aria-label="Sections">
          {NAV.map((item) => (
            <button
              type="button"
              key={item.id}
              className={`nav-item${item.id === tab ? " active" : ""}`}
              title={item.label}
              onClick={() => setTab(item.id)}
            >
              <span className="nav-icon" aria-hidden="true">
                {item.icon}
              </span>
              <span className="nav-label">{item.label}</span>
            </button>
          ))}
        </nav>

        <div className="sidebar-foot">
          <span className={`status-pill status-${connectionTone}`}>
            <span className="dot" aria-hidden="true" />
            <span className="status-text">{store.connectionState}</span>
          </span>
          {store.serverVersion ? <small>API {store.serverVersion}</small> : null}
          {store.lastUpdated ? <small>updated {formatTime(store.lastUpdated)}</small> : null}
        </div>
      </aside>

      <PanelHost>
        <main
          className={`main${tab === "resources" ? " resources-main" : ""}${
            tab === "services" ? " services-main" : ""
          }`}
        >
        <header className="topbar">
          <div>
            <h1>{active.label}</h1>
          </div>
          <div className="topbar-actions">
            <span className={`status-pill status-${connectionTone}`}>
              <span className="dot" aria-hidden="true" />
              {store.connectionState}
            </span>
            <button
              type="button"
              className="button ghost"
              onClick={refreshCurrent}
              disabled={!store.settings || tab === "settings"}
            >
              Refresh
            </button>
            <button
              type="button"
              className="button ghost"
              onClick={() => setTab("settings")}
            >
              Settings
            </button>
          </div>
        </header>

        {tab === "dashboard" ? <DashboardView onNavigate={setTab} /> : null}
        {tab === "sessions" ? <SessionsView /> : null}
        {tab === "services" ? <ServicesView /> : null}
        {tab === "sandboxes" ? <SandboxesView /> : null}
        {tab === "mail" ? <MailRelayView /> : null}
        {tab === "network" ? <NetworkView /> : null}
        {tab === "resources" ? <ResourcesView /> : null}
        {tab === "logs" ? <LogsView /> : null}
        {tab === "themes" ? <ThemesView /> : null}
        {tab === "storage" ? <StorageView /> : null}
        {tab === "system" ? <SystemView /> : null}
        {tab === "peripherals" ? <PeripheralsView /> : null}
        {tab === "settings" ? (
          <SettingsView onConnected={() => setTab("dashboard")} />
        ) : null}

        </main>
      </PanelHost>
    </div>
  );
}