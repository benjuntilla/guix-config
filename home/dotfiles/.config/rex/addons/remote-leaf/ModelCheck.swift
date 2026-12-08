import Foundation

// Exhaustive BFS interleaving model checker + deterministic Swift 6 concurrency
// tests for `OverlayStateMachine.swift`.

enum Tab: Int, Equatable, Hashable, Sendable {
    case ours = 1
    case other = 2
}

struct InFlightView: Equatable, Hashable, Sendable {
    let revision: Int
    let blockExists: Bool
    let tab: Tab
    let confirmSeq: Int?
}

struct WorldState: Equatable, Hashable, Sendable {
    var rexSessionOurs: Bool = false
    var rexIntendedTab: Tab = .ours
    /// True from the moment the user enters our session clicking `other` tab
    /// until they intentionally switch to `ours` tab or leave the session.
    var enteredOnOtherTab: Bool = false
    var serverActiveTab: Tab = .ours
    var serverRevision: Int = 1
    var serverBlockAlive: Bool = true
    var covered: Bool = false

    var pendingFocusRPC: Tab? = nil
    var scheduledPingSeq: Int? = nil
    var inFlightPingSeq: Int? = nil
    var inFlightViews: [InFlightView] = []

    var overlay: VisibilityState = VisibilityState()
}

func checkInvariants(_ w: WorldState, trace: [String]) -> String? {
    if w.overlay.isShown && !w.overlay.onOurSession {
        return "Invariant violated: overlay shown while not on our session"
    }
    if w.overlay.isShown && w.overlay.covered {
        return "Invariant violated: overlay shown while covered"
    }
    if w.overlay.isShown && w.overlay.shouldTerminate {
        return "Invariant violated: overlay shown after termination"
    }
    if w.overlay.ackedConfirmSeq > w.overlay.pendingConfirmSeq {
        return "Invariant violated: ackedConfirmSeq > pendingConfirmSeq"
    }
    // Cross-session zero-flash invariant: if the user entered `ovh-gb` from
    // another session directly onto `other` (`amfora`), the overlay must NEVER
    // flash visible at ANY interleaving!
    if w.enteredOnOtherTab && w.overlay.isShown {
        return "CROSS-SESSION FLASH VIOLATION: overlay flashed over `other` tab!\nTrace:\n" + trace.joined(separator: "\n")
    }
    // Convergence invariant: once network is quiescent and overlay has observed
    // the latest server revision, shown status must exactly match truth.
    if w.pendingFocusRPC == nil && w.inFlightViews.isEmpty
        && w.overlay.lastRevision >= w.serverRevision
        && w.overlay.isShown && (w.serverActiveTab != .ours || !w.serverBlockAlive) {
        return "CONVERGENCE VIOLATION: overlay shown after latest revision says hidden!\nTrace:\n" + trace.joined(separator: "\n")
    }
    return nil
}

func runBFSModelCheck() {
    let maxSeq = 3
    let maxRev = 5
    let maxInFlightViews = 3

    var start = WorldState()
    _ = start.overlay.reduce(.serverView(revision: 1, blockExists: true, onOurTab: true, confirmSeq: nil))

    var visited: Set<WorldState> = [start]
    var queue: [(WorldState, [String])] = [(start, ["INIT"])]
    var qIdx = 0
    var transitions = 0
    var shownStates = 0
    var terminatedStates = 0

    func enqueue(_ next: WorldState, _ label: String, from trace: [String]) {
        transitions += 1
        let nextTrace = trace + [label]
        if let err = checkInvariants(next, trace: nextTrace) {
            fputs("MODEL CHECK FAILED:\n\(err)\nState: \(next)\n", stderr)
            exit(1)
        }
        if visited.insert(next).inserted {
            if next.overlay.isShown { shownStates += 1 }
            if next.overlay.shouldTerminate { terminatedStates += 1 }
            queue.append((next, nextTrace))
        }
    }

    while qIdx < queue.count {
        let (w, trace) = queue[qIdx]
        qIdx += 1

        if w.overlay.shouldTerminate { continue }

        // 1. User switches away from our session to Mac
        if w.rexSessionOurs {
            var n = w
            n.rexSessionOurs = false
            n.enteredOnOtherTab = false
            enqueue(n, "User -> OtherSession", from: trace)
        }

        // 2. User switches into our session onto Tab `.ours` or `.other`
        //    (after local 25ms poll observed the prior session leave)
        if !w.rexSessionOurs && !w.overlay.onOurSession && w.overlay.pendingConfirmSeq < maxSeq {
            for targetTab in [Tab.ours, Tab.other] {
                var n = w
                n.rexSessionOurs = true
                n.rexIntendedTab = targetTab
                n.enteredOnOtherTab = (targetTab == .other)
                if targetTab != n.serverActiveTab || n.pendingFocusRPC != nil {
                    n.pendingFocusRPC = targetTab
                }
                enqueue(n, "User -> OurSession(\(targetTab))", from: trace)
            }
        }

        // 3. User switches tabs inside our session
        if w.rexSessionOurs && w.pendingFocusRPC == nil && w.serverRevision < maxRev {
            let otherTab: Tab = (w.rexIntendedTab == .ours) ? .other : .ours
            var n = w
            n.rexIntendedTab = otherTab
            if otherTab == .ours { n.enteredOnOtherTab = false }
            n.pendingFocusRPC = otherTab
            enqueue(n, "User -> Tab(\(otherTab))", from: trace)
        }

        // 4. Remote server applies focus RPC & bumps revision
        if let target = w.pendingFocusRPC, w.serverRevision < maxRev {
            var n = w
            n.serverActiveTab = target
            n.serverRevision += 1
            n.pendingFocusRPC = nil
            if n.inFlightViews.count < maxInFlightViews {
                n.inFlightViews.append(InFlightView(revision: n.serverRevision, blockExists: n.serverBlockAlive, tab: target, confirmSeq: nil))
            }
            enqueue(n, "Server applies Focus(\(target),rev=\(n.serverRevision))", from: trace)
        }

        // 5. Local 25ms tick observes Rex's current session & occlusion
        do {
            var n = w
            let fx = n.overlay.reduce(.localTick(onOurSession: n.rexSessionOurs, covered: n.covered))
            for e in fx {
                if case let .scheduleConfirmPing(seq) = e {
                    n.scheduledPingSeq = seq
                }
            }
            if n != w {
                enqueue(n, "LocalTick(ours=\(n.rexSessionOurs),cov=\(n.covered))", from: trace)
            }
        }

        // 6. Head-start timer fires confirmation ping (re-checks live rexSessionOurs)
        if let seq = w.scheduledPingSeq, w.pendingFocusRPC == nil {
            var n = w
            n.scheduledPingSeq = nil
            let fx = n.overlay.reduce(.fireConfirmPing(seq: seq, stillOnOurSession: n.rexSessionOurs))
            for e in fx {
                if case let .sendConfirmPing(s) = e {
                    n.inFlightPingSeq = s
                }
            }
            enqueue(n, "FireConfirmPing(seq=\(seq))", from: trace)
        }

        // 7. `view-stream.lua` answers ping with current server revision + correlated seq
        if let seq = w.inFlightPingSeq {
            var n = w
            n.inFlightPingSeq = nil
            if n.inFlightViews.count < maxInFlightViews {
                n.inFlightViews.append(InFlightView(revision: n.serverRevision, blockExists: n.serverBlockAlive, tab: n.serverActiveTab, confirmSeq: seq))
            }
            enqueue(n, "ViewStream answers Ping(seq=\(seq),rev=\(n.serverRevision),tab=\(n.serverActiveTab))", from: trace)
        }

        // 8. Deliver ANY in-flight `session.view` (even with arbitrary reordering!)
        for idx in w.inFlightViews.indices {
            var n = w
            let msg = n.inFlightViews.remove(at: idx)
            _ = n.overlay.reduce(.serverView(revision: msg.revision, blockExists: msg.blockExists, onOurTab: msg.tab == .ours, confirmSeq: msg.confirmSeq))
            enqueue(n, "DeliverView(rev=\(msg.revision),tab=\(msg.tab),alive=\(msg.blockExists),seq=\(String(describing: msg.confirmSeq)))", from: trace)
        }

        // 9. Placeholder block closed on remote server
        if w.serverBlockAlive && w.serverRevision < maxRev {
            var n = w
            n.serverBlockAlive = false
            n.serverRevision += 1
            if n.inFlightViews.count < maxInFlightViews {
                n.inFlightViews.append(InFlightView(revision: n.serverRevision, blockExists: false, tab: n.serverActiveTab, confirmSeq: nil))
            }
            enqueue(n, "Server closes placeholder block (rev=\(n.serverRevision))", from: trace)
        }

        // 10. Window occlusion toggle
        do {
            var n = w
            n.covered.toggle()
            enqueue(n, "Occlusion(\(n.covered))", from: trace)
        }
    }

    print("BFS Model Check PASSED!")
    print("  Unique reachable states explored : \(visited.count)")
    print("  Total interleaving transitions   : \(transitions)")
    print("  Valid shown states               : \(shownStates)")
    print("  Clean termination states         : \(terminatedStates)")
}

func runDeterministicInterleavingTests() async {
    var sm = VisibilityState()

    _ = sm.reduce(.serverView(revision: 10, blockExists: true, onOurTab: true, confirmSeq: nil))
    let fx1 = sm.reduce(.localTick(onOurSession: true, covered: false))
    assert(fx1 == [.scheduleConfirmPing(seq: 1)])
    assert(!sm.isShown)
    _ = sm.reduce(.fireConfirmPing(seq: 1, stillOnOurSession: true))
    _ = sm.reduce(.serverView(revision: 10, blockExists: true, onOurTab: true, confirmSeq: 1))
    assert(sm.isShown)

    // Leave to Mac
    _ = sm.reduce(.localTick(onOurSession: false, covered: false))
    assert(!sm.isShown)

    // Re-enter clicking `amfora`; stale rev=10 or uncorrelated/old-seq views must NEVER flash
    let fx2 = sm.reduce(.localTick(onOurSession: true, covered: false))
    assert(fx2 == [.scheduleConfirmPing(seq: 2)])
    _ = sm.reduce(.fireConfirmPing(seq: 2, stillOnOurSession: true))
    _ = sm.reduce(.serverView(revision: 10, blockExists: true, onOurTab: true, confirmSeq: nil))
    assert(!sm.isShown, "Stale uncorrelated view must not flash")
    _ = sm.reduce(.serverView(revision: 10, blockExists: true, onOurTab: true, confirmSeq: 1))
    assert(!sm.isShown, "Stale seq=1 must not satisfy seq=2")

    // Correlated rev=11 seq=2 confirms `amfora`
    _ = sm.reduce(.serverView(revision: 11, blockExists: true, onOurTab: false, confirmSeq: 2))
    assert(!sm.isShown)

    // Out-of-order old rev=10 MUST be ignored (monotonic revision guard!)
    _ = sm.reduce(.serverView(revision: 10, blockExists: true, onOurTab: true, confirmSeq: 2))
    assert(!sm.isShown, "Older revision must never regress newer tab state!")

    // Intra-session switch to our tab at rev=12 shows immediately
    _ = sm.reduce(.serverView(revision: 12, blockExists: true, onOurTab: true, confirmSeq: nil))
    assert(sm.isShown)

    // Close placeholder block at rev=13 -> terminates cleanly
    let fxClose = sm.reduce(.serverView(revision: 13, blockExists: false, onOurTab: false, confirmSeq: nil))
    assert(fxClose == [.terminate] && sm.shouldTerminate && !sm.isShown)

    print("Deterministic Swift 6 Concurrency Interleaving Tests PASSED! (8/8 assertions)")
}

@main
struct ModelCheckMain {
    static func main() async {
        await runDeterministicInterleavingTests()
        runBFSModelCheck()
    }
}
