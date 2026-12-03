import SwiftRs
import Tauri
import UIKit
import AuthenticationServices

struct AuthenticateArgs: Decodable {
    let authUrl: String
    let callbackScheme: String
}

struct AuthResult: Encodable {
    let success: Bool
    let token: String?
    let error: String?
}

struct SignInWithAppleArgs: Decodable {
    /// SHA-256 (hex) of the caller's raw nonce; Apple signs it into the identity token.
    let nonce: String
}

/// Mirrors `SignInWithAppleResult` in index.ts and models.rs.
struct SignInWithAppleResult: Encodable {
    let status: String
    let identityToken: String?
    let user: String?
    let email: String?
    let fullName: String?
    let error: String?

    static func authorized(identityToken: String, user: String, email: String?, fullName: String?) -> SignInWithAppleResult {
        SignInWithAppleResult(status: "authorized", identityToken: identityToken, user: user, email: email, fullName: fullName, error: nil)
    }
    static let cancelled = SignInWithAppleResult(status: "cancelled", identityToken: nil, user: nil, email: nil, fullName: nil, error: nil)
    static func failed(_ error: String) -> SignInWithAppleResult {
        SignInWithAppleResult(status: "failed", identityToken: nil, user: nil, email: nil, fullName: nil, error: error)
    }
}

/// Runs one Sign in with Apple request and resolves the invoke exactly once.
@available(iOS 13.0, *)
final class AppleSignInRequest: NSObject, ASAuthorizationControllerDelegate, ASAuthorizationControllerPresentationContextProviding {
    private let invoke: Invoke
    private let anchor: ASPresentationAnchor
    private let finished: (AppleSignInRequest) -> Void

    init(invoke: Invoke, anchor: ASPresentationAnchor, finished: @escaping (AppleSignInRequest) -> Void) {
        self.invoke = invoke
        self.anchor = anchor
        self.finished = finished
    }

    func start(nonce: String) {
        let request = ASAuthorizationAppleIDProvider().createRequest()
        request.requestedScopes = [.fullName, .email]
        request.nonce = nonce
        let controller = ASAuthorizationController(authorizationRequests: [request])
        controller.delegate = self
        controller.presentationContextProvider = self
        controller.performRequests()
    }

    func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor {
        anchor
    }

    func authorizationController(controller: ASAuthorizationController, didCompleteWithAuthorization authorization: ASAuthorization) {
        defer { finished(self) }
        guard let credential = authorization.credential as? ASAuthorizationAppleIDCredential,
              let tokenData = credential.identityToken,
              let identityToken = String(data: tokenData, encoding: .utf8) else {
            invoke.resolve(SignInWithAppleResult.failed("Apple returned no identity token"))
            return
        }
        // Apple shares the name only on the first authorization.
        var fullName: String?
        if let components = credential.fullName {
            let formatted = PersonNameComponentsFormatter().string(from: components)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            fullName = formatted.isEmpty ? nil : formatted
        }
        invoke.resolve(SignInWithAppleResult.authorized(
            identityToken: identityToken,
            user: credential.user,
            email: credential.email,
            fullName: fullName
        ))
    }

    func authorizationController(controller: ASAuthorizationController, didCompleteWithError error: Error) {
        defer { finished(self) }
        if let authorizationError = error as? ASAuthorizationError, authorizationError.code == .canceled {
            invoke.resolve(SignInWithAppleResult.cancelled)
        } else {
            invoke.resolve(SignInWithAppleResult.failed(error.localizedDescription))
        }
    }
}

class AuthPlugin: Plugin, ASWebAuthenticationPresentationContextProviding {
    /// Requests in flight; ASAuthorizationController does not retain its delegate.
    private var appleRequests: [NSObject] = []

    @objc public func signInWithApple(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(SignInWithAppleArgs.self)
        DispatchQueue.main.async {
            guard #available(iOS 13.0, *) else {
                invoke.resolve(SignInWithAppleResult.failed("Sign in with Apple needs iOS 13 or later"))
                return
            }
            guard let window = UIApplication.shared.windows.first(where: { $0.isKeyWindow }) ?? UIApplication.shared.windows.first else {
                invoke.resolve(SignInWithAppleResult.failed("No window to present Sign in with Apple"))
                return
            }
            let request = AppleSignInRequest(invoke: invoke, anchor: window) { [weak self] finished in
                self?.appleRequests.removeAll { $0 === finished }
            }
            self.appleRequests.append(request)
            request.start(nonce: args.nonce)
        }
    }

    @objc public func authenticate(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(AuthenticateArgs.self)
        
        print("Auth URL: \(args.authUrl)")
        print("Callback Scheme: \(args.callbackScheme)")
        
        guard let authUrl = URL(string: args.authUrl) else {
            invoke.reject("Invalid authentication URL")
            return
        }
        
        DispatchQueue.main.async {
            let session = ASWebAuthenticationSession(url: authUrl, callbackURLScheme: args.callbackScheme) { callbackURL, error in
                if let error = error as? ASWebAuthenticationSessionError {
                    switch error.code {
                    case .canceledLogin:
                        print("User canceled login")
                        let result = AuthResult(success: false, token: nil, error: "User canceled login")
                        invoke.resolve(result)
                    case .presentationContextNotProvided:
                        print("Presentation context not provided")
                        let result = AuthResult(success: false, token: nil, error: "Presentation context not provided")
                        invoke.resolve(result)
                    case .presentationContextInvalid:
                        print("Presentation context invalid")
                        let result = AuthResult(success: false, token: nil, error: "Presentation context invalid")
                        invoke.resolve(result)
                    @unknown default:
                        print("Unknown error: \(error.localizedDescription)")
                        let result = AuthResult(success: false, token: nil, error: error.localizedDescription)
                        invoke.resolve(result)
                    }
                } else if let callbackURL = callbackURL {
                    if let urlComponents = URLComponents(url: callbackURL, resolvingAgainstBaseURL: false),
                       let token = urlComponents.queryItems?.first(where: { $0.name == "token" })?.value {
                        let result = AuthResult(success: true, token: token, error: nil)
                        invoke.resolve(result)
                    } else {
                        print("Failed to extract token from callback URL")
                        let result = AuthResult(success: false, token: nil, error: "Failed to extract token from callback URL")
                        invoke.resolve(result)
                    }
                } else {
                    print("Unknown error occurred")
                    let result = AuthResult(success: false, token: nil, error: "Unknown error occurred")
                    invoke.resolve(result)
                }
            }
            
            session.presentationContextProvider = self
            session.prefersEphemeralWebBrowserSession = false
            
            if !session.start() {
                print("Failed to start ASWebAuthenticationSession")
                invoke.reject("Failed to start authentication session")
            }
        }
    }
    
    public func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        guard let window = UIApplication.shared.windows.first else {
            fatalError("No window found")
        }
        return window
    }
}

@_cdecl("init_plugin_auth")
func initPlugin() -> Plugin {
    return AuthPlugin()
}