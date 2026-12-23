import SwiftUI

@main
struct Probe: App {
    @State private var name = ""
    @State private var outcome = "Ready"

    var body: some Scene {
        Window("Folder Probe", id: "probe") {
            VStack {
                TextField("Name", text: $name).accessibilityLabel("Name")
                Text(name.isEmpty ? "Empty" : "Entered " + name)
                Button("Choose folder") {
                    let panel = NSOpenPanel()
                    panel.canChooseDirectories = true
                    panel.canChooseFiles = false
                    panel.directoryURL = FileManager.default.homeDirectoryForCurrentUser
                    panel.prompt = "Open"
                    panel.begin { result in outcome = result == .OK ? "Accepted" : "Cancelled" }
                }
                Text(outcome)
            }.padding().frame(width: 360, height: 200)
        }
    }
}
