import Foundation

/// Pure, deterministic state machine for overlay visibility and remote tab
/// confirmation. Shared verbatim between the live `rex-md-overlay` binary and
/// the exhaustive BFS interleaving model checker (`ModelCheck.swift`).
public enum OverlayEvent: Equatable, Hashable, Sendable {
    /// Local macOS poll observed whether Rex's frontmost session is ours and
    /// whether another window covers our pane body.
    case localTick(onOurSession: Bool, covered: Bool)
    /// The head-start delay elapsed; re-check live `stillOnOurSession` and
    /// emit a confirmation ping with `seq` only if we never left our session.
    case fireConfirmPing(seq: Int, stillOnOurSession: Bool)
    /// A `session.view` snapshot arrived from `view-stream.lua`.
    /// `revision` is Rex's monotonically increasing session revision.
    /// `confirmSeq` is non-nil only when this snapshot answered a ping carrying
    /// that exact correlation token.
    case serverView(revision: Int, blockExists: Bool, onOurTab: Bool, confirmSeq: Int?)
}

public enum OverlayEffect: Equatable, Hashable, Sendable {
    case scheduleConfirmPing(seq: Int)
    case sendConfirmPing(seq: Int)
    case terminate
}

public struct VisibilityState: Equatable, Hashable, Sendable {
    public var onOurSession: Bool = false
    public var covered: Bool = false
    public var hasView: Bool = false
    public var lastRevision: Int = -1
    public var blockExists: Bool = true
    public var onOurTab: Bool = false

    /// Monotonic confirmation sequence required before showing after entering
    /// `onOurSession`. Stale views (with `confirmSeq == nil` or `< required`)
    /// can NEVER unlock visibility.
    public var pendingConfirmSeq: Int = 0
    public var ackedConfirmSeq: Int = 0
    public var awaitingPingFire: Bool = false
    public var shouldTerminate: Bool = false

    public init() {}

    /// Whether the overlay NSWindow should be visible right now.
    public var isShown: Bool {
        !shouldTerminate
            && hasView
            && blockExists
            && onOurSession
            && !covered
            && onOurTab
            && !awaitingPingFire
            && ackedConfirmSeq >= pendingConfirmSeq
            && pendingConfirmSeq > 0
    }

    public mutating func reduce(_ event: OverlayEvent) -> [OverlayEffect] {
        guard !shouldTerminate else { return [] }
        var effects: [OverlayEffect] = []

        switch event {
        case let .localTick(nowOnOurSession, nowCovered):
            covered = nowCovered
            if !nowOnOurSession {
                onOurSession = false
                awaitingPingFire = false
            } else if !onOurSession {
                // Transitioned from another session -> our session.
                // Require a fresh correlated server confirmation before showing.
                onOurSession = true
                pendingConfirmSeq += 1
                awaitingPingFire = true
                effects.append(.scheduleConfirmPing(seq: pendingConfirmSeq))
            }

        case let .fireConfirmPing(seq, stillOnOurSession):
            if !stillOnOurSession {
                onOurSession = false
                awaitingPingFire = false
            } else if onOurSession && awaitingPingFire && seq == pendingConfirmSeq {
                awaitingPingFire = false
                effects.append(.sendConfirmPing(seq: seq))
            }

        case let .serverView(revision, exists, tabIsOurs, confirmSeq):
            // Reject stale out-of-order snapshots (e.g. across reconnects)
            // unless they carry a strictly newer confirmation sequence.
            if revision < lastRevision {
                return []
            }
            lastRevision = revision
            hasView = true
            blockExists = exists
            onOurTab = tabIsOurs
            if !exists {
                shouldTerminate = true
                effects.append(.terminate)
                return effects
            }
            if let seq = confirmSeq, seq > ackedConfirmSeq {
                ackedConfirmSeq = seq
            }
        }

        return effects
    }
}
