import AppKit
import SwiftUI

// Перемещение окна двумя пальцами на тачпаде (как у PiP в Arc/Yab): scrollWheel с точными дельтами, начатый НЕ над лентой
// (верхняя полоса, поле ввода, низ), двигает окно 1:1; над лентой — прокрутка как раньше. При отпускании окно мягко
// прилипает к краю/углу видимой области экрана, если оно ближе порога.

/// Метка ленты: по её рамке понимаем, где жест — прокрутка сообщений
struct FeedMarker: NSViewRepresentable {
    func makeNSView(context: Context) -> FeedMarkerView { FeedMarkerView() }
    func updateNSView(_ v: FeedMarkerView, context: Context) {}
}
final class FeedMarkerView: NSView {
    nonisolated(unsafe) static weak var current: FeedMarkerView?
    override func viewDidMoveToWindow() { super.viewDidMoveToWindow(); Self.current = self }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

@MainActor
final class TwoFingerDrag {
    private let panel: PiaPanel
    private var local: Any?
    private var global: Any?
    private var active = false
    private var swallowMomentum = false
    private var origin = NSPoint.zero     // накопленная позиция окна во время жеста (без округлений)
    static let snapThreshold: CGFloat = 110   // при отпускании: ближе — прилипает к краю
    static let magnetZone: CGFloat = 28       // во время жеста: ближе — держится у края, пока не утянешь дальше
    static let speed: CGFloat = 1.8           // окно быстрее пальцев
    private var cursorHidden = false
    private var grabOffset = NSPoint.zero   // курсор относительно origin окна на старте жеста
    private var swallowGen = 0              // таймер сброса swallowMomentum гасит только свой жест, не следующий
    private var lastEventAt = Date.distantPast
    private var watchdog: Timer?            // конец жеста потерялся (окно спрятали, фокус ушёл) — сами завершаем, иначе вся прокрутка глохнет
    static let snapGap: CGFloat = 14       // зазор карточки от края (как у выезда справа)
    var onMoved: () -> Void = {}

    init(panel: PiaPanel) {
        self.panel = panel
        local = NSEvent.addLocalMonitorForEvents(matching: .scrollWheel) { [weak self] ev in
            guard let self else { return ev }
            return MainActor.assumeIsolated { self.handleLocal(ev) }
        }
        // окно уезжает из-под пальцев — остаток жеста AppKit шлёт тому, что под курсором
        global = NSEvent.addGlobalMonitorForEvents(matching: .scrollWheel) { [weak self] ev in
            guard let self else { return }
            MainActor.assumeIsolated { if self.active { self.process(ev) } }
        }
    }

    private func handleLocal(_ ev: NSEvent) -> NSEvent? {
        if active {
            if ev.phase.contains(.began) && ev.momentumPhase == [] { finish(warp: false) }   // прошлый жест не закончился — новый начинаем с чистого
            else { process(ev); return nil }
        }
        if swallowMomentum, ev.momentumPhase != [] {
            if ev.momentumPhase.contains(.ended) || ev.momentumPhase.contains(.cancelled) { swallowMomentum = false }
            return nil
        }
        guard ev.window === panel, panel.isVisible, ev.hasPreciseScrollingDeltas, ev.phase.contains(.began), ev.momentumPhase == [],
              shouldDrag(at: ev.locationInWindow) else { return ev }
        swallowMomentum = false
        active = true
        origin = panel.frame.origin
        let ml = NSEvent.mouseLocation   // где курсор на окне — после жеста вернём его туда же
        grabOffset = NSPoint(x: ml.x - origin.x, y: ml.y - origin.y)
        if !cursorHidden { NSCursor.hide(); cursorHidden = true }
        watchdog?.invalidate()
        watchdog = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, self.active else { return }
                if !self.panel.isVisible || Date().timeIntervalSince(self.lastEventAt) > 4 { self.finish(warp: self.panel.isVisible) }   // пальцы могут просто лежать неподвижно — ждём долго
            }
        }
        process(ev)
        return nil
    }

    /// true — жест двигает окно: не лента и не прокручиваемое поле ввода
    private func shouldDrag(at p: NSPoint) -> Bool {
        guard let cv = panel.contentView else { return false }
        let v = cv.hitTest(cv.convert(p, from: nil))
        if v is GrabStripView { return true }
        var x = v
        while let s = x {
            if let sv = s as? NSScrollView, let tv = sv.documentView as? NSTextView, sv is InputScrollView {
                return tv.frame.height <= sv.contentView.bounds.height + 0.5   // поле ввода: если не прокручивается — окно
            }
            x = s.superview
        }
        guard let feed = FeedMarkerView.current, feed.window === panel else { return true }
        let r = feed.convert(feed.bounds, to: nil)
        return !r.contains(p)
    }

    private func process(_ ev: NSEvent) {
        if ev.momentumPhase != [] { return }   // инерцию не продолжаем: окно стоит, где отпустили
        guard panel.isVisible else { finish(warp: false); return }   // окно спрятали посреди жеста: не двигаем и курсор не тащим
        lastEventAt = Date()
        let ph = ev.phase
        if ph.contains(.began) || ph.contains(.changed) || ph.isEmpty {
            // положительная дельта = содержимое вниз/вправо; для «неестественной» прокрутки знак зеркальный
            let k: CGFloat = ev.isDirectionInvertedFromDevice ? 1 : -1
            origin.x += ev.scrollingDeltaX * k * Self.speed
            origin.y -= ev.scrollingDeltaY * k * Self.speed
            origin = clamped(origin)   // упёрлось в край — запас не копится
            panel.setFrameOrigin(magnet(origin))
        }
        if ph.contains(.ended) || ph.contains(.cancelled) { finish(warp: true) }
    }

    /// конец жеста: прилипание, курсор на прежнее место окна, курсор снова виден. Без warp — окно спрятано/жест прерван
    private func finish(warp: Bool) {
        guard active else { return }
        active = false
        watchdog?.invalidate(); watchdog = nil
        swallowMomentum = true
        swallowGen += 1
        let g = swallowGen
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [weak self] in
            guard let self, self.swallowGen == g else { return }
            self.swallowMomentum = false
        }
        if warp && panel.isVisible {
            let end = settle()
            // курсор — в то же место окна, где был до жеста (координаты CG: от верхнего левого угла главного экрана)
            if let h = NSScreen.screens.first?.frame.height {
                let p = NSPoint(x: end.x + grabOffset.x, y: end.y + grabOffset.y)
                CGWarpMouseCursorPosition(CGPoint(x: p.x, y: h - p.y))
                CGAssociateMouseAndMouseCursorPosition(1)
            }
        }
        if cursorHidden {
            DispatchQueue.main.asyncAfter(deadline: .now() + (warp ? 0.3 : 0)) { [weak self] in
                guard let self, self.cursorHidden, !self.active else { return }
                NSCursor.unhide(); self.cursorHidden = false
            }
        }
    }

    /// экран, на котором больше всего карточки (одинаково для магнита и прилипания)
    private func screenFrame(for card: NSRect) -> NSRect? {
        NSScreen.screens.max { a, b in
            let ia = a.visibleFrame.intersection(card), ib = b.visibleFrame.intersection(card)
            return (ia.isNull ? 0 : ia.width * ia.height) < (ib.isNull ? 0 : ib.width * ib.height)
        }?.visibleFrame
    }

    /// магнит во время жеста: у края экрана (с зазором snapGap) окно залипает, пока пальцы не уведут дальше magnetZone
    private func magnet(_ o: NSPoint) -> NSPoint {
        let m = PiaPanel.margin, g = Self.snapGap, z = Self.magnetZone
        let card = NSRect(x: o.x + m, y: o.y + m, width: panel.frame.width - 2 * m, height: panel.frame.height - 2 * m)
        guard let vf = screenFrame(for: card) else { return o }
        var x = card.minX, y = card.minY
        if abs(card.minX - (vf.minX + g)) < z { x = vf.minX + g } else if abs(vf.maxX - g - card.maxX) < z { x = vf.maxX - g - card.width }
        if abs(card.minY - (vf.minY + g)) < z { y = vf.minY + g } else if abs(vf.maxY - g - card.maxY) < z { y = vf.maxY - g - card.height }
        return NSPoint(x: round(x - m), y: round(y - m))
    }

    /// карточка целиком внутри объединения видимых областей экранов
    private func clamped(_ o: NSPoint) -> NSPoint {
        let m = PiaPanel.margin
        let area = NSScreen.screens.map { $0.visibleFrame }.reduce(NSRect.null) { $0.union($1) }
        guard !area.isNull else { return o }
        let w = panel.frame.width - 2 * m, h = panel.frame.height - 2 * m
        let cx = min(max(o.x + m, area.minX), max(area.minX, area.maxX - w))
        let cy = min(max(o.y + m, area.minY), max(area.minY, area.maxY - h))
        return NSPoint(x: cx - m, y: cy - m)
    }

    /// Прилипание: каждая ось независимо — к краю видимой области экрана, если ближе порога (вместе дают угол)
    @discardableResult private func settle() -> NSPoint {
        let m = PiaPanel.margin, g = Self.snapGap
        let card = panel.cardFrame
        guard let vf = screenFrame(for: card) else { return panel.frame.origin }
        var cx = card.minX, cy = card.minY
        let t = Self.snapThreshold
        if card.minX - vf.minX < t { cx = vf.minX + g } else if vf.maxX - card.maxX < t { cx = vf.maxX - g - card.width }
        if card.minY - vf.minY < t { cy = vf.minY + g } else if vf.maxY - card.maxY < t { cy = vf.maxY - g - card.height }
        // узкая область — не выходим за неё
        cx = min(max(cx, vf.minX), max(vf.minX, vf.maxX - card.width))
        cy = min(max(cy, vf.minY), max(vf.minY, vf.maxY - card.height))
        let target = NSPoint(x: round(cx - m), y: round(cy - m))
        guard abs(target.x - panel.frame.origin.x) > 0.5 || abs(target.y - panel.frame.origin.y) > 0.5 else { return panel.frame.origin }
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0.28
            ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.15, 1.25, 0.35, 1)   // лёгкий перелёт — «притянулось»
            panel.animator().setFrame(NSRect(origin: target, size: panel.frame.size), display: true)
        }
        return target
    }
}
