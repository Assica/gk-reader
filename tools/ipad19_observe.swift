import WebKit

// Simulator-only telemetry, kept outside the production source and app sandbox data stores.
extension AppDelegate {
    func startReaderQA() {
        guard let phase = ProcessInfo.processInfo.environment["GK_PHASE"] else { return }
        let location = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("qa-" + phase + ".json")
        var previous = ""
        var busy = false
        Timer.scheduledTimer(withTimeInterval: 0.35, repeats: true) { [weak self] _ in
            guard !busy, let vc = self?.window?.rootViewController as? CAPBridgeViewController,
                  let view = vc.webView else { return }
            busy = true
            let command = "window.gkRun && window.gkRun('" + phase + "'); JSON.stringify(window.gkResult || {status:'loading',href:location.pathname})"
            view.evaluateJavaScript(command) { value, error in
                busy = false
                guard let value = value as? String, value != previous else { return }
                do {
                    try value.write(to: location, atomically: true, encoding: .utf8)
                    previous = value
                } catch { NSLog("QA report unavailable") }
            }
        }
    }
}
