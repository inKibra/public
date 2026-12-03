import Foundation
import UIKit

/// Serializes the plugin's native presentations.
///
/// UIKit refuses a `present` that begins while another presentation transition
/// is still running, and the refused controller never calls its delegate — the
/// guest promise behind it would never settle. Two rapid taps in the webview
/// are enough to hit that, so entry is gated.
///
/// The gate holds a **weak reference to the controller actually on screen**
/// rather than a boolean. A flag would only ever be cleared by the delegate
/// callbacks, so a controller torn down some other way — dismissed by a parent,
/// removed with its window — would wedge the plugin closed for the lifetime of
/// the process. Keying on the controller lets a stale claim be reclaimed.
enum NativeSurfaceGate {
    private static let lock = NSLock()
    private static weak var occupant: UIViewController?

    /// Claims the surface for `controller`.
    ///
    /// Fails only when another flow's controller is genuinely still presented.
    /// Callers claim immediately before presenting, on the main thread, so
    /// there is no window in which the gate is held by nothing.
    static func claim(_ controller: UIViewController) -> Bool {
        lock.lock()
        defer { lock.unlock() }

        if let occupant, occupant.presentingViewController != nil {
            return false
        }

        occupant = controller
        return true
    }

    /// Releases the claim, if `controller` still holds it.
    ///
    /// Scoped to the controller so a late release from an abandoned flow cannot
    /// free a surface that another flow has since claimed.
    static func release(_ controller: UIViewController?) {
        guard let controller else { return }

        lock.lock()
        defer { lock.unlock() }

        if occupant === controller {
            occupant = nil
        }
    }
}
