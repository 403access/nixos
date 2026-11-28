import SwiftUI

enum AppTab: Hashable {
    case dashboard
    case sessions
    case services
    case sandboxes
    case more
}

struct RootView: View {
    @EnvironmentObject private var app: AppState
    @State private var selection = LaunchConfiguration.tab
    @State private var morePath = LaunchConfiguration.morePath

    var body: some View {
        Group {
            if app.isConfigured {
                TabView(selection: $selection) {
                    DashboardView(selection: $selection)
                        .tabItem { Label("Dashboard", systemImage: "gauge") }
                        .tag(AppTab.dashboard)

                    SessionsView()
                        .tabItem { Label("Sessions", systemImage: "clock.arrow.circlepath") }
                        .tag(AppTab.sessions)

                    ServicesView()
                        .tabItem { Label("Services", systemImage: "gearshape.2") }
                        .tag(AppTab.services)

                    SandboxesView()
                        .tabItem { Label("Sandboxes", systemImage: "shippingbox") }
                        .tag(AppTab.sandboxes)

                    MoreView(path: $morePath)
                        .tabItem { Label("More", systemImage: "ellipsis") }
                        .tag(AppTab.more)
                }
                .task {
                    if app.status == nil {
                        await app.refreshStatus()
                    }
                }
            } else {
                SetupView()
            }
        }
    }
}

/// Simulator launch configuration used by `vm/vm.sh ios`.
private enum LaunchConfiguration {
    static let tab: AppTab = {
        #if DEBUG
        switch ProcessInfo.processInfo.environment["NIXOS_CONTROL_TAB"] {
        case "sessions":
            return .sessions
        case "services":
            return .services
        case "sandboxes":
            return .sandboxes
        case "more", "network", "storage", "system", "settings":
            return .more
        default:
            break
        }
        #endif
        return .dashboard
    }()

    static let morePath: [MoreDestination] = {
        #if DEBUG
        switch ProcessInfo.processInfo.environment["NIXOS_CONTROL_TAB"] {
        case "network":
            return [.network]
        case "storage":
            return [.storage]
        case "system":
            return [.system]
        case "settings":
            return [.settings]
        default:
            break
        }
        #endif
        return []
    }()
}
