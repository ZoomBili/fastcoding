// FastCoding macOS launcher (Intel x86_64).
//
// Serves the bundled opencovibe-server on 127.0.0.1, opens the signed-in URL in
// the default browser, and lives in the menu bar so the server can be stopped
// cleanly. Server output goes to ~/.opencovibe/macos-gui.log; the generated
// access token is persisted (0600) in ~/.opencovibe/macos-gui-token.
//
// Headless test mode:
//   FASTCODING_HEADLESS=1 FASTCODING_TEST_EXIT_AFTER_START=1 \
//     FastCoding.app/Contents/MacOS/FastCoding
// starts the server, waits for /health, prints FASTCODING_READY <url>, stops it.

import AppKit
import Foundation
import Security

final class ServerController {
    static let shared = ServerController()

    private let fm = FileManager.default
    private let stateDir: URL = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent(".opencovibe", isDirectory: true)

    private(set) var process: Process?
    private(set) var port: UInt16 = 0
    private(set) var token: String = ""

    private var tokenURL: URL { stateDir.appendingPathComponent("macos-gui-token") }
    private var logURL: URL { stateDir.appendingPathComponent("macos-gui.log") }

    var baseURL: URL? {
        guard port > 0 else { return nil }
        return URL(string: "http://127.0.0.1:\(port)/")
    }

    /// Signed-in launch URL (auto-login sets the session cookie and redirects to /).
    var launchURL: URL? {
        guard let base = baseURL,
              var comps = URLComponents(url: base.appendingPathComponent("login"), resolvingAgainstBaseURL: false)
        else { return nil }
        comps.queryItems = [
            URLQueryItem(name: "token", value: token),
            URLQueryItem(name: "remember", value: "1"),
        ]
        return comps.url
    }

    func start() throws {
        try fm.createDirectory(
            at: stateDir,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        token = try loadOrCreateToken()
        port = try choosePort()

        guard let executable = serverExecutable() else {
            throw NSError(
                domain: "FastCoding",
                code: 2,
                userInfo: [NSLocalizedDescriptionKey: "Bundled opencovibe-server binary is missing."]
            )
        }

        if !fm.fileExists(atPath: logURL.path) {
            fm.createFile(atPath: logURL.path, contents: nil, attributes: [.posixPermissions: 0o600])
        }
        let logHandle = try FileHandle(forWritingTo: logURL)
        logHandle.seekToEndOfFile()

        let proc = Process()
        proc.executableURL = executable
        var childEnv = ProcessInfo.processInfo.environment
        childEnv["OPENCOVIBE_BIND"] = "127.0.0.1"
        childEnv["OPENCOVIBE_PORT"] = String(port)
        childEnv["OPENCOVIBE_TOKEN"] = token
        if childEnv["RUST_LOG"] == nil {
            childEnv["RUST_LOG"] = "opencovibe_server=info,warn"
        }
        proc.environment = childEnv
        proc.currentDirectoryURL = fm.homeDirectoryForCurrentUser
        proc.standardOutput = logHandle
        proc.standardError = logHandle
        try proc.run()
        process = proc
    }

    func stop() {
        guard let proc = process else { return }
        process = nil
        guard proc.isRunning else { return }
        proc.terminate()
        let deadline = Date().addingTimeInterval(3)
        while proc.isRunning && Date() < deadline {
            Thread.sleep(forTimeInterval: 0.05)
        }
        if proc.isRunning {
            kill(proc.processIdentifier, SIGKILL)
        }
    }

    func logPath() -> String { logURL.path }

    func healthURL() -> URL? {
        guard port > 0 else { return nil }
        return URL(string: "http://127.0.0.1:\(port)/health")
    }

    func waitUntilHealthy(timeout: TimeInterval) -> Bool {
        guard let url = healthURL() else { return false }
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if let proc = process, !proc.isRunning { return false }
            if probe(url: url) { return true }
            Thread.sleep(forTimeInterval: 0.25)
        }
        return false
    }

    private func probe(url: URL) -> Bool {
        var request = URLRequest(url: url)
        request.timeoutInterval = 1.5
        request.cachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        let semaphore = DispatchSemaphore(value: 0)
        var healthy = false
        URLSession.shared.dataTask(with: request) { _, response, _ in
            if let http = response as? HTTPURLResponse, http.statusCode == 200 {
                healthy = true
            }
            semaphore.signal()
        }.resume()
        _ = semaphore.wait(timeout: .now() + 2)
        return healthy
    }

    private func serverExecutable() -> URL? {
        if let sibling = Bundle.main.executableURL?
            .resolvingSymlinksInPath()
            .deletingLastPathComponent()
            .appendingPathComponent("opencovibe-server"),
           fm.isExecutableFile(atPath: sibling.path) {
            return sibling
        }
        if let resource = Bundle.main.resourceURL?
            .appendingPathComponent("opencovibe-server"),
           fm.isExecutableFile(atPath: resource.path) {
            return resource
        }
        return nil
    }

    private func loadOrCreateToken() throws -> String {
        if let existing = try? String(contentsOf: tokenURL, encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines),
           existing.count >= 16 {
            return existing
        }
        var bytes = [UInt8](repeating: 0, count: 24)
        if SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) != errSecSuccess {
            for index in bytes.indices {
                bytes[index] = UInt8.random(in: 0...255)
            }
        }
        let generated = bytes.map { String(format: "%02x", $0) }.joined()
        try generated.write(to: tokenURL, atomically: true, encoding: .utf8)
        try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: tokenURL.path)
        return generated
    }

    private func choosePort() throws -> UInt16 {
        let env = ProcessInfo.processInfo.environment
        if let raw = env["FASTCODING_PORT"], let forced = UInt16(raw), isPortFree(forced) {
            return forced
        }
        for candidate in UInt16(9476)...UInt16(9495) {
            if isPortFree(candidate) { return candidate }
        }
        throw NSError(
            domain: "FastCoding",
            code: 3,
            userInfo: [NSLocalizedDescriptionKey: "No free local port between 9476 and 9495."]
        )
    }

    private func isPortFree(_ port: UInt16) -> Bool {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        if fd < 0 { return false }
        defer { close(fd) }
        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = port.bigEndian
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        let result = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        return result == 0
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var statusItem: NSStatusItem?
    private let controller = ServerController.shared
    private var errorShown = false

    private var version: String {
        (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "0.4.0"
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        setupStatusItem()
        updateStatus(tooltip: "FastCoding \(version) · starting…")

        do {
            try controller.start()
        } catch {
            presentError(error)
            return
        }

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let healthy = self?.controller.waitUntilHealthy(timeout: 25) ?? false
            DispatchQueue.main.async {
                self?.finishStartup(healthy: healthy)
            }
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        controller.stop()
    }

    private func finishStartup(healthy: Bool) {
        guard healthy else {
            presentError(NSError(
                domain: "FastCoding",
                code: 4,
                userInfo: [NSLocalizedDescriptionKey:
                    "The local server did not become healthy. See \(controller.logPath()) for details."]
            ))
            return
        }
        updateStatus(tooltip: "FastCoding \(version) · http://127.0.0.1:\(controller.port)")
        let env = ProcessInfo.processInfo.environment
        if env["FASTCODING_NO_OPEN"] != "1", let url = controller.launchURL {
            NSWorkspace.shared.open(url)
        }
    }

    private func setupStatusItem() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let button = item.button {
            if #available(macOS 11.0, *),
               let image = NSImage(systemSymbolName: "terminal.fill", accessibilityDescription: "FastCoding") {
                image.isTemplate = true
                button.image = image
            } else {
                button.title = "FC"
            }
        }
        let menu = NSMenu()
        menu.addItem(withTitle: "打开浏览器 / Open in Browser", action: #selector(openBrowser), keyEquivalent: "o")
            .target = self
        menu.addItem(withTitle: "复制登录链接 / Copy Sign-in Link", action: #selector(copyLink), keyEquivalent: "c")
            .target = self
        menu.addItem(.separator())
        menu.addItem(withTitle: "数据目录 / Open Data Folder", action: #selector(openDataFolder), keyEquivalent: "")
            .target = self
        menu.addItem(withTitle: "运行日志 / Open Log", action: #selector(openLog), keyEquivalent: "")
            .target = self
        menu.addItem(.separator())
        menu.addItem(withTitle: "退出 / Quit FastCoding", action: #selector(quit), keyEquivalent: "q")
            .target = self
        item.menu = menu
        statusItem = item
    }

    private func updateStatus(tooltip: String) {
        statusItem?.button?.toolTip = tooltip
        statusItem?.menu?.items.first?.title = tooltip
    }

    @objc private func openBrowser() {
        if let url = controller.launchURL ?? controller.baseURL {
            NSWorkspace.shared.open(url)
        }
    }

    @objc private func copyLink() {
        guard let url = controller.launchURL ?? controller.baseURL else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(url.absoluteString, forType: .string)
    }

    @objc private func openDataFolder() {
        let dir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".opencovibe")
        NSWorkspace.shared.open(dir)
    }

    @objc private func openLog() {
        let log = controller.logPath()
        if FileManager.default.fileExists(atPath: log) {
            NSWorkspace.shared.open(URL(fileURLWithPath: log))
        }
    }

    @objc private func quit() {
        NSApp.terminate(nil)
    }

    private func presentError(_ error: Error) {
        if errorShown { return }
        errorShown = true
        updateStatus(tooltip: "FastCoding · failed to start")
        let alert = NSAlert()
        alert.alertStyle = .critical
        alert.messageText = "FastCoding could not start"
        alert.informativeText = "\(error.localizedDescription)\n\nLog: \(controller.logPath())"
        alert.addButton(withTitle: "OK")
        NSApp.activate(ignoringOtherApps: true)
        alert.runModal()
        NSApp.terminate(nil)
    }
}

func runHeadless() -> Never {
    let controller = ServerController.shared
    do {
        try controller.start()
    } catch {
        fputs("FastCoding failed: \(error.localizedDescription)\n", stderr)
        exit(1)
    }
    guard controller.waitUntilHealthy(timeout: 25) else {
        fputs("FastCoding server did not become healthy. Log: \(controller.logPath())\n", stderr)
        controller.stop()
        exit(1)
    }
    print("FASTCODING_READY \(controller.launchURL?.absoluteString ?? "")")
    fflush(stdout)
    if ProcessInfo.processInfo.environment["FASTCODING_TEST_EXIT_AFTER_START"] == "1" {
        controller.stop()
        exit(0)
    }
    signal(SIGINT) { _ in exit(0) }
    signal(SIGTERM) { _ in exit(0) }
    while true {
        Thread.sleep(forTimeInterval: 3600)
    }
}

if ProcessInfo.processInfo.environment["FASTCODING_HEADLESS"] == "1" {
    runHeadless()
} else {
    let app = NSApplication.shared
    let delegate = AppDelegate()
    app.delegate = delegate
    app.run()
}
