import CryptoKit
import ExpoModulesCore
import Foundation
import Security

public final class AgendaTransportModule: Module {
  public func definition() -> ModuleDefinition {
    Name("AgendaTransport")

    AsyncFunction("request") { (
      address: String, method: String, headers: [String: String],
      body: String?, fingerprint: String?, promise: Promise
    ) in
      guard let url = URL(string: address), url.scheme == "https", url.host != nil,
            url.user == nil, url.password == nil else {
        promise.reject("ERR_AGENDA_URL", "Expected an HTTPS URL")
        return
      }
      if let fingerprint, fingerprint.range(of: "^[0-9a-f]{64}$", options: .regularExpression) == nil {
        promise.reject("ERR_AGENDA_PIN", "Invalid TLS fingerprint")
        return
      }

      var request = URLRequest(url: url)
      request.httpMethod = method
      request.allHTTPHeaderFields = headers
      request.httpBody = body.map { Data($0.utf8) }

      let configuration = URLSessionConfiguration.ephemeral
      configuration.httpShouldSetCookies = false
      configuration.urlCache = nil
      configuration.timeoutIntervalForRequest = 8
      configuration.timeoutIntervalForResource = 12
      let session = URLSession(configuration: configuration, delegate: AgendaTrust(fingerprint), delegateQueue: nil)
      session.dataTask(with: request) { data, response, error in
        defer { session.finishTasksAndInvalidate() }
        if let error {
          promise.reject("ERR_AGENDA_NETWORK", error.localizedDescription)
          return
        }
        guard let response = response as? HTTPURLResponse, let data,
              let text = String(data: data, encoding: .utf8) else {
          promise.reject("ERR_AGENDA_RESPONSE", "Invalid HTTP response")
          return
        }
        promise.resolve(["status": response.statusCode, "body": text])
      }.resume()
    }
  }
}

private final class AgendaTrust: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
  private let fingerprint: String?

  init(_ fingerprint: String?) {
    self.fingerprint = fingerprint
  }

  func urlSession(
    _ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) {
    guard let fingerprint, challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust else {
      completionHandler(.performDefaultHandling, nil)
      return
    }
    guard let trust = challenge.protectionSpace.serverTrust,
          let leaf = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first else {
      completionHandler(.cancelAuthenticationChallenge, nil)
      return
    }
    let bytes = SHA256.hash(data: SecCertificateCopyData(leaf) as Data)
    let computed = bytes.map { String(format: "%02x", $0) }.joined()
    let difference = zip(computed.utf8, fingerprint.utf8).reduce(UInt8(0)) { $0 | ($1.0 ^ $1.1) }
    if difference == 0 {
      completionHandler(.useCredential, URLCredential(trust: trust))
    } else {
      completionHandler(.cancelAuthenticationChallenge, nil)
    }
  }

  func urlSession(
    _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }
}
