import AppKit

// Проверочные крючки (только для мок-сервера; в обычном запуске ничего не делают):
//   PIA_TEST_OFFSCREEN=1          — окно не забирает фокус и стоит под всеми окнами (PIA_TEST_FLOAT=1 — поверх, тоже без фокуса)
//   PIA_TEST_ATTACH=путь.png      — прикрепить картинку как вставку из буфера
//   PIA_TEST_CONTEXT=1            — прикрепить пример контекста (как по двойному правому Shift); PIA_TEST_CONTEXT_SHOT=путь.png — со скриншотом окна, PIA_TEST_CONTEXT_TEXT=… — с текстом окна
//   PIA_TEST_DRAFT=текст          — набрать текст в поле ввода
//   PIA_TEST_SEND=1               — через 2 с отправить (только если сервер не ~/.pi-agent/server.json)
//   PIA_TEST_CYCLE=1              — скрыть/показать, сменить размер, key туда-обратно; в лог — есть ли кнопки-«светофор»
//   pia://test-width?w=300        — ширина карточки настоящего окна без мыши (см. setCardWidth)
//   pia://test-stuck-selection    — зависшее выделение без мыши: «нажатие в окне» + скрытие + цикл ждёт отпускания (см. stuckSelection)
//   PIA_TEST_EXPAND_REPORTS / PIA_TEST_HELPERS=1 — показать список помощников раскрытым
@MainActor
enum TestHooks {
    static let env = ProcessInfo.processInfo.environment
    static var offscreen: Bool { env["PIA_TEST_OFFSCREEN"] == "1" }

    static func run(_ app: AppDelegate) {
        let m = app.model
        if let p = env["PIA_TEST_ATTACH"], !p.isEmpty {
            let pb = NSPasteboard(name: NSPasteboard.Name("pia-test"))
            pb.clearContents()
            if let img = NSImage(contentsOfFile: p), let tiff = img.tiffRepresentation { pb.setData(tiff, forType: .tiff) }
            _ = m.attachFromPasteboard(pb)
        }
        if env["PIA_TEST_CONTEXT"] == "1" {
            var c = CapturedContext(appName: "Yab", bundleId: "dev.serafim.fast")
            c.pageTitle = "Raycast AI Chat — обзор"
            c.url = "https://www.raycast.com/core-features/ai"
            c.selectedText = "Raycast AI Chat"
            if let shot = env["PIA_TEST_CONTEXT_SHOT"], !shot.isEmpty { c.screenshotPath = shot }   // скриншот окна, как у двойного правого Shift
            if let text = env["PIA_TEST_CONTEXT_TEXT"], !text.isEmpty { c.visibleText = text; c.visibleTextSource = "AX" }   // текст окна
            m.attachContext(c)
        }
        if env["PIA_TEST_DROP"] == "1" { dropTest(m, env["PIA_TEST_ATTACH"] ?? "") }
        if env["PIA_TEST_CYCLE"] == "1" { cycle(app) }
        // PIA_TEST_SCROLL=1 — через 3 с листать ленту вверх-вниз 6 с (как инерция трекпада); PIA_TEST_SCROLL_NOPAUSE=1 — спиннер не замирает (сравнение)
        if env["PIA_TEST_SCROLL"] == "1" { scrollTest(app, pause: env["PIA_TEST_SCROLL_NOPAUSE"] != "1") }
        if env["PIA_TEST_PAUSE"] == "1" { DispatchQueue.main.asyncAfter(deadline: .now() + 2) { LoaderClock.shared.setHidden(true) } }   // проверка паузы спиннера
        // PIA_TEST_EDGE=1 — спрятать, выехать с края, через 1,5 с уехать обратно (проверка анимации отъезда)
        if env["PIA_TEST_EDGE"] == "1" {
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) { app.hide(reason: "тест"); DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { app.show(source: "тест-край", fromEdge: true)
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { app.hide(reason: "тест-край: обратно") } } }
        }
        // PIA_TEST_HIDE_AFTER=сек — показать и спрятать (замер процессора у спрятанного окна)
        if let h = env["PIA_TEST_HIDE_AFTER"], let sec = Double(h) { DispatchQueue.main.asyncAfter(deadline: .now() + sec) { app.hide(reason: "тест: спрятать") } }
        // PIA_TEST_SHOW_AFTER=сек — снова показать (проверка: текст, набранный пока окно спрятано, не прыгает)
        if let h = env["PIA_TEST_SHOW_AFTER"], let sec = Double(h) { DispatchQueue.main.asyncAfter(deadline: .now() + sec) { app.show(source: "тест: показать") } }
        if let d = env["PIA_TEST_DRAFT"] { m.draft = d }
        if env["PIA_TEST_HELPERS"] == "1" { m.helpersExpanded = true }
        // PIA_TEST_SNAPSHOT=путь.png — через 4 с снять содержимое своего окна в PNG (без права «Запись экрана»)
        if let p = env["PIA_TEST_SNAPSHOT"], !p.isEmpty {
            app.perms.wizardVisible = false
            DispatchQueue.main.asyncAfter(deadline: .now() + 4) {
                guard let v = app.panel.contentView, let rep = v.bitmapImageRepForCachingDisplay(in: v.bounds) else { return }
                v.cacheDisplay(in: v.bounds, to: rep)
                try? rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: p))
                Log.write("снимок окна: \(p)")
            }
        }
        // PIA_TEST_WIDTH=300 — ширина карточки (pt) для проверки сужения
        if let ws = env["PIA_TEST_WIDTH"], let w = Double(ws) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
                var f = app.panel.frame; f.size.width = CGFloat(w) + 2 * PiaPanel.margin
                app.panel.setFrame(f, display: true)
            }
        }
        if env["PIA_TEST_SEND"] == "1" {
            guard m.client.configPath != NSHomeDirectory() + "/.pi-agent/server.json" else {
                Log.write("PIA_TEST_SEND пропущен: это настоящая служба")
                return
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { m.send() }
        }
    }

    /// pia://test-width?w=300 — ширина карточки (pt) настоящего окна без мыши (левый верхний угол на месте); &h= — высота карточки,
    /// &x=&y= — левый верхний угол окна (как в AX: от верха главного экрана). Положение и размер не сохраняются.
    static func setCardWidth(_ app: AppDelegate, _ u: URL?) {
        guard let p = app.panel, let u, let q = URLComponents(url: u, resolvingAgainstBaseURL: false)?.queryItems else { return }
        func num(_ n: String) -> CGFloat? { q.first(where: { $0.name == n })?.value.flatMap(Double.init).map { CGFloat($0) } }
        let m = PiaPanel.margin
        var f = p.frame
        let top = f.maxY
        if let w = num("w") { f.size.width = max(p.minSize.width, w + 2 * m) }
        if let h = num("h") { f.size.height = max(p.minSize.height, h + 2 * m) }
        f.origin.y = top - f.height
        if let x = num("x"), let y = num("y"), let main = NSScreen.screens.first {
            f.origin = NSPoint(x: x, y: main.frame.maxY - y - f.height)
        }
        p.setFrame(f, display: true)
        Log.write("тест: карточка \(Int(p.cardFrame.width))×\(Int(p.cardFrame.height))")
    }

    /// pia://test-stuck-selection — сценарий зависания 2026-11-23 без мыши: нажатие в окне отмечено, окно прячется,
    /// главный поток входит в такой же цикл, как NSTextView.mouseDown (nextEvent только leftMouseUp, режим .eventTracking).
    /// Без StuckMouseGuard цикл ждёт вечно (pia://show не доходит); с ним — выход через ~1 с, в лог «тест: цикл … завершён».
    static func stuckSelection(_ app: AppDelegate) {
        guard let p = app.panel else { return }
        p.mouseGuard?.downInPanel = true
        app.hide(reason: "тест: зависшее выделение")
        Log.write("тест: вход в цикл отслеживания мыши")
        let t0 = Date()
        let e = NSApp.nextEvent(matching: [.leftMouseUp], until: .distantFuture, inMode: .eventTracking, dequeue: true)
        Log.write("тест: цикл отслеживания завершён через \(String(format: "%.1f", Date().timeIntervalSince(t0))) с, событие: \(e.map { "\($0.type.rawValue)" } ?? "нет")")
    }

    /// Проверка обработчика drop на частных NSPasteboard (без мыши): file-url, tiff-данные, file promise.
    final class Promise: NSObject, NSFilePromiseProviderDelegate {
        let src: URL
        init(_ s: URL) { src = s }
        func filePromiseProvider(_ p: NSFilePromiseProvider, fileNameForType t: String) -> String { "promise-test.png" }
        let q = OperationQueue()
        func operationQueue(for p: NSFilePromiseProvider) -> OperationQueue { q }
        func filePromiseProvider(_ p: NSFilePromiseProvider, writePromiseTo url: URL, completionHandler: @escaping (Error?) -> Void) {
            Log.write("DROP-ТЕСТ provider: пишу \(url.path)")
            do { try? FileManager.default.removeItem(at: url); try FileManager.default.copyItem(at: src, to: url); completionHandler(nil) } catch { completionHandler(error) }
        }
    }
    static var keep: [Any] = []
    static func dropTest(_ m: ChatModel, _ img: String) {
        let src = URL(fileURLWithPath: img.isEmpty ? "/tmp/pia-drop-src.png" : img)
        Log.write("DROP-ТЕСТ: старт, вложений=\(m.attachments.count)")
        let a = NSPasteboard(name: NSPasteboard.Name("pia-test-drop-url")); a.clearContents(); a.writeObjects([src as NSURL])
        Log.write("DROP-ТЕСТ file-url: типы=[\(PiaDrop.typeList(a))] принимаю=\(PiaDrop.canAccept(a)) → \(PiaDrop.handle(a)), вложений=\(m.attachments.count)")
        let b = NSPasteboard(name: NSPasteboard.Name("pia-test-drop-data")); b.clearContents()
        if let t = NSImage(contentsOf: src)?.tiffRepresentation { b.setData(t, forType: .tiff) }
        Log.write("DROP-ТЕСТ tiff: типы=[\(PiaDrop.typeList(b))] принимаю=\(PiaDrop.canAccept(b)) → \(PiaDrop.handle(b)), вложений=\(m.attachments.count)")
        let d = Promise(src); keep.append(d)
        let prov = NSFilePromiseProvider(fileType: "public.png", delegate: d); keep.append(prov)
        let c = NSPasteboard(name: NSPasteboard.Name("pia-test-drop-promise")); c.clearContents(); c.writeObjects([prov])
        Log.write("DROP-ТЕСТ promise: типы=[\(PiaDrop.typeList(c))] принимаю=\(PiaDrop.canAccept(c))")
        PiaDrop.handle(c) { n in Log.write("DROP-ТЕСТ promise готово, вложений=\(n)") }
    }

    /// Светофор: есть ли видимые стандартные кнопки окна (у borderless их нет вовсе).
    static func traffic(_ w: NSWindow) -> String {
        let bs = [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton].map { w.standardWindowButton($0) }
        let visible = bs.compactMap { $0 }.filter { !$0.isHidden }.count
        return "кнопок=\(bs.compactMap { $0 }.count) видимых=\(visible) titled=\(w.styleMask.contains(.titled)) key=\(w.isKeyWindow) canKey=\(w.canBecomeKey)"
    }

    static func cycle(_ app: AppDelegate) {
        let p = app.panel!
        Log.write("тест-цикл: старт \(traffic(p))")
        let steps: [(Double, String, () -> Void)] = [
            (1.0, "скрыто", { app.hide(reason: "тест-цикл") }),
            (1.6, "показано", { app.show(source: "тест-цикл") }),
            (2.4, "размер +120×80", { var f = p.frame; f.size.width += 120; f.size.height += 80; p.setFrame(f, display: true) }),
            (3.0, "resignKey", { p.resignKey() }),
            (3.4, "makeKey", { p.makeKey() }),
            (4.0, "размер обратно", { var f = p.frame; f.size.width -= 120; f.size.height -= 80; p.setFrame(f, display: true) }),
        ]
        for (t, name, f) in steps {
            DispatchQueue.main.asyncAfter(deadline: .now() + t) { f(); Log.write("тест-цикл: \(name) — \(traffic(p))") }
        }
    }

    static func scrollTest(_ app: AppDelegate, pause: Bool) {
        func scrollViews(_ v: NSView) -> [NSScrollView] { (v as? NSScrollView).map { [$0] } ?? [] + v.subviews.flatMap(scrollViews) }
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
            guard let root = app.panel?.contentView,
                  let sv = scrollViews(root).max(by: { ($0.documentView?.frame.height ?? 0) < ($1.documentView?.frame.height ?? 0) }) else { return }
            let start = Date(); var frames = 0; var worst = 0.0; var last = Date()
            Log.write("тест-прокрутка: старт, высота ленты \(Int(sv.documentView?.frame.height ?? 0))")
            Timer.scheduledTimer(withTimeInterval: 1.0 / 120, repeats: true) { t in
                MainActor.assumeIsolated {
                    let now = Date(); worst = max(worst, now.timeIntervalSince(last)); last = now; frames += 1
                    let el = now.timeIntervalSince(start)
                    if el > 6 { t.invalidate(); Log.write("тест-прокрутка: шагов \(frames), худший промежуток \(Int(worst * 1000)) мс"); return }
                    if pause { LoaderClock.shared.scrolled() }
                    var o = sv.contentView.bounds.origin
                    o.y += CGFloat(sin(el * 2) * 14)
                    sv.contentView.scroll(to: o); sv.reflectScrolledClipView(sv.contentView)
                }
            }
        }
    }
}
