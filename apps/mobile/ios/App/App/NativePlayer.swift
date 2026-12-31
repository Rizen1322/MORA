import AVKit
import Combine
import MediaPlayer
import SwiftUI
import UIKit

/// iPhone full player over the WebView while NativeMixHost plays. It reads native state only,
/// so it keeps working while WebContent is suspended or reloading.
final class NativePlayerHostingController: UIHostingController<NativePlayerView> {
    fileprivate var transitionController: NativePlayerTransitionController?
    fileprivate var dismissGesture: NativePlayerDismissGesture?
    fileprivate var liveZoom: NativePlayerZoom?

    func reverseCloseFromMini() -> Bool { dismissGesture?.reopen() == true }

    override func viewWillTransition(to size: CGSize, with coordinator: UIViewControllerTransitionCoordinator) {
        super.viewWillTransition(to: size, with: coordinator)
        dismissGesture?.prepareForRotation()
    }
    private(set) weak var rotationWindow: UIWindow?
    fileprivate var scrubberFrame = CGRect.zero
    fileprivate var controlFrames: [CGRect] = []
    fileprivate var coverFrame = CGRect.zero

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(Color.moraBackground)
        #if DEBUG && targetEnvironment(simulator)
        MoraTouchWindow.mark("loaded")
        #endif
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        #if DEBUG && targetEnvironment(simulator)
        MoraTouchWindow.mark("opening")
        #endif
        dismissGesture?.attach()
    }

    #if DEBUG && targetEnvironment(simulator)
    // Inject motion into the same handler as UIKit. This does not simulate hit-testing.
    var checkSwipePhase: String { String(describing: dismissGesture?.phase) }

    func checkEarlySwipe() -> Bool {
        guard let gesture = dismissGesture, gesture.phase == .opening,
              gesture.canBegin(velocity: CGPoint(x: 10, y: 800)) else { return false }
        gesture.handle(.began, dy: 12, vy: 800, height: view.bounds.height)
        gesture.handle(.cancelled, dy: 160, vy: 800, height: view.bounds.height)
        guard gesture.phase == .opening else { return false }
        gesture.handle(.began, dy: 12, vy: 800, height: view.bounds.height)
        gesture.handle(.ended, dy: 160, vy: 800, height: view.bounds.height)
        if liveZoom != nil { return gesture.phase == .closing }
        return gesture.phase == .pending && !isBeingDismissed
    }
    #endif

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        #if DEBUG && targetEnvironment(simulator)
        MoraTouchWindow.mark("visible")
        #endif
        dismissGesture?.didAppear()
        rotationWindow = view.window
        rotationWindow?.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
        setNeedsUpdateOfSupportedInterfaceOrientations()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        dismissGesture?.detach()
        if isBeingDismissed || presentingViewController == nil {
            liveZoom?.reset()
            // Wait for dismissal to complete. A cancelled swipe must keep the player in landscape.
            if let window = rotationWindow, window.traitCollection.userInterfaceIdiom == .phone {
                rotationWindow = nil
                window.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
                if window.bounds.width > window.bounds.height {
                    window.windowScene?.requestGeometryUpdate(.iOS(interfaceOrientations: .portrait))
                }
            }
            #if DEBUG && targetEnvironment(simulator)
            MoraTouchWindow.mark("dismissed")
            #endif
            rootView.model.finish()
        }
    }
}

/// Zoom and the custom transition can show a snapshot before the player receives touches.
/// Listen on the presenting window during that interval, scoped to this presentation.
@MainActor private final class NativePlayerDismissGesture: NSObject, UIGestureRecognizerDelegate {
    private weak var controller: NativePlayerHostingController?
    private let pan = UIPanGestureRecognizer()
    private let edge = UIScreenEdgePanGestureRecognizer()
    private weak var currentTouch: UITouch?
    private var touchOrigin = CGPoint.zero
    private(set) var phase = NativePlayerDismissal.opening

    init(controller: NativePlayerHostingController) {
        self.controller = controller
        super.init()
        pan.addTarget(self, action: #selector(handlePan(_:)))
        pan.delegate = self
        pan.maximumNumberOfTouches = 1
        pan.delaysTouchesEnded = false
        edge.addTarget(self, action: #selector(handlePan(_:)))
        edge.delegate = self
        edge.delaysTouchesEnded = false
    }

    func attach() {
        guard let controller, pan.view == nil else { return }
        if controller.liveZoom != nil {
            edge.edges = controller.view.effectiveUserInterfaceLayoutDirection == .rightToLeft ? .right : .left
            controller.view.addGestureRecognizer(edge)
            controller.view.addGestureRecognizer(pan)
        } else if phase == .opening, let window = controller.presentingViewController?.viewIfLoaded?.window {
            window.addGestureRecognizer(pan)
        } else {
            controller.view.addGestureRecognizer(pan)
        }
    }

    func detach() {
        pan.view?.removeGestureRecognizer(pan)
        edge.view?.removeGestureRecognizer(edge)
        currentTouch = nil
    }

    func didAppear() {
        // A cancelled or reversed zoom can bring back this same controller.
        if controller?.liveZoom == nil, phase == .closing, canDismiss { phase = .visible }
    }

    private var canDismiss: Bool {
        guard let controller, let parent = controller.presentingViewController else { return false }
        return parent.presentedViewController === controller && controller.presentedViewController == nil
            && !controller.isBeingDismissed && !parent.isBeingDismissed
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        guard canDismiss, let controller, let hit = touch.view,
              phase == .opening || phase == .visible else { return false }
        // Only transition surfaces can be outside the hosting view during presentation.
        guard hit.isDescendant(of: controller.view) else {
            return phase == .opening && controller.isBeingPresented
        }
        currentTouch = touch
        touchOrigin = touch.location(in: controller.view)
        return allowsDismiss(at: touchOrigin, hit: hit, controller: controller, fromEdge: gestureRecognizer === edge)
    }

    private func allowsDismiss(at point: CGPoint, hit: UIView?, controller: NativePlayerHostingController, fromEdge: Bool = false) -> Bool {
        guard !NativePlayerDismissal.ownsControl(point, scrubber: controller.scrubberFrame, buttons: controller.controlFrames) else { return false }
        var cursor: UIView? = hit
        while let current = cursor, current !== controller.view {
            if current is UIControl { return false }
            if !fromEdge, let scroll = current as? UIScrollView, scroll.contentOffset.y > -scroll.adjustedContentInset.top + 2 { return false }
            cursor = current.superview
        }
        return true
    }

    func allowsZoom(at location: CGPoint, velocity: CGVector) -> Bool {
        guard let controller, controller.presentedViewController == nil else { return false }
        // By recognition time a finger may already have left the button, or moved
        // from the leading screen edge onto the artwork. Arbitrate at touch-down.
        let active = currentTouch.map { $0.phase == .began || $0.phase == .moved || $0.phase == .stationary } ?? false
        let origin = active ? touchOrigin : location
        let hit = active ? currentTouch?.view : controller.view.hitTest(origin, with: nil)
        guard allowsDismiss(at: origin, hit: hit, controller: controller) else { return false }
        return !NativePlayerDismissal.coverOwnsPan(origin, velocity: CGPoint(x: velocity.dx, y: velocity.dy), cover: controller.coverFrame)
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRequireFailureOf other: UIGestureRecognizer) -> Bool {
        // Let UIKit drive its interactive zoom/edge-back when available. Our pan
        // covers transition surfaces and OS versions without that interaction.
        if controller?.liveZoom != nil { return gestureRecognizer === pan && other === edge }
        guard let controller, controller.transitionController == nil, other is UIPanGestureRecognizer,
              let surface = other.view else { return false }
        return controller.view.isDescendant(of: surface)
    }

    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        if gestureRecognizer === edge {
            return canDismiss && NativePlayerDismissal.edgeBack(velocity: edge.velocity(in: edge.view?.window),
                                                                 rightToLeft: edge.edges == .right)
        }
        return canBegin(velocity: pan.velocity(in: pan.view?.window))
    }

    func canBegin(velocity: CGPoint) -> Bool {
        canDismiss && (phase == .opening || phase == .visible)
            && NativePlayerDismissal.canBegin(velocity: velocity, custom: controller?.transitionController != nil)
    }

    func presentationCompleted() {
        if let zoom = controller?.liveZoom {
            zoom.start()
            if phase == .closing { zoom.move(toMini: true) }
            return
        }
        // UIKit may still be unwinding the zoom transition inside present's completion.
        // Keep the request pending until the next main turn and recheck modal ownership then.
        DispatchQueue.main.async { [weak self] in
            guard let self, self.phase == .opening || self.phase == .pending else { return }
            self.settlePresentation()
        }
    }

    private func settlePresentation() {
        if phase.presented(canDismiss: canDismiss) {
            dismissPlayer()
        } else if pan.view is UIWindow, pan.numberOfTouches == 0, pan.state == .possible {
            // Restore normal player-local gesture precedence. Never move a pan mid-touch.
            controller?.view.addGestureRecognizer(pan)
        }
    }

    func requestClose() {
        let zoom = controller?.liveZoom
        guard canDismiss, phase.request(interruptible: zoom != nil) else { return }
        #if DEBUG && targetEnvironment(simulator)
        MoraTouchWindow.mark("closeStart")
        #endif
        if let zoom { zoom.move(toMini: true) }
        else { dismissPlayer() }
    }

    func reopen() -> Bool {
        guard canDismiss, let zoom = controller?.liveZoom, phase.reopen() else { return false }
        #if DEBUG && targetEnvironment(simulator)
        MoraTouchWindow.mark("reverse")
        #endif
        zoom.move(toMini: false)
        return true
    }

    func prepareForRotation() {
        guard let zoom = controller?.liveZoom, zoom.started, phase != .closing else { return }
        zoom.reset()
        phase = .visible
    }

    func settledZoom(closed: Bool) {
        guard let zoom = controller?.liveZoom else { return }
        if closed, phase == .closing, canDismiss {
            dismissPlayer(animated: false)
        } else {
            if closed { zoom.reset() }
            phase = .visible
            #if DEBUG && targetEnvironment(simulator)
            MoraTouchWindow.mark("presented")
            #endif
        }
    }

    private func dismissPlayer(animated: Bool = true) {
        guard let controller, let parent = controller.presentingViewController else { return }
        let model = controller.rootView.model
        parent.dismiss(animated: animated) { [weak controller] in
            // During a rapid zoom reversal the disappearance callback can arrive before
            // the presenting relationship is cleared. Only finish a fully detached player.
            guard controller?.presentingViewController == nil, model.onFinish != nil else { return }
            model.finish()
        }
    }

    @objc private func handlePan(_ pan: UIPanGestureRecognizer) {
        guard let view = pan.view else { return }
        #if DEBUG && targetEnvironment(simulator)
        if pan.state == .began { MoraTouchWindow.mark("panBegan") }
        if pan.state == .cancelled { MoraTouchWindow.mark("panCancelled") }
        if pan.state == .ended { MoraTouchWindow.mark("panEnded") }
        #endif
        let space: UIView = view.window ?? view
        if pan === edge {
            let sign: CGFloat = edge.edges == .right ? -1 : 1
            handle(pan.state, dy: sign * pan.translation(in: space).x, vy: sign * pan.velocity(in: space).x, height: space.bounds.width)
        } else {
            handle(pan.state, dy: pan.translation(in: space).y, vy: pan.velocity(in: space).y, height: space.bounds.height)
        }
    }

    func handle(_ state: UIGestureRecognizer.State, dy: CGFloat, vy: CGFloat, height: CGFloat) {
        guard let controller else { return }
        if let zoom = controller.liveZoom {
            guard phase == .opening || phase == .visible else { return }
            switch state {
            case .began:
                zoom.beginPan()
            case .changed:
                zoom.updatePan(distance: dy, extent: height)
            case .ended, .cancelled, .failed:
                if canDismiss && NativePlayerDismissal.confirms(ended: state == .ended, distance: dy, velocity: vy, customHeight: nil) {
                    requestClose()
                } else {
                    #if DEBUG && targetEnvironment(simulator)
                    MoraTouchWindow.mark("closeCancelled")
                    #endif
                    zoom.move(toMini: false)
                }
            default: break
            }
            return
        }
        let custom = controller.transitionController
        switch state {
        case .began:
            // Keep interactive dismissal on iOS 17 once presentation is complete.
            if phase == .visible, canDismiss, let custom {
                custom.interactive = UIPercentDrivenInteractiveTransition()
                controller.dismiss(animated: true)
            }
        case .changed:
            custom?.interactive?.update(min(1, max(0, dy) / (max(320, height) * 0.45)))
        case .ended, .cancelled, .failed:
            let close = NativePlayerDismissal.confirms(ended: state == .ended, distance: dy,
                                                        velocity: vy, customHeight: custom == nil ? nil : height)
            if let driver = custom?.interactive {
                custom?.interactive = nil
                if close { driver.finish() } else { driver.cancel() }
            } else if close {
                requestClose()
            }
        default:
            break
        }
    }
}

/// Keep one live hosting controller throughout the trip. UIKit owns the modal
/// and orientation. The same property animator can be scrubbed or reversed
/// before either endpoint, without an intervening dismiss/present transaction.
@MainActor private final class NativePlayerZoom: NSObject {
    private weak var player: NativePlayerHostingController?
    private weak var source: UIView?
    private let clip = UIView()
    private let shade = UIView()
    private let reopen = UIButton(type: .custom)
    private var animator: UIViewPropertyAnimator?
    private var startsClosed = true
    private var dragStart: CGFloat?
    private(set) var started = false
    #if DEBUG && targetEnvironment(simulator)
    private static var heldFirstOpening = false
    private var holdNextCollapse = false
    #endif

    init(_ player: NativePlayerHostingController, source: UIView) {
        self.player = player
        self.source = source
        super.init()
        clip.backgroundColor = .black
        clip.layer.cornerCurve = .continuous
        shade.backgroundColor = UIColor.black.withAlphaComponent(0.45)
        shade.isUserInteractionEnabled = false
        shade.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        reopen.accessibilityLabel = "Открыть плеер"
        reopen.addTarget(self, action: #selector(hold), for: .touchDown)
        reopen.addTarget(self, action: #selector(expand), for: .touchUpInside)
        reopen.addTarget(self, action: #selector(resume), for: [.touchCancel, .touchUpOutside])
    }

    func start() {
        guard !started, let player, let container = player.view.superview else { return }
        started = true
        shade.frame = container.bounds
        container.insertSubview(shade, belowSubview: player.view)
        makeAnimator(fromMini: true)
        animator?.startAnimation()
        #if DEBUG && targetEnvironment(simulator)
        // XCTest waits for app quiescence between gestures. Keep only the
        // animation in-flight. All touches must still come from the simulator.
        if !Self.heldFirstOpening, ProcessInfo.processInfo.arguments.contains("--touch-phase-control"),
           let animator, animator.state == .active, animator.isRunning {
            Self.heldFirstOpening = true
            holdNextCollapse = true
            animator.pauseAnimation()
            animator.fractionComplete = 0.85
            MoraTouchWindow.mark("phaseOpeningHeld")
        }
        CADisplayLink(target: self, selector: #selector(firstFrame(_:))).add(to: .main, forMode: .common)
        #endif
    }

    #if DEBUG && targetEnvironment(simulator)
    @objc private func firstFrame(_ link: CADisplayLink) {
        link.invalidate()
        if player?.viewIfLoaded?.window != nil { MoraTouchWindow.mark("firstFrame") }
    }
    #endif

    private func makeAnimator(fromMini: Bool) {
        guard let view = player?.viewIfLoaded, let container = view.superview else { return }
        let bounds = view.bounds
        let target = source.map { $0.convert($0.bounds, to: container) } ?? .zero
        let fade = UIAccessibility.isReduceMotionEnabled || target.isEmpty || bounds.width > bounds.height
        let scale = fade ? 1 : target.width / max(1, bounds.width)
        let height = fade ? bounds.height : target.height / max(0.01, scale)
        let pill = CGRect(x: bounds.minX, y: bounds.midY - height / 2, width: bounds.width, height: height)
        let transform = CGAffineTransform(translationX: target.midX - view.center.x, y: target.midY - view.center.y)
            .scaledBy(x: scale, y: scale)
        // A moving clip keeps the SwiftUI layout and artwork aspect ratio stable.
        let apply: (Bool) -> Void = { [clip, shade] mini in
            view.transform = mini && !fade ? transform : .identity
            view.alpha = mini ? 0 : 1
            clip.frame = mini ? pill : bounds
            clip.layer.cornerRadius = mini && !fade ? min(26, height / 2) : 0
            shade.alpha = mini ? 0 : 1
        }
        startsClosed = fromMini
        UIView.performWithoutAnimation {
            apply(fromMini)
            if !fade { view.mask = self.clip }
        }
        let motion = UIViewPropertyAnimator(duration: fade ? 0.16 : 0.38, dampingRatio: 0.92) {
            apply(!fromMini)
        }
        motion.isUserInteractionEnabled = true
        motion.addCompletion { [weak self, weak motion] end in
            guard let self, let motion, self.animator === motion, end != .current else { return }
            self.animator = nil
            self.reopen.removeFromSuperview()
            view.mask = nil
            self.player?.dismissGesture?.settledZoom(closed: end == .start ? fromMini : !fromMini)
        }
        animator = motion
    }

    func beginPan() {
        guard started else { return }
        if animator == nil { makeAnimator(fromMini: false) }
        guard let animator else { return }
        if animator.state == .inactive || animator.isRunning { animator.pauseAnimation() }
        dragStart = startsClosed ? 1 - animator.fractionComplete : animator.fractionComplete
    }

    func updatePan(distance: CGFloat, extent: CGFloat) {
        guard let dragStart else { return }
        let f = NativePlayerDismissal.collapseFraction(start: dragStart, distance: distance, extent: extent)
        animator?.fractionComplete = startsClosed ? 1 - f : f
    }

    func move(toMini: Bool) {
        guard started, let player else { return }
        dragStart = nil
        if animator == nil && toMini { makeAnimator(fromMini: false) }
        guard let animator else { return }
        if toMini, let root = player.presentingViewController as? MoraRootViewController,
           let source, let container = player.view.superview, source.window != nil,
           !root.shell.miniOpenFrame.isEmpty, player.view.bounds.width < player.view.bounds.height {
            // During collapse UIKit still covers the mini. Mirror just its
            // measured open button (excluding all transport and dock buttons).
            reopen.frame = source.convert(root.shell.miniOpenFrame, to: container)
            container.addSubview(reopen)
        } else {
            reopen.removeFromSuperview()
        }
        animator.isReversed = startsClosed == toMini
        #if DEBUG && targetEnvironment(simulator)
        if toMini, holdNextCollapse, animator.state == .active {
            holdNextCollapse = false
            if animator.isRunning { animator.pauseAnimation() }
            animator.fractionComplete = startsClosed ? 0.15 : 0.85
            MoraTouchWindow.mark("phaseClosingHeld")
            return
        }
        #endif
        if !animator.isRunning { animator.startAnimation() }
    }

    @objc private func hold() {
        #if DEBUG && targetEnvironment(simulator)
        MoraTouchWindow.mark("reopenDown")
        #endif
        if let animator, animator.isRunning { animator.pauseAnimation() }
    }
    @objc private func resume() {
        if let animator, !animator.isRunning { animator.startAnimation() }
    }
    @objc private func expand() {
        #if DEBUG && targetEnvironment(simulator)
        MoraTouchWindow.mark("reopenAction")
        #endif
        (player?.presentingViewController as? MoraRootViewController)?.shell.openPlayerFromMini()
        resume()
    }

    func reset() {
        if animator?.state == .active { animator?.stopAnimation(true) }
        animator = nil
        dragStart = nil
        reopen.removeFromSuperview()
        shade.removeFromSuperview()
        player?.viewIfLoaded?.mask = nil
        player?.viewIfLoaded?.transform = .identity
        player?.viewIfLoaded?.alpha = 1
    }
}

private final class NativePlayerTransitionController: NSObject, UIViewControllerTransitioningDelegate, UIViewControllerAnimatedTransitioning {
    weak var sourceView: UIView?
    private var presenting = true
    var interactive: UIPercentDrivenInteractiveTransition?

    init(sourceView: UIView) {
        self.sourceView = sourceView
        super.init()
    }

    func animationController(forPresented presented: UIViewController, presenting: UIViewController, source: UIViewController) -> UIViewControllerAnimatedTransitioning? {
        self.presenting = true
        return self
    }

    func animationController(forDismissed dismissed: UIViewController) -> UIViewControllerAnimatedTransitioning? {
        self.presenting = false
        return self
    }

    func interactionControllerForDismissal(using animator: UIViewControllerAnimatedTransitioning) -> UIViewControllerInteractiveTransitioning? {
        interactive
    }

    func transitionDuration(using transitionContext: UIViewControllerContextTransitioning?) -> TimeInterval {
        if UIAccessibility.isReduceMotionEnabled { return presenting ? 0.2 : 0.18 }
        return presenting ? 0.44 : 0.40
    }

    func animateTransition(using ctx: UIViewControllerContextTransitioning) {
        let container = ctx.containerView
        guard let fromVC = ctx.viewController(forKey: .from),
              let toVC = ctx.viewController(forKey: .to) else {
            ctx.completeTransition(false)
            return
        }
        let reduce = UIAccessibility.isReduceMotionEnabled
        let targetFrame = ctx.finalFrame(for: toVC)
        let pillFrame: CGRect = {
            if let sourceView, sourceView.window != nil {
                return sourceView.convert(sourceView.bounds, to: container)
            }
            return CGRect(x: 14, y: container.bounds.height - 130, width: max(120, container.bounds.width - 28), height: 56)
        }()

        if presenting {
            guard let toView = ctx.view(forKey: .to) else { ctx.completeTransition(false); return }
            let dim = UIView(frame: container.bounds)
            dim.backgroundColor = UIColor.black.withAlphaComponent(0.45)
            dim.alpha = 0
            container.addSubview(dim)
            toView.frame = reduce ? targetFrame : pillFrame
            toView.layer.cornerCurve = .continuous
            toView.layer.cornerRadius = reduce ? 0 : pillFrame.height / 2
            toView.layer.masksToBounds = true
            if reduce { toView.alpha = 0 }
            container.addSubview(toView)
            let snapshot = sourceView?.snapshotView(afterScreenUpdates: false)
            if !reduce, let snapshot {
                snapshot.isUserInteractionEnabled = false
                snapshot.frame = toView.bounds
                snapshot.autoresizingMask = [.flexibleWidth, .flexibleHeight]
                toView.addSubview(snapshot)
            }
            sourceView?.isHidden = true

            let animator = UIViewPropertyAnimator(duration: transitionDuration(using: ctx), dampingRatio: reduce ? 1.0 : 0.88) {
                dim.alpha = 1
                toView.frame = targetFrame
                toView.layer.cornerRadius = 0
                toView.alpha = 1
                snapshot?.alpha = 0
                if !reduce { fromVC.view.transform = CGAffineTransform(scaleX: 0.95, y: 0.95) }
            }
            animator.isUserInteractionEnabled = true
            animator.addCompletion { _ in
                dim.removeFromSuperview()
                snapshot?.removeFromSuperview()
                fromVC.view.transform = .identity
                let completed = !ctx.transitionWasCancelled
                if !completed { self.sourceView?.isHidden = false }
                ctx.completeTransition(completed)
            }
            animator.startAnimation()
        } else {
            guard let fromView = ctx.view(forKey: .from) else { ctx.completeTransition(false); return }
            let dim = UIView(frame: container.bounds)
            dim.backgroundColor = UIColor.black.withAlphaComponent(0.45)
            container.insertSubview(dim, belowSubview: fromView)
            fromView.layer.cornerCurve = .continuous
            fromView.layer.masksToBounds = true
            let animator = UIViewPropertyAnimator(duration: transitionDuration(using: ctx), dampingRatio: reduce ? 1.0 : 0.9) {
                dim.alpha = 0
                fromVC.view.transform = .identity
                toVC.view.transform = .identity
                if reduce {
                    fromView.alpha = 0
                } else {
                    fromView.frame = pillFrame
                    fromView.layer.cornerRadius = pillFrame.height / 2
                    fromView.alpha = 0.2
                }
            }
            animator.addCompletion { _ in
                dim.removeFromSuperview()
                toVC.view.transform = .identity
                let completed = !ctx.transitionWasCancelled
                if completed {
                    self.sourceView?.isHidden = false
                } else {
                    fromView.frame = container.bounds
                    fromView.layer.cornerRadius = 0
                    fromView.alpha = 1
                }
                ctx.completeTransition(completed)
            }
            animator.startAnimation()
        }
    }
}

@MainActor enum NativePlayerSheet {
    /// `finished` receives "close" or "more" («Ещё»: the page opens its own full player).
    static func present(host: NativeMixHost, from parent: UIViewController, sourceView: UIView? = nil, finished: @escaping (String) -> Void) {
        let resolvedSource = sourceView ?? (parent as? MoraRootViewController)?.miniPlayerSourceView
        let model = NativePlayerModel(host: host)
        #if DEBUG && targetEnvironment(simulator)
        MoraTouchWindow.mark("modelReady")
        #endif
        let controller = NativePlayerHostingController(rootView: NativePlayerView(model: model))
        #if DEBUG && targetEnvironment(simulator)
        MoraTouchWindow.mark("hostReady")
        #endif
        model.controller = controller
        model.onFinish = finished
        controller.overrideUserInterfaceStyle = MoraThemeStore.shared.theme == .light ? .light : .dark
        if #available(iOS 18.0, *), let resolvedSource, parent is MoraRootViewController, sourceView == nil {
            controller.modalPresentationStyle = .overFullScreen
            controller.liveZoom = NativePlayerZoom(controller, source: resolvedSource)
        } else if #available(iOS 18.0, *), resolvedSource != nil {
            let options = UIViewController.Transition.ZoomOptions()
            options.dimmingColor = UIColor.black.withAlphaComponent(0.45)
            options.interactiveDismissShouldBegin = { [weak controller] context in
                controller?.dismissGesture?.allowsZoom(at: context.location, velocity: context.velocity) ?? true
            }
            controller.preferredTransition = .zoom(options: options) { [weak parent, weak sourceView] _ in
                sourceView ?? (parent as? MoraRootViewController)?.miniPlayerSourceView
            }
        } else if let resolvedSource {
            let delegate = NativePlayerTransitionController(sourceView: resolvedSource)
            controller.transitionController = delegate
            controller.modalPresentationStyle = .custom
            controller.transitioningDelegate = delegate
        } else {
            controller.modalPresentationStyle = .pageSheet
            controller.sheetPresentationController?.prefersGrabberVisible = true
        }
        if resolvedSource != nil { controller.dismissGesture = NativePlayerDismissGesture(controller: controller) }
        parent.present(controller, animated: controller.liveZoom == nil) { [weak controller] in
            #if DEBUG && targetEnvironment(simulator)
            if controller?.liveZoom == nil { MoraTouchWindow.mark("presented") }
            #endif
            controller?.dismissGesture?.presentationCompleted()
        }
    }
}

final class NativePlayerClock: ObservableObject {
    @Published var anchor = NativePlaybackAnchor(position: 0, rate: 0)
    @Published var blendProgress = 0.0
}

final class NativePlayerModel: ObservableObject {
    @Published var state = NativePlayerState()
    let clock = NativePlayerClock()
    @Published private(set) var artwork: UIImage?
    @Published private(set) var blurredArtwork: UIImage?
    @Published private(set) var nextArtwork: UIImage?
    @Published private(set) var mixingNow = false
    @Published var ratingChip: (logId: Int, styleName: String)?
    @Published private(set) var ratingBusy = false
    @Published private(set) var artists: [NativeCatalogLink] = []
    @Published private(set) var albumPath: String?
    private var navigationTrack = ""
    private let waveformCache = NativeWaveformCache()
    private var upcomingCache = NativeUpcomingCache()
    private var nextArtworkKey: NativeNextArtwork?
    private var nextArtworkTask: Task<Void, Never>?
    private var artworkTask: Task<Void, Never>?
    private var lastBlendStyleName: String?
    private var ratingDismissTask: Task<Void, Never>?
    private var shownRatingLogIds: Set<Int> = []
    /// The seek target from the moment the finger lifts until the host reports it.
    @Published private var pendingSeek: NativePlayerSeek?
    private var completedSeek: UUID?
    var scrub: Double? { pendingSeek?.time }
    @Published private(set) var reaction = 0
    @Published private(set) var modes = NativePlaybackModes()
    @Published private(set) var changingMode = false
    @Published var actionError: String?
    @Published private(set) var banner: String?
    @Published private(set) var offline = false
    @Published private(set) var automixStyle = "auto"
    @Published var playlistTarget: [NativeTrack] = []
    fileprivate var cachedLyrics: NativeLyricsDisplay?
    weak var controller: UIViewController?
    var onFinish: ((String) -> Void)?
    private var action = "close"
    private let host: NativeMixHost
    private var timer: Timer?
    private var mixReadTask: Task<Void, Never>?
    private var mixEdits = NativeMixEdits()
    private var artworkKey = ""

    init(host: NativeMixHost) {
        self.host = host
        if let store = NativeShellStore.shared {
            // Seed the first layout from the mini. The publishers below deliver
            // their current values on subscription. The first host refresh starts
            // links and waveform work for the confirmed track after attachment.
            if store.nativePlaying {
                let p = store.player
                self.state = NativePlayerState([
                    "active": true,
                    "playing": p.playing,
                    "position": store.playbackProgress.position,
                    "duration": store.playbackProgress.duration,
                    "entryId": p.entryId,
                    "currentTrack": ["trackId": p.trackId, "title": p.title, "artist": p.artist],
                ])
                self.clock.anchor = NativePlaybackAnchor(position: self.state.position, rate: self.state.playing ? 1 : 0)
                self.clock.blendProgress = self.state.blendProgress
                self.artwork = store.artwork ?? store.byId[p.trackId]?.cover.flatMap { NativeCovers.cached($0) }
                self.reaction = store.reaction(p.trackId)
            } else if let now = store.ui.now {
                self.state = NativePlayerState([
                    "active": true,
                    "playing": now.playing,
                    "position": now.position,
                    "duration": now.duration,
                    "entryId": now.entryId,
                    "currentTrack": ["trackId": now.id, "title": now.title, "artist": now.artist],
                ])
                self.clock.anchor = NativePlaybackAnchor(position: self.state.position, rate: self.state.playing ? 1 : 0)
                self.clock.blendProgress = self.state.blendProgress
                self.artwork = now.cover.flatMap { NativeCovers.cached($0) }
                self.reaction = store.reaction(now.id)
            }
            store.$ui.map(\.playback).removeDuplicates().assign(to: &$modes)
            store.$banner.assign(to: &$banner)
            store.$offline.assign(to: &$offline)
        }
    }
    #if DEBUG
    var visualCheck = false
    @Published var visualShowLyrics = false
    #if targetEnvironment(simulator)
    var visualHeaderMidX: CGFloat = 0
    var visualHeadingMidX: CGFloat = 0
    #endif
    func installVisualFixture() {
        visualCheck = true
        state = NativePlayerState(["active": true, "playing": true, "duration": 180.0, "position": 160.0,
            "entryId": "visual-a", "currentTrack": ["title": "MORA · Native Player", "artist": "Проверка интерфейса", "trackId": "visual-a"],
            "blend": ["index": 1, "progress": 0.4], "upcoming": [["entryId": "visual-b", "title": "Следующий трек", "artist": "Очередь", "transition": ["method": "beatmatch_blend"]]]])
        clock.anchor = NativePlaybackAnchor(position: state.position, rate: 1)
        clock.blendProgress = state.blendProgress
        modes = NativeShellStore.shared?.ui.playback ?? NativePlaybackModes()
        artists = [NativeCatalogLink(["id": "77", "title": "Native Artist", "path": "/catalog/artist/77"])!]
        albumPath = "/catalog/album/88"
        artwork = UIGraphicsImageRenderer(size: CGSize(width: 600, height: 600)).image { ctx in
            UIColor(Color.moraMint).setFill(); ctx.fill(CGRect(x: 0, y: 0, width: 600, height: 600))
            UIImage(systemName: "waveform", withConfiguration: UIImage.SymbolConfiguration(pointSize: 250))?.withTintColor(.black).draw(in: CGRect(x: 100, y: 170, width: 400, height: 260))
        }
    }
    #endif

    /// Polls only while the sheet is on screen and the app is in the foreground.
    func start() {
        #if DEBUG
        if visualCheck { return }
        #endif
        guard timer == nil else { return }
        let timer = Timer(timeInterval: 1.0, repeats: true) { [weak self] _ in self?.refresh() }
        RunLoop.main.add(timer, forMode: .default)
        self.timer = timer
        retryMissingArtwork()
        refresh()
        if NativeShellStore.shared?.sharedLibrary == true {
            let read = mixEdits
            mixReadTask = Task { @MainActor [weak self, weak timer] in
                guard !Task.isCancelled, let timer, self?.timer === timer,
                      let settings = try? await NativeServerApp.request("GET", "/api/settings"),
                      !Task.isCancelled, let self, self.timer === timer,
                      let automix = self.mixEdits.applying(to: settings, since: read)["automix"] as? [String: Any] else { return }
                if let style = automix["style"] as? String, self.automixStyle != style { self.automixStyle = style }
                if let enabled = automix["enabled"] as? Bool, self.modes.automix != enabled { self.modes.automix = enabled }
            }
        }
    }
    func stop() {
        timer?.invalidate(); timer = nil
        mixReadTask?.cancel()
        mixReadTask = nil
        if let task = artworkTask {
            task.cancel()
            artworkTask = nil
            artworkKey = ""
        }
        if let task = nextArtworkTask {
            task.cancel()
            nextArtworkTask = nil
            nextArtworkKey = nil
        }
    }

    // Revisit misses on the next regular refresh, not on every playback tick.
    func retryMissingArtwork() {
        if artwork == nil, artworkTask == nil { artworkKey = "" }
        if nextArtwork == nil, nextArtworkTask == nil { nextArtworkKey = nil }
    }

    private static let backdropCIContext = CIContext(options: [.useSoftwareRenderer: false])

    private static func makeBlurredArtwork(_ image: UIImage) -> UIImage? {
        guard let cg = image.cgImage else { return nil }
        let ciInput = CIImage(cgImage: cg)
        let maxDim = max(ciInput.extent.width, ciInput.extent.height)
        let scale = maxDim > 110 ? 110.0 / maxDim : 1.0
        let scaled = scale < 1.0 ? ciInput.transformed(by: CGAffineTransform(scaleX: scale, y: scale)) : ciInput
        guard let filter = CIFilter(name: "CIGaussianBlur") else { return nil }
        filter.setValue(scaled.clampedToExtent(), forKey: kCIInputImageKey)
        filter.setValue(18.0, forKey: kCIInputRadiusKey)
        guard let out = filter.outputImage,
              let cgOut = backdropCIContext.createCGImage(out, from: scaled.extent) else { return nil }
        return UIImage(cgImage: cgOut)
    }

    func refresh() {
        #if DEBUG
        if visualCheck { return }
        #endif
        if let current = NativeShellStore.shared?.offline, current != offline { offline = current }
        // An answer from a stopped presentation must not start new metadata reads.
        guard let timer else { return }
        let seekID = completedSeek
        host.playerState { [weak self, weak timer] result in
            guard let self, let timer, self.timer === timer, case .success(let value) = result,
                  NativeMixTimeline.currentHostUpdate(value, latest: self.host.snapshot) else { return }
            var next = NativePlayerState(value)
            let restored = !next.active ? NativeShellStore.shared?.ui.now : nil
            if let restored {
                next = NativePlayerState(["active": true, "playing": restored.playing, "entryId": restored.entryId,
                    "position": restored.position, "duration": restored.duration,
                    "currentTrack": ["trackId": restored.id, "title": restored.title, "artist": restored.artist]])
            }
            let stationAnchor = MainActor.assumeIsolated { StationSelection.shared.apply(to: &next) }
            if stationAnchor == nil {
                MainActor.assumeIsolated {
                    let store = NativeShellStore.shared
                    let queue = NativeQueueController.shared
                    let wave = StationSelection.shared.device == nil && queue.handlesWaveNext && queue.currentEntry?.entryId == next.entryId
                    let rows = self.upcomingCache.rows(for: next, source: store, revision: store?.playerQueueRevision ?? 0,
                                                       waveRevision: wave ? queue.entriesRevision : nil,
                                                       waveIndex: wave ? queue.index : nil) { result in
                        let metadata: (String, String) -> NativePlayerRow? = { entry, id in
                            guard let track = store?.byId[id] else { return nil }
                            return NativePlayerRow(id: entry, trackId: id, title: track.title, artist: track.artist,
                                                   automix: false, cover: track.cover, artwork: nil)
                        }
                        if wave {
                            // Only the controller knows which entries Wave can actually advance to.
                            let order = queue.entries.dropFirst(queue.index + 1).lazy.map { (entryId: $0.entryId, trackId: $0.trackId) }
                            result.mergeUpcoming(order, metadata: metadata)
                        } else if let store, let at = store.queue.firstIndex(where: { $0.entryId == result.entryId }) {
                            let order = store.queue.dropFirst(at + 1).lazy.map { (entryId: $0.entryId, trackId: $0.trackId) }
                            result.mergeUpcoming(order, metadata: metadata, includeExtra: { store.reaction($0) >= 0 })
                        }
                    }
                    next.upcoming = rows
                }
            }
            let nextReaction = MainActor.assumeIsolated { StationSelection.shared.changedTrack } ? 0 : (NativeShellStore.shared?.reaction(next.trackId) ?? 0)
            if nextReaction != self.reaction { self.reaction = nextReaction }
            if !next.active { self.stop(); self.close("close"); return }
            let wasBlending = self.state.blending
            if next.blending {
                self.lastBlendStyleName = next.activeMixLabel ?? self.lastBlendStyleName
            }
            if next.blending && !wasBlending {
                let impact: UIImpactFeedbackGenerator.FeedbackStyle = NativePlayerState.isHardImpact(
                    djStyle: next.activeDjStyle,
                    method: next.activeMixMethod
                ) ? .heavy : .soft
                UIImpactFeedbackGenerator(style: impact).impactOccurred()
            }
            let anchor = stationAnchor ?? NativePlaybackAnchor(position: next.position, playing: next.playing, host: value)
            if anchor != self.clock.anchor && (anchor.rate != 0 || self.clock.anchor.rate != 0 ||
                anchor.position != self.clock.anchor.position || next.entryId != self.state.entryId) {
                self.clock.anchor = anchor
            }
            if self.pendingSeek?.resolved(entry: next.entryId, after: seekID) == true {
                self.pendingSeek = nil
                self.completedSeek = nil
            }
            if abs(self.clock.blendProgress - next.blendProgress) > 0.005 || next.blending != self.state.blending {
                self.clock.blendProgress = next.blendProgress
            }
            var discrete = next
            discrete.position = self.state.position
            discrete.blendProgress = self.state.blendProgress
            if discrete != self.state {
                self.state = next
            }
            if next.trackId != self.navigationTrack { self.loadNavigation(next.trackId) }
            self.loadNextArtworkIfNeeded(next.upcoming.first)
            let libraryTrack = NativeShellStore.shared?.byId[next.trackId]
            // NativeMixHost.reply always delivers playerState on DispatchQueue.main.
            let entryID = next.entryId, trackID = next.trackId
            let waveEntry = libraryTrack == nil && MainActor.assumeIsolated {
                NativeQueueController.shared.entries.contains {
                    $0.entryId == entryID && $0.trackId == trackID && $0.yandexId != nil
                }
            }
            let covers = next.artworkSources(cover: restored?.cover ?? libraryTrack?.cover,
                                             yandex: waveEntry || libraryTrack?.provider == "yandex")
            let key = "\(next.entryId)|\(next.trackId)|\(next.artworkReady)|\(covers)"
            if key != self.artworkKey {
                self.artworkTask?.cancel()
                self.artworkKey = key
                let itemArtwork = value["artwork"] as? MPMediaItemArtwork
                self.artworkTask = Task.detached(priority: .userInitiated) { [weak self] in
                    guard !Task.isCancelled else { return }
                    var candidate = itemArtwork?.image(at: CGSize(width: 600, height: 600))
                    for cover in covers where candidate == nil {
                        guard !Task.isCancelled else { return }
                        candidate = await NativeCovers.image(cover)
                    }
                    guard !Task.isCancelled else { return }
                    let image = candidate
                    if let image { _ = NativeCoverPalette.colors(for: image) }
                    guard !Task.isCancelled else { return }
                    let blurred = image.flatMap(Self.makeBlurredArtwork)
                    await MainActor.run { [weak self] in
                        guard !Task.isCancelled, let self, self.artworkKey == key else { return }
                        self.artworkTask = nil
                        if self.artwork !== image { self.artwork = image }
                        if self.blurredArtwork !== blurred { self.blurredArtwork = blurred }
                        MoraThemeManager.shared.updateDynamic(from: image)
                    }
                }
            }
        }
    }

    /// The same command path as the lock screen.
    private func send(_ action: String, time: Double? = nil, style: String? = nil, seekID: UUID? = nil) {
        let seekEntry = seekID == nil ? nil : pendingSeek?.entry
        let queueHandlesNext = action == "nexttrack" && MainActor.assumeIsolated { NativeQueueController.shared.handlesNext }
        let retryPlay = action == "play" && host.snapshot["failed"] as? Bool == true
        if let store = NativeShellStore.shared,
           !host.active || queueHandlesNext || (action == "previoustrack" && store.sharedLibrary) || retryPlay {
            Task { @MainActor in
                do {
                    if let seekEntry, self.state.entryId != seekEntry { throw CancellationError() }
                    if store.sharedLibrary {
                        try await NativeQueueController.shared.command(action, seekTime: time, expectedEntry: seekEntry)
                    } else {
                        var args: [String: Any] = ["action": action]
                        if let time { args["time"] = time }
                        if let style { args["style"] = style }
                        _ = try await store.call("playerCommand", args)
                    }
                    self.completeSeek(seekID, accepted: true)
                } catch {
                    self.completeSeek(seekID, accepted: false)
                    if !NativeShellStore.isCancelled(error) { self.actionError = error.localizedDescription }
                }
                self.refresh()
            }
            return
        }
        host.command(action, time: time, style: style, source: "player", expectedEntry: seekEntry) { [weak self] result in
            guard let self else { return }
            switch result {
            case .success(let reply):
                let applied = seekEntry == nil || (reply["entryId"] as? String == seekEntry &&
                    self.host.snapshot["entryId"] as? String == seekEntry)
                self.completeSeek(seekID, accepted: applied)
                if action == "pause" || (action == "seekto" && applied) {
                    Task { @MainActor in
                        let queue = NativeQueueController.shared
                        if let seekEntry, queue.currentEntry?.entryId != seekEntry ||
                            self.host.snapshot["entryId"] as? String != seekEntry { return }
                        queue.saveCurrentPosition()
                    }
                }
            case .failure(let error):
                self.completeSeek(seekID, accepted: false)
                if action == "mixnow" { self.actionError = error.localizedDescription }
            }
            self.refresh()
        }
    }
    private func completeSeek(_ id: UUID?, accepted: Bool) {
        guard let id, pendingSeek?.id == id else { return }
        guard accepted, pendingSeek?.entry == state.entryId else {
            pendingSeek = nil
            completedSeek = nil
            return
        }
        completedSeek = id
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
    }
    func transport(_ action: String) {
        if MainActor.assumeIsolated({ StationSelection.shared.route(action) }) { return }
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        if action == "play" || action == "pause" {
            // Freeze the displayed position until the host confirms its new rate.
            clock.anchor = NativePlaybackAnchor(position: clock.anchor.projected(), rate: 0)
            state.playing = action == "play"
        }
        send(action)
    }
    func mixNow(style: String? = nil) {
        guard MainActor.assumeIsolated({ StationSelection.shared.device == nil }) else { return }
        guard !mixingNow, !state.blending, let next = state.upcoming.first else { return }
        mixingNow = true
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        if !host.active, let store = NativeShellStore.shared {
            guard !store.sharedLibrary else {
                mixingNow = false
                store.show("Сначала включите воспроизведение")
                return
            }
            Task { @MainActor in
                defer { self.mixingNow = false }
                do {
                    var args: [String: Any] = ["action": "mixnow"]
                    if let style { args["style"] = style }
                    _ = try await store.call("playerCommand", args)
                    store.show("Сведение подготовлено")
                } catch { self.actionError = error.localizedDescription }
                self.refresh()
            }
            return
        }
        host.command("mixnow", style: style, source: "player", expectedPair: (state.entryId, next.id)) { [weak self] result in
            Task { @MainActor in
                guard let self else { return }
                self.mixingNow = false
                switch result {
                case .failure:
                    NativeShellStore.shared?.show("Не удалось свести прямо сейчас")
                case .success(let state):
                    NativeShellStore.shared?.show(state["mixPending"] as? Bool == true
                        ? "Ждём загрузки следующего трека" : "Сводим со следующим треком")
                }
                self.refresh()
            }
        }
    }
    @discardableResult
    func seek(to time: Double, expectedEntry: String? = nil, stationTrack: String? = nil) -> Bool {
        guard time.isFinite, !state.entryId.isEmpty else { return false }
        if let expectedEntry {
            guard state.entryId == expectedEntry,
                  MainActor.assumeIsolated({ StationSelection.shared.playback?.id }) == stationTrack else { return false }
        }
        if MainActor.assumeIsolated({ StationSelection.shared.route("seekto", time: time) }) {
            pendingSeek = nil
            completedSeek = nil
            return true
        }
        if host.active, host.snapshot["entryId"] as? String != state.entryId { refresh(); return false }
        let request = NativePlayerSeek(entry: state.entryId, time: time)
        pendingSeek = request
        completedSeek = nil
        send("seekto", time: time, seekID: request.id)
        return true
    }
    func rateTransition(_ rating: String) {
        guard let chip = ratingChip, !ratingBusy else { return }
        ratingBusy = true
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        let logId = chip.logId
        ratingDismissTask?.cancel()
        ratingDismissTask = nil
        ratingChip = nil
        Task { @MainActor in
            defer { self.ratingBusy = false }
            _ = try? await NativeServerApp.request("POST", "/api/automix/log/\(logId)/rating", body: ["rating": rating])
            NativeShellStore.shared?.show(rating == "good" ? "Отметили удачный переход" : "Учтём в будущих миксах")
        }
    }
    private func captureTransitionRatingChip(logId: Int?, styleName: String) {
        if let logId, logId > 0 {
            presentRatingChip(logId: logId, styleName: styleName)
            return
        }
        guard NativeShellStore.shared?.sharedLibrary == true else { return }
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(450))
            guard let res = try? await NativeServerApp.request("GET", "/api/automix/log?limit=1"),
                  let first = (res["items"] as? [[String: Any]])?.first,
                  let id = (first["id"] as? NSNumber)?.intValue, id > 0,
                  first["rating"] == nil || first["rating"] is NSNull else { return }
            self.presentRatingChip(logId: id, styleName: styleName)
        }
    }
    private func presentRatingChip(logId: Int, styleName: String) {
        guard shownRatingLogIds.insert(logId).inserted else { return }
        ratingDismissTask?.cancel()
        ratingChip = (logId, styleName)
        ratingDismissTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(8))
            guard !Task.isCancelled else { return }
            if self.ratingChip?.logId == logId {
                self.ratingChip = nil
            }
        }
    }
    @MainActor fileprivate func waveform(_ request: NativeWaveformRequest) async -> [Double] {
        let id = request.recording
        guard !Task.isCancelled, NativeShellStore.shared?.sharedLibrary == true else { return [] }
        if let cached = waveformCache[id] { return cached }

        var values: [Double] = []
        if request.revision > 0 {
            values = await NativeMixAnalysis.cachedPeaks(for: id)
        } else if let escaped = id.addingPercentEncoding(withAllowedCharacters: CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")) {
            let res = try? await NativeServerApp.request("GET", "/api/tracks/\(escaped)/analysis")
            guard !Task.isCancelled else { return [] }
            let analysis = res?["analysis"] as? [String: Any]
            values = (analysis?["peaks"] as? [NSNumber])?.map(\.doubleValue) ?? []
            if values.isEmpty { values = await NativeMixAnalysis.cachedPeaks(for: id) }
        }
        guard !Task.isCancelled else { return [] }
        return waveformCache.store(values, recording: id)
    }

    private func loadNextArtworkIfNeeded(_ nextRow: NativePlayerRow?) {
        let fallback = nextRow.flatMap { NativeShellStore.shared?.byId[$0.trackId]?.cover }
        let key = NativeNextArtwork(nextRow, fallback: fallback)
        guard key != nextArtworkKey else { return }
        nextArtworkTask?.cancel()
        nextArtworkTask = nil
        nextArtworkKey = key
        if nextArtwork != nil { nextArtwork = nil }
        guard let key else { return }
        nextArtworkTask = Task { @MainActor [weak self] in
            guard !Task.isCancelled else { return }
            var image: UIImage?
            if let bytes = key.embedded { image = await NativeCovers.embeddedImage(bytes) }
            if image == nil, !Task.isCancelled, let url = key.cover {
                image = await NativeCovers.image(url)
            }
            if let image, !Task.isCancelled {
                // Prepare the next background palette before SwiftUI reads it.
                _ = await Task.detached(priority: .utility) {
                    _ = NativeCoverPalette.colors(for: image)
                }.value
            }
            guard !Task.isCancelled, let self, self.nextArtworkKey == key else { return }
            self.nextArtworkTask = nil
            if let image { self.nextArtwork = image }
        }
    }

    func playbackMode(_ mode: String, enabled: Bool? = nil) {
        guard !changingMode, let store = NativeShellStore.shared else { return }
        changingMode = true
        UISelectionFeedbackGenerator().selectionChanged()
        Task { @MainActor in
            defer { changingMode = false }
            do {
                if store.sharedLibrary {
                    let qc = NativeQueueController.shared
                    if mode == "automix", let enabled {
                        // A Switch expresses a value. Inverting a separate GET
                        // can do the opposite when the displayed snapshot is old.
                        try await qc.saveMixMode(enabled: enabled)
                    } else {
                        try await qc.setMode(mode)
                    }
                    modes = NativePlaybackModes([
                        "shuffle": qc.shuffle,
                        "repeat": qc.repeatMode,
                        "automix": qc.automixEnabled,
                        "canShuffle": qc.entries.count > 1,
                    ])
                } else {
                    modes = NativePlaybackModes(try await store.call("playbackMode", ["mode": mode]) as? [String: Any] ?? [:])
                }
                if mode == "automix" { mixEdits.note(enabled: modes.automix) }
            }
            catch { if !NativeShellStore.isCancelled(error) { actionError = error.localizedDescription } }
        }
    }

    func setAutomixStyle(_ style: String) {
        guard !changingMode, let store = NativeShellStore.shared else { return }
        changingMode = true
        UISelectionFeedbackGenerator().selectionChanged()
        var automix: [String: Any] = ["enabled": style != "off"]
        if style != "off" { automix["style"] = style } else { automix["crossfadeEnabled"] = true }
        let body: [String: Any] = ["automix": automix]
        let labels = ["auto": "Авто", "smooth": "Плавное сведение", "tight": "Короткое сведение", "off": "Выключен"]
        let label = labels[style] ?? style
        Task<Void, Never> { @MainActor in
            defer { changingMode = false }
            do {
                if store.sharedLibrary {
                    try await NativeQueueController.shared.setAutomixStyle(style)
                } else {
                    _ = try await NativeServerApp.request("PUT", "/api/settings", body: body)
                }
                if style != "off" { automixStyle = style }
                modes.automix = style != "off"
                mixEdits.note(enabled: modes.automix, style: style == "off" ? nil : style)
                store.show("AutoMix · \(label)")
            } catch {
                if !NativeShellStore.isCancelled(error) { actionError = error.localizedDescription }
            }
        }
    }

    private static func unpackTrackLinks(_ value: ([NativeCatalogLink], String?)) -> (artists: [NativeCatalogLink], albumPath: String?) {
        (value.0, value.1)
    }
    private static func unpackTrackLinks(_ value: (String?, [NativeCatalogLink])) -> (artists: [NativeCatalogLink], albumPath: String?) {
        (value.1, value.0)
    }
    private static func unpackTrackLinks(_ value: [String: Any]) -> (artists: [NativeCatalogLink], albumPath: String?) {
        let artists = (value["artists"] as? [[String: Any]] ?? []).compactMap(NativeCatalogLink.init)
        let albumPath = (value["album"] as? String) ?? (value["albumPath"] as? String)
        return (artists, albumPath)
    }

    private func loadNavigation(_ id: String) {
        guard !id.isEmpty, let store = NativeShellStore.shared else { return }
        navigationTrack = id
        if !artists.isEmpty { artists = [] }
        if albumPath != nil { albumPath = nil }
        Task { @MainActor [weak self] in
            guard let self, self.state.trackId == id else { return }
            if store.sharedLibrary, let raw = store.localTrackLinks(id: id) {
                let links = Self.unpackTrackLinks(raw)
                artists = links.artists
                albumPath = links.albumPath
                return
            }
            do {
                let value = try await store.call("trackLinks", ["id": id]) as? [String: Any]
                guard state.trackId == id else { return }
                artists = (value?["artists"] as? [[String: Any]] ?? []).compactMap(NativeCatalogLink.init)
                albumPath = value?["album"] as? String
            } catch { if navigationTrack == id { navigationTrack = "" } }
        }
    }

    func navigate(_ path: String) {
        controller?.presentingViewController?.dismiss(animated: true) {
            guard let store = NativeShellStore.shared else { return }
            if path.hasPrefix("/artist/"), let name = String(path.dropFirst(8)).removingPercentEncoding {
                store.openArtist(name)
            } else {
                store.go(path)
            }
        }
    }

    func open(_ destination: String) {
        guard MainActor.assumeIsolated({ !StationSelection.shared.changedTrack }) else { return }
        if destination == "album", let albumPath { navigate(albumPath); return }
        if destination == "artist", let artist = artists.first { navigate(artist.path); return }
        let id = state.trackId
        guard let store = NativeShellStore.shared else { return }
        Task { @MainActor in
            if store.sharedLibrary, let raw = store.localTrackLinks(id: id) {
                guard state.trackId == id, !StationSelection.shared.changedTrack else { return }
                let links = Self.unpackTrackLinks(raw)
                artists = links.artists
                albumPath = links.albumPath
                if let path = destination == "album" ? links.albumPath : links.artists.first?.path {
                    navigate(path)
                } else {
                    actionError = NativeShellError.page.localizedDescription
                }
                return
            }
            do {
                let value = try await store.call("trackLinks", ["id": id]) as? [String: Any]
                guard state.trackId == id, !StationSelection.shared.changedTrack else { return }
                let links = (value?["artists"] as? [[String: Any]] ?? []).compactMap(NativeCatalogLink.init)
                guard let path = destination == "album" ? value?["album"] as? String : links.first?.path else { throw NativeShellError.page }
                navigate(path)
            } catch {
                if NativeShellStore.isCancelled(error) { return }
                actionError = (error as NSError).userInfo["WKJavaScriptExceptionMessage"] as? String ?? error.localizedDescription
            }
        }
    }

    func trackWave() {
        guard MainActor.assumeIsolated({ !StationSelection.shared.changedTrack }) else { return }
        let current = state
        Task { @MainActor in
            guard current.entryId == state.entryId, !StationSelection.shared.changedTrack else { return }
            do { try await NativeQueueController.shared.startTrackWave(current.trackId, title: current.title) }
            catch { if !NativeShellStore.isCancelled(error) { actionError = error.localizedDescription } }
        }
    }

    func versions(trackId: String? = nil) {
        guard MainActor.assumeIsolated({ !StationSelection.shared.changedTrack }) else { return }
        let id = trackId ?? state.trackId
        guard !id.isEmpty else { return }
        NativeShellStore.shared?.presentVersions(id: id, from: controller)
    }

    func openQueuedAlbum(_ trackId: String) {
        Task { @MainActor in
            guard let album = NativeShellStore.shared?.localTrackLinks(id: trackId)?.album else { return }
            navigate(album)
        }
    }

    func addToPlaylist() {
        guard MainActor.assumeIsolated({ !StationSelection.shared.changedTrack }) else { return }
        guard !state.trackId.isEmpty else { return }
        let track = NativeShellStore.shared?.byId[state.trackId]
            ?? NativeTrack(["id": state.trackId, "title": state.title, "artist": state.artist, "duration": state.duration])
        if let track { playlistTarget = [track] }
    }

    func dislikeUpcoming(_ entry: String, trackId: String) {
        guard let store = NativeShellStore.shared else { return }
        if store.sharedLibrary {
            editQueue("dislike", entry)
        } else {
            store.react(id: trackId, value: -1)
            editQueue("remove", entry)
        }
    }

    /// The page owns the queue (lib/native-ui.ts `queueEdit`); its next snapshot redraws the list.
    func editQueue(_ action: String, _ entry: String, after: String? = nil) {
        guard let store = NativeShellStore.shared else { return }
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        var args: [String: Any] = ["action": action, "entry": entry]
        if let after { args["after"] = after }
        Task { @MainActor in
            do {
                if store.sharedLibrary {
                    try await NativeQueueController.shared.editQueue(action: action, entryId: entry, after: after)
                } else {
                    _ = try await store.call("queueEdit", args)
                }
            }
            catch {
                if NativeShellStore.isCancelled(error) { refresh(); return }
                actionError = (error as NSError).userInfo["WKJavaScriptExceptionMessage"] as? String ?? error.localizedDescription
            }
            refresh()
        }
    }

    func react(_ value: Int) {
        guard MainActor.assumeIsolated({ !StationSelection.shared.changedTrack }) else { return }
        guard let store = NativeShellStore.shared else { return }
        reaction = reaction == value ? 0 : value
        store.react(id: state.trackId, value: reaction)
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
    }

    func close(_ action: String) {
        self.action = action
        MainActor.assumeIsolated {
            if let player = controller as? NativePlayerHostingController, player.presentedViewController == nil,
               let gesture = player.dismissGesture {
                gesture.requestClose()
            } else {
                // Dismiss the whole stack when a picker is above the player.
                controller?.presentingViewController?.dismiss(animated: true)
            }
        }
    }
    /// Also reached by swipe-down, which dismisses without close().
    func finish() {
        stop()
        ratingDismissTask?.cancel()
        ratingDismissTask = nil
        onFinish?(action); onFinish = nil
    }
}

/// Sleep timer of native playback. The page's timer (lib/sleepTimer.ts) cannot run while WebContent is
/// suspended in the background, so this one lives next to the host: a wall-clock deadline (a phone that slept
/// past it pauses on the next tick) or the end of the current track, where an AutoMix blend counts as the end.
final class NativeSleepTimer: ObservableObject {
    static let shared = NativeSleepTimer()
    enum Mode: Equatable { case until(Date), endOfTrack(entryId: String), tracks(remaining: Int, entryId: String) }
    @Published private(set) var mode: Mode?
    private var timer: Timer?

    func set(_ mode: Mode?) {
        self.mode = mode
        NativeMixHost.shared.sleepGain(1)
        timer?.invalidate(); timer = nil
        guard mode != nil else { return }
        // Audio playback keeps the app running in the background, so the main run loop keeps ticking.
        let timer = Timer(timeInterval: 1.0, repeats: true) { [weak self] _ in self?.tick() }
        RunLoop.main.add(timer, forMode: .default)
        self.timer = timer
    }

    private func tick() {
        guard let mode else { return }
        let host = NativeMixHost.shared
        switch mode {
        case .until(let date):
            let seconds = date.timeIntervalSinceNow
            if seconds <= 0 { finish(host) } else { host.sleepGain(NativeSleepStep.fade(seconds: seconds)) }
        case .endOfTrack(let entry): checkTracks(host, count: 1, entry: entry, expected: mode)
        case .tracks(let count, let entry): checkTracks(host, count: count, entry: entry, expected: mode)
        }
    }

    private func checkTracks(_ host: NativeMixHost, count: Int, entry: String, expected: Mode) {
        // The sleep decision uses the host's transitionStart and blend,
        // never the display queue. This timer also runs with the screen off.
        host.playerState(includeQueue: false) { [weak self] result in
            guard let self, self.mode == expected, case .success(let value) = result else { return }
            let step = NativeSleepStep.evaluate(remaining: count, entryId: entry, state: NativePlayerState(value))
            if step.finished { self.finish(host); return }
            if step.entryId != entry { self.mode = .tracks(remaining: step.remaining, entryId: step.entryId) }
            host.sleepGain(step.gain)
        }
    }

    private func finish(_ host: NativeMixHost) {
        host.command("pause", source: "player") { _ in }
        set(nil)
    }

    /// «23 мин», «конец трека», nil when off.
    var label: String? {
        switch mode {
        case .until(let date): return "\(max(1, Int((date.timeIntervalSinceNow / 60).rounded(.up)))) мин"
        case .endOfTrack: return "конец трека"
        case .tracks(let count, _): return "ещё треков: \(count)"
        case nil: return nil
        }
    }
}

enum MoraTheme: String, CaseIterable {
    case emerald, amoled, dynamic, light

    var title: String {
        switch self {
        case .emerald: return "Изумруд"
        case .amoled: return "AMOLED"
        case .dynamic: return "Динамическая"
        case .light: return "Светлая"
        }
    }
}

final class MoraThemeStore: @unchecked Sendable {
    static let shared = MoraThemeStore()
    static let defaultsKey = "mora.ui.theme"
    private let lock = NSLock()
    private var _theme: MoraTheme
    private var _dynamicAccent: UIColor = UIColor(red: 74 / 255, green: 222 / 255, blue: 154 / 255, alpha: 1)
    private var _dynamicBg: UIColor = UIColor(red: 5 / 255, green: 13 / 255, blue: 10 / 255, alpha: 1)
    private var _dynamicSurface: UIColor = UIColor(red: 13 / 255, green: 25 / 255, blue: 20 / 255, alpha: 1)
    private var _dynamicElevated: UIColor = UIColor(red: 20 / 255, green: 38 / 255, blue: 30 / 255, alpha: 1)

    private init() {
        let saved = UserDefaults.standard.string(forKey: Self.defaultsKey) ?? "emerald"
        _theme = MoraTheme(rawValue: saved) ?? .emerald
    }

    var theme: MoraTheme {
        lock.lock(); defer { lock.unlock() }
        return _theme
    }

    func setTheme(_ theme: MoraTheme) {
        lock.lock(); _theme = theme; lock.unlock()
        UserDefaults.standard.set(theme.rawValue, forKey: Self.defaultsKey)
    }

    func setDynamic(accent: UIColor, bg: UIColor, surface: UIColor, elevated: UIColor) {
        lock.lock()
        _dynamicAccent = accent
        _dynamicBg = bg
        _dynamicSurface = surface
        _dynamicElevated = elevated
        lock.unlock()
    }

    var background: UIColor {
        lock.lock(); defer { lock.unlock() }
        switch _theme {
        case .emerald: return UIColor(red: 12 / 255, green: 12 / 255, blue: 15 / 255, alpha: 1)
        case .amoled: return .black
        case .dynamic: return _dynamicBg
        case .light: return UIColor(red: 244 / 255, green: 246 / 255, blue: 245 / 255, alpha: 1)
        }
    }

    var surface: UIColor {
        lock.lock(); defer { lock.unlock() }
        switch _theme {
        case .emerald: return UIColor(red: 22 / 255, green: 22 / 255, blue: 26 / 255, alpha: 1)
        case .amoled: return UIColor(red: 12 / 255, green: 12 / 255, blue: 14 / 255, alpha: 1)
        case .dynamic: return _dynamicSurface
        case .light: return .white
        }
    }

    var elevated: UIColor {
        lock.lock(); defer { lock.unlock() }
        switch _theme {
        case .emerald: return UIColor(red: 31 / 255, green: 31 / 255, blue: 37 / 255, alpha: 1)
        case .amoled: return UIColor(red: 24 / 255, green: 24 / 255, blue: 28 / 255, alpha: 1)
        case .dynamic: return _dynamicElevated
        case .light: return UIColor(red: 232 / 255, green: 238 / 255, blue: 235 / 255, alpha: 1)
        }
    }

    var mint: UIColor {
        lock.lock(); defer { lock.unlock() }
        switch _theme {
        case .emerald, .amoled: return UIColor(red: 74 / 255, green: 222 / 255, blue: 154 / 255, alpha: 1)
        case .dynamic: return _dynamicAccent
        case .light: return UIColor(red: 14 / 255, green: 159 / 255, blue: 98 / 255, alpha: 1)
        }
    }

    var gold: UIColor {
        lock.lock(); defer { lock.unlock() }
        switch _theme {
        case .light: return UIColor(red: 196 / 255, green: 132 / 255, blue: 14 / 255, alpha: 1)
        default: return UIColor(red: 245 / 255, green: 200 / 255, blue: 110 / 255, alpha: 1)
        }
    }

    var textPrimary: UIColor {
        lock.lock(); defer { lock.unlock() }
        return _theme == .light ? UIColor(red: 14 / 255, green: 22 / 255, blue: 18 / 255, alpha: 1) : .white
    }

    var onMint: UIColor {
        lock.lock(); defer { lock.unlock() }
        switch _theme {
        case .light: return .white
        case .amoled: return .black
        default: return UIColor(red: 5 / 255, green: 13 / 255, blue: 10 / 255, alpha: 1)
        }
    }
}

@MainActor final class MoraThemeManager: ObservableObject {
    static let shared = MoraThemeManager()
    static let changedNotification = Notification.Name("mora.theme.changed")

    @Published private(set) var theme: MoraTheme = MoraThemeStore.shared.theme
    @Published private(set) var revision: Int = 0
    @Published private(set) var trackList = NativeTrackListAppearance()
    @Published private(set) var appearance = NativeAppearance()

    private init() {}

    func setTheme(_ next: MoraTheme) {
        let changed = MoraThemeStore.shared.theme != next
        MoraThemeStore.shared.setTheme(next)
        if theme != next { theme = next }
        if changed {
            revision &+= 1
            NotificationCenter.default.post(name: Self.changedNotification, object: next)
        }
    }

    func applyServerTheme(_ raw: String?) {
        guard let raw, let parsed = MoraTheme(rawValue: raw) else { return }
        setTheme(parsed)
    }

    func applyServerAppearance(_ ui: [String: Any]?) {
        guard let ui else { return }
        applyServerTheme(ui["theme"] as? String)
        let next = NativeTrackListAppearance(ui)
        if trackList != next { trackList = next }
        let nextAppearance = NativeAppearance(ui["nativeAppearance"] as? [String: Any] ?? [:])
        if appearance != nextAppearance { appearance = nextAppearance }
    }

    func updateDynamic(from image: UIImage?) {
        let palette = NativeCoverPalette.colors(for: image)
        if let image {
            let ui = UIColor(palette.accent)
            var h: CGFloat = 0, s: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
            if ui.getHue(&h, saturation: &s, brightness: &b, alpha: &a) {
                let accent = UIColor(hue: h, saturation: min(0.85, max(0.55, s)), brightness: min(0.95, max(0.78, b)), alpha: 1)
                let bg = UIColor(hue: h, saturation: min(0.65, max(0.25, s * 0.7)), brightness: 0.06, alpha: 1)
                let surf = UIColor(hue: h, saturation: min(0.60, max(0.24, s * 0.65)), brightness: 0.11, alpha: 1)
                let elev = UIColor(hue: h, saturation: min(0.58, max(0.22, s * 0.6)), brightness: 0.16, alpha: 1)
                MoraThemeStore.shared.setDynamic(accent: accent, bg: bg, surface: surf, elevated: elev)
                if theme == .dynamic {
                    revision &+= 1
                    NotificationCenter.default.post(name: Self.changedNotification, object: theme)
                }
            }
        } else {
            MoraThemeStore.shared.setDynamic(
                accent: UIColor(red: 74 / 255, green: 222 / 255, blue: 154 / 255, alpha: 1),
                bg: UIColor(red: 5 / 255, green: 13 / 255, blue: 10 / 255, alpha: 1),
                surface: UIColor(red: 13 / 255, green: 25 / 255, blue: 20 / 255, alpha: 1),
                elevated: UIColor(red: 20 / 255, green: 38 / 255, blue: 30 / 255, alpha: 1)
            )
            if theme == .dynamic {
                revision &+= 1
                NotificationCenter.default.post(name: Self.changedNotification, object: theme)
            }
        }
    }
}

extension Color {
    static var moraBackground: Color { Color(uiColor: MoraThemeStore.shared.background) }
    static var moraSurface: Color { Color(uiColor: MoraThemeStore.shared.surface) }
    static var moraSurfaceElevated: Color { Color(uiColor: MoraThemeStore.shared.elevated) }
    static var moraMint: Color { Color(uiColor: MoraThemeStore.shared.mint) }
    static var moraGold: Color { Color(uiColor: MoraThemeStore.shared.gold) }
    static var moraTextPrimary: Color { Color(uiColor: MoraThemeStore.shared.textPrimary) }
    static var moraTextSecondary: Color { Color(uiColor: MoraThemeStore.shared.textPrimary).opacity(0.62) }
    static var moraOnMint: Color { Color(uiColor: MoraThemeStore.shared.onMint) }
    static var moraBorder: Color { Color(uiColor: MoraThemeStore.shared.textPrimary).opacity(0.10) }
}

enum NativeCoverPalette {
    struct Colors: Equatable {
        let primary: Color
        let secondary: Color
        let accent: Color

        static let fallback = Colors(
            primary: Color(red: 0.08, green: 0.22, blue: 0.16),
            secondary: Color(red: 0.04, green: 0.14, blue: 0.10),
            accent: Color(red: 74 / 255, green: 222 / 255, blue: 154 / 255)
        )
    }

    private final class Entry {
        weak var image: UIImage?
        let colors: Colors

        init(image: UIImage, colors: Colors) {
            self.image = image
            self.colors = colors
        }
    }

    private static let lock = NSLock()
    private static var cache: [ObjectIdentifier: Entry] = [:]
    private static var order: [ObjectIdentifier] = []
    private static let maxEntries = 24

    static func colors(for image: UIImage?) -> Colors {
        guard let image else { return .fallback }
        let key = ObjectIdentifier(image)
        lock.lock()
        if let entry = cache[key], entry.image === image {
            if order.last != key {
                order.removeAll { $0 == key }
                order.append(key)
            }
            lock.unlock()
            return entry.colors
        }
        lock.unlock()

        let computed = extract(from: image)

        lock.lock()
        cache[key] = Entry(image: image, colors: computed)
        order.removeAll { $0 == key }
        order.append(key)
        while order.count > maxEntries {
            let evicted = order.removeFirst()
            cache.removeValue(forKey: evicted)
        }
        lock.unlock()
        return computed
    }

    private static func extract(from image: UIImage) -> Colors {
        guard let cgImage = image.cgImage else { return .fallback }
        var pixels = [UInt8](repeating: 0, count: 64)
        let drawn = pixels.withUnsafeMutableBytes { buffer -> Bool in
            guard let base = buffer.baseAddress,
                  let context = CGContext(
                      data: base,
                      width: 4,
                      height: 4,
                      bitsPerComponent: 8,
                      bytesPerRow: 16,
                      space: CGColorSpaceCreateDeviceRGB(),
                      bitmapInfo: CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.premultipliedLast.rawValue
                  ) else { return false }
            context.interpolationQuality = .medium
            context.draw(cgImage, in: CGRect(x: 0, y: 0, width: 4, height: 4))
            return true
        }
        guard drawn else { return .fallback }

        struct Sample {
            let hue: CGFloat
            let saturation: CGFloat
            let brightness: CGFloat
            var score: CGFloat { saturation * (0.45 + 0.55 * brightness) }
        }

        var samples: [Sample] = []
        samples.reserveCapacity(16)

        for i in 0..<16 {
            let offset = i * 4
            let a = CGFloat(pixels[offset + 3]) / 255.0
            guard a >= 0.08 else { continue }
            let r = min(1.0, CGFloat(pixels[offset]) / 255.0 / a)
            let g = min(1.0, CGFloat(pixels[offset + 1]) / 255.0 / a)
            let b = min(1.0, CGFloat(pixels[offset + 2]) / 255.0 / a)

            var h: CGFloat = 0
            var s: CGFloat = 0
            var v: CGFloat = 0
            var alpha: CGFloat = 0
            guard UIColor(red: r, green: g, blue: b, alpha: 1).getHue(&h, saturation: &s, brightness: &v, alpha: &alpha) else {
                continue
            }
            guard v >= 0.08, s >= 0.08 else { continue }
            samples.append(Sample(hue: h, saturation: s, brightness: v))
        }

        guard !samples.isEmpty else { return .fallback }
        samples.sort { $0.score > $1.score }

        let first = samples[0]
        let primaryS = min(0.72, max(0.25, first.saturation))
        let primaryB = min(0.30, max(0.12, first.brightness))
        let primary = Color(hue: Double(first.hue), saturation: Double(primaryS), brightness: Double(primaryB))
        let accent = Color(hue: Double(first.hue), saturation: Double(min(0.85, max(0.55, first.saturation))), brightness: Double(min(0.95, max(0.76, first.brightness))))

        let distinct = samples.dropFirst().first { candidate in
            let diff = abs(candidate.hue - first.hue)
            return min(diff, 1.0 - diff) >= 0.08
        }

        let secondary: Color
        if let second = distinct {
            let secondaryS = min(0.72, max(0.25, second.saturation))
            let secondaryB = min(0.30, max(0.12, second.brightness))
            secondary = Color(hue: Double(second.hue), saturation: Double(secondaryS), brightness: Double(secondaryB))
        } else {
            let secondaryS = min(0.72, max(0.25, primaryS * 0.78))
            let secondaryB = min(0.30, max(0.12, primaryB * 0.62))
            secondary = Color(hue: Double(first.hue), saturation: Double(secondaryS), brightness: Double(secondaryB))
        }

        return Colors(primary: primary, secondary: secondary, accent: accent)
    }
}

// SwiftUI buttons generally have no UIControl ancestor. Give the dismiss pan the
// actual control bounds, rebuilding the list with the layout (including rotation).
private struct PlayerHitRegions: PreferenceKey {
    struct Value: Equatable {
        var controls: [CGRect] = []
        var cover: CGRect = .zero
    }
    static let defaultValue = Value()
    static func reduce(value: inout Value, nextValue: () -> Value) {
        let next = nextValue()
        value.controls += next.controls
        if !next.cover.isEmpty { value.cover = next.cover }
    }
}

private extension View {
    func playerControlFrame(cover: Bool = false) -> some View {
        background {
            GeometryReader { geometry in
                let frame = geometry.frame(in: .global)
                Color.clear.preference(key: PlayerHitRegions.self,
                                       value: cover ? .init(cover: frame) : .init(controls: [frame]))
            }
            .allowsHitTesting(false)
        }
    }
}

private struct PlayerPressStyle: ButtonStyle {
    var scale: CGFloat = 0.96
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        // Scale the visual feedback, never the hit region. Button still owns
        // cancellation on drag-out and dispatches the action on release.
        MoraPressStyle.feedback(configuration, scale: scale, reduceMotion: reduceMotion)
            .contentShape(Rectangle())
            .playerControlFrame()
            #if DEBUG && targetEnvironment(simulator)
            .onChange(of: configuration.isPressed) { _, value in
                MoraTouchWindow.mark(value ? "down" : "up")
            }
            #endif
    }
}

private struct IconButton: View {
    let symbol: String
    let label: String
    let action: () -> Void
    var body: some View {
        Button(action: action) {
            Image(systemName: symbol).contentTransition(.symbolEffect(.replace)).font(.title3.weight(.semibold))
                .frame(width: 44, height: 44).contentShape(Rectangle())
        }
        .accessibilityLabel(label)
    }
}

// Keep a confirmed handoff across closing and reopening the full player.
// The speaker is queried again before any stop command.
@MainActor final class StationSelection: ObservableObject {
    typealias Station = NativeYandexStation
    static let shared = StationSelection()
    @Published private(set) var device: Station?
    @Published private(set) var playback: Station.Playback? {
        didSet { sampleUptime = ProcessInfo.processInfo.systemUptime }
    }
    private var sampleUptime = ProcessInfo.processInfo.systemUptime
    @Published var problem: String?
    private(set) var entry = ""
    private var original = ""
    var changedTrack: Bool { playback.map { $0.id != original } ?? false }
    private var connection: Station.Connection?
    private var monitor: Task<Void, Never>?
    private var pending: Task<Void, Never>?
    private var generation = UUID()
    private var returning = false

    static func credentials() async throws -> String {
        let data = try await NativeServerApp.request("GET", "/api/mobile/yandex-credentials", timeout: 5)
        guard let token = data["token"] as? String, !token.isEmpty else { throw Station.Failure.access }
        return token
    }

    func clear() {
        generation = UUID()
        monitor?.cancel(); monitor = nil
        pending?.cancel(); pending = nil
        connection?.close(); connection = nil
        device = nil; playback = nil; problem = nil
        entry = ""; original = ""; returning = false
    }

    func start(_ station: Station, socket: Station.Connection, entry: String, state: Station.Playback) {
        clear()
        self.entry = entry
        original = state.id
        connection = socket
        device = station
        playback = state
        monitor = Task { @MainActor in
            while !Task.isCancelled {
                do { try await Task.sleep(nanoseconds: 1_250_000_000) } catch { return }
                if UIApplication.shared.applicationState == .active, pending == nil, !returning, Date() >= nextPoll {
                    enqueue(nil)
                }
            }
        }
    }

    func apply(to state: inout NativePlayerState) -> NativePlaybackAnchor? {
        guard let playback, entry == state.entryId else { return nil }
        state.playing = playback.playing
        state.position = playback.position
        if playback.duration > 0 || changedTrack { state.duration = playback.duration }
        if changedTrack {
            state.title = playback.title.isEmpty ? "Яндекс Музыка" : playback.title
            state.artist = playback.artist
        }
        state.blending = false
        state.mixStart = nil
        state.upcoming = []
        return NativePlaybackAnchor(position: playback.position, rate: playback.playing ? 1 : 0, uptime: sampleUptime)
    }

    func routeExternal(_ action: String, time: Double? = nil, hostEntry: String?) -> Bool {
        switch Station.externalControl(action, selectedEntry: device == nil ? nil : entry,
                                       hostEntry: hostEntry, changedTrack: changedTrack) {
        case .local: return false
        case .speaker: return route(action, time: time)
        case .ignore: return true
        }
    }

    @discardableResult
    func route(_ action: String, time: Double? = nil) -> Bool {
        guard device != nil else { return false }
        if !returning { enqueue(action, time: time) }
        return true
    }

    private func enqueue(_ action: String?, time: Double? = nil) {
        let prior = pending, session = generation
        let expectedTrack = action == "seekto" ? playback?.id : nil
        let ticket = UUID()
        last = ticket
        pending = Task { @MainActor in
            if let prior {
                // Clearing a handoff cancels the entire serial chain, including
                // a seek still waiting for its identity probe on the speaker.
                await withTaskCancellationHandler(operation: { await prior.value }, onCancel: { prior.cancel() })
            }
            guard generation == session, let device else { return }
            defer { if last == ticket { pending = nil } }
            guard !Task.isCancelled, expectedTrack == nil || playback?.id == expectedTrack else { return }
            do {
                if connection == nil {
                    let socket = try await device.connect(oauth: Self.credentials())
                    guard generation == session else { return }
                    connection = socket
                }
                guard let socket = connection else { return }
                let result: Station.Playback
                if let action, let current = playback {
                    let command = action == "toggle" ? (current.playing ? "pause" : "play") : action
                    result = try await Station.control(command, current: current, time: time, send: socket.send)
                } else {
                    guard let fresh = Station.Playback(try await socket.send(["command": "ping"])) else {
                        throw Station.Failure.unconfirmed
                    }
                    result = fresh
                }
                guard generation == session else { return }
                nextPoll = .distantPast
                playback = result
                problem = nil
            } catch {
                guard generation == session else { return }
                if case Station.Failure.moved(let fresh) = error {
                    playback = fresh
                    problem = "На Станции уже играет другой трек"
                    return
                }
                if !(error is Station.Failure) { connection?.close(); connection = nil }
                problem = "Станция не подтвердила состояние. Проверьте Wi-Fi или выберите iPhone."
                if action == nil { nextPoll = Date().addingTimeInterval(5) }
            }
        }
    }
    private var nextPoll = Date.distantPast
    private var last = UUID()

    func takeBack(track: String) async throws -> (Double, Bool) {
        let session = generation
        returning = true
        defer { if generation == session { returning = false } }
        await pending?.value
        guard generation == session, let socket = connection else { throw Station.Failure.offline }
        let result = try await Station.takeBack(track: track, send: socket.send)
        guard generation == session else { throw CancellationError() }
        return result
    }
}

private struct StationPicker: View {
    @ObservedObject var model: NativePlayerModel
    @ObservedObject var selection: StationSelection
    private var selected: NativeYandexStation? { selection.device }
    @Environment(\.dismiss) private var dismiss
    @State private var devices: [NativeYandexStation] = []
    @State private var loading = true
    @State private var busy = false
    @State private var message: String?
    @State private var refresh = 0
    @State private var operation: Task<Void, Never>?

    private var track: String? {
        let state = model.state
        if let entry = NativeQueueController.shared.currentEntry, entry.trackId == state.trackId,
           entry.entryId == state.entryId, let id = NativeYandexStation.track(entry.yandexId) { return id }
        let key = NativeShellStore.shared?.librarySnapshot?.remoteIndex.first {
            $0.key.hasPrefix("yandex:") && $0.value == state.trackId
        }?.key
        return NativeYandexStation.track(key.map { String($0.dropFirst(7)) })
    }


    var body: some View {
        NavigationStack {
            List {
                Section {
                    Button {
                        if let selected { connect(selected, returning: true) } else { dismiss() }
                    } label: {
                        row("Этот iPhone", symbol: "iphone", checked: selected == nil)
                    }
                    if selected != nil && (selection.problem != nil || selection.changedTrack || message != nil) {
                        Button("Отключиться без остановки Станции") {
                            selection.clear()
                            model.refresh()
                            dismiss()
                        }
                    }
                    ForEach(devices) { device in
                        Button { connect(device, returning: false) } label: {
                            row(device.name, symbol: "hifispeaker.fill", checked: selected?.id == device.id)
                        }.disabled(track == nil || selected != nil)
                    }
                    if loading || busy { ProgressView(busy ? "Подключаемся…" : "Ищем колонки…") }
                    HStack {
                        Label("AirPlay и Bluetooth", systemImage: "airplayaudio")
                        Spacer()
                        RoutePicker().frame(width: 44, height: 44)
                    }
                } footer: {
                    Text("Станция воспроизводит один трек из Яндекса без AutoMix и замен MORA. Для подключения нужна общая сеть Wi-Fi. Чтобы вернуть звук, снова выберите iPhone.")
                }
                if let message { Text(message).font(.footnote).foregroundStyle(.secondary) }
                if !loading { Button("Обновить список") { refresh += 1 } }
            }
            .disabled(busy)
            .navigationTitle("Выберите устройство")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Закрыть") { dismiss() }.disabled(busy) } }
        }
        .interactiveDismissDisabled(busy)
        .onDisappear { operation?.cancel() }
        .onChange(of: model.state.entryId) { _, _ in operation?.cancel(); dismiss() }
        .task(id: refresh) {
            loading = true; message = nil
            defer { loading = false }
            guard track != nil else { message = "Для Станции выберите трек Яндекс Музыки."; return }
            do {
                let found = try await NativeYandexStation.discover(oauth: StationSelection.credentials())
                guard !Task.isCancelled else { return }
                devices = found
                if found.isEmpty { message = "Колонки не найдены. Проверьте сеть и аккаунт Яндекса." }
            } catch NativeYandexStation.Failure.access {
                message = "Яндекс не разрешил доступ к колонкам. Проверьте подключение в «Источниках»."
            } catch { message = "Не удалось получить устройства Яндекса. Проверьте подключение и повторите." }
        }
    }

    private func row(_ title: String, symbol: String, checked: Bool) -> some View {
        HStack {
            Label(title, systemImage: symbol).foregroundStyle(.primary)
            Spacer()
            if checked { Image(systemName: "checkmark") }
        }.contentShape(Rectangle())
    }

    private func connect(_ device: NativeYandexStation, returning: Bool) {
        guard !busy, let track else { return }
        let entry = model.state.entryId
        busy = true; message = nil
        operation = Task { @MainActor in
            defer { busy = false }
            do {
                if returning {
                    let (seconds, resume) = try await selection.takeBack(track: track)
                    guard !Task.isCancelled, model.state.entryId == entry, self.track == track else { return }
                    selection.clear()
                    model.seek(to: seconds)
                    if resume { model.transport("play") }
                } else {
                    let socket = try await device.connect(oauth: StationSelection.credentials())
                    guard !Task.isCancelled, model.state.entryId == entry, self.track == track else { return }
                    let current = try await socket.launch(track: track)
                    guard !Task.isCancelled, model.state.entryId == entry, self.track == track else { return }
                    let seek = NativeYandexStation.resumePosition(model.clock.anchor.projected(), on: current)
                    if model.state.playing { model.transport("pause") }
                    selection.start(device, socket: socket, entry: entry, state: current)
                    if let seek { selection.route("seekto", time: seek) }
                    model.refresh()
                }
                dismiss()
            } catch NativeYandexStation.LaunchError.local {
                message = "Нет ответа по Wi-Fi. Проверьте общую сеть и разрешение «Локальная сеть» для MORA в настройках iPhone."
            } catch NativeYandexStation.LaunchError.playback {
                message = "Связь со Станцией установлена, но запуск трека не подтверждён. Попробуйте другой трек Яндекса."
            } catch NativeYandexStation.Failure.changed {
                message = "На Станции уже другой трек или воспроизведение остановлено."
            } catch NativeYandexStation.Failure.access {
                message = "Яндекс не разрешил управление этой колонкой."
            } catch {
                message = returning ? "Станция не подтвердила возврат на iPhone." : "Не удалось получить ключ подключения у Яндекса. Проверьте интернет."
            }
        }
    }
}

private struct RoutePicker: UIViewRepresentable {
    func makeUIView(context: Context) -> AVRoutePickerView {
        let view = AVRoutePickerView()
        view.tintColor = UIColor.white.withAlphaComponent(0.7)
        view.activeTintColor = UIColor(red: 74 / 255, green: 222 / 255, blue: 154 / 255, alpha: 1)
        view.prioritizesVideoDevices = false
        view.accessibilityLabel = "Устройство вывода"
        return view
    }
    func updateUIView(_ view: AVRoutePickerView, context: Context) {
        view.tintColor = MoraThemeStore.shared.textPrimary.withAlphaComponent(0.7)
        view.activeTintColor = MoraThemeStore.shared.mint
    }
}

private struct HorizontalCoverSwipe: UIViewRepresentable {
    var enabled: Bool
    var onDrag: (CGFloat) -> Void
    var onEnd: (NativeCoverSwipe?) -> Void
    var onDoubleTap: (() -> Void)? = nil
    var onLongPress: (() -> Void)? = nil

    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.backgroundColor = .clear
        let pan = UIPanGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.handlePan(_:)))
        pan.delegate = context.coordinator
        pan.maximumNumberOfTouches = 1
        view.addGestureRecognizer(pan)
        let doubleTap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.handleDoubleTap(_:)))
        doubleTap.numberOfTapsRequired = 2
        doubleTap.delegate = context.coordinator
        view.addGestureRecognizer(doubleTap)
        let longPress = UILongPressGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.handleLongPress(_:)))
        longPress.minimumPressDuration = 0.5
        longPress.delegate = context.coordinator
        view.addGestureRecognizer(longPress)
        return view
    }

    func updateUIView(_ uiView: UIView, context: Context) {
        context.coordinator.parent = self
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var parent: HorizontalCoverSwipe
        init(parent: HorizontalCoverSwipe) { self.parent = parent }

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard parent.enabled else { return false }
            if let pan = gestureRecognizer as? UIPanGestureRecognizer {
                let v = pan.velocity(in: pan.view)
                return NativeCoverSwipe.isHorizontal(v)
            }
            return true
        }

        @objc func handlePan(_ pan: UIPanGestureRecognizer) {
            let translation = pan.translation(in: pan.view)
            let velocity = pan.velocity(in: pan.view)
            switch pan.state {
            case .began, .changed:
                parent.onDrag(translation.x)
            case .ended, .cancelled, .failed:
                parent.onEnd(NativeCoverSwipe.action(ended: pan.state == .ended && parent.enabled,
                                                     distance: translation.x, velocity: velocity.x))
            default:
                break
            }
        }

        @objc func handleDoubleTap(_ tap: UITapGestureRecognizer) {
            if tap.state == .ended, parent.enabled {
                parent.onDoubleTap?()
            }
        }

        @objc func handleLongPress(_ press: UILongPressGestureRecognizer) {
            if press.state == .began, parent.enabled {
                parent.onLongPress?()
            }
        }
    }
}

struct StreamQualityLabel: View {
    let entry: String
    @State private var detail: String?
    var body: some View {
        Text(detail ?? "Формат неизвестен")
            .font(.caption.weight(.medium))
            .onChange(of: entry, initial: true) { _, id in detail = NativeStreamInfo.label(id) }
            .onReceive(NotificationCenter.default.publisher(for: NativeStreamInfo.changed)) { notice in
                if notice.object as? String == entry { detail = NativeStreamInfo.label(entry) }
            }
    }
}

struct NativePlayerView: View {
    private enum PlayerPanel { case cover, lyrics, queue }

    @ObservedObject var model: NativePlayerModel
    @ObservedObject private var sleep = NativeSleepTimer.shared
    @ObservedObject private var themeManager = MoraThemeManager.shared
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @State private var showDevices = false
    @ObservedObject private var station = StationSelection.shared
    @State private var panel: PlayerPanel = .cover
    @State private var partyQueueOpen = false
    @AppStorage("mora.player.party.lyricsFont") private var partyLyricsFont: NativeLayoutFont = .system
    @AppStorage("mora.player.waveformScrubber") private var useWaveformScrubber = false
    @State private var lyricsRefreshToken = 0
    @State private var coverDragOffset: CGFloat = 0
    @State private var swipeDirection: Int = 0
    @State private var prevTapCount = 0
    @State private var nextTapCount = 0
    @State private var showLikeBurst = false
    @State private var likeBurstGeneration = 0
    @Namespace private var playerLayout

    private var queueOpen: Bool { panel == .queue }
    private var showLyrics: Bool { isLandscape ? !partyQueueOpen : panel == .lyrics }
    private var isLandscape: Bool { verticalSizeClass == .compact }
    private var isLight: Bool { themeManager.theme == .light }
    private var primaryInk: Color { isLight ? Color.moraTextPrimary : .white }
    private var appearance: NativeScreenAppearance { themeManager.appearance[.player] }
    private var accent: Color { appearance.accent.color(light: isLight) }

    private var playerSurface: some View {
        let s = model.state
        return Group {
            if isLandscape {
                landscapeBody(s)
            } else {
                portraitBody(s)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityAction(.escape) { model.close("close") }
        .overlayPreferenceValue(PlayerHitRegions.self) { regions in
            Color.clear.allowsHitTesting(false).accessibilityHidden(true)
                .onChange(of: regions, initial: true) { _, current in
                    guard let player = model.controller as? NativePlayerHostingController else { return }
                    player.controlFrames = current.controls
                    player.coverFrame = current.cover
                }
        }
    }

    private var styledPlayer: some View {
        playerSurface
        .padding(.horizontal, isLandscape ? 18 : 24)
        .padding(.top, 8)
        .padding(.bottom, 8)
        .foregroundStyle(primaryInk)
        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
        .background { backdrop.ignoresSafeArea() }
        .overlay(alignment: .top) {
            if let text = station.problem ?? model.banner {
                Text(text).font(.footnote).padding(12).background(.ultraThinMaterial, in: Capsule())
                    .padding(.horizontal, 20).allowsHitTesting(false)
                    .padding(.top, isLandscape ? 12 : 58)
                    .transition(.opacity).accessibilityHidden(true)
            }
        }
        .animation(.easeOut(duration: 0.25), value: model.banner)
        .animation(reduceMotion ? .easeOut(duration: 0.15) : .spring(response: 0.44, dampingFraction: 0.85), value: panel)
    }

    private var interactivePlayer: some View {
        styledPlayer
        .onChange(of: panel) { _, next in if next != .cover { coverDragOffset = 0 } }
        .onChange(of: isLandscape) { _, landscape in
            coverDragOffset = 0
            if !landscape { partyQueueOpen = false }
        }
        .onChange(of: model.state.entryId) { _, _ in
            if swipeDirection != 0 {
                #if DEBUG && targetEnvironment(simulator)
                MoraTouchWindow.mark("transportEntryChanged")
                #endif
                Task { @MainActor in
                    try? await Task.sleep(for: .milliseconds(450))
                    swipeDirection = 0
                }
            }
        }
        .onChange(of: themeManager.theme) { _, next in
            model.controller?.overrideUserInterfaceStyle = next == .light ? .light : .dark
            model.controller?.view.backgroundColor = UIColor(Color.moraBackground)
        }
        .preferredColorScheme(isLight ? .light : .dark)
        .transaction { if reduceMotion { $0.animation = nil; $0.disablesAnimations = true } }
    }

    private var playerWithSheets: some View {
        interactivePlayer
        .alert("Не удалось выполнить действие", isPresented: Binding(get: { model.actionError != nil }, set: { if !$0 { model.actionError = nil } })) { Button("Понятно", role: .cancel) {} } message: { Text(model.actionError ?? "") }
        .sheet(isPresented: $showDevices) {
            StationPicker(model: model, selection: station)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
                .tint(accent)
        }
        .onChange(of: station.playback) { _, playback in
            if playback != nil {
                if queueOpen { panel = .cover }
                partyQueueOpen = false
            }
            model.refresh()
        }
        .onChange(of: model.state.entryId) { _, entry in
            if !entry.isEmpty && station.device != nil && station.entry != entry { station.clear() }
        }
        .sheet(isPresented: Binding(get: { !model.playlistTarget.isEmpty }, set: { if !$0 { model.playlistTarget = [] } })) {
            if let store = NativeShellStore.shared {
                NativePlaylistPicker(tracks: model.playlistTarget).environmentObject(store)
                    .presentationBackground(Color.moraBackground)
                    .presentationDragIndicator(.visible)
                    .tint(.moraMint)
                    .preferredColorScheme(isLight ? .light : .dark)
            } else {
                NavigationStack {
                    Text("Медиатека недоступна").foregroundStyle(.secondary)
                        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Закрыть") { model.playlistTarget = [] } } }
                }
                .presentationBackground(Color.moraBackground)
                .preferredColorScheme(isLight ? .light : .dark)
            }
        }
    }

    var body: some View {
        playerWithSheets
        .onAppear {
            model.start()
            #if DEBUG
            if model.visualCheck { Task { @MainActor in try? await Task.sleep(for: .seconds(4)); if !model.visualShowLyrics { panel = .queue } } }
            #endif
        }
        #if DEBUG
        #if targetEnvironment(simulator)
        .onChange(of: panel) { _, value in MoraTouchWindow.mark(value == .lyrics ? "lyrics" : "cover") }
        #endif
        .onChange(of: model.visualShowLyrics) { _, value in
            panel = value ? .lyrics : .cover
        }
        #endif
        .onDisappear {
            if !(model.controller is NativePlayerHostingController) {
                model.finish()
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: NativeCovers.retryNotification)) { _ in model.retryMissingArtwork() }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didEnterBackgroundNotification)) { _ in model.stop() }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.willEnterForegroundNotification)) { _ in model.start() }
    }

    @ViewBuilder private func portraitBody(_ s: NativePlayerState) -> some View {
        VStack(spacing: 0) {
            Capsule()
                .fill(primaryInk.opacity(0.28))
                .frame(width: 36, height: 5)
                .padding(.top, 2)
                .padding(.bottom, 6)
                .accessibilityHidden(true)
            if !showLyrics {
                HStack(spacing: 8) {
                    IconButton(symbol: "chevron.down", label: "Свернуть плеер") { model.close("close") }
                        .buttonStyle(PlayerPressStyle(scale: 0.88))
                        .accessibilityIdentifier("mora.full.close")
                        .frame(width: 44 * 2 + 8, alignment: .leading) // Match both trailing controls and their gap.
                    queueHeading
                        #if DEBUG && targetEnvironment(simulator)
                        .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).midX } action: { model.visualHeadingMidX = $0 }
                        #endif
                        .frame(maxWidth: .infinity)
                    IconButton(symbol: station.device == nil ? "airplayaudio" : "hifispeaker.fill", label: "Выберите устройство") {
                        showDevices = true
                    }
                    .foregroundStyle(station.device == nil ? primaryInk : accent)
                    .playerControlFrame()
                    .accessibilityIdentifier("player.devices")
                    Menu {
                        trackMenuItems(s)
                    } label: {
                        Image(systemName: "ellipsis").font(.title3.weight(.semibold)).frame(width: 44, height: 44)
                    }
                    .buttonStyle(PlayerPressStyle(scale: 0.88))
                    .accessibilityLabel("Действия с треком")
                }
                .padding(.horizontal, -10)
                #if DEBUG && targetEnvironment(simulator)
                .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).midX } action: { model.visualHeaderMidX = $0 }
                #endif
            }
            if showLyrics {
                compactLyricsHeader(s)
                    .padding(.top, 4)
                    .padding(.bottom, 6)
                lyricsContent()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .transition(.opacity.combined(with: .offset(y: reduceMotion ? 0 : 16)))
            } else if queueOpen {
                Spacer(minLength: 12)
                HStack(spacing: 12) {
                    NativeCover(url: nil, radius: 10, image: station.changedTrack ? nil : model.artwork, monogram: s.title, aspectSquare: true)
                        .frame(width: 64, height: 64)
                        .matchedGeometryEffect(id: "cover", in: playerLayout)
                    metadata.matchedGeometryEffect(id: "metadata", in: playerLayout)
                }
                NativeQueueContent(model: model).frame(maxHeight: .infinity)
                    .transition(.opacity.combined(with: .offset(y: reduceMotion ? 0 : 16)))
            } else if appearance.hidden.contains(.artwork) {
                Spacer(minLength: 12)
            }
            // One identity per control across cover, queue and lyrics. Replacing
            // a pressed button or an active scrubber cancels its current touch.
            ForEach(appearance.portraitPlayerBlocks(lyrics: showLyrics, queue: queueOpen), id: \.rawValue) { block in
                portraitBlock(block, state: s)
            }
            if !showLyrics { Spacer(minLength: 6) }
            bottomActionsBar
                .padding(.top, 8)
        }
    }

    @ViewBuilder private func portraitBlock(_ block: NativeLayoutBlock, state: NativePlayerState) -> some View {
        switch block {
        case .artwork:
            Spacer(minLength: 12)
            cover(playing: state.playing).matchedGeometryEffect(id: "cover", in: playerLayout)
            Spacer(minLength: 14)
        case .track:
            metadata.matchedGeometryEffect(id: "metadata", in: playerLayout)
        case .seek:
            scrubber(state).padding(.top, showLyrics ? 8 : 16)
        case .transport:
            transport(playing: state.playing).padding(.vertical, showLyrics ? 6 : 10)
        default:
            EmptyView()
        }
    }

    private func scrubber(_ state: NativePlayerState) -> some View {
        let entry = state.entryId, stationTrack = station.playback?.id
        let recording = NativeShellStore.shared?.byId[state.trackId]?.binding ?? state.trackId
        return NativeScrubber(state: state, clock: model.clock, pending: model.scrub,
                              recording: recording, useWaveformScrubber: useWaveformScrubber && !station.changedTrack,
                              loadWaveform: model.waveform, primaryInk: primaryInk, accent: accent) { time in
            model.seek(to: time, expectedEntry: entry, stationTrack: stationTrack)
        }
            .id("\(entry)|\(stationTrack ?? "")")
            .accessibilityIdentifier("mora.full.scrub")
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { frame in
                (model.controller as? NativePlayerHostingController)?.scrubberFrame = frame
            }
    }

    @ViewBuilder private func lyricsContent(party: NativePartyLayout? = nil) -> some View {
        if station.changedTrack {
            Label("Текст другого трека на Станции недоступен", systemImage: "hifispeaker")
                .foregroundStyle(primaryInk.opacity(0.75))
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            NativeLyricsView(model: model, externalRefresh: lyricsRefreshToken,
                             party: party, partyFont: party == nil ? .system : partyLyricsFont)
        }
    }

    /// Rotate the existing full player in place. The portrait panel, host and route survive rotation.
    private func landscapeBody(_ s: NativePlayerState) -> some View {
        GeometryReader { geometry in
            let layout = NativePartyLayout(size: geometry.size)
            HStack(spacing: layout.gap) {
                partyControls(s, layout: layout)
                    .frame(width: layout.controlsWidth)
                VStack(spacing: 0) {
                    partyHeader(s)
                    if partyQueueOpen {
                        NativeQueueContent(model: model)
                    } else {
                        lyricsContent(party: layout)
                    }
                }
                .frame(width: layout.lyricsWidth, height: geometry.size.height, alignment: .top)
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("player.party")
        }
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.18), value: partyQueueOpen)
    }

    private func partyControls(_ s: NativePlayerState, layout: NativePartyLayout) -> some View {
        VStack(spacing: 0) {
            ZStack(alignment: .top) {
                NativeCover(url: nil, radius: 16, image: station.changedTrack ? nil : model.artwork,
                            monogram: s.title, aspectSquare: true)
                    .frame(width: layout.artwork, height: layout.artwork)
                    .overlay(RoundedRectangle(cornerRadius: 16).stroke(primaryInk.opacity(0.14), lineWidth: 0.75))
                    .shadow(color: .black.opacity(isLight ? 0.15 : 0.4), radius: 12, y: 6)
                    .accessibilityHidden(true)
                HStack(spacing: 0) {
                    IconButton(symbol: "chevron.down", label: "Свернуть плеер") { model.close("close") }
                        .accessibilityIdentifier("player.party.minimize")
                    Spacer()
                    IconButton(symbol: model.reaction > 0 ? "heart.fill" : "heart",
                               label: model.reaction > 0 ? "Убрать лайк" : "Нравится") { model.react(1) }
                        .foregroundStyle(model.reaction > 0 ? accent : primaryInk)
                        .disabled(s.trackId.isEmpty || station.changedTrack)
                }
                .buttonStyle(PlayerPressStyle(scale: 0.92))
            }
            Spacer(minLength: 4)
            VStack(spacing: 2) {
                Text(s.title.isEmpty ? "MORA" : s.title)
                    .font(.system(.headline, design: appearance.font.design).bold())
                Text(s.artist).font(.subheadline.weight(.medium)).foregroundStyle(primaryInk.opacity(0.72))
            }
            .lineLimit(1)
            .minimumScaleFactor(0.8)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("player.party.track")
            scrubber(s)
            Spacer(minLength: 4)
            transport(playing: s.playing, compact: true)
        }
        .dynamicTypeSize(...DynamicTypeSize.xxLarge)
    }

    private var partyFontMenu: some View {
        Menu {
            Picker("Шрифт текста", selection: $partyLyricsFont) {
                ForEach(NativeLayoutFont.allCases, id: \.rawValue) { font in
                    Text(font.title).font(.system(.body, design: font.design)).tag(font)
                }
            }
            .pickerStyle(.inline)
        } label: {
            Image(systemName: "textformat").font(.title3.weight(.semibold)).frame(width: 44, height: 44)
        }
        .accessibilityLabel("Шрифт текста")
        .accessibilityValue(Text(partyLyricsFont.title))
        .accessibilityIdentifier("player.party.font")
    }

    private func partyHeader(_ s: NativePlayerState) -> some View {
        HStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 1) {
                Label(partyQueueOpen ? "Очередь" : "Вечеринка", systemImage: partyQueueOpen ? "music.note.list" : "waveform")
                    .font(.subheadline.weight(.bold))
                if let detail = station.device?.name ?? (model.offline ? "Нет сети" : s.nextLabel) {
                    Text(detail).font(.caption).foregroundStyle(primaryInk.opacity(0.7))
                }
            }
            .lineLimit(1).minimumScaleFactor(0.8)
            .dynamicTypeSize(...DynamicTypeSize.xLarge)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)
            if !partyQueueOpen && !station.changedTrack { partyFontMenu }
            IconButton(symbol: partyQueueOpen ? "quote.bubble" : "music.note.list",
                       label: partyQueueOpen ? "Показать текст" : "Очередь") { partyQueueOpen.toggle() }
                .disabled(station.device != nil)
                .accessibilityIdentifier("player.party.queue")
            IconButton(symbol: station.device == nil ? "airplayaudio" : "hifispeaker.fill", label: "Выберите устройство") {
                showDevices = true
            }
            .foregroundStyle(station.device == nil ? primaryInk : accent)
            .accessibilityIdentifier("player.devices")
            Menu {
                trackMenuItems(s)
                if station.device == nil { sleepMenu }
            } label: {
                Image(systemName: "ellipsis").font(.title3.weight(.semibold)).frame(width: 44, height: 44)
            }
            .accessibilityLabel("Действия с треком")
        }
        .frame(height: 44)
        .buttonStyle(PlayerPressStyle(scale: 0.92))
    }

    private var queueHeading: some View {
        let context = NativeQueueController.shared.context.label
        let title = station.device?.name ?? (model.offline ? "Нет сети" : context.isEmpty ? "Сейчас играет" : context)
        return Button {
            if station.device != nil { showDevices = true }
            else { panel = queueOpen ? .cover : .queue }
        } label: {
            HStack(spacing: 6) {
                Text(queueOpen ? "Очередь" : title).lineLimit(1)
                Image(systemName: "chevron.down").font(.caption2.weight(.bold))
                    .rotationEffect(.degrees(queueOpen ? 180 : 0))
            }
            .font(.subheadline.weight(.semibold)).foregroundStyle(primaryInk.opacity(0.87))
            .frame(minHeight: 44)
        }
        .buttonStyle(PlayerPressStyle())
        .accessibilityHint(station.device != nil ? "Выбрать устройство" : queueOpen ? "Вернуться к обложке" : "Открыть очередь")
    }

    private var bottomActionsBar: some View {
        HStack {
            Button {
                panel = showLyrics ? .cover : .lyrics
            } label: {
                VStack(spacing: 2) {
                    Image(systemName: showLyrics ? "quote.bubble.fill" : "quote.bubble")
                        .font(.system(size: 19, weight: .semibold))
                    Text("Текст").font(.caption2.weight(.medium))
                }
                .frame(minWidth: 44, minHeight: 44)
                .foregroundStyle(showLyrics ? primaryInk : primaryInk.opacity(0.72))
            }
            .buttonStyle(PlayerPressStyle(scale: 0.9))
            .accessibilityIdentifier("mora.full.lyrics")
            .accessibilityLabel(showLyrics ? "Скрыть текст" : "Текст песни")
            .accessibilityAddTraits(showLyrics ? .isSelected : [])
            Spacer()
            if queueOpen {
                sleepMenu
                Spacer()
                RoutePicker().frame(width: 44, height: 44).playerControlFrame()
            } else {
                Button { model.trackWave() } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "waveform").font(.headline)
                        Text("Волна по треку").font(.subheadline.weight(.semibold)).lineLimit(1).minimumScaleFactor(0.78)
                    }
                    .padding(.horizontal, 16).frame(minHeight: 44)
                    .background(primaryInk.opacity(0.11), in: Capsule())
                }
                .buttonStyle(PlayerPressStyle(scale: 0.94))
                .disabled(model.state.trackId.isEmpty || station.changedTrack)
                .accessibilityIdentifier("player.trackWave")
            }
            Spacer()
            IconButton(symbol: "music.note.list", label: queueOpen ? "Показать обложку" : "Очередь") {
                panel = (panel == .queue) ? .cover : .queue
            }
            .buttonStyle(PlayerPressStyle(scale: 0.88))
            .disabled(station.device != nil)
            .foregroundStyle(queueOpen ? accent : primaryInk.opacity(0.7))
            .background(Circle().fill(accent.opacity(queueOpen ? 0.2 : 0)).frame(width: 42, height: 42))
        }
    }

    @ViewBuilder private func trackMenuItems(_ s: NativePlayerState) -> some View {
        if station.changedTrack {
            Button("Выбрать устройство", systemImage: "hifispeaker") { showDevices = true }
        } else {
            Button("Волна по треку", systemImage: "dot.radiowaves.left.and.right") { model.trackWave() }.disabled(s.trackId.isEmpty)
            Button("Добавить в плейлист", systemImage: "text.badge.plus") { model.addToPlaylist() }.disabled(s.trackId.isEmpty)
            Button("Версии трека", systemImage: "arrow.triangle.swap") { model.versions() }.disabled(s.trackId.isEmpty)
            if showLyrics {
                Button("Обновить текст", systemImage: "arrow.clockwise") { lyricsRefreshToken &+= 1 }
            }
            Button("Перейти к исполнителю", systemImage: "music.mic") { model.open("artist") }
            Button("Перейти к альбому", systemImage: "square.stack") { model.open("album") }.disabled(model.albumPath == nil)
            if let url = URL(string: "mora://track/" + s.trackId), !s.trackId.isEmpty { ShareLink(item: url) { Label("Поделиться треком", systemImage: "square.and.arrow.up") } }
            if NativeShellStore.shared?.sharedLibrary == true {
                Toggle(isOn: $useWaveformScrubber) {
                    Label("Волна на шкале времени", systemImage: "waveform")
                }
                .accessibilityIdentifier("mora.full.waveform")
            }
            Button("Звук и эквалайзер", systemImage: "slider.vertical.3") { model.navigate("/sound") }
        }
    }

    private func compactLyricsHeader(_ s: NativePlayerState) -> some View {
        HStack(spacing: 12) {
            Button { panel = .cover } label: {
                NativeCover(url: nil, radius: 10, image: station.changedTrack ? nil : model.artwork, monogram: s.title, aspectSquare: true)
                    .frame(width: 56, height: 56)
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(primaryInk.opacity(0.16), lineWidth: 0.75))
                    .shadow(color: .black.opacity(0.35), radius: 8, y: 4)
            }
            .buttonStyle(PlayerPressStyle(scale: 0.94))
            .matchedGeometryEffect(id: "cover", in: playerLayout)
            .accessibilityLabel("Показать обложку")
            VStack(alignment: .leading, spacing: 2) {
                Text(s.title.isEmpty ? "MORA" : s.title)
                    .font(.system(.headline, design: appearance.font.design).bold())
                    .lineLimit(1)
                    .foregroundStyle(primaryInk)
                Text(s.artist)
                    .font(.subheadline)
                    .lineLimit(1)
                    .foregroundStyle(primaryInk.opacity(0.68))
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .matchedGeometryEffect(id: "metadata", in: playerLayout)
            Button { model.react(1) } label: {
                Image(systemName: model.reaction > 0 ? "heart.fill" : "heart")
                    .contentTransition(.symbolEffect(.replace))
                    .symbolEffect(.bounce, value: !reduceMotion && model.reaction > 0)
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(model.reaction > 0 ? accent : primaryInk.opacity(0.85))
                    .frame(width: 40, height: 40)
                    .contentShape(Rectangle())
            }
            .buttonStyle(PlayerPressStyle(scale: 0.88))
            .disabled(station.changedTrack)
            .accessibilityLabel(model.reaction > 0 ? "Убрать лайк" : "Нравится")
            Menu {
                trackMenuItems(s)
            } label: {
                Image(systemName: "ellipsis")
                    .font(.subheadline.weight(.bold))
                    .foregroundStyle(primaryInk.opacity(0.9))
                    .frame(width: 34, height: 34)
                    .background(primaryInk.opacity(0.14), in: Circle())
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("Действия с треком")
        }
    }

    private var sleepMenu: some View {
        Menu {
            if let label = sleep.label {
                Button("Выключить таймер (\(label))", systemImage: "moon.zzz", role: .destructive) { sleep.set(nil) }
            }
            ForEach([15, 30, 45, 60], id: \.self) { minutes in
                Button("\(minutes) минут") { sleep.set(.until(Date().addingTimeInterval(Double(minutes) * 60))) }
            }
            Button("В конце трека", systemImage: "music.note") { sleep.set(.endOfTrack(entryId: model.state.entryId)) }
                .disabled(model.state.entryId.isEmpty)
            ForEach([2, 5, 10, 20], id: \.self) { count in
                Button("После \(count) треков") { sleep.set(.tracks(remaining: count, entryId: model.state.entryId)) }
                    .disabled(model.state.entryId.isEmpty)
            }
        } label: {
            Image(systemName: sleep.mode == nil ? "moon" : "moon.fill").font(.title3.weight(.semibold))
                .frame(width: 44, height: 44).contentShape(Rectangle())
        }
        .foregroundStyle(sleep.mode == nil ? primaryInk.opacity(0.7) : accent)
        .playerControlFrame()
        .accessibilityLabel("Таймер сна")
        .accessibilityValue(sleep.label ?? "Выключен")
    }

    private var metadata: some View {
        HStack(spacing: 4) {
            VStack(alignment: .leading, spacing: 4) {
                Button { model.open("album") } label: {
                    Text(model.state.title.isEmpty ? "MORA" : model.state.title).contentTransition(.opacity)
                        .font(.system(.title2, design: appearance.font.design).bold()).lineLimit(1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }.buttonStyle(.plain).disabled(model.albumPath == nil || station.changedTrack)
                    .accessibilityHint("Открыть альбом").accessibilityIdentifier("player.album")
                artistLine
            }.frame(maxWidth: .infinity, alignment: .leading)
                .playerControlFrame()
            IconButton(symbol: model.reaction < 0 ? "hand.thumbsdown.fill" : "hand.thumbsdown", label: model.reaction < 0 ? "Убрать дизлайк" : "Не нравится") { model.react(-1) }
                .buttonStyle(PlayerPressStyle(scale: 0.88))
                .symbolEffect(.bounce, value: !reduceMotion && model.reaction < 0)
                .foregroundStyle(model.reaction < 0 ? Color.moraGold : primaryInk.opacity(0.7))
                .disabled(station.changedTrack)
                .accessibilityValue(model.reaction < 0 ? "Включено" : "Выключено")
            IconButton(symbol: model.reaction > 0 ? "heart.fill" : "heart", label: model.reaction > 0 ? "Убрать лайк" : "Нравится") { model.react(1) }
                .buttonStyle(PlayerPressStyle(scale: 0.88))
                .symbolEffect(.bounce, value: !reduceMotion && model.reaction > 0)
                .foregroundStyle(model.reaction > 0 ? accent : primaryInk)
                .disabled(station.changedTrack)
                .accessibilityValue(model.reaction > 0 ? "Включено" : "Выключено")
        }
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.25), value: model.state.entryId)
    }

    private var artistText: AttributedString {
        var value = AttributedString()
        for (index, artist) in model.artists.enumerated() {
            if index > 0 { value.append(AttributedString(", ")) }
            var part = AttributedString(artist.title)
            part.link = URL(string: "mora-native:" + artist.path)
            part.foregroundColor = primaryInk.opacity(0.65)
            value.append(part)
        }
        return value
    }
    @ViewBuilder private var artistLine: some View {
        if station.changedTrack {
            Text(model.state.artist).font(.title3).foregroundStyle(primaryInk.opacity(0.65)).lineLimit(1)
        } else if model.artists.isEmpty {
            Button { model.open("artist") } label: { Text(model.state.artist).contentTransition(.opacity).font(.title3).foregroundStyle(primaryInk.opacity(0.65)).lineLimit(1) }.buttonStyle(.plain)
        } else {
            Text(artistText).font(.title3).lineLimit(1).contentTransition(.opacity)
                .environment(\.openURL, OpenURLAction { url in
                    guard url.scheme == "mora-native" else { return .discarded }
                    model.navigate(String(url.absoluteString.dropFirst("mora-native:".count)))
                    return .handled
                })
                .contextMenu { ForEach(model.artists) { artist in Button(artist.title) { model.navigate(artist.path) } } }
                .accessibilityIdentifier("player.artists")
        }
    }

    @ViewBuilder private func paletteMesh(_ palette: NativeCoverPalette.Colors, hint: Color) -> some View {
        if #available(iOS 18.0, *) {
            MeshGradient(
                width: 3,
                height: 3,
                points: [
                    SIMD2<Float>(0.0, 0.0), SIMD2<Float>(0.5, 0.0), SIMD2<Float>(1.0, 0.0),
                    SIMD2<Float>(0.0, 0.5), SIMD2<Float>(0.5, 0.46), SIMD2<Float>(1.0, 0.5),
                    SIMD2<Float>(0.0, 1.0), SIMD2<Float>(0.5, 1.0), SIMD2<Float>(1.0, 1.0)
                ],
                colors: [
                    palette.primary, hint, palette.secondary,
                    palette.secondary, palette.primary, .moraBackground,
                    .moraBackground, hint, .moraBackground
                ],
                background: .moraBackground
            )
        } else {
            ZStack {
                LinearGradient(
                    colors: [palette.primary, palette.secondary, .moraBackground],
                    startPoint: .topLeading,
                    endPoint: .bottom
                )
                RadialGradient(
                    colors: [palette.primary.opacity(0.65), hint.opacity(0.45), .clear],
                    center: .topTrailing,
                    startRadius: 20,
                    endRadius: 460
                )
            }
        }
    }

    private var backdrop: some View {
        let paletteA = NativeCoverPalette.colors(for: station.changedTrack ? nil : model.artwork)
        let paletteB = NativeCoverPalette.colors(for: station.changedTrack ? nil : model.nextArtwork)
        let emeraldHint = Color(red: 0.05, green: 0.16, blue: 0.11)
        return ZStack {
            if isLight {
                Color.moraBackground
                LinearGradient(
                    colors: [paletteA.accent.opacity(0.16), Color.moraBackground],
                    startPoint: .topLeading,
                    endPoint: .bottomTrailing
                )
                if model.state.blending {
                    NativeBlendLightLayer(clock: model.clock, accent: paletteB.accent)
                }
            } else {
                paletteMesh(paletteA, hint: emeraldHint)
                if model.state.blending {
                    NativeBlendDarkLayer(clock: model.clock) {
                        paletteMesh(paletteB, hint: emeraldHint)
                    }
                }
            }
        }
        .overlay {
            if !station.changedTrack, let image = model.blurredArtwork ?? model.artwork {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
                    .saturation(showLyrics ? 1.2 : 1.0)
                    .opacity(isLight ? 0.14 : (showLyrics ? 0.34 : 0.26))
                    .id(ObjectIdentifier(image))
                    .transition(.opacity)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
        }
        .clipped()
        .overlay {
            if isLight {
                LinearGradient(colors: [Color.moraBackground.opacity(0.45), Color.moraBackground.opacity(0.80)], startPoint: .top, endPoint: .bottom)
            } else if showLyrics {
                ZStack {
                    RadialGradient(colors: [accent.opacity(0.12), .clear], center: .topTrailing, startRadius: 20, endRadius: 420)
                    LinearGradient(colors: [Color.black.opacity(0.34), Color.black.opacity(0.58)], startPoint: .top, endPoint: .bottom)
                }
            } else {
                LinearGradient(colors: [Color.black.opacity(0.14), Color.black.opacity(0.40)], startPoint: .top, endPoint: .bottom)
            }
        }
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.62), value: model.artwork.map(ObjectIdentifier.init))
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.35), value: model.clock.blendProgress)
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.35), value: showLyrics)
    }

    private func cover(playing: Bool) -> some View {
        let artId = "\(model.state.entryId)|\(model.artwork.map { ObjectIdentifier($0).hashValue } ?? 0)"
        let coverTransition: AnyTransition = {
            if reduceMotion || swipeDirection == 0 { return .opacity }
            return .asymmetric(
                insertion: .move(edge: swipeDirection > 0 ? .trailing : .leading).combined(with: .opacity),
                removal: .move(edge: swipeDirection > 0 ? .leading : .trailing).combined(with: .opacity)
            )
        }()
        return Color.clear.aspectRatio(1, contentMode: .fit).frame(maxWidth: 430)
            .overlay {
                ZStack {
                    if !station.changedTrack, let image = model.artwork {
                        Image(uiImage: image).resizable().scaledToFill().accessibilityHidden(true)
                    } else {
                        ZStack {
                            accent.opacity(0.12)
                            Image(systemName: "music.note").font(.system(size: 64)).foregroundStyle(primaryInk.opacity(0.4))
                        }
                        .accessibilityHidden(true)
                    }
                }
                .id(artId)
                .transition(coverTransition)
            }
            .animation(reduceMotion ? nil : .spring(response: 0.44, dampingFraction: 0.88), value: artId)
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            .shadow(color: .black.opacity(isLight ? 0.22 : 0.6), radius: playing ? 30 : 14, y: playing ? 20 : 10)
            .scaleEffect(playing || reduceMotion ? 1 : 0.87)
            .offset(x: reduceMotion ? 0 : coverDragOffset)
            .overlay {
                ZStack {
                    HorizontalCoverSwipe(
                        enabled: !queueOpen && !showLyrics,
                        onDrag: { dx in
                            guard !reduceMotion else { return }
                            coverDragOffset = dx * 0.72 / (1 + abs(dx) / 160)
                        },
                        onEnd: { action in
                            if action == .next {
                                #if DEBUG && targetEnvironment(simulator)
                                MoraTouchWindow.mark("coverNext")
                                #endif
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                swipeDirection = 1
                                nextTapCount &+= 1
                                model.transport("nexttrack")
                            } else if action == .previous {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                swipeDirection = -1
                                prevTapCount &+= 1
                                model.transport("previoustrack")
                            }
                            withAnimation(reduceMotion ? nil : .spring(response: 0.43, dampingFraction: 0.86)) {
                                coverDragOffset = 0
                            }
                        },
                        onDoubleTap: {
                            guard !station.changedTrack else { return }
                            if model.reaction <= 0 { model.react(1) }
                            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                            likeBurstGeneration &+= 1
                            let gen = likeBurstGeneration
                            withAnimation(reduceMotion ? nil : .spring(response: 0.28, dampingFraction: 0.65)) {
                                showLikeBurst = true
                            }
                            Task { @MainActor in
                                try? await Task.sleep(for: .milliseconds(650))
                                guard gen == likeBurstGeneration else { return }
                                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.22)) {
                                    showLikeBurst = false
                                }
                            }
                        },
                        onLongPress: {
                            model.mixNow()
                        }
                    )
                    if showLikeBurst {
                        Image(systemName: "heart.fill")
                            .font(.system(size: 72, weight: .bold))
                            .foregroundStyle(accent)
                            .shadow(color: accent.opacity(0.55), radius: 22)
                            .scaleEffect(showLikeBurst ? 1.0 : 0.6)
                            .transition(.scale(scale: 0.55).combined(with: .opacity))
                            .allowsHitTesting(false)
                            .accessibilityHidden(true)
                    }
                }
            }
            .playerControlFrame(cover: true)
            .animation(reduceMotion ? nil : .spring(response: 0.44, dampingFraction: 0.72), value: playing)
            .layoutPriority(-1)
    }

    private func modeButton(_ mode: String, icon: String, label: String, selected: Bool) -> some View {
        Button { if station.device == nil { model.playbackMode(mode) } } label: {
            Image(systemName: icon).font(.body.weight(.semibold))
                .foregroundStyle(selected ? accent : primaryInk.opacity(0.58))
                .frame(width: 44, height: 44)
        }
        .buttonStyle(PlayerPressStyle(scale: 0.88))
        .disabled(model.changingMode || station.device != nil)
        .accessibilityLabel(label)
        .accessibilityValue(selected ? "Включено" : "Выключено")
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("queue." + mode)
    }

    private func transport(playing: Bool, compact: Bool = false) -> some View {
        let sideSize: CGFloat = compact ? 23 : 28
        let playSize: CGFloat = compact ? 24 : 30
        let sideFrame: CGFloat = compact ? 44 : 52
        let playFrame: CGFloat = compact ? 56 : 68
        return HStack(spacing: 0) {
            modeButton("shuffle", icon: "shuffle", label: "Перемешать", selected: model.modes.shuffle)
                .disabled(!model.modes.canShuffle)
            Spacer(minLength: 0)
            Button {
                swipeDirection = -1
                prevTapCount &+= 1
                model.transport("previoustrack")
            } label: {
                Image(systemName: "backward.end.fill")
                    .symbolEffect(.bounce, value: prevTapCount)
                    .font(.system(size: sideSize))
                    .frame(width: sideFrame, height: sideFrame)
            }
            .buttonStyle(PlayerPressStyle(scale: 0.88))
            .accessibilityLabel("Предыдущий")
            Spacer(minLength: 0)
            Button {
                #if DEBUG && targetEnvironment(simulator)
                MoraTouchWindow.mark("action")
                #endif
                model.transport(model.state.playing ? "pause" : "play")
            } label: {
                Image(systemName: playing ? "pause.fill" : "play.fill").contentTransition(.symbolEffect(.replace)).font(.system(size: playSize, weight: .semibold))
                    .frame(width: playFrame, height: playFrame)
            }
            .buttonStyle(PlayerPressStyle(scale: 0.88))
            .foregroundStyle(Color.black)
            .background(.white, in: RoundedRectangle(cornerRadius: playFrame * 0.34, style: .continuous))
            .accessibilityIdentifier("mora.full.play")
            .accessibilityLabel(playing ? "Пауза" : "Играть")
            Spacer(minLength: 0)
            Button {
                swipeDirection = 1
                nextTapCount &+= 1
                model.transport("nexttrack")
            } label: {
                Image(systemName: "forward.end.fill")
                    .symbolEffect(.bounce, value: nextTapCount)
                    .font(.system(size: sideSize))
                    .frame(width: sideFrame, height: sideFrame)
            }
            .buttonStyle(PlayerPressStyle(scale: 0.88))
            .accessibilityLabel("Следующий")
            Spacer(minLength: 0)
            modeButton("repeat", icon: model.modes.repeatMode == "one" ? "repeat.1" : "repeat",
                       label: model.modes.repeatLabel, selected: model.modes.repeatMode != "off")
        }
    }
}

private struct NativeBlendLightLayer: View {
    @ObservedObject var clock: NativePlayerClock
    let accent: Color

    var body: some View {
        LinearGradient(
            colors: [accent.opacity(0.20), Color.moraBackground],
            startPoint: .topTrailing,
            endPoint: .bottomLeading
        )
        .opacity(min(1, max(0, clock.blendProgress)))
    }
}

private struct NativeBlendDarkLayer<Content: View>: View {
    @ObservedObject var clock: NativePlayerClock
    @ViewBuilder let content: () -> Content

    var body: some View {
        content()
            .opacity(min(1, max(0, clock.blendProgress)))
    }
}

/// Keep the host observation and wake-ups inside the synced region. The
/// attribution, toolbar and unsynced lyrics do not depend on the clock.
private struct NativeLyricTimeline<Content: View>: View {
    let display: NativeLyricsDisplay
    @ObservedObject var clock: NativePlayerClock
    let offset: Double
    let seek: Double?
    @ViewBuilder let content: (NativeLyricFrame, NativePlaybackAnchor, Bool) -> Content
    @Environment(\.scenePhase) private var scenePhase
    @State private var lastWake: TimeInterval = 0
    @State private var foreground: Bool?
    @State private var mounted = true

    // The player lives in a UIKit modal. Its SwiftUI scene environment can
    // still be inactive while the presenting window is already foreground.
    private func syncForeground() {
        foreground = UIApplication.shared.applicationState == .active
    }

    var body: some View {
        let now = max(lastWake, ProcessInfo.processInfo.systemUptime)
        let frame = display.frame(anchor: clock.anchor, at: now, offset: offset, seek: seek, linesOnly: true)
        // Bound pathological timestamps and sub-millisecond rounding. A
        // replaced deadline cancels the old task; it never stores a cue.
        let running = mounted && (foreground ?? (UIApplication.shared.applicationState == .active))
        let wake = running ? frame.deadline.map { min(now + 86400, max(now + 0.001, $0)) } : nil
        content(frame, clock.anchor, running)
            .onAppear {
                mounted = true
                syncForeground()
                #if DEBUG && targetEnvironment(simulator)
                if MoraTouchWindow.sampling {
                    MoraTouchWindow.mark("lyric-host-\(scenePhase == .active ? 1 : 0)-\(UIApplication.shared.applicationState.rawValue)")
                }
                #endif
            }
            .onDisappear { mounted = false }
            .onChange(of: scenePhase) { _, _ in syncForeground() }
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in foreground = true }
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.willResignActiveNotification)) { _ in foreground = false }
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.didEnterBackgroundNotification)) { _ in foreground = false }
            .task(id: wake) { @MainActor in
                guard let wake else { return }
                let delay = max(0, wake - ProcessInfo.processInfo.systemUptime)
                do { try await Task.sleep(for: .seconds(delay), tolerance: .milliseconds(1)) }
                catch { return }
                guard !Task.isCancelled else { return }
                lastWake = ProcessInfo.processInfo.systemUptime
            }
    }
}

/// TextKit shapes the entire label once per size/font. Animation only changes
/// whole-word opacity on the active label. No moving edge or layout changes.
private struct NativeKaraokeText: UIViewRepresentable {
    let line: Int
    let text: String
    let timing: NativeLyricTiming
    let fontSize: CGFloat
    let design: NativeLayoutFont
    let anchor: NativePlaybackAnchor?
    let seek: Double?
    let offset: Double
    let running: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeUIView(context: Context) -> NativeLyricLabel { NativeLyricLabel(frame: .zero) }
    func updateUIView(_ view: NativeLyricLabel, context: Context) {
        let font = UIFont.systemFont(ofSize: fontSize, weight: .bold)
        let face: UIFontDescriptor.SystemDesign
        switch design {
        case .system: face = .default
        case .serif: face = .serif
        case .rounded: face = .rounded
        case .monospaced: face = .monospaced
        }
        let selected = UIFont(descriptor: font.fontDescriptor.withDesign(face) ?? font.fontDescriptor, size: fontSize)
        view.configure(text: text, font: selected, timing: timing, line: line,
                       anchor: anchor, seek: seek, offset: offset, running: running, reduced: reduceMotion)
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: NativeLyricLabel, context: Context) -> CGSize? {
        guard let width = proposal.width, width.isFinite, width > 0 else { return nil }
        return uiView.measure(width: width)
    }

    static func dismantleUIView(_ uiView: NativeLyricLabel, coordinator: ()) { uiView.stop() }
}

private final class NativeLyricLabel: UIView {
    private struct WordLayer {
        let shape: CAShapeLayer
        let index: Int
        let extent: CGRect
    }
    private let storage = NSTextStorage()
    private let layout = NSLayoutManager()
    private let box = NSTextContainer(size: .zero)
    private let reveal = CALayer(), stencil = CALayer()
    private var highlights: [WordLayer] = []
    private var font: UIFont?
    private var ink = UIColor.white
    private var timing: NativeLyricTiming?
    private var clock: NativeLyricMotionClock?
    private var line = -1
    private var reduced = false
    private var running = false
    private var ready = false
    private var link: CADisplayLink?
    private var wake: Timer?
    #if DEBUG && targetEnvironment(simulator)
    private var lastProbe = 0.0
    private var previousPhase: Double?
    private var reported: Set<String> = []
    private func trace(_ event: @autoclosure () -> String) {
        guard MoraTouchWindow.sampling else { return }
        let name = event()
        if reported.insert(name).inserted { MoraTouchWindow.mark("lyric-\(line)-\(name)") }
    }
    #endif

    override init(frame: CGRect) {
        super.init(frame: frame)
        isOpaque = false
        isUserInteractionEnabled = false
        isAccessibilityElement = false
        contentMode = .redraw
        storage.addLayoutManager(layout)
        box.lineFragmentPadding = 0
        layout.addTextContainer(box)
        reveal.mask = stencil
        layer.addSublayer(reveal)
    }
    required init?(coder: NSCoder) { fatalError("Programmatic label") }

    func configure(text: String, font: UIFont, timing: NativeLyricTiming, line: Int,
                   anchor: NativePlaybackAnchor?, seek: Double?, offset: Double, running: Bool, reduced: Bool) {
        let color = MoraThemeStore.shared.textPrimary
        let changed = self.font != font || storage.string != text || ink != color
        if changed {
            self.font = font
            ink = color
            let paragraph = NSMutableParagraphStyle()
            paragraph.lineSpacing = 3
            paragraph.lineBreakMode = .byWordWrapping
            storage.setAttributedString(NSAttributedString(string: text, attributes: [
                .foregroundColor: ink, .font: font, .paragraphStyle: paragraph
            ]))
            invalidateIntrinsicContentSize()
            setNeedsDisplay()
        }
        let current = anchor == nil || timing.words.isEmpty ? nil : timing
        if changed || self.line != line || self.timing?.words != current?.words {
            self.line = line
            self.timing = current
            ready = false
            setNeedsDisplay()
            setNeedsLayout()
            #if DEBUG && targetEnvironment(simulator)
            previousPhase = nil
            reported.removeAll(keepingCapacity: true)
            #endif
        }
        self.running = running
        self.reduced = reduced
        if let anchor, current != nil {
            let now = ProcessInfo.processInfo.systemUptime
            let target = seek.map { NativePlaybackAnchor(position: $0 + offset, rate: 0, uptime: now) }
                ?? NativePlaybackAnchor(position: anchor.position + offset, rate: anchor.rate, uptime: anchor.uptime)
            if clock?.anchor != target || !ready {
                clock = NativeLyricMotionClock(anchor: target, previous: ready ? clock : nil, at: now)
            }
        } else { clock = nil }
        #if DEBUG && targetEnvironment(simulator)
        if anchor != nil {
            trace("configure-\(timing.words.count)-\(running ? 1 : 0)-\(reduced ? 1 : 0)-\(clock?.anchor.rate ?? 0)")
        }
        #endif
        synchronize()
    }

    func measure(width: CGFloat) -> CGSize {
        if box.size.width != width { box.size = CGSize(width: width, height: .greatestFiniteMagnitude) }
        layout.ensureLayout(for: box)
        return CGSize(width: width, height: ceil(layout.usedRect(for: box).maxY))
    }

    private func drawText() {
        _ = measure(width: bounds.width)
        layout.drawGlyphs(forGlyphRange: layout.glyphRange(for: box), at: .zero)
    }

    override func draw(_ rect: CGRect) {
        UIGraphicsGetCurrentContext()?.setAlpha(timing == nil || highlights.isEmpty ? 0.95 : 0.42)
        drawText()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        if !ready || reveal.frame != bounds { synchronize() }
    }

    // Either configure or didMoveToWindow can arrive last. A previously
    // inactive label can become active without a size change.
    private func synchronize() {
        guard window != nil, !bounds.isEmpty else {
            #if DEBUG && targetEnvironment(simulator)
            if timing != nil { trace(window == nil ? "awaitWindow" : "awaitBounds") }
            #endif
            stop()
            return
        }
        if ready && reveal.frame == bounds {
            if timing != nil { paint() }
            #if DEBUG && targetEnvironment(simulator)
            traceWholeLineIfVisible()
            #endif
            return
        }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }
        reveal.frame = bounds
        stencil.frame = reveal.bounds
        for highlight in highlights { highlight.shape.removeFromSuperlayer() }
        highlights.removeAll(keepingCapacity: true)
        guard let timing else {
            stop()
            stencil.contents = nil
            reveal.isHidden = true
            ready = true
            #if DEBUG && targetEnvironment(simulator)
            traceWholeLineIfVisible()
            #endif
            return
        }
        reveal.isHidden = false
        // Keep pathological imported lines readable without allocating a second huge bitmap.
        guard bounds.height <= 2048 else {
            reveal.isHidden = true
            stencil.contents = nil
            stop()
            ready = true
            return
        }
        _ = measure(width: bounds.width)
        let mask = UIGraphicsImageRenderer(size: bounds.size).image { _ in drawText() }
        stencil.contentsScale = mask.scale
        stencil.contents = mask.cgImage
        var cursor = 0
        for (index, word) in timing.words.enumerated() {
            let range = NSRange(location: cursor, length: word.text.utf16.count)
            cursor = NSMaxRange(range)
            let content = (word.text as NSString).rangeOfCharacter(from: .whitespacesAndNewlines.inverted)
            let last = (word.text as NSString).rangeOfCharacter(from: .whitespacesAndNewlines.inverted, options: .backwards)
            guard content.location != NSNotFound, cursor <= storage.length else { continue }
            let token = NSRange(location: range.location + content.location, length: NSMaxRange(last) - content.location)
            let glyphs = layout.glyphRange(forCharacterRange: token, actualCharacterRange: nil)
            guard glyphs.length > 0 else { continue }
            // Selection rectangles may be empty or extend to the line end.
            // Limit each visual run to its actual glyphs on this wrapped line.
            var fragments: [NSRange] = []
            layout.enumerateLineFragments(forGlyphRange: glyphs) { _, _, _, range, _ in
                let fragment = NSIntersectionRange(range, glyphs)
                if fragment.length > 0 { fragments.append(fragment) }
            }
            var rects: [CGRect] = []
            for fragment in fragments.isEmpty ? [glyphs] : fragments {
                let inkBounds = layout.boundingRect(forGlyphRange: fragment, in: box).intersection(reveal.bounds)
                guard !inkBounds.isEmpty else { continue }
                let count = rects.count
                layout.enumerateEnclosingRects(forGlyphRange: fragment,
                    withinSelectedGlyphRange: NSRange(location: NSNotFound, length: 0), in: box) { rect, _ in
                    let clipped = rect.intersection(inkBounds)
                    if !clipped.isEmpty { rects.append(clipped) }
                }
                if rects.count == count { rects.append(inkBounds) }
            }
            guard !rects.isEmpty else { continue }
            let outline = CGMutablePath()
            for rect in rects { outline.addRect(rect) }
            let shape = CAShapeLayer()
            shape.frame = reveal.bounds
            shape.path = outline
            shape.fillColor = ink.cgColor
            shape.opacity = 0
            reveal.addSublayer(shape)
            highlights.append(WordLayer(shape: shape, index: index, extent: outline.boundingBoxOfPath))
        }
        #if DEBUG && targetEnvironment(simulator)
        if MoraTouchWindow.sampling {
            trace("layout-\(Int(bounds.width))x\(Int(bounds.height))-pieces\(highlights.count)-mask\(maskPixels(mask.cgImage))")
        }
        #endif
        ready = true
        paint()
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        synchronize()
    }

    func stop() {
        link?.invalidate()
        link = nil
        wake?.invalidate()
        wake = nil
    }

    @objc private func repaint(_ sender: CADisplayLink) {
        #if DEBUG && targetEnvironment(simulator)
        // Inspect the committed frame *before* writing the next opacity.
        if MoraTouchWindow.sampling, let clock, let timing {
            let now = ProcessInfo.processInfo.systemUptime
            probe(timing: timing, time: clock.time(at: now), now: now)
        }
        #endif
        paint()
    }

    private func paint() {
        guard running, let clock, let timing, window != nil, !highlights.isEmpty else {
            #if DEBUG && targetEnvironment(simulator)
            if timing != nil {
                trace("held-\(running ? 1 : 0)-clock\(clock == nil ? 0 : 1)-window\(window == nil ? 0 : 1)-pieces\(highlights.count)")
            }
            #endif
            stop()
            return
        }
        #if DEBUG && targetEnvironment(simulator)
        if link == nil { trace("paint-scene\(window?.windowScene?.activationState.rawValue ?? -1)") }
        #endif
        let now = ProcessInfo.processInfo.systemUptime
        let time = clock.time(at: now)
        var moving = false
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for highlight in highlights {
            let word = timing.words[highlight.index]
            let opacity = Float(word.emphasis(at: time, reduced: reduced))
            if highlight.shape.opacity != opacity { highlight.shape.opacity = opacity }
            if !reduced && time >= word.time && time < word.end { moving = true }
        }
        CATransaction.commit()
        guard clock.anchor.rate > 0 else { stop(); return }
        wake?.invalidate()
        wake = nil
        if moving {
            if link == nil {
                #if DEBUG && targetEnvironment(simulator)
                trace("animate")
                #endif
                let tick = CADisplayLink(target: self, selector: #selector(repaint(_:)))
                tick.add(to: .main, forMode: .common)
                link = tick
            }
        } else {
            stop()
            if let next = timing.sample(at: time).next {
                let delay = min(86400, max(0.001, (next - time) / clock.anchor.rate))
                let timer = Timer(fire: Date(timeIntervalSinceNow: delay), interval: 0, repeats: false) { [weak self] _ in
                    MainActor.assumeIsolated { self?.paint() }
                }
                RunLoop.main.add(timer, forMode: .common)
                wake = timer
            }
        }
    }

    #if DEBUG && targetEnvironment(simulator)
    private func traceWholeLineIfVisible() {
        if running && timing == nil && clock == nil && link == nil && wake == nil &&
            reveal.isHidden && highlights.isEmpty && !storage.string.isEmpty {
            trace("wholeLine")
        }
    }

    private func maskPixels(_ image: CGImage?) -> Int {
        guard let image, let context = CGContext(data: nil, width: 96, height: 32, bitsPerComponent: 8,
                    bytesPerRow: 96 * 4, space: CGColorSpaceCreateDeviceRGB(),
                    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue),
              let data = context.data else { return -1 }
        let frame = CGRect(x: 0, y: 0, width: 96, height: 32)
        context.clear(frame)
        context.draw(image, in: frame)
        context.flush()
        return withExtendedLifetime(context) {
            let bytes = data.assumingMemoryBound(to: UInt8.self)
            var count = 0
            for index in 0..<(96 * 32) where bytes[index * 4 + 3] > 8 { count += 1 }
            return count
        }
    }

    private func probe(timing: NativeLyricTiming, time: Double, now: Double) {
        let phase = timing.phase(at: time)
        if phase != previousPhase {
            // Opening a panel halfway through a word is not a late cue.
            if previousPhase != nil, phase.isFinite, clock?.anchor.rate != 0 {
                MoraTouchWindow.mark("cueMs-\(((time - phase) * 1000).rounded())")
            }
            previousPhase = phase
        }
        guard now - lastProbe >= 0.10 else { return }
        lastProbe = now
        guard let source = reveal.presentation() else { trace("missingPresentation"); return }
        func amount(_ index: Int) -> Int {
            guard let word = highlights.first(where: { $0.index == index }),
                  let rendered = word.shape.presentation(), let path = rendered.path, !path.isEmpty else { return 0 }
            guard path.boundingBoxOfPath == word.extent else { trace("movingEdge"); return 0 }
            return Int((rendered.opacity * 1000).rounded())
        }
        let n = timing.words.count
        let y = source.convert(CGPoint(x: source.bounds.midX, y: source.bounds.midY), to: nil).y
        guard y.isFinite else { trace("missingPosition"); return }
        MoraTouchWindow.mark("emphasis-\(line)-\(Int(time * 1000))-\(amount(0))-\(amount(n / 2))-\(amount(n - 1))-\(Int(y))")
    }
    #endif
}

private struct NativeLyricsView: View {
    @ObservedObject var model: NativePlayerModel
    var externalRefresh: Int = 0
    var party: NativePartyLayout? = nil
    var partyFont: NativeLayoutFont = .system
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @ScaledMetric(relativeTo: .title) private var lyricFontSize: CGFloat = 29
    @State private var display: NativeLyricsDisplay?
    @State private var failure: String?
    @State private var retry = 0
    @State private var offsetMs = 0.0
    @State private var follow = true
    @State private var refreshRequested = false
    @State private var showTimingTools = false
    private var fontSize: CGFloat {
        guard let party else { return min(lyricFontSize, 38) }
        return min(44, party.lyricSize * lyricFontSize / 29)
    }
    private var anchor: UnitPoint { UnitPoint(x: 0.5, y: party == nil ? 0.30 : 0.38) }

    private var activeOffset: Double { offsetMs / 1000.0 }

    var body: some View {
        let id = model.state.trackId
        let recording = NativeShellStore.shared?.byId[id]?.binding ?? id
        let lyrics = display?.recording == recording ? display?.result : nil
        let lines = lyrics?.lines ?? []
        let synced = lyrics?.status == "synced" && !lines.isEmpty
        ScrollViewReader { proxy in
            ScrollView(showsIndicators: false) {
                VStack(alignment: .leading, spacing: 24) {
                    if let failure {
                        VStack(spacing: 12) {
                            Text(failure)
                                .font(.body)
                                .foregroundStyle(ink.opacity(0.75))
                                .multilineTextAlignment(.center)
                            Button("Повторить") { retry &+= 1 }
                                .buttonStyle(.borderedProminent)
                                .tint(.moraMint)
                                .foregroundStyle(Color.moraBackground)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.top, 56)
                    } else if let lyrics, let display {
                        if !lines.isEmpty {
                            NativeLyricTimeline(display: display, clock: model.clock, offset: activeOffset, seek: model.scrub) { frame, sample, running in
                                let active = frame.index
                                LazyVStack(alignment: .leading, spacing: 24) {
                                    ForEach(lines.indices, id: \.self) { index in
                                        lyricRow(display, index: index, active: active, sample: sample, running: running)
                                    }
                                }
                                .onChange(of: follow ? active : nil, initial: true) { previous, index in
                                    guard let index else { return }
                                    let animate = NativeLyricFrame.animateScroll(from: previous, to: index,
                                        seeking: model.scrub != nil, reduceMotion: reduceMotion)
                                    let duration = NativeLyricFrame.scrollDuration(lines: lines, index: index,
                                         rate: model.clock.anchor.rate)
                                    withAnimation(animate ? .easeInOut(duration: duration) : nil) {
                                        proxy.scrollTo(max(0, index), anchor: index < 0 ? .top : anchor)
                                    }
                                }
                                .onChange(of: partyFont) { _, _ in
                                    if follow && active >= 0 { proxy.scrollTo(active, anchor: anchor) }
                                }
                            }
                            .id(display.recording)
                        } else if lyrics.status == "plain" && !lyrics.plain.isEmpty {
                            Text("Текст без синхронизации")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(Color.moraMint.opacity(0.85))
                                .frame(maxWidth: .infinity, alignment: .leading)
                            Text(lyrics.plain)
                                .font(party == nil ? .title3.weight(.semibold) : .system(size: fontSize * 0.82, weight: .semibold, design: partyFont.design))
                                .lineSpacing(7)
                                .foregroundStyle(ink.opacity(0.9))
                                .frame(maxWidth: .infinity, alignment: .leading)
                        } else {
                            VStack(spacing: 12) {
                                Text(model.offline ? "Текст не сохранён на устройстве" : "Текст для этой песни не найден.")
                                    .font(.body)
                                    .foregroundStyle(ink.opacity(0.75))
                                    .multilineTextAlignment(.center)
                                if model.offline {
                                    Text("Попробуем снова, когда появится сеть.").font(.callout).foregroundStyle(ink.opacity(0.65))
                                } else {
                                    Button("Поискать снова") { refreshRequested = true; retry &+= 1 }
                                        .buttonStyle(.borderedProminent)
                                        .tint(.moraMint)
                                        .foregroundStyle(Color.moraBackground)
                                }
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.top, 56)
                        }
                        if let attribution = display.attribution {
                            Text(attribution)
                                .font(.caption)
                                .foregroundStyle(ink.opacity(0.60))
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.top, 12)
                        }
                    } else {
                        ProgressView("Ищем текст…")
                            .tint(.moraMint)
                            .foregroundStyle(ink.opacity(0.75))
                            .frame(maxWidth: .infinity)
                            .padding(.top, 64)
                    }
                }
                .padding(.horizontal, 2)
                .padding(.top, synced ? (party.map { $0.lyricsHeight * 0.30 } ?? 28) : 28)
                .padding(.bottom, synced ? (party.map { $0.lyricsHeight * 0.62 } ?? 96) : 96)
            }
            .simultaneousGesture(DragGesture(minimumDistance: 10).onChanged { value in
                if follow && abs(value.translation.height) > abs(value.translation.width) { follow = false }
            })
            .mask(
                LinearGradient(
                    stops: [
                        .init(color: .clear, location: 0.0),
                        .init(color: .black, location: 0.05),
                        .init(color: .black, location: 0.84),
                        .init(color: .clear, location: 1.0),
                    ],
                    startPoint: .top,
                    endPoint: .bottom
                )
            )
            .overlay(alignment: .bottomLeading) {
                if !follow && !lines.isEmpty && !showTimingTools {
                    Button {
                        follow = true
                    } label: {
                        Label("К текущей строке", systemImage: "scope")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Color.moraMint)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 9)
                            .background {
                                if reduceTransparency {
                                    Capsule().fill(Color.moraSurfaceElevated)
                                } else {
                                    Capsule().fill(.ultraThinMaterial)
                                }
                            }
                            .overlay(Capsule().stroke(Color.white.opacity(0.16), lineWidth: 0.75))
                    }
                    .buttonStyle(MoraPressStyle(scale: 0.94))
                    .padding(.bottom, 10)
                    .transition(.opacity.combined(with: .scale(scale: 0.9)))
                }
            }
            .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: follow)
            .overlay(alignment: .bottomTrailing) {
                if synced {
                    HStack(spacing: 8) {
                        if showTimingTools {
                            HStack(spacing: 0) {
                                Button { shiftOffset(to: offsetMs + 250, recording: recording) } label: {
                                    Image(systemName: "minus").font(.caption.weight(.bold))
                                        .frame(width: 44, height: 44).contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("Текст раньше на 0,25 с")
                                Button { shiftOffset(to: 0, recording: recording) } label: {
                                    Text(Self.offsetText(offsetMs))
                                        .font(.caption.monospacedDigit().weight(.semibold))
                                        .lineLimit(1).minimumScaleFactor(0.65)
                                        .foregroundStyle(ink.opacity(offsetMs == 0 ? 0.65 : 1))
                                        .frame(minWidth: 52, minHeight: 44).contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("Сбросить сдвиг текста")
                                .accessibilityValue(Self.offsetText(offsetMs))
                                Button { shiftOffset(to: offsetMs - 250, recording: recording) } label: {
                                    Image(systemName: "plus").font(.caption.weight(.bold))
                                        .frame(width: 44, height: 44).contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("Текст позже на 0,25 с")
                                Divider().frame(height: 16).overlay(Color.white.opacity(0.2))
                                Button {
                                    guard ownsTimingTools(recording) else { return }
                                    refreshRequested = true
                                    retry &+= 1
                                } label: {
                                    Image(systemName: "arrow.clockwise").font(.caption.weight(.semibold))
                                        .frame(width: 44, height: 44).contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("Обновить текст")
                            }
                            .foregroundStyle(.white)
                            .padding(.horizontal, 4)
                            .background {
                                if reduceTransparency {
                                    Capsule().fill(Color.moraSurfaceElevated)
                                } else {
                                    Capsule().fill(.ultraThinMaterial)
                                }
                            }
                            .overlay(Capsule().stroke(Color.white.opacity(0.18), lineWidth: 0.75))
                            .transition(.opacity.combined(with: .scale(scale: 0.92, anchor: .trailing)))
                        }
                        Button {
                            withAnimation(reduceMotion ? nil : .spring(response: 0.3, dampingFraction: 0.85)) {
                                showTimingTools.toggle()
                            }
                        } label: {
                            Image(systemName: showTimingTools ? "xmark" : "slider.horizontal.3")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(showTimingTools ? Color.moraMint : ink.opacity(0.9))
                                .frame(width: 44, height: 44)
                                .background {
                                    if reduceTransparency {
                                        Circle().fill(Color.moraSurfaceElevated)
                                    } else {
                                        Circle().fill(.ultraThinMaterial)
                                    }
                                }
                                .overlay(Circle().stroke(Color.white.opacity(0.18), lineWidth: 0.75))
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(showTimingTools ? "Скрыть настройку сдвига" : "Настройка сдвига текста")
                    }
                    .padding(.bottom, 10)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .task(id: "\(id)|\(recording)|\(model.offline)|\(retry)") {
            let shouldRefresh = refreshRequested
            refreshRequested = false
            if !shouldRefresh, let lyrics, lyrics.status != "none" { return }
            await load(id, recording: recording, refresh: shouldRefresh)
        }
        .onChange(of: externalRefresh) { _, _ in
            refreshRequested = true
            retry &+= 1
        }
    }

    private var ink: Color { Color.moraTextPrimary }

    private func lyricRow(_ display: NativeLyricsDisplay, index: Int, active: Int,
                          sample: NativePlaybackAnchor, running: Bool) -> some View {
        let line = display.result.lines[index]
        let timing = display.timings[index]
        let isActive = index == active
        let distance = active < 0 ? 0 : abs(index - active)
        let opacityValue: Double = {
            if isActive { return 1.0 }
            if !follow || active < 0 { return index < active ? 0.40 : 0.62 }
            switch distance {
            case 1: return 0.42
            case 2: return 0.25
            default: return 0.14
            }
        }()
        let tappedEntry = model.state.entryId
        let tappedStation = StationSelection.shared.playback?.id
        let song = model.state.trackId
        let canSeek = !tappedEntry.isEmpty && display.canSeek(currentRecording: NativeShellStore.shared?.byId[song]?.binding ?? song,
                                                             stationChangedTrack: StationSelection.shared.changedTrack)
        return Button {
            let id = model.state.trackId
            guard canSeek, display.canSeek(currentRecording: NativeShellStore.shared?.byId[id]?.binding ?? id,
                                           stationChangedTrack: StationSelection.shared.changedTrack),
                  model.seek(to: max(0, line.time - activeOffset), expectedEntry: tappedEntry, stationTrack: tappedStation) else { return }
            follow = true
        } label: {
            NativeKaraokeText(line: index, text: line.text.isEmpty ? "♪" : line.text, timing: timing,
                              fontSize: fontSize, design: partyFont, anchor: isActive ? sample : nil,
                              seek: isActive ? model.scrub : nil, offset: activeOffset, running: isActive && running)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
                .shadow(color: isActive ? Color.moraMint.opacity(0.32) : .clear, radius: isActive ? 14 : 0, y: 2)
                .opacity(opacityValue)
                .animation(reduceMotion || model.scrub != nil ? nil : .easeInOut(duration: 0.22), value: opacityValue)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("mora.lyrics.line.\(index)")
        .accessibilityLabel(line.text.isEmpty ? "Музыка" : line.text)
        .accessibilityAddTraits(isActive ? .isSelected : [])
        .disabled(!canSeek)
        .accessibilityHint(canSeek ? "Перейти к этой строке" : "Текст другой записи")
        .id(index)
    }

    private func shiftOffset(to rawMs: Double, recording: String) {
        guard rawMs.isFinite, ownsTimingTools(recording) else { return }
        let clamped = min(30_000, max(-30_000, rawMs.rounded()))
        guard clamped != offsetMs else { return }
        offsetMs = clamped
        if model.cachedLyrics?.recording == recording { model.cachedLyrics?.result.offsetMs = clamped }
        NativeLyricsService.shared.saveOffsetMs(clamped, for: recording)
        let online = !model.offline && NativeShellStore.shared?.sharedLibrary == true
        let path = online ? try? NativeLyricsService.lookupPath(recording, refresh: false) : nil
        NativeLyricsOffsetWriter.shared.submit(Int(clamped), recording: recording, path: path) { path, value in
            _ = try? await NativeServerApp.request("PUT", path + "/offset", body: ["offsetMs": value])
        }
    }

    private func ownsTimingTools(_ recording: String) -> Bool {
        let id = model.state.trackId
        guard !id.isEmpty, !recording.isEmpty, let display, display.recording == recording else { return false }
        return display.canSeek(currentRecording: NativeShellStore.shared?.byId[id]?.binding ?? id,
                               stationChangedTrack: StationSelection.shared.changedTrack)
    }

    private static func offsetText(_ ms: Double) -> String {
        let sec = ms / 1000.0
        let sign = sec > 0.004 ? "+" : ""
        return sign + String(format: "%.2f", sec).replacingOccurrences(of: ".", with: ",") + " с"
    }

    @MainActor private func load(_ id: String, recording: String, refresh: Bool) async {
        display = nil; failure = nil; follow = true; showTimingTools = false
        guard !id.isEmpty else { failure = "Трек недоступен"; return }
        if !refresh, let cached = model.cachedLyrics, cached.recording == recording {
            offsetMs = cached.result.offsetMs
            display = cached
            return
        }
        model.cachedLyrics = nil
        let track = NativeShellStore.shared?.byId[id]
        let title = track?.title ?? model.state.title
        let artist = track?.artist ?? model.state.artist
        let album = track?.album ?? ""
        let duration = track?.duration ?? model.state.duration
        let keyId = recording
        let cacheDir = NativeServerApp.root.appendingPathComponent("data/cache/lyrics", isDirectory: true)
        var yandexFallback: (@Sendable () async throws -> NativeLyricsResult?)?
        if track?.provider == "yandex", NativeServerApp.shared != nil {
            yandexFallback = {
                let path = try NativeLyricsService.lookupPath(keyId, refresh: refresh)
                do {
                    // /lyrics races its sources within 12 s. Do not launch a
                    // second lookup because our bridge timed out at 6 s.
                    let response = try await NativeServerApp.request("GET", path, timeout: 13)
                    return try NativeLyricsService.serverResult(response)
                } catch let error as NativeServer.RequestFailure where error.status == 404 {
                    return nil // A downloaded or unbound recording can lack a library row.
                } catch let error as NativeServer.RequestFailure {
                    if error.status == 429 { throw NativeLyricsService.Failure(message: "Слишком много запросов текста. Попробуйте позже.") }
                    throw NativeLyricsService.Failure(message: error.timedOut
                        ? "Сервис текстов не ответил. Попробуйте чуть позже."
                        : "Сервис текстов временно недоступен. Повторите попытку.")
                }
            }
        }
        do {
            let loaded = try await NativeLyricsService.shared.load(
                trackId: keyId,
                title: title,
                artist: artist,
                album: album,
                duration: duration,
                refresh: refresh,
                cacheDir: cacheDir,
                localOnly: model.offline,
                yandexFallback: yandexFallback
            )
            try Task.checkCancellation()
            let prepared = await NativeLyricsDisplay.prepare(loaded, recording: recording, duration: duration)
            guard !Task.isCancelled, id == model.state.trackId,
                  (NativeShellStore.shared?.byId[id]?.binding ?? id) == recording else { return }
            if loaded.status != "none" { model.cachedLyrics = prepared }
            offsetMs = loaded.offsetMs
            display = prepared
        } catch {
            if !Task.isCancelled, id == model.state.trackId,
               (NativeShellStore.shared?.byId[id]?.binding ?? id) == recording { failure = error.localizedDescription }
        }
    }
}

private struct NativeQueueContent: View {
    @ObservedObject var model: NativePlayerModel
    var body: some View {
        let upcoming = model.state.upcoming
        List {
            Group {
                NativeQueueModes(model: model).padding(.top, 14)
                VStack(alignment: .leading, spacing: 3) {
                    Text("Продолжение").font(.title3.weight(.bold))
                    let store = NativeShellStore.shared
                    let label = store?.sharedLibrary == true ? NativeQueueController.shared.upcomingLabel : store?.ui.now?.label
                    if let label, !label.isEmpty {
                        Text("Из: \(label)").font(.subheadline).foregroundStyle(.white.opacity(0.55))
                    }
                }
                .padding(.top, 14)
                .padding(.bottom, 6)
                if upcoming.isEmpty {
                    Text("Очередь пуста")
                        .font(.subheadline)
                        .foregroundStyle(.white.opacity(0.5))
                        .padding(.top, 8)
                }
            }
            .listRowBackground(Color.clear).listRowSeparator(.hidden).listRowInsets(EdgeInsets())
            ForEach(upcoming) { row in
                Button { model.editQueue("jump", row.id) } label: {
                    VStack(spacing: 0) {
                        HStack(spacing: 12) {
                            NativeCover(url: row.cover ?? NativeShellStore.shared?.byId[row.trackId]?.cover, size: 46, radius: 9, embedded: row.artwork)
                                .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).stroke(Color.white.opacity(0.08), lineWidth: 0.5))
                            VStack(alignment: .leading, spacing: 2) {
                                Text(row.title).font(.body.weight(.medium)).lineLimit(1)
                                Text(row.artist).font(.subheadline).foregroundStyle(.white.opacity(0.68)).lineLimit(1)
                                HStack(spacing: 7) {
                                    let provider = NativeShellStore.shared?.byId[row.trackId]?.provider
                                    if let provider { MoraOrigin(source: provider) }
                                    if model.modes.automix, let style = row.plannedStyle {
                                        if provider != nil { Text("|").foregroundStyle(.tertiary) }
                                        Text(style).font(.caption.weight(.medium)).lineLimit(2)
                                            .foregroundStyle(.white.opacity(0.8))
                                    }
                                }
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(.vertical, 7)
                        .contentShape(Rectangle())
                        Rectangle()
                            .fill(Color.white.opacity(0.06))
                            .frame(height: 0.5)
                            .padding(.leading, 58)
                    }
                }
                .buttonStyle(.plain)
                .accessibilityElement(children: .combine)
                .accessibilityHint("Играть сейчас")
                .accessibilityAction(named: "Играть следующим") { model.editQueue("next", row.id) }
                .accessibilityAction(named: "Убрать из очереди") { model.editQueue("remove", row.id) }
                .contextMenu {
                    Button("Играть сейчас", systemImage: "play") { model.editQueue("jump", row.id) }
                    Button("Играть следующим", systemImage: "text.line.first.and.arrowtriangle.forward") { model.editQueue("next", row.id) }
                    if !row.trackId.isEmpty {
                        Button("Не нравится", systemImage: "hand.thumbsdown") { model.dislikeUpcoming(row.id, trackId: row.trackId) }
                        Button("Версии трека", systemImage: "arrow.triangle.swap") { model.versions(trackId: row.trackId) }
                        if NativeShellStore.shared?.byId[row.trackId]?.album.isEmpty == false {
                            Button("Перейти к альбому", systemImage: "square.stack") { model.openQueuedAlbum(row.trackId) }
                        }
                    }
                    Button("Убрать из очереди", systemImage: "minus.circle", role: .destructive) { model.editQueue("remove", row.id) }
                }
                .swipeActions(edge: .leading) {
                    Button { model.editQueue("next", row.id) } label: { Label("Следующим", systemImage: "text.line.first.and.arrowtriangle.forward") }
                        .tint(.moraMint)
                }
                .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                    Button(role: .destructive) { model.editQueue("remove", row.id) } label: { Label("Убрать", systemImage: "minus.circle") }
                }
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
                .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
            }
            // Drag to reorder: the moved entry goes after the row above its new place (or after the current track).
            .onMove { from, to in
                guard let index = from.first, upcoming.indices.contains(index) else { return }
                let after = to == 0 ? model.state.entryId : upcoming[to - 1].id
                guard after != upcoming[index].id else { return }
                model.editQueue("move", upcoming[index].id, after: after)
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .scrollIndicators(.hidden)
        .environment(\.defaultMinListRowHeight, 0)
        .mask(
            LinearGradient(
                stops: [
                    .init(color: .black, location: 0.0),
                    .init(color: .black, location: 0.90),
                    .init(color: .clear, location: 1.0),
                ],
                startPoint: .top,
                endPoint: .bottom
            )
        )
    }
}


private struct NativeQueueModes: View {
    @ObservedObject var model: NativePlayerModel
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var body: some View {
        VStack(spacing: 10) {
            HStack(spacing: 12) {
                Toggle("AutoMix", isOn: Binding(
                    get: { model.modes.automix },
                    set: { enabled in
                        if enabled != model.modes.automix { model.playbackMode("automix", enabled: enabled) }
                    }
                ))
                .font(.subheadline.weight(.semibold))
                .tint(.moraMint)
                .frame(minHeight: 44)
                .accessibilityIdentifier("queue.automix")
                .accessibilityHint("Если выключить AutoMix, треки сменяются с обычным кроссфейдом")
                if model.modes.automix {
                    Menu {
                        ForEach([
                            ("auto", "Авто"),
                            ("smooth", "Длинные и плавные"),
                            ("tight", "Короткие, по фразе"),
                        ], id: \.0) { value, label in
                            Button {
                                model.setAutomixStyle(value)
                            } label: {
                                Label(label, systemImage: model.automixStyle == value ? "checkmark" : "circle")
                            }
                        }
                    } label: {
                        Image(systemName: "slider.horizontal.3")
                            .font(.subheadline.weight(.semibold))
                            .frame(width: 44, height: 44)
                    }
                    .accessibilityLabel("Стиль переходов")
                }
            }
        }
        .disabled(model.changingMode)
        .animation(reduceMotion ? nil : .spring(response: 0.28, dampingFraction: 0.78), value: model.modes)
    }
}

private struct NativeScrubber: View {
    let state: NativePlayerState
    @ObservedObject var clock: NativePlayerClock
    let pending: Double?
    let recording: String
    let useWaveformScrubber: Bool
    let loadWaveform: @MainActor (NativeWaveformRequest) async -> [Double]
    @State private var localSample: (id: String, values: [Double])?
    @State private var ready: (id: String, revision: UInt)?
    var primaryInk: Color = .white
    let accent: Color
    let seek: (Double) -> Void
    @GestureState private var drag: Double?
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let duration: Double = max(state.duration, 1)
        let isDragging: Bool = drag != nil
        let request = NativeWaveformRequest(recording: recording, enabled: useWaveformScrubber,
                                            active: scenePhase == .active && state.duration > 0,
                                            revision: ready?.id == recording ? ready?.revision ?? 0 : 0)
        let peaks = localSample?.id == recording ? localSample?.values ?? [] : []
        TimelineView(.animation(minimumInterval: 1.0 / 60.0, paused: clock.anchor.rate == 0 || scenePhase != .active || isDragging || pending != nil)) { _ in
            let live: Double = min(state.duration, clock.anchor.projected())
            let shown: Double = drag ?? pending ?? live
            let shownFrac: Double = min(1, max(0, shown / duration))
            VStack(spacing: 6) {
                GeometryReader { geo in
                    let width = geo.size.width
                    NativeScrubberTrack(
                        width: width,
                        shown: shown,
                        shownFrac: shownFrac,
                        duration: duration,
                        isDragging: isDragging,
                        state: state,
                        peaks: peaks,
                        useWaveform: useWaveformScrubber,
                        primaryInk: primaryInk,
                        accent: accent
                    )
                    .contentShape(Rectangle())
                    .gesture(
                        DragGesture(minimumDistance: 4)
                            .updating($drag) { gesture, value, _ in
                                guard state.duration > 0, width > 0 else { return }
                                if value == nil { UISelectionFeedbackGenerator().selectionChanged() }
                                value = min(state.duration, max(0, Double(gesture.location.x / width) * state.duration))
                            }
                            .onEnded { gesture in
                                guard state.duration > 0, width > 0 else { return }
                                seek(min(state.duration, max(0, Double(gesture.location.x / width) * state.duration)))
                            }
                    )
                }
                .frame(height: 44)
                ZStack {
                    HStack {
                        Text(NativePlayerTime.text(shown))
                        Spacer()
                        Text("−" + NativePlayerTime.text(max(0, state.duration - shown)))
                    }
                }
                .font(.caption.monospacedDigit().weight(.medium))
                .foregroundStyle(primaryInk.opacity(isDragging ? 0.88 : 0.55))
                .accessibilityHidden(true)
            }
            .accessibilityElement()
            .accessibilityLabel("Позиция")
            .accessibilityValue("\(NativePlayerTime.text(shown)) из \(NativePlayerTime.text(state.duration))" + (state.mixStart.map { ", AutoMix с \(NativePlayerTime.text($0))" } ?? ""))
            .accessibilityAdjustableAction { direction in
                guard state.duration > 0 else { return }
                seek(min(state.duration, max(0, shown + (direction == .increment ? 10 : -10))))
            }
        }
        .task(id: request) { @MainActor in
            guard let request, peaks.isEmpty else { return }
            let values = await loadWaveform(request)
            guard !Task.isCancelled, !values.isEmpty else { return }
            localSample = (request.recording, values)
        }
        .onReceive(NotificationCenter.default.publisher(for: NativeMixAnalysis.peaksReady)) { notice in
            guard let request, peaks.isEmpty, notice.object as? String == request.recording else { return }
            ready = (request.recording, request.revision &+ 1)
        }
        .disabled(state.duration <= 0)
    }
}

private struct NativeScrubberTrack: View {
    let width: CGFloat
    let shown: Double
    let shownFrac: Double
    let duration: Double
    let isDragging: Bool
    let state: NativePlayerState
    let peaks: [Double]
    let useWaveform: Bool
    let primaryInk: Color
    let accent: Color

    var body: some View {
        let x: CGFloat = width * CGFloat(shownFrac)
        let mixStartFrac: Double? = state.mixStart.map { min(1, max(0, $0 / duration)) }
        let mixEndFrac: Double? = state.mixStart.map { start -> Double in
            let end: Double = state.mixLength > 0 ? min(duration, start + state.mixLength) : duration
            return min(1, max(start / duration, end / duration))
        }
        let mixX: CGFloat? = mixStartFrac.map { width * CGFloat($0) }
        let mixW: CGFloat? = mixStartFrac.flatMap { start -> CGFloat? in
            guard let end = mixEndFrac else { return nil }
            return max(2, width * CGFloat(max(0, end - start)))
        }
        let inMixZone: Bool = state.blending || (state.mixStart.map { shown >= $0 } ?? false)

        ZStack(alignment: .leading) {
            if useWaveform && !peaks.isEmpty {
                NativeScrubberWaveform(
                    peaks: peaks,
                    width: width,
                    shownFrac: shownFrac,
                    isDragging: isDragging,
                    blending: state.blending,
                    primaryInk: primaryInk,
                    accent: accent,
                    mixStartFrac: mixStartFrac,
                    mixEndFrac: mixEndFrac,
                    mixX: mixX,
                    mixW: mixW,
                    x: x
                )
            } else {
                NativeScrubberBar(
                    width: width,
                    x: x,
                    isDragging: isDragging,
                    blending: state.blending,
                    inMixZone: inMixZone,
                    primaryInk: primaryInk,
                    accent: accent,
                    mixX: mixX,
                    mixW: mixW
                )
            }
        }
        .frame(width: width, height: 44)
        .animation(reduceMotion ? nil : .spring(response: 0.25, dampingFraction: 0.8), value: isDragging)
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.3), value: inMixZone)
    }

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
}

private struct NativeScrubberWaveform: View {
    let peaks: [Double]
    let width: CGFloat
    let shownFrac: Double
    let isDragging: Bool
    let blending: Bool
    let primaryInk: Color
    let accent: Color
    let mixStartFrac: Double?
    let mixEndFrac: Double?
    let mixX: CGFloat?
    let mixW: CGFloat?
    let x: CGFloat

    var body: some View {
        let maxBarHeight: CGFloat = isDragging ? 36 : 28
        Canvas { context, size in
            let spacing: CGFloat = 2
            let count: Int = peaks.count
            let barW: CGFloat = max(1.5, (size.width - CGFloat(max(0, count - 1)) * spacing) / CGFloat(max(1, count)))
            if let mixX, let mixW {
                let rect = CGRect(x: mixX, y: (size.height - maxBarHeight - 4) / 2, width: mixW, height: maxBarHeight + 4)
                context.fill(Path(roundedRect: rect, cornerRadius: 6), with: .color(accent.opacity(blending ? 0.24 : 0.12)))
            }
            for index in 0..<count {
                let barFrac: Double = (Double(index) + 0.5) / Double(max(1, count))
                let played: Bool = barFrac <= shownFrac
                let inMix: Bool = {
                    guard let start = mixStartFrac, let end = mixEndFrac else { return false }
                    return barFrac >= start && barFrac <= end
                }()
                let color: Color
                if inMix {
                    color = played ? Color.moraGold : accent.opacity(blending ? 0.85 : 0.50)
                } else {
                    color = played ? accent : primaryInk.opacity(0.22)
                }
                let height: CGFloat = max(4, maxBarHeight * CGFloat(min(1, max(0.08, peaks[index]))))
                let y: CGFloat = (size.height - height) / 2
                let rect = CGRect(x: CGFloat(index) * (barW + spacing), y: y, width: barW, height: height)
                context.fill(Path(roundedRect: rect, cornerRadius: barW * 0.5), with: .color(color))
            }
        }
        .frame(width: width, height: maxBarHeight + 8)
        if isDragging {
            Capsule()
                .fill(primaryInk)
                .frame(width: 2.5, height: maxBarHeight + 8)
                .offset(x: min(max(0, x - 1.25), max(0, width - 2.5)))
        }
    }
}

private struct NativeScrubberBar: View {
    let width: CGFloat
    let x: CGFloat
    let isDragging: Bool
    let blending: Bool
    let inMixZone: Bool
    let primaryInk: Color
    let accent: Color
    let mixX: CGFloat?
    let mixW: CGFloat?

    private var fill: LinearGradient {
        if inMixZone {
            return LinearGradient(colors: [accent, Color.moraGold], startPoint: .leading, endPoint: .trailing)
        }
        return LinearGradient(
            colors: [primaryInk.opacity(isDragging ? 1.0 : 0.92), accent.opacity(isDragging ? 0.95 : 0.78)],
            startPoint: .leading,
            endPoint: .trailing
        )
    }

    var body: some View {
        let barHeight: CGFloat = isDragging ? 8 : 5
        ZStack(alignment: .leading) {
            Capsule().fill(primaryInk.opacity(0.18)).frame(height: barHeight)
            if let mixX, let mixW {
                Rectangle()
                    .fill(
                        LinearGradient(
                            colors: [
                                accent.opacity(blending ? 0.80 : 0.35),
                                Color.moraGold.opacity(blending ? 0.65 : 0.25)
                            ],
                            startPoint: .leading,
                            endPoint: .trailing
                        )
                    )
                    .frame(width: mixW, height: barHeight)
                    .offset(x: mixX)
            }
        }
        .frame(width: width, height: barHeight)
        .clipShape(Capsule())
        Capsule()
            .fill(fill)
            .frame(width: max(barHeight, x), height: barHeight)
            .shadow(color: inMixZone ? accent.opacity(0.35) : .clear, radius: 6)
        if let mixX {
            Capsule()
                .fill(accent)
                .frame(width: 2.5, height: isDragging ? 13 : 9)
                .offset(x: min(max(0, mixX - 1.25), max(0, width - 2.5)))
                .shadow(color: accent.opacity(0.5), radius: 3)
        }
        if isDragging {
            Circle()
                .fill(primaryInk)
                .frame(width: 16, height: 16)
                .shadow(color: .black.opacity(0.35), radius: 4, y: 1)
                .offset(x: min(max(0, x - 8), max(0, width - 16)))
                .transition(.scale(scale: 0.35).combined(with: .opacity))
        }
    }
}
