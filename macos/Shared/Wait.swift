import Foundation

/// Waits for the answer of a call made to macOS, a minute at most. Never inside another answer: they come one by one.
func wait<T>(_ call: (@escaping (T?, Error?) -> Void) -> Void) throws -> T? {
    let done = DispatchSemaphore(value: 0)
    var value: T?, failure: Error?
    call { value = $0; failure = $1; done.signal() }
    guard done.wait(timeout: .now() + 60) == .success else { throw CocoaError(.xpcConnectionInterrupted) }
    if let failure { throw failure }
    return value
}

func wait(_ call: (@escaping (Error?) -> Void) -> Void) throws {
    let _: Void? = try wait { done in call { done(nil, $0) } }
}
