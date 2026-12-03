import SwiftRs
import Tauri
import UIKit

struct ImpactFeedbackPayload: Decodable {
    let style: String
}

struct NotificationFeedbackPayload: Decodable {
    let style: String
}

struct HapticResponse: Encodable {
    let success: Bool
}

class HapticFeedbackPlugin: Plugin {
    // Retained, prepare()d generators: creating a fresh generator per call
    // (the prior implementation's pattern) discards the latency benefit
    // `prepare()` exists for and was the "throwaway generator" defect this
    // cutover removes.
    private let lightImpactGenerator = UIImpactFeedbackGenerator(style: .light)
    private let mediumImpactGenerator = UIImpactFeedbackGenerator(style: .medium)
    private let heavyImpactGenerator = UIImpactFeedbackGenerator(style: .heavy)
    private let selectionGenerator = UISelectionFeedbackGenerator()
    private let notificationGenerator = UINotificationFeedbackGenerator()

    private func log(_ message: Any) {
        if let error = message as? Error {
            NSLog("HapticFeedbackPlugin Error: \(error.localizedDescription)")
        } else {
            NSLog("HapticFeedbackPlugin: \(message)")
        }
    }

    @objc public func impactFeedback(_ invoke: Invoke) throws {
        log("impactFeedback called")
        let payload = try invoke.parseArgs(ImpactFeedbackPayload.self)

        DispatchQueue.main.async {
            do {
                try self.performImpactFeedback(with: payload.style)
                invoke.resolve(HapticResponse(success: true))
            } catch {
                self.log(error)
                invoke.reject(error.localizedDescription)
            }
        }
    }

    private func performImpactFeedback(with style: String) throws {
        let generator: UIImpactFeedbackGenerator
        switch style {
        case "light":
            generator = lightImpactGenerator
        case "medium":
            generator = mediumImpactGenerator
        case "heavy":
            generator = heavyImpactGenerator
        default:
            throw NSError(domain: "HapticFeedbackPlugin", code: 2, userInfo: [NSLocalizedDescriptionKey: "Invalid impact style"])
        }

        generator.prepare()
        generator.impactOccurred()
    }

    @objc public func selectionFeedback(_ invoke: Invoke) throws {
        log("selectionFeedback called")
        DispatchQueue.main.async {
            self.selectionGenerator.prepare()
            self.selectionGenerator.selectionChanged()
            invoke.resolve(HapticResponse(success: true))
        }
    }

    @objc public func notificationFeedback(_ invoke: Invoke) throws {
        log("notificationFeedback called")
        let payload = try invoke.parseArgs(NotificationFeedbackPayload.self)

        DispatchQueue.main.async {
            do {
                try self.performNotificationFeedback(with: payload.style)
                invoke.resolve(HapticResponse(success: true))
            } catch {
                self.log(error)
                invoke.reject(error.localizedDescription)
            }
        }
    }

    private func performNotificationFeedback(with style: String) throws {
        let feedbackType: UINotificationFeedbackGenerator.FeedbackType
        switch style {
        case "success":
            feedbackType = .success
        case "warning":
            feedbackType = .warning
        case "error":
            feedbackType = .error
        default:
            throw NSError(domain: "HapticFeedbackPlugin", code: 3, userInfo: [NSLocalizedDescriptionKey: "Invalid notification style"])
        }

        notificationGenerator.prepare()
        notificationGenerator.notificationOccurred(feedbackType)
    }
}

@_cdecl("init_plugin_haptic_feedback")
func initPlugin() -> Plugin {
    return HapticFeedbackPlugin()
}
