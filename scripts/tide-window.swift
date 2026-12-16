import AppKit
import WebKit

// Only a dedicated window. The existing Bridge owns the private mailbox.
final class Tides: NSObject, NSApplicationDelegate, WKNavigationDelegate, NSWindowDelegate {
    private var window: NSWindow!
    private var web: WKWebView!
    private var titleObserver: NSKeyValueObservation?
    private var offline: NSStackView!
    private let checking = CommandLine.arguments.contains("--check")
    private let origin: URL = {
        if CommandLine.arguments.count == 3 && CommandLine.arguments[1] == "--check",
           let port = UInt16(CommandLine.arguments[2]), port >= 1024 {
            return URL(string: "http://127.0.0.1:\(port)/mail")!
        }
        return URL(string: "http://127.0.0.1:4317/mail")!
    }()

    func applicationDidFinishLaunching(_ notification: Notification) {
        let menu = NSMenu()
        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "回到信箱", action: #selector(reloadInbox), keyEquivalent: "r").target = self
        appMenu.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        appMenu.addItem(withTitle: "退出潮汐信箱", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        menu.addItem(appItem)
        let edit = NSMenuItem()
        let edits = NSMenu(title: "编辑")
        for (title, action, key) in [("撤销", "undo:", "z"), ("剪切", "cut:", "x"), ("复制", "copy:", "c"),
                                       ("粘贴", "paste:", "v"), ("全选", "selectAll:", "a")] {
            edits.addItem(withTitle: title, action: Selector(action), keyEquivalent: key)
        }
        edit.submenu = edits
        menu.addItem(edit)
        NSApp.mainMenu = menu

        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1060, height: 720),
                          styleMask: [.titled, .closable, .resizable, .miniaturizable],
                          backing: .buffered, defer: false)
        window.center()
        if !checking { window.setFrameAutosaveName("TideInbox") }
        window.minSize = NSSize(width: 395, height: 480)
        window.title = "潮汐信箱"
        window.isReleasedWhenClosed = false
        window.delegate = self
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        web = WKWebView(frame: window.contentView!.bounds, configuration: config)
        web.autoresizingMask = [.width, .height]
        web.navigationDelegate = self
        window.contentView!.addSubview(web)
        let retry = NSButton(title: "重新连接", target: self, action: #selector(reloadInbox))
        offline = NSStackView(views: [NSTextField(labelWithString: "还没有连上本机的桌面伙伴。"), retry])
        offline.orientation = .vertical
        offline.spacing = 14
        offline.translatesAutoresizingMaskIntoConstraints = false
        window.contentView!.addSubview(offline)
        NSLayoutConstraint.activate([
            offline.centerXAnchor.constraint(equalTo: window.contentView!.centerXAnchor),
            offline.centerYAnchor.constraint(equalTo: window.contentView!.centerYAnchor),
        ])
        titleObserver = web.observe(\.title, options: [.new]) { _, change in
            let title = change.newValue ?? ""
            DispatchQueue.main.async {
                let count = Int((title ?? "").dropFirst().prefix { $0.isNumber }) ?? 0
                NSApp.dockTile.badgeLabel = (1...160).contains(count) ? String(count) : nil
            }
        }
        reloadInbox()
        if checking {
            DispatchQueue.main.asyncAfter(deadline: .now() + 18) { exit(3) }
        } else {
            window.makeKeyAndOrderFront(nil)
        }
    }

    @objc func reloadInbox() {
        offline.isHidden = true
        web.isHidden = false
        web.load(URLRequest(url: origin, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8))
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        window.makeKeyAndOrderFront(nil)
        if !offline.isHidden { reloadInbox() }
        return true
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let url = action.request.url
        let allowed = action.targetFrame?.isMainFrame == true && url?.scheme == origin.scheme &&
            url?.host == origin.host && url?.port == origin.port && url?.user == nil && url?.password == nil
        decisionHandler(allowed ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code == NSURLErrorCancelled { return }
        if checking { exit(2) }
        web.isHidden = true
        offline.isHidden = false
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { reloadInbox() }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if checking { checkReady() }
    }

    private func checkReady() {
        let probe = """
          Boolean(document.querySelector('#composer') && document.querySelector('#thread').childElementCount &&
            document.querySelector('#status').textContent !== '本机信箱离线' &&
            document.querySelector('#status').textContent !== '正在连接')
        """
        web.evaluateJavaScript(probe) { result, _ in
            if (result as? Bool) == true {
                print("Tide WKWebView ready")
                exit(0)
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { self.checkReady() }
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(CommandLine.arguments.contains("--check") ? .prohibited : .regular)
let delegate = Tides()
app.delegate = delegate
app.run()
