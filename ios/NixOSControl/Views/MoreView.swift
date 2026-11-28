import SwiftUI

enum MoreDestination: Hashable {
    case network
    case storage
    case system
    case settings
}

/// Secondary destinations live behind a single tab. The tab bar shows four
/// primary tabs plus More, which is also what iOS does automatically for a
/// seventh tab item; owning the list keeps every page inside one navigation
/// stack instead of stacking a second bar under the system More controller.
struct MoreView: View {
    @Binding var path: [MoreDestination]

    var body: some View {
        NavigationStack(path: $path) {
            List {
                NavigationLink(value: MoreDestination.network) {
                    Label("Network", systemImage: "network")
                }
                .listRowBackground(Theme.surface)
                .listRowSeparatorTint(Theme.border)

                NavigationLink(value: MoreDestination.storage) {
                    Label("Storage", systemImage: "internaldrive")
                }
                .listRowBackground(Theme.surface)
                .listRowSeparatorTint(Theme.border)

                NavigationLink(value: MoreDestination.system) {
                    Label("System", systemImage: "server.rack")
                }
                .listRowBackground(Theme.surface)
                .listRowSeparatorTint(Theme.border)

                NavigationLink(value: MoreDestination.settings) {
                    Label("Settings", systemImage: "gearshape")
                }
                .listRowBackground(Theme.surface)
                .listRowSeparatorTint(Theme.border)
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(AppBackground())
            .navigationTitle("More")
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(for: MoreDestination.self) { destination in
                switch destination {
                case .network:
                    NetworkView()
                case .storage:
                    StorageView()
                case .system:
                    SystemView()
                case .settings:
                    SettingsView()
                }
            }
        }
    }
}
