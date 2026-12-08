import AppKit
import CoreGraphics
import Foundation
import QuartzCore

// MARK: - CLI Args

struct Config {
    let server: String
    let sessionID: String
    let blockID: String
    let remotePath: String
    let pollInterval: TimeInterval
    let rexBin: String
    /// view-stream.lua; the binary is built into a cache dir, away from the scripts.
    let viewStream: String

    static func parse() -> Config {
        var server = ""
        var sessionID = ""
        var blockID = ""
        var remotePath = ""
        var pollInterval: TimeInterval = 1.5
        var viewStream = URL(fileURLWithPath: CommandLine.arguments[0])
            .deletingLastPathComponent().appendingPathComponent("view-stream.lua").path
        var rexBin = ProcessInfo.processInfo.environment["REX_BIN_DIR"].map { "\($0)/rex" } ?? "/usr/local/bin/rex"
        if !FileManager.default.isExecutableFile(atPath: rexBin) {
            for candidate in ["/opt/homebrew/bin/rex", "/usr/local/bin/rex", "/Applications/Rex.app/Contents/MacOS/rex"] {
                if FileManager.default.isExecutableFile(atPath: candidate) {
                    rexBin = candidate
                    break
                }
            }
        }

        var it = CommandLine.arguments.dropFirst().makeIterator()
        while let arg = it.next() {
            switch arg {
            case "--server": server = it.next() ?? ""
            case "--session": sessionID = it.next() ?? ""
            case "--block": blockID = it.next() ?? ""
            case "--remote-path": remotePath = it.next() ?? ""
            case "--poll": pollInterval = TimeInterval(it.next() ?? "1.5") ?? 1.5
            case "--rex": rexBin = it.next() ?? rexBin
            case "--view-stream": viewStream = it.next() ?? viewStream
            default: break
            }
        }
        guard !sessionID.isEmpty, !blockID.isEmpty, !remotePath.isEmpty else {
            FileHandle.standardError.write(Data("Usage: rex-md-overlay [--server <host>] --session <id> --block <id> --remote-path <path> [--view-stream <view-stream.lua>]\n".utf8))
            exit(2)
        }
        return Config(server: server, sessionID: sessionID, blockID: blockID, remotePath: remotePath,
                      pollInterval: pollInterval, rexBin: rexBin, viewStream: viewStream)
    }
}

// MARK: - Rex Layout & Chrome (tracks Rex's own preferences + session.view)

struct Placement: Equatable {
    let rect: CGRect
    let focused: Bool
    let floating: Bool
    let gapOffset: CGRect
    let upperLayers: [CGRect]
}

enum SessionView {
    struct BlockPlacement {
        let rect: CGRect
        let gapOffset: CGRect
    }

    static func rect(_ value: Any?) -> CGRect? {
        guard let numbers = value as? [NSNumber], numbers.count == 4 else { return nil }
        return CGRect(x: numbers[0].doubleValue, y: numbers[1].doubleValue,
                      width: numbers[2].doubleValue, height: numbers[3].doubleValue)
    }

    static func find(_ block: String, in node: Any?) -> BlockPlacement? {
        if let object = node as? [String: Any] {
            if object["block_id"] as? String == block, let rect = rect(object["rect"]) {
                return BlockPlacement(rect: rect, gapOffset: .zero)
            }
            guard let split = object["split"] as? [String: Any] else { return nil }
            let parent = rect(object["rect"])
            for (branch, child) in [("before", split["before"]), ("after", split["after"])] {
                guard let found = find(block, in: child) else { continue }
                var gapOffset = found.gapOffset
                let after = branch == "after" ? 1.0 : 0.0
                if let parent, parent.width > 0, parent.height > 0 {
                    if split["direction"] as? String == "vertical" {
                        gapOffset.origin.y += after - (found.rect.minY - parent.minY) / parent.height
                        gapOffset.size.height -= found.rect.height / parent.height
                    } else {
                        gapOffset.origin.x += after - (found.rect.minX - parent.minX) / parent.width
                        gapOffset.size.width -= found.rect.width / parent.width
                    }
                }
                return BlockPlacement(rect: found.rect, gapOffset: gapOffset)
            }
        } else if let array = node as? [Any] {
            for child in array {
                if let found = find(block, in: child) { return found }
            }
        }
        return nil
    }

    static func contains(_ view: [String: Any], block: String) -> Bool {
        for window in view["windows"] as? [[String: Any]] ?? [] {
            for layer in window["layers"] as? [[String: Any]] ?? [] {
                for item in layer["blocks"] as? [[String: Any]] ?? [] where item["block_id"] as? String == block {
                    return true
                }
                if find(block, in: layer["layout"]) != nil { return true }
            }
        }
        return false
    }

    static func placement(_ view: [String: Any], block: String) -> Placement? {
        guard let active = view["active_window_id"] as? String,
              let window = (view["windows"] as? [[String: Any]])?.first(where: { $0["window_id"] as? String == active })
        else { return nil }
        let focused = window["focused_block_id"] as? String == block
        if let zoomed = window["zoomed_block_id"] as? String, !zoomed.isEmpty {
            let full = CGRect(x: 0, y: 0, width: 1, height: 1)
            return zoomed == block ? Placement(rect: full, focused: focused, floating: false, gapOffset: .zero, upperLayers: []) : nil
        }
        let layers = window["layers"] as? [[String: Any]] ?? []
        for (index, layer) in layers.enumerated() {
            guard let kind = layer["kind"] as? String, kind == "tiled" || kind == "floating",
                  layer["state"] as? String != "minimized",
                  let found = find(block, in: layer["layout"]) else { continue }
            var upperLayers = [CGRect]()
            for upper in layers.dropFirst(index + 1) {
                guard upper["state"] as? String != "minimized", let layout = upper["layout"], !(layout is NSNull) else { continue }
                guard let bounds = rect(upper["bounds"]) else { return nil }
                upperLayers.append(bounds)
            }
            return Placement(rect: found.rect, focused: focused, floating: kind == "floating",
                             gapOffset: found.gapOffset, upperLayers: upperLayers)
        }
        return nil
    }
}

struct Chrome: Equatable {
    var top: CGFloat, left: CGFloat, right: CGFloat, bottom: CGFloat
    var gap: CGFloat, header: CGFloat, radius: CGFloat, floatTop: CGFloat

    static let cardRadius: CGFloat = 10
    static let minimumBody = CGSize(width: 81, height: 61)
    static let domain = "com.superlogical.rex" as CFString

    static func setting(_ key: String) -> Any? {
        CFPreferencesCopyAppValue("Workspace.\(key)" as CFString, domain)
    }

    static func shownSession() -> String? {
        CFPreferencesAppSynchronize(domain)
        guard let raw = setting("lastFocusedSession"),
              let data = raw as? Data ?? (raw as? String)?.data(using: .utf8),
              let info = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let id = info["sessionID"] as? String, !id.isEmpty else { return nil }
        return id
    }

    static func appearance() -> NSAppearance? {
        CFPreferencesAppSynchronize(domain)
        switch setting("appearance") as? String {
        case "light": return NSAppearance(named: .aqua)
        case "dark": return NSAppearance(named: .darkAqua)
        default: return nil
        }
    }

    static func current(fullScreen: Bool = false) -> Chrome {
        CFPreferencesAppSynchronize(domain)
        let compact = setting("paneDensity") as? String == "compact"
        let edge: CGFloat = compact ? 0 : 8
        var chrome = Chrome(top: compact ? 41 : 46, left: edge, right: edge, bottom: edge,
                            gap: compact ? 1 : 8, header: compact ? 34 : 36, radius: compact ? 0 : cardRadius,
                            floatTop: compact ? 41 : 46)
        let headers = setting("paneHeaderVisibility") as? String
            ?? (((setting("showsPaneHeaders") as? NSNumber)?.boolValue ?? true) ? "always" : "never")
        if headers != "always" { chrome.header = 0 }
        let vertical = setting("tabStyle") as? String == "vertical"
        let bottomTabs = !vertical && setting("tabBarEdge") as? String == "bottom"
        let toolbar = setting("toolbarBehavior") as? String ?? "alwaysShow"
        if vertical || toolbar != "alwaysShow" { chrome.top = edge }
        if bottomTabs && toolbar == "alwaysShow" {
            chrome.bottom = chrome.top
            chrome.top = edge
        }
        var needsTitleStrip = bottomTabs
        if vertical {
            let collapsed = (setting("sidebarCollapsed") as? NSNumber)?.boolValue ?? false
            let onRight = setting("sidebarPosition") as? String == "right"
            if !collapsed {
                let width = CGFloat((setting("sidebarWidth") as? NSNumber)?.doubleValue ?? 240)
                if onRight { chrome.right = width } else { chrome.left = width }
            }
            needsTitleStrip = onRight || collapsed
        }
        chrome.floatTop = chrome.top + (needsTitleStrip && !fullScreen && toolbar == "alwaysShow" ? 34 : 0)
        return chrome
    }

    func floatingFrame(_ layer: CGRect, in window: CGRect) -> CGRect {
        let width = window.width - left - right
        let height = window.height - floatTop - bottom
        return CGRect(x: window.minX + left + layer.minX * width,
                      y: window.minY + floatTop + layer.minY * height,
                      width: layer.width * width, height: layer.height * height)
    }

    func body(_ placement: Placement, in window: CGRect) -> CGRect? {
        let top = placement.floating ? floatTop : self.top
        let width = window.width - left - right
        let height = window.height - top - bottom
        let f = placement.rect
        let g = placement.gapOffset
        let x = window.minX + left + f.minX * width + g.origin.x * gap
        let y = window.minY + top + f.minY * height + g.origin.y * gap
        let right = x + f.width * width + g.size.width * gap
        let bottom = y + f.height * height + g.size.height * gap
        let border: CGFloat = radius > 0 || placement.floating ? 1 : 0
        let bodyX = x.rounded() + border
        let bodyY = y.rounded() + max(header, border)
        let body = CGRect(x: bodyX, y: bodyY, width: right.rounded() - border - bodyX,
                          height: bottom.rounded() - border - bodyY)
        guard body.size.width >= Self.minimumBody.width, body.size.height >= Self.minimumBody.height else { return nil }
        for layer in placement.upperLayers {
            if !floatingFrame(layer, in: window).intersection(body).isEmpty { return nil }
        }
        return body
    }
}

struct RexWindow {
    let number: CGWindowID
    let pid: pid_t
    let bounds: CGRect
}

enum WindowServer {
    static func list() -> [[String: Any]] {
        CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    }

    static func above(_ number: CGWindowID) -> [[String: Any]] {
        CGWindowListCopyWindowInfo([.optionOnScreenAboveWindow], number) as? [[String: Any]] ?? []
    }

    static func rexWindows(_ list: [[String: Any]]) -> [RexWindow] {
        list.compactMap { item in
            guard let owner = item[kCGWindowOwnerName as String] as? String,
                  owner == "Rex" || owner.hasPrefix("Rex "),
                  item[kCGWindowLayer as String] as? Int == 0,
                  let number = item[kCGWindowNumber as String] as? CGWindowID,
                  let pid = item[kCGWindowOwnerPID as String] as? pid_t,
                  let dictionary = item[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: dictionary),
                  bounds.width > 200, bounds.height > 150 else { return nil }
            return RexWindow(number: number, pid: pid, bounds: bounds)
        }
    }

    static func coveredByOtherApp(_ body: CGRect, above windows: [[String: Any]], rexPID: pid_t) -> Bool {
        let myPID = getpid()
        for item in windows {
            guard let layer = item[kCGWindowLayer as String] as? Int, layer >= 0 && layer <= 8,
                  let pid = item[kCGWindowOwnerPID as String] as? pid_t, pid != rexPID, pid != myPID,
                  let dictionary = item[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: dictionary) else { continue }
            if bounds.intersects(body) { return true }
        }
        return false
    }

    static func bounds(of number: CGWindowID) -> CGRect? {
        let info = CGWindowListCopyWindowInfo([.optionIncludingWindow], number) as? [[String: Any]] ?? []
        guard let item = info.first, (item[kCGWindowIsOnscreen as String] as? Bool) ?? false,
              let dictionary = item[kCGWindowBounds as String] as? NSDictionary else { return nil }
        return CGRect(dictionaryRepresentation: dictionary)
    }

    static func rexOverlayCovering(_ body: CGRect, rexNumber: CGWindowID, rexPID: pid_t, list: [[String: Any]]) -> Bool {
        for item in list {
            guard let number = item[kCGWindowNumber as String] as? CGWindowID else { continue }
            if number == rexNumber { return false }
            guard let pid = item[kCGWindowOwnerPID as String] as? pid_t, pid == rexPID,
                  let layer = item[kCGWindowLayer as String] as? Int,
                  layer == NSWindow.Level.normal.rawValue || layer == NSWindow.Level.floating.rawValue,
                  let dictionary = item[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: dictionary) else { continue }
            if bounds.intersects(body) { return true }
        }
        return false
    }

    static let isFullScreen: (CGWindowID) -> Bool = {
        typealias Connection = @convention(c) () -> UInt32
        typealias CopySpaces = @convention(c) (UInt32, UInt32, CFArray) -> Unmanaged<CFArray>?
        typealias SpaceType = @convention(c) (UInt32, UInt64) -> Int32
        let loaded = UnsafeMutableRawPointer(bitPattern: -2)
        guard let connection = dlsym(loaded, "CGSMainConnectionID"),
              let copy = dlsym(loaded, "CGSCopySpacesForWindows"),
              let kind = dlsym(loaded, "CGSSpaceGetType") else { return { _ in false } }
        let mainConnection = unsafeBitCast(connection, to: Connection.self)
        let copySpaces = unsafeBitCast(copy, to: CopySpaces.self)
        let spaceType = unsafeBitCast(kind, to: SpaceType.self)
        return { window in
            let cid = mainConnection()
            let spaces = copySpaces(cid, 7, [window] as CFArray)?.takeRetainedValue() as? [NSNumber] ?? []
            return spaces.contains { spaceType(cid, $0.uint64Value) == 4 }
        }
    }()
}

// MARK: - Subprocess helpers

enum Subprocess {
    @concurrent
    nonisolated static func run(_ executable: String, _ args: [String], timeout: TimeInterval = 12) async -> (Int32, Data) {
        // posix_spawn + waitpid instead of Foundation's Process: waitUntilExit
        // can hang forever on a run loop that never sees the child exit, which
        // would freeze the whole sync loop.
        var fds: [Int32] = [-1, -1]
        guard pipe(&fds) == 0 else { return (127, Data()) }

        var actions: posix_spawn_file_actions_t?
        posix_spawn_file_actions_init(&actions)
        posix_spawn_file_actions_adddup2(&actions, fds[1], STDOUT_FILENO)
        posix_spawn_file_actions_addopen(&actions, STDERR_FILENO, "/dev/null", O_WRONLY, 0)
        posix_spawn_file_actions_addclose(&actions, fds[0])
        posix_spawn_file_actions_addclose(&actions, fds[1])

        let argv: [UnsafeMutablePointer<CChar>?] = ([executable] + args).map { strdup($0) } + [nil]
        defer { argv.compactMap { $0 }.forEach { free($0) } }

        var pid = pid_t(0)
        let spawnError = posix_spawn(&pid, executable, &actions, nil, argv, environ)
        posix_spawn_file_actions_destroy(&actions)
        close(fds[1])
        guard spawnError == 0 else {
            close(fds[0])
            return (127, Data())
        }

        let readFD = fds[0]
        let childPid = pid
        return await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .utility).async {
                let killer = DispatchWorkItem { kill(childPid, SIGKILL) }
                DispatchQueue.global().asyncAfter(deadline: .now() + timeout, execute: killer)
                let data = FileHandle(fileDescriptor: readFD, closeOnDealloc: false).readDataToEndOfFile()
                var status: Int32 = 0
                while waitpid(childPid, &status, 0) == -1 && errno == EINTR {}
                killer.cancel()
                close(readFD)
                let code = (status & 0x7f) == 0 ? (status >> 8) & 0xff : 128 + (status & 0x7f)
                continuation.resume(returning: (code, data))
            }
        }
    }

    nonisolated static func shquote(_ s: String) -> String {
        "'" + s.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }
}

extension NSAttributedString.Key {
    static let blockquoteBar = NSAttributedString.Key("rex.blockquoteBar")
    static let codeBlockFill = NSAttributedString.Key("rex.codeBlockFill")
}

final class MarkdownTextView: NSTextView {
    var quoteBarColor: NSColor = NSColor(calibratedWhite: 0.78, alpha: 1)
    var codeBlockBgColor: NSColor = NSColor(calibratedWhite: 0.95, alpha: 1)

    override func drawBackground(in rect: NSRect) {
        super.drawBackground(in: rect)
        guard let storage = textStorage, let lm = layoutManager, let tc = textContainer else { return }
        let origin = textContainerOrigin
        let fullRange = NSRange(location: 0, length: storage.length)

        // Draw crisp continuous vertical left bars for blockquotes (matches `leaf`)
        storage.enumerateAttribute(.blockquoteBar, in: fullRange, options: []) { val, range, _ in
            guard val != nil, range.length > 0 else { return }
            let glyphRange = lm.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            guard glyphRange.length > 0 else { return }
            var minY = CGFloat.greatestFiniteMagnitude
            var maxY = -CGFloat.greatestFiniteMagnitude
            lm.enumerateLineFragments(forGlyphRange: glyphRange) { lineRect, _, _, _, _ in
                minY = min(minY, lineRect.minY)
                maxY = max(maxY, lineRect.maxY)
            }
            guard minY < maxY else { return }
            // Trim trailing paragraph spacing below the last line of the quote
            let barRect = NSRect(
                x: origin.x + 2,
                y: origin.y + minY + 2,
                width: 2.5,
                height: max(8, (maxY - minY) - 10)
            )
            if barRect.intersects(rect) {
                quoteBarColor.setFill()
                NSBezierPath(roundedRect: barRect, xRadius: 1.25, yRadius: 1.25).fill()
            }
        }

        // Draw clean rounded background cards for fenced code blocks
        storage.enumerateAttribute(.codeBlockFill, in: fullRange, options: []) { val, range, _ in
            guard val != nil, range.length > 0 else { return }
            let glyphRange = lm.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            guard glyphRange.length > 0 else { return }
            var minY = CGFloat.greatestFiniteMagnitude
            var maxY = -CGFloat.greatestFiniteMagnitude
            lm.enumerateLineFragments(forGlyphRange: glyphRange) { lineRect, _, _, _, _ in
                minY = min(minY, lineRect.minY)
                maxY = max(maxY, lineRect.maxY)
            }
            guard minY < maxY else { return }
            let cardRect = NSRect(
                x: origin.x,
                y: origin.y + minY - 4,
                width: tc.containerSize.width,
                height: max(12, (maxY - minY) + 2)
            )
            if cardRect.intersects(rect) {
                codeBlockBgColor.setFill()
                NSBezierPath(roundedRect: cardRect, xRadius: 6, yRadius: 6).fill()
            }
        }
    }
}

// MARK: - Markdown → Charter NSAttributedString + Word Count

struct MarkdownRenderer {
    let baseFontSize: CGFloat
    let isDark: Bool
    /// Text container width, used to size table columns (0 = unknown).
    var availableWidth: CGFloat = 0

    var textColor: NSColor { isDark ? NSColor(calibratedWhite: 0.91, alpha: 1) : NSColor(calibratedWhite: 0.11, alpha: 1) }
    var mutedColor: NSColor { isDark ? NSColor(calibratedWhite: 0.62, alpha: 1) : NSColor(calibratedWhite: 0.42, alpha: 1) }
    var ruleColor: NSColor { isDark ? NSColor(calibratedWhite: 0.28, alpha: 1) : NSColor(calibratedWhite: 0.84, alpha: 1) }
    var codeBgColor: NSColor { isDark ? NSColor(calibratedWhite: 0.16, alpha: 1) : NSColor(calibratedWhite: 0.95, alpha: 1) }
    var quoteBgColor: NSColor { isDark ? NSColor(calibratedWhite: 0.14, alpha: 1) : NSColor(calibratedWhite: 0.97, alpha: 1) }
    var linkColor: NSColor { isDark ? NSColor(calibratedRed: 0.45, green: 0.72, blue: 1.0, alpha: 1) : NSColor(calibratedRed: 0.10, green: 0.36, blue: 0.74, alpha: 1) }

    func charter(size: CGFloat, bold: Bool = false, italic: Bool = false) -> NSFont {
        let name: String
        switch (bold, italic) {
        case (true, true): name = "Charter-BoldItalic"
        case (true, false): name = "Charter-Bold"
        case (false, true): name = "Charter-Italic"
        case (false, false): name = "Charter-Roman"
        }
        if let f = NSFont(name: name, size: size) { return f }
        var traits: NSFontTraitMask = []
        if bold { traits.insert(.boldFontMask) }
        if italic { traits.insert(.italicFontMask) }
        return NSFontManager.shared.font(withFamily: "Charter", traits: traits, weight: bold ? 9 : 5, size: size)
            ?? NSFont.systemFont(ofSize: size, weight: bold ? .semibold : .regular)
    }

    func mono(size: CGFloat) -> NSFont {
        NSFont(name: "SFMono-Regular", size: size) ?? NSFont.monospacedSystemFont(ofSize: size, weight: .regular)
    }

    func render(_ source: String) -> (NSAttributedString, Int) {
        let out = NSMutableAttributedString()
        let lines = source.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")

        var i = 0
        var inCode = false
        var codeBuf: [String] = []
        var promptLevel = Int.max
        var inRefs = false
        var words = 0

        func countWords(_ text: String) {
            guard promptLevel == Int.max && !inRefs else { return }
            // Strip markdown inline syntax before counting prose words
            let stripped = text
                .replacingOccurrences(of: "`[^`]+`", with: " ", options: .regularExpression)
                .replacingOccurrences(of: "\\[([^\\]]+)\\]\\([^)]+\\)", with: "$1", options: .regularExpression)
                .replacingOccurrences(of: "[*_~]", with: "", options: .regularExpression)
            let regex = try! NSRegularExpression(pattern: "[\\p{L}\\p{N}]+(?:[’'\\-][\\p{L}\\p{N}]+)*")
            words += regex.numberOfMatches(in: stripped, range: NSRange(stripped.startIndex..., in: stripped))
        }

        func flushCode() {
            guard !codeBuf.isEmpty else { return }
            let para = NSMutableParagraphStyle()
            para.paragraphSpacing = 12
            para.headIndent = 12
            para.firstLineHeadIndent = 12
            para.lineSpacing = 3
            let text = codeBuf.joined(separator: "\n") + "\n"
            let attrs: [NSAttributedString.Key: Any] = [
                .font: mono(size: max(11, baseFontSize - 2.5)),
                .foregroundColor: textColor,
                .codeBlockFill: true,
                .paragraphStyle: para,
            ]
            out.append(NSAttributedString(string: text, attributes: attrs))
            codeBuf.removeAll()
        }

        while i < lines.count {
            let line = lines[i]
            let trimmed = line.trimmingCharacters(in: .whitespaces)

            if trimmed.hasPrefix("```") {
                if inCode {
                    flushCode()
                    inCode = false
                } else {
                    inCode = true
                }
                i += 1
                continue
            }
            if inCode {
                codeBuf.append(line)
                i += 1
                continue
            }

            if trimmed.isEmpty {
                i += 1
                continue
            }

            // Horizontal rule
            if trimmed == "---" || trimmed == "***" || trimmed == "___" {
                let para = NSMutableParagraphStyle()
                para.paragraphSpacingBefore = 8
                para.paragraphSpacing = 14
                out.append(NSAttributedString(string: "────────────────────────────────────────\n", attributes: [
                    .font: mono(size: 10),
                    .foregroundColor: ruleColor,
                    .paragraphStyle: para,
                ]))
                i += 1
                continue
            }

            // Heading
            if let range = trimmed.range(of: "^#{1,6}\\s+", options: .regularExpression) {
                let level = trimmed[range].prefix(while: { $0 == "#" }).count
                let heading = String(trimmed[range.upperBound...]).trimmingCharacters(in: .whitespaces)
                if level <= promptLevel { promptLevel = Int.max }
                if heading.lowercased() == "assignment prompt" { promptLevel = level }
                if ["references", "works cited", "bibliography"].contains(heading.lowercased()) { inRefs = true }

                let sizes: [CGFloat] = [baseFontSize + 9, baseFontSize + 5, baseFontSize + 2.5, baseFontSize + 1, baseFontSize, baseFontSize]
                let size = sizes[min(level - 1, sizes.count - 1)]
                let para = NSMutableParagraphStyle()
                para.paragraphSpacingBefore = level == 1 ? 4 : 18
                para.paragraphSpacing = level == 1 ? 14 : 8
                para.lineHeightMultiple = 1.2
                out.append(renderInline(heading, baseSize: size, bold: true, color: textColor, para: para))
                out.append(NSAttributedString(string: "\n", attributes: [.font: charter(size: size, bold: true), .paragraphStyle: para]))
                i += 1
                continue
            }

            // GFM pipe table: a header row followed by a |---|---| delimiter row
            if isTableStart(lines, at: i) {
                let header = splitTableRow(lines[i])
                let alignments = tableAlignments(lines[i + 1])
                var rows = [header]
                i += 2
                while i < lines.count {
                    let row = lines[i].trimmingCharacters(in: .whitespaces)
                    if row.isEmpty || !row.contains("|") { break }
                    rows.append(splitTableRow(row))
                    i += 1
                }
                appendTable(rows, alignments: alignments, to: out, countWords: countWords)
                continue
            }

            // Blockquote (group consecutive > lines into clean paragraphs beside
            // a single continuous dim vertical left bar, matching `leaf`)
            if trimmed.hasPrefix(">") {
                var quoteParagraphs: [[String]] = [[]]
                while i < lines.count {
                    let qt = lines[i].trimmingCharacters(in: .whitespaces)
                    if qt.hasPrefix(">") {
                        var body = String(qt.dropFirst())
                        if body.hasPrefix(" ") { body.removeFirst() }
                        let bodyTrimmed = body.trimmingCharacters(in: .whitespaces)
                        if bodyTrimmed.isEmpty {
                            if !(quoteParagraphs.last?.isEmpty ?? true) {
                                quoteParagraphs.append([])
                            }
                        } else {
                            quoteParagraphs[quoteParagraphs.count - 1].append(bodyTrimmed)
                        }
                        i += 1
                    } else {
                        break
                    }
                }
                let nonEmpty = quoteParagraphs.filter { !$0.isEmpty }
                let startLoc = out.length
                for (idx, pLines) in nonEmpty.enumerated() {
                    let joined = pLines.joined(separator: " ")
                    countWords(joined)
                    let isLast = (idx == nonEmpty.count - 1)
                    let para = NSMutableParagraphStyle()
                    para.headIndent = 16
                    para.firstLineHeadIndent = 16
                    para.paragraphSpacing = isLast ? 14 : 8
                    para.lineHeightMultiple = 1.48
                    out.append(renderInline(joined, baseSize: baseFontSize - 0.5, italic: true, color: mutedColor, para: para))
                    out.append(NSAttributedString(string: "\n", attributes: [.font: charter(size: baseFontSize - 0.5), .paragraphStyle: para]))
                }
                if out.length > startLoc {
                    out.addAttribute(.blockquoteBar, value: true, range: NSRange(location: startLoc, length: out.length - startLoc))
                }
                continue
            }

            // List item (-, *, +, or 1.)
            if let listMatch = line.range(of: "^(\\s*)(?:[-*+]|\\d+\\.)\\s+", options: .regularExpression) {
                let prefix = String(line[listMatch])
                let indentSpaces = prefix.prefix(while: { $0 == " " }).count
                var itemText = String(line[listMatch.upperBound...])
                var bullet = "•  "
                if itemText.hasPrefix("[x] ") || itemText.hasPrefix("[X] ") {
                    bullet = "☑  "
                    itemText = String(itemText.dropFirst(4))
                } else if itemText.hasPrefix("[ ] ") {
                    bullet = "☐  "
                    itemText = String(itemText.dropFirst(4))
                } else if let numRange = prefix.trimmingCharacters(in: .whitespaces).range(of: "^\\d+\\.", options: .regularExpression) {
                    bullet = String(prefix.trimmingCharacters(in: .whitespaces)[numRange]) + "  "
                }
                countWords(itemText)
                let level = CGFloat(indentSpaces / 2)
                let para = NSMutableParagraphStyle()
                para.firstLineHeadIndent = 10 + level * 18
                para.headIndent = 26 + level * 18
                para.paragraphSpacing = 6
                para.lineHeightMultiple = 1.45
                out.append(NSAttributedString(string: bullet, attributes: [
                    .font: charter(size: baseFontSize),
                    .foregroundColor: mutedColor,
                    .paragraphStyle: para,
                ]))
                out.append(renderInline(itemText, baseSize: baseFontSize, color: textColor, para: para))
                out.append(NSAttributedString(string: "\n", attributes: [.font: charter(size: baseFontSize), .paragraphStyle: para]))
                i += 1
                continue
            }

            // Regular paragraph (merge wrapped lines until blank/block boundary)
            var paraLines = [trimmed]
            i += 1
            while i < lines.count {
                let next = lines[i]
                let nt = next.trimmingCharacters(in: .whitespaces)
                if nt.isEmpty || nt.hasPrefix("#") || nt.hasPrefix(">") || nt.hasPrefix("```")
                    || nt == "---" || nt == "***" || nt == "___"
                    || next.range(of: "^(\\s*)(?:[-*+]|\\d+\\.)\\s+", options: .regularExpression) != nil
                    || isTableStart(lines, at: i) {
                    break
                }
                paraLines.append(nt)
                i += 1
            }
            let joined = paraLines.joined(separator: " ")
            countWords(joined)
            let para = NSMutableParagraphStyle()
            para.paragraphSpacing = 12
            para.lineHeightMultiple = 1.52
            out.append(renderInline(joined, baseSize: baseFontSize, color: textColor, para: para))
            out.append(NSAttributedString(string: "\n", attributes: [.font: charter(size: baseFontSize), .paragraphStyle: para]))
        }

        if inCode { flushCode() }
        return (out, words)
    }

    // MARK: - GFM tables

    private enum TableAlignment {
        case left, center, right
    }

    private func splitTableRow(_ line: String) -> [String] {
        var s = line.trimmingCharacters(in: .whitespaces)
        if s.hasPrefix("|") { s.removeFirst() }
        if s.hasSuffix("|") && !s.hasSuffix("\\|") { s.removeLast() }
        var cells: [String] = []
        var current = ""
        var escaped = false
        for ch in s {
            if escaped {
                if ch == "|" { current.append("|") } else { current.append("\\"); current.append(ch) }
                escaped = false
            } else if ch == "\\" {
                escaped = true
            } else if ch == "|" {
                cells.append(current.trimmingCharacters(in: .whitespaces))
                current = ""
            } else {
                current.append(ch)
            }
        }
        if escaped { current.append("\\") }
        cells.append(current.trimmingCharacters(in: .whitespaces))
        return cells
    }

    private func isTableDelimiterRow(_ line: String) -> Bool {
        let cells = splitTableRow(line)
        guard !cells.isEmpty else { return false }
        return cells.allSatisfy { $0.range(of: "^:?-+:?$", options: .regularExpression) != nil }
    }

    private func isTableStart(_ lines: [String], at index: Int) -> Bool {
        guard index + 1 < lines.count, lines[index].contains("|") else { return false }
        guard isTableDelimiterRow(lines[index + 1]) else { return false }
        return splitTableRow(lines[index]).count == splitTableRow(lines[index + 1]).count
    }

    private func tableAlignments(_ line: String) -> [TableAlignment] {
        splitTableRow(line).map { cell in
            let left = cell.hasPrefix(":")
            let right = cell.hasSuffix(":")
            if left && right { return .center }
            if right { return .right }
            return .left
        }
    }

    private func appendTable(
        _ rows: [[String]],
        alignments: [TableAlignment],
        to out: NSMutableAttributedString,
        countWords: (String) -> Void
    ) {
        guard !rows.isEmpty, !alignments.isEmpty else { return }
        let columns = alignments.count
        let table = NSTextTable()
        table.numberOfColumns = columns
        table.layoutAlgorithm = .automaticLayoutAlgorithm
        table.collapsesBorders = true
        table.setContentWidth(100, type: .percentageValueType)

        let headerBackground = isDark ? NSColor(calibratedWhite: 0.22, alpha: 1) : NSColor(calibratedWhite: 0.955, alpha: 1)

        // Column widths: each column first gets room for its longest single word
        // (so words never break mid-word), then leftover width is shared by
        // content length (capped, so one prose column can't starve the rest).
        let padding: CGFloat = 6
        let minWidths: [CGFloat] = (0..<columns).map { column in
            let longestWord = rows.enumerated().map { rowIndex, row -> CGFloat in
                guard column < row.count else { return 0 }
                let font = charter(size: rowIndex == 0 ? baseFontSize : baseFontSize - 0.5,
                                   bold: rowIndex == 0 || row[column].contains("**"))
                let plain = row[column].replacingOccurrences(of: "[*_`]", with: "", options: .regularExpression)
                return plain.split(whereSeparator: { $0.isWhitespace })
                    .map { (String($0) as NSString).size(withAttributes: [.font: font]).width }
                    .max() ?? 0
            }.max() ?? 0
            return ceil(longestWord) + padding * 2 + 4
        }
        let weights: [CGFloat] = (0..<columns).map { column in
            let longest = rows.map { column < $0.count ? $0[column].count : 0 }.max() ?? 0
            return CGFloat(min(max(longest, 3), 60))
        }
        let totalWeight = weights.reduce(0, +)
        let width = availableWidth > 0 ? availableWidth : 600
        let spare = max(0, width - minWidths.reduce(0, +))
        let columnWidths = (0..<columns).map { minWidths[$0] + spare * weights[$0] / totalWeight }
        let totalWidth = columnWidths.reduce(0, +)

        for (rowIndex, row) in rows.enumerated() {
            let isHeader = rowIndex == 0
            for column in 0..<columns {
                let block = NSTextTableBlock(
                    table: table,
                    startingRow: rowIndex,
                    rowSpan: 1,
                    startingColumn: column,
                    columnSpan: 1
                )
                block.setBorderColor(ruleColor)
                block.setWidth(padding, type: .absoluteValueType, for: .padding)
                block.setValue(columnWidths[column] / totalWidth * 100, type: .percentageValueType, for: .width)
                block.setWidth(isHeader ? 1 : 0.5, type: .absoluteValueType, for: .border, edge: .maxY)
                if isHeader {
                    block.backgroundColor = headerBackground
                }

                let para = NSMutableParagraphStyle()
                para.textBlocks = [block]
                para.lineHeightMultiple = 1.35
                switch alignments[column] {
                case .center: para.alignment = .center
                case .right: para.alignment = .right
                case .left: para.alignment = .left
                }

                let text = column < row.count ? row[column] : ""
                countWords(text)
                let size = isHeader ? baseFontSize : baseFontSize - 0.5
                // Inline-code backgrounds are painted outside the cell by AppKit, so
                // cells keep the monospace font but drop the background.
                let cell = NSMutableAttributedString(attributedString: renderInline(text, baseSize: size, bold: isHeader, color: textColor, para: para))
                cell.removeAttribute(.backgroundColor, range: NSRange(location: 0, length: cell.length))
                out.append(cell)
                out.append(NSAttributedString(string: "\n", attributes: [
                    .font: charter(size: size, bold: isHeader),
                    .paragraphStyle: para,
                ]))
            }
        }
    }

    private func renderInline(_ text: String, baseSize: CGFloat, bold: Bool = false, italic: Bool = false, color: NSColor, para: NSParagraphStyle) -> NSAttributedString {
        let result = NSMutableAttributedString()
        let baseAttrs: [NSAttributedString.Key: Any] = [
            .font: charter(size: baseSize, bold: bold, italic: italic),
            .foregroundColor: color,
            .paragraphStyle: para,
        ]
        // Tokenize: `code`, [label](url), ***bi***, **bold**, *italic*
        let pattern = "(`[^`]+`|\\[[^\\]]+\\]\\([^)]+\\)|\\*\\*\\*[^*]+\\*\\*\\*|\\*\\*[^*]+\\*\\*|\\*[^*\\n]+\\*)"
        let regex = try! NSRegularExpression(pattern: pattern)
        let ns = text as NSString
        var cursor = 0
        for match in regex.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            if match.range.location > cursor {
                let plain = ns.substring(with: NSRange(location: cursor, length: match.range.location - cursor))
                result.append(NSAttributedString(string: plain, attributes: baseAttrs))
            }
            let tok = ns.substring(with: match.range)
            if tok.hasPrefix("`") && tok.hasSuffix("`") {
                let inner = String(tok.dropFirst().dropLast())
                result.append(NSAttributedString(string: inner, attributes: [
                    .font: mono(size: max(11, baseSize - 2)),
                    .foregroundColor: color,
                    .backgroundColor: codeBgColor,
                    .paragraphStyle: para,
                ]))
            } else if tok.hasPrefix("[") {
                if let sep = tok.range(of: "]("), tok.hasSuffix(")") {
                    let label = String(tok[tok.index(after: tok.startIndex)..<sep.lowerBound])
                    let urlStr = String(tok[sep.upperBound..<tok.index(before: tok.endIndex)])
                    var attrs = baseAttrs
                    attrs[.foregroundColor] = linkColor
                    attrs[.underlineStyle] = NSUnderlineStyle.single.rawValue
                    if let u = URL(string: urlStr) { attrs[.link] = u }
                    result.append(NSAttributedString(string: label, attributes: attrs))
                } else {
                    result.append(NSAttributedString(string: tok, attributes: baseAttrs))
                }
            } else if tok.hasPrefix("***") && tok.hasSuffix("***") {
                let inner = String(tok.dropFirst(3).dropLast(3))
                var attrs = baseAttrs
                attrs[.font] = charter(size: baseSize, bold: true, italic: true)
                result.append(NSAttributedString(string: inner, attributes: attrs))
            } else if tok.hasPrefix("**") && tok.hasSuffix("**") {
                let inner = String(tok.dropFirst(2).dropLast(2))
                var attrs = baseAttrs
                attrs[.font] = charter(size: baseSize, bold: true, italic: italic)
                result.append(NSAttributedString(string: inner, attributes: attrs))
            } else if tok.hasPrefix("*") && tok.hasSuffix("*") {
                let inner = String(tok.dropFirst().dropLast())
                var attrs = baseAttrs
                attrs[.font] = charter(size: baseSize, bold: bold, italic: true)
                result.append(NSAttributedString(string: inner, attributes: attrs))
            } else {
                result.append(NSAttributedString(string: tok, attributes: baseAttrs))
            }
            cursor = match.range.location + match.range.length
        }
        if cursor < ns.length {
            result.append(NSAttributedString(string: ns.substring(from: cursor), attributes: baseAttrs))
        }
        return result
    }
}

// MARK: - Borderless Overlay Window

final class OverlayWindow: NSWindow {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

struct SplitDrag {
    enum Edge { case left, right, top, bottom }
    let edge: Edge
    let startMouseQuartz: CGPoint
    let startBodyQuartz: CGRect
    let canvasQuartz: CGRect
    var currentBodyQuartz: CGRect
    var releasedAt: Date?
    var releasedRevision: Int?

    mutating func update(mouseQuartz: CGPoint) -> CGRect {
        var r = startBodyQuartz
        let dx = mouseQuartz.x - startMouseQuartz.x
        let dy = mouseQuartz.y - startMouseQuartz.y
        let minW = Chrome.minimumBody.width
        let minH = Chrome.minimumBody.height
        switch edge {
        case .left:
            let newX = min(max(canvasQuartz.minX + 80, startBodyQuartz.minX + dx), startBodyQuartz.maxX - minW)
            r = CGRect(x: newX.rounded(), y: startBodyQuartz.minY,
                       width: (startBodyQuartz.maxX - newX.rounded()), height: startBodyQuartz.height)
        case .right:
            let newMaxX = max(min(canvasQuartz.maxX - 80, startBodyQuartz.maxX + dx), startBodyQuartz.minX + minW)
            r = CGRect(x: startBodyQuartz.minX, y: startBodyQuartz.minY,
                       width: (newMaxX.rounded() - startBodyQuartz.minX), height: startBodyQuartz.height)
        case .top:
            let newY = min(max(canvasQuartz.minY + 80, startBodyQuartz.minY + dy), startBodyQuartz.maxY - minH)
            r = CGRect(x: startBodyQuartz.minX, y: newY.rounded(),
                       width: startBodyQuartz.width, height: (startBodyQuartz.maxY - newY.rounded()))
        case .bottom:
            let newMaxY = max(min(canvasQuartz.maxY - 80, startBodyQuartz.maxY + dy), startBodyQuartz.minY + minH)
            r = CGRect(x: startBodyQuartz.minX, y: startBodyQuartz.minY,
                       width: startBodyQuartz.width, height: (newMaxY.rounded() - startBodyQuartz.minY))
        }
        currentBodyQuartz = r
        return r
    }
}

final class OverlayController: NSObject, NSApplicationDelegate {
    let config: Config
    let window: OverlayWindow
    let headerView = NSView()
    let statusLabel = NSTextField(labelWithString: "")
    let divider = NSBox()
    let scrollView = NSScrollView()
    let textView = MarkdownTextView()

    var fontSize: CGFloat = 16.5
    var lastMarkdown: String = ""
    var lastRemoteStat: String = ""
    var useSSH: Bool = false
    var latestPlacement: Placement?
    var visibility = VisibilityState()
    var isShown = false
    var lastFrame: NSRect = .zero
    var lastRenderWidth: CGFloat = 0
    var lastIsDark: Bool?
    var cachedRexWin: RexWindow?
    var cachedChrome: Chrome = Chrome.current()
    var cachedBodyQuartz: CGRect?
    var splitDrag: SplitDrag?
    var tickCount: UInt64 = 0

    var eventsProcess: Process?
    var pollTask: Task<Void, Never>?
    var syncTask: Task<Void, Never>?
    var sigTermSource: DispatchSourceSignal?
    var sigIntSource: DispatchSourceSignal?
    var prefsWatchSource: DispatchSourceFileSystemObject?
    var prefsDirFD: Int32 = -1
    var mouseMonitor: Any?
    var appActivateObserver: NSObjectProtocol?
    var spaceChangeObserver: NSObjectProtocol?
    var screenChangeObserver: NSObjectProtocol?
    let pingPath = "/tmp/rex-md-ping-\(getpid())"

    let sshArgsBase = [
        "-o", "BatchMode=yes",
        "-o", "ConnectTimeout=5",
        "-o", "ServerAliveInterval=15",
        "-o", "ControlMaster=auto",
        "-o", "ControlPath=/tmp/rex-rleaf-%C",
        "-o", "ControlPersist=10m",
    ]

    init(config: Config) {
        self.config = config
        self.window = OverlayWindow(
            contentRect: NSRect(x: 100, y: 100, width: 520, height: 640),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        super.init()
        setupUI()
    }

    private func setupUI() {
        window.isReleasedWhenClosed = false
        window.hasShadow = false
        window.isOpaque = true
        window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        window.level = .normal
        window.appearance = Chrome.appearance()

        let root = NSView(frame: window.contentLayoutRect)
        root.wantsLayer = true
        root.layer?.masksToBounds = true
        window.contentView = root

        headerView.translatesAutoresizingMaskIntoConstraints = false
        headerView.wantsLayer = true
        root.addSubview(headerView)

        statusLabel.translatesAutoresizingMaskIntoConstraints = false
        statusLabel.font = NSFont.monospacedDigitSystemFont(ofSize: 11.5, weight: .regular)
        statusLabel.alignment = .right
        statusLabel.stringValue = ""
        headerView.addSubview(statusLabel)

        divider.boxType = .separator
        divider.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(divider)

        scrollView.translatesAutoresizingMaskIntoConstraints = false
        scrollView.hasVerticalScroller = true
        scrollView.hasHorizontalScroller = false
        scrollView.autohidesScrollers = true
        scrollView.borderType = .noBorder
        scrollView.drawsBackground = true

        textView.isEditable = false
        textView.isSelectable = true
        textView.usesFindBar = true
        textView.isIncrementalSearchingEnabled = true
        textView.isVerticallyResizable = true
        textView.isHorizontallyResizable = false
        textView.autoresizingMask = [.width]
        textView.textContainerInset = NSSize(width: 28, height: 22)
        textView.textContainer?.widthTracksTextView = true
        textView.textContainer?.lineFragmentPadding = 0
        textView.drawsBackground = true

        scrollView.documentView = textView
        root.addSubview(scrollView)

        NSLayoutConstraint.activate([
            headerView.topAnchor.constraint(equalTo: root.topAnchor),
            headerView.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            headerView.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            headerView.heightAnchor.constraint(equalToConstant: 24),

            statusLabel.trailingAnchor.constraint(equalTo: headerView.trailingAnchor, constant: -14),
            statusLabel.centerYAnchor.constraint(equalTo: headerView.centerYAnchor),

            divider.topAnchor.constraint(equalTo: headerView.bottomAnchor),
            divider.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            divider.trailingAnchor.constraint(equalTo: root.trailingAnchor),

            scrollView.topAnchor.constraint(equalTo: divider.bottomAnchor),
            scrollView.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            scrollView.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            scrollView.bottomAnchor.constraint(equalTo: root.bottomAnchor),
        ])

        applyColors()
        installMenu()
    }

    private func installMenu() {
        let mainMenu = NSMenu()

        let editMenuItem = NSMenuItem()
        mainMenu.addItem(editMenuItem)
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        let findItem = NSMenuItem(title: "Find…", action: #selector(NSTextView.performFindPanelAction(_:)), keyEquivalent: "f")
        findItem.tag = Int(NSTextFinder.Action.showFindInterface.rawValue)
        editMenu.addItem(findItem)
        editMenuItem.submenu = editMenu

        let viewMenuItem = NSMenuItem()
        mainMenu.addItem(viewMenuItem)
        let viewMenu = NSMenu(title: "View")
        viewMenu.addItem(withTitle: "Bigger", action: #selector(zoomIn), keyEquivalent: "+")
        viewMenu.addItem(withTitle: "Smaller", action: #selector(zoomOut), keyEquivalent: "-")
        viewMenu.addItem(withTitle: "Actual Size", action: #selector(zoomReset), keyEquivalent: "0")
        viewMenu.addItem(withTitle: "Reload", action: #selector(forceReload), keyEquivalent: "r")
        viewMenuItem.submenu = viewMenu

        NSApp.mainMenu = mainMenu
    }

    @objc func zoomIn() { fontSize = min(28, fontSize + 1.5); renderCurrent(preserveScroll: true) }
    @objc func zoomOut() { fontSize = max(11, fontSize - 1.5); renderCurrent(preserveScroll: true) }
    @objc func zoomReset() { fontSize = 16.5; renderCurrent(preserveScroll: true) }
    @objc func forceReload() {
        lastRemoteStat = ""
        Task { await self.syncRemote(force: true) }
    }

    private func effectiveIsDark() -> Bool {
        let app = window.effectiveAppearance
        return app.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
    }

    private func applyColors() {
        window.appearance = Chrome.appearance()
        let isDark = effectiveIsDark()
        if lastIsDark == isDark { return }
        lastIsDark = isDark
        let bg = isDark ? NSColor(calibratedWhite: 0.10, alpha: 1) : NSColor(calibratedWhite: 0.995, alpha: 1)
        let hdrBg = isDark ? NSColor(calibratedWhite: 0.13, alpha: 1) : NSColor(calibratedWhite: 0.965, alpha: 1)
        window.backgroundColor = bg
        headerView.layer?.backgroundColor = hdrBg.cgColor
        scrollView.backgroundColor = bg
        textView.backgroundColor = bg
        textView.quoteBarColor = isDark ? NSColor(calibratedWhite: 0.34, alpha: 1) : NSColor(calibratedWhite: 0.78, alpha: 1)
        textView.codeBlockBgColor = isDark ? NSColor(calibratedWhite: 0.16, alpha: 1) : NSColor(calibratedWhite: 0.955, alpha: 1)
        statusLabel.textColor = isDark ? NSColor(calibratedWhite: 0.58, alpha: 1) : NSColor(calibratedWhite: 0.44, alpha: 1)
        if !lastMarkdown.isEmpty {
            renderCurrent(preserveScroll: true)
        }
    }

    private func renderCurrent(preserveScroll: Bool) {
        let prevOrigin = scrollView.contentView.bounds.origin
        lastRenderWidth = textView.textContainer?.containerSize.width ?? 0
        var renderer = MarkdownRenderer(baseFontSize: fontSize, isDark: effectiveIsDark())
        renderer.availableWidth = lastRenderWidth
        let (attr, words) = renderer.render(lastMarkdown)
        textView.textStorage?.setAttributedString(attr)
        statusLabel.stringValue = "\(words) words"
        if preserveScroll {
            textView.layoutManager?.ensureLayout(for: textView.textContainer!)
            let maxY = max(0, textView.frame.height - scrollView.contentView.bounds.height)
            scrollView.contentView.scroll(to: NSPoint(x: 0, y: min(prevOrigin.y, maxY)))
            scrollView.reflectScrolledClipView(scrollView.contentView)
        }
    }

    // MARK: - Lifecycle

    func applicationDidFinishLaunching(_ notification: Notification) {
        installSignalHandlers()
        installWindowMonitors()
        startViewStream()

        // Structured Swift 6 async tasks: SSH probe + remote mtime sync loop
        syncTask = Task { [weak self] in
            guard let self else { return }
            if !self.config.server.isEmpty {
                let (rc, _) = await Subprocess.run("/usr/bin/ssh", self.sshArgsBase + [self.config.server, "true"], timeout: 6)
                self.useSSH = (rc == 0)
            }
            await self.syncRemote(force: true)
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(self.config.pollInterval))
                if Task.isCancelled { break }
                await self.syncRemote(force: false)
            }
        }

        // Event-driven watchers (kqueue + NSWorkspace + NSEvent + view-stream.lua)
        // drive immediate updates. Keep a lightweight fallback tick (50ms while
        // Rex is active, 1s in background) for keyboard-only session switches
        // before cfprefsd flushes to disk.
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { break }
                self.tickGeometry()
                let active = self.isRexOrSelfActive()
                try? await Task.sleep(for: .milliseconds(active ? 50 : 1000))
            }
        }
    }

    private func isRexOrSelfActive() -> Bool {
        guard let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier else { return false }
        return pid == getpid() || pid == cachedRexWin?.pid
    }

    private func installWindowMonitors() {
        let wsCenter = NSWorkspace.shared.notificationCenter
        appActivateObserver = wsCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] note in
            let pid = (note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication)?.processIdentifier
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.updateWindowLevel(frontPID: pid)
                self.tickGeometry()
            }
        }

        spaceChangeObserver = wsCenter.addObserver(
            forName: NSWorkspace.activeSpaceDidChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.tickGeometry()
            }
        }

        screenChangeObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.tickGeometry()
            }
        }

        // kqueue watcher on ~/Library/Preferences: fires in <1ms when cfprefsd
        // atomically writes com.superlogical.rex.plist (session switch, sidebar,
        // appearance, pane density).
        let prefsDir = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Preferences").path
        let fd = open(prefsDir, O_EVTONLY)
        if fd >= 0 {
            prefsDirFD = fd
            let src = DispatchSource.makeFileSystemObjectSource(fileDescriptor: fd, eventMask: [.write, .rename], queue: .main)
            src.setEventHandler { [weak self] in
                self?.tickGeometry()
            }
            src.setCancelHandler {
                close(fd)
            }
            src.resume()
            prefsWatchSource = src
        }

        mouseMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .leftMouseDragged, .leftMouseUp]) { [weak self] event in
            let type = event.type
            let loc = NSEvent.mouseLocation
            Task { @MainActor [weak self] in
                self?.handleGlobalMouse(type: type, appKitPoint: loc)
            }
        }
    }

    private func handleGlobalMouse(type: NSEvent.EventType, appKitPoint: NSPoint) {
        guard let primaryHeight = NSScreen.screens.first?.frame.height else { return }
        let quartzPt = CGPoint(x: appKitPoint.x, y: primaryHeight - appKitPoint.y)

        switch type {
        case .leftMouseDown:
            splitDrag = nil
            guard isShown, let rexWin = cachedRexWin, let placement = latestPlacement,
                  let body = cachedBodyQuartz,
                  let liveBounds = WindowServer.bounds(of: rexWin.number) else { return }
            let chrome = cachedChrome
            let canvas = CGRect(
                x: liveBounds.minX + chrome.left,
                y: liveBounds.minY + chrome.top,
                width: liveBounds.width - chrome.left - chrome.right,
                height: liveBounds.height - chrome.top - chrome.bottom
            )
            let hit: CGFloat = 12
            let inVertSpan = quartzPt.y >= body.minY - chrome.header && quartzPt.y <= body.maxY
            let inHorizSpan = quartzPt.x >= body.minX && quartzPt.x <= body.maxX

            var edge: SplitDrag.Edge? = nil
            if placement.rect.minX > 0.01 && inVertSpan && abs(quartzPt.x - (body.minX - chrome.gap / 2)) <= hit {
                edge = .left
            } else if placement.rect.maxX < 0.99 && inVertSpan && abs(quartzPt.x - (body.maxX + chrome.gap / 2)) <= hit {
                edge = .right
            } else if placement.rect.minY > 0.01 && inHorizSpan && abs(quartzPt.y - (body.minY - chrome.header - chrome.gap / 2)) <= hit {
                edge = .top
            } else if placement.rect.maxY < 0.99 && inHorizSpan && abs(quartzPt.y - (body.maxY + chrome.gap / 2)) <= hit {
                edge = .bottom
            }

            if let edge {
                splitDrag = SplitDrag(
                    edge: edge,
                    startMouseQuartz: quartzPt,
                    startBodyQuartz: body,
                    canvasQuartz: canvas,
                    currentBodyQuartz: body,
                    releasedAt: nil,
                    releasedRevision: nil
                )
            } else {
                // Click outside divider (e.g. sidebar session/tab switch):
                // burst-check cfprefsd at 0/8/20/40ms so session switches hide near-instantly.
                tickGeometry()
                Task { [weak self] in
                    for delayMs in [8, 12, 20] {
                        try? await Task.sleep(for: .milliseconds(delayMs))
                        self?.tickGeometry()
                    }
                }
            }

        case .leftMouseDragged:
            if var drag = splitDrag, drag.releasedAt == nil {
                let nextBody = drag.update(mouseQuartz: quartzPt)
                splitDrag = drag
                applyFrame(bodyQuartz: nextBody, chrome: cachedChrome, primaryHeight: primaryHeight)
            } else if isShown {
                // Smoothly follow outer Rex window move / resize on every mouse drag frame!
                tickGeometry(fastBoundsOnly: true)
            }

        case .leftMouseUp:
            if var drag = splitDrag, drag.releasedAt == nil {
                _ = drag.update(mouseQuartz: quartzPt)
                drag.releasedAt = Date()
                drag.releasedRevision = visibility.lastRevision
                splitDrag = drag
            } else {
                tickGeometry()
            }

        default:
            break
        }
    }

    private func updateWindowLevel(frontPID: pid_t?) {
        let rexPID = cachedRexWin?.pid
        let raise = (frontPID != nil) && (frontPID == rexPID || frontPID == getpid())
        let desired: NSWindow.Level = raise ? .floating : .normal
        if window.level != desired {
            window.level = desired
            if desired == .normal, isShown, let rexNum = cachedRexWin?.number {
                window.order(.above, relativeTo: Int(rexNum))
            }
        }
    }

    private func directlyAbove(_ rexNumber: CGWindowID) -> Bool {
        let mine = CGWindowID(window.windowNumber)
        let above = WindowServer.above(rexNumber)
        let ownName = ProcessInfo.processInfo.processName
        for item in above.reversed() {
            guard let number = item[kCGWindowNumber as String] as? CGWindowID else { continue }
            if number == mine { return true }
            let layer = item[kCGWindowLayer as String] as? Int ?? 0
            if layer != 0 { continue }
            if item[kCGWindowOwnerName as String] as? String != ownName { return false }
        }
        return false
    }

    private func applyFrame(bodyQuartz: CGRect, chrome: Chrome, primaryHeight: CGFloat) {
        let targetFrame = NSRect(
            x: bodyQuartz.minX.rounded(),
            y: (primaryHeight - bodyQuartz.maxY).rounded(),
            width: bodyQuartz.width.rounded(),
            height: bodyQuartz.height.rounded()
        )
        if targetFrame != lastFrame {
            window.setFrame(targetFrame, display: true)
            lastFrame = targetFrame
            // Table column widths depend on the pane width, so re-render when
            // the width changes noticeably (only matters if there's a table).
            let width = textView.textContainer?.containerSize.width ?? 0
            if abs(width - lastRenderWidth) > 24, lastMarkdown.contains("|") {
                renderCurrent(preserveScroll: true)
            }
        }
        if let layer = window.contentView?.layer {
            let r: CGFloat = chrome.radius > 0 ? max(0, chrome.radius - 1) : 0
            if layer.cornerRadius != r { layer.cornerRadius = r }
            layer.maskedCorners = chrome.header > 0
                ? [.layerMinXMinYCorner, .layerMaxXMinYCorner]
                : [.layerMinXMinYCorner, .layerMaxXMinYCorner, .layerMinXMaxYCorner, .layerMaxXMaxYCorner]
        }
    }

    private func installSignalHandlers() {
        signal(SIGTERM, SIG_IGN)
        signal(SIGINT, SIG_IGN)
        let term = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
        term.setEventHandler { NSApp.terminate(nil) }
        term.resume()
        sigTermSource = term

        let intr = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
        intr.setEventHandler { NSApp.terminate(nil) }
        intr.resume()
        sigIntSource = intr
    }

    func applicationWillTerminate(_ notification: Notification) {
        pollTask?.cancel()
        syncTask?.cancel()
        prefsWatchSource?.cancel()
        if let mouseMonitor { NSEvent.removeMonitor(mouseMonitor) }
        if let appActivateObserver { NSWorkspace.shared.notificationCenter.removeObserver(appActivateObserver) }
        if let spaceChangeObserver { NSWorkspace.shared.notificationCenter.removeObserver(spaceChangeObserver) }
        if let screenChangeObserver { NotificationCenter.default.removeObserver(screenChangeObserver) }
        if let p = eventsProcess, p.isRunning {
            p.terminate()
            kill(p.processIdentifier, SIGKILL)
        }
        try? FileManager.default.removeItem(atPath: pingPath)
    }

    // MARK: - Remote File Sync

    private func syncRemote(force: Bool) async {
        if config.server.isEmpty {
            if let text = try? String(contentsOfFile: config.remotePath, encoding: .utf8),
               force || text != lastMarkdown {
                lastMarkdown = text
                renderCurrent(preserveScroll: !force)
            }
            return
        }

        let rq = Subprocess.shquote(config.remotePath)
        if useSSH {
            var pendingStat: String?
            if !force {
                let statCmd = "sh -c 'stat -f \"%m %z\" \(rq) 2>/dev/null || stat -c \"%Y %s\" \(rq) 2>/dev/null'"
                let (rc, out) = await Subprocess.run("/usr/bin/ssh", sshArgsBase + [config.server, statCmd], timeout: 6)
                if rc == 0 {
                    let s = String(data: out, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                    if !s.isEmpty && s == lastRemoteStat { return }
                    pendingStat = s
                }
            }
            let (rc, data) = await Subprocess.run("/usr/bin/ssh", sshArgsBase + [config.server, "cat -- \(rq)"], timeout: 10)
            if rc == 0, let text = String(data: data, encoding: .utf8), !text.isEmpty {
                // Remember the mtime only once the content arrived, so one failed
                // fetch cannot suppress updates until the file changes again.
                if let pendingStat { lastRemoteStat = pendingStat }
                if force {
                    let statCmd = "sh -c 'stat -f \"%m %z\" \(rq) 2>/dev/null || stat -c \"%Y %s\" \(rq) 2>/dev/null'"
                    let (_, out) = await Subprocess.run("/usr/bin/ssh", sshArgsBase + [config.server, statCmd], timeout: 6)
                    lastRemoteStat = String(data: out, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                }
                if force || text != lastMarkdown {
                    lastMarkdown = text
                    renderCurrent(preserveScroll: !force)
                }
                return
            }
        }

        let tmp = "/tmp/rex-md-overlay-\(getpid()).md"
        let (rc, _) = await Subprocess.run(config.rexBin, ["cp", "\(config.server):\(config.remotePath)", tmp], timeout: 12)
        if rc == 0, let text = try? String(contentsOfFile: tmp, encoding: .utf8) {
            try? FileManager.default.removeItem(atPath: tmp)
            if force || text != lastMarkdown {
                lastMarkdown = text
                renderCurrent(preserveScroll: !force)
            }
        }
    }

    // MARK: - Rex Session View Stream & Verified State Machine

    private func rexArgs(_ rest: [String]) -> [String] {
        var args: [String] = []
        if !config.server.isEmpty {
            args += ["-S", config.server]
        }
        args += rest
        return args
    }

    private func handleEffects(_ effects: [OverlayEffect]) {
        for effect in effects {
            switch effect {
            case let .scheduleConfirmPing(seq):
                Task { [weak self] in
                    try? await Task.sleep(for: .milliseconds(45))
                    guard let self else { return }
                    let stillOurs = (Chrome.shownSession() == self.config.sessionID)
                    let next = self.visibility.reduce(.fireConfirmPing(seq: seq, stillOnOurSession: stillOurs))
                    self.handleEffects(next)
                }
            case let .sendConfirmPing(seq):
                let payload = Data("\(seq)\n".utf8)
                let tmp = pingPath + ".tmp"
                if (try? payload.write(to: URL(fileURLWithPath: tmp))) != nil {
                    _ = rename(tmp, pingPath)
                }
            case .terminate:
                NSApp.terminate(nil)
            }
        }
    }

    private func applyViewData(_ line: Data) {
        guard let obj = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any],
              obj["windows"] != nil else { return }
        let rev = (obj["revision"] as? NSNumber)?.intValue ?? max(0, visibility.lastRevision)
        let exists = SessionView.contains(obj, block: config.blockID)
        let placement = exists ? SessionView.placement(obj, block: config.blockID) : nil
        let confirmSeq = (obj["_confirm_seq"] as? NSNumber)?.intValue

        if rev >= visibility.lastRevision {
            latestPlacement = placement
        }
        let effects = visibility.reduce(.serverView(revision: rev, blockExists: exists, onOurTab: placement != nil, confirmSeq: confirmSeq))
        handleEffects(effects)
        tickGeometry()
    }

    private func startViewStream() {
        let luaScript = config.viewStream
        let p = Process()
        p.executableURL = URL(fileURLWithPath: config.rexBin)
        p.arguments = rexArgs(["-s", config.sessionID, "do", luaScript, "ping=\(pingPath)"])
        let pipe = Pipe()
        p.standardOutput = pipe
        p.standardError = FileHandle.nullDevice
        let lineBuffer = LockedBuffer()
        pipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let chunk = handle.availableData
            if chunk.isEmpty { return }
            let lines = lineBuffer.appendAndExtractLines(chunk)
            if !lines.isEmpty {
                Task { @MainActor [weak self] in
                    for line in lines {
                        self?.applyViewData(line)
                    }
                }
            }
        }
        p.terminationHandler = { [weak self] _ in
            pipe.fileHandleForReading.readabilityHandler = nil
            Task { @MainActor [weak self] in
                try? await Task.sleep(for: .seconds(1))
                guard let self, !self.visibility.shouldTerminate else { return }
                self.startViewStream()
            }
        }
        do {
            try p.run()
            eventsProcess = p
        } catch {
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(2))
                guard let self, !self.visibility.shouldTerminate else { return }
                self.startViewStream()
            }
        }
    }

    // MARK: - Window Positioning & Visibility

    private func hideWindow() {
        if isShown {
            window.orderOut(nil)
            isShown = false
        }
    }

    private func tickGeometry(fastBoundsOnly: Bool = false) {
        tickCount &+= 1
        if tickCount % 8 == 0 { applyColors() }
        guard let primaryHeight = NSScreen.screens.first?.frame.height else { return }

        let onOurSession = (Chrome.shownSession() == config.sessionID)
        if !onOurSession {
            splitDrag = nil
            let effects = visibility.reduce(.localTick(onOurSession: false, covered: false))
            handleEffects(effects)
            hideWindow()
            return
        }

        // Fast path during outer Rex window drag/resize: query only the known
        // Rex CGWindowID bounds (0.05ms) instead of enumerating all windows!
        if fastBoundsOnly, isShown, let rexWin = cachedRexWin, let placement = latestPlacement,
           let liveBounds = WindowServer.bounds(of: rexWin.number),
           let body = cachedChrome.body(placement, in: liveBounds) {
            cachedBodyQuartz = body
            applyFrame(bodyQuartz: body, chrome: cachedChrome, primaryHeight: primaryHeight)
            return
        }

        // While the mouse button is held down (`releasedAt == nil`), NEVER let
        // intermediate server `session.view` updates cancel the live drag!
        // After mouse-up, hold the dragged frame until a newer revision lands
        // from the server (or 0.6s fallback) so it doesn't snap back.
        if let drag = splitDrag {
            if let releasedAt = drag.releasedAt {
                let landed = drag.releasedRevision.map { visibility.lastRevision > $0 } ?? false
                let expired = Date().timeIntervalSince(releasedAt) > 0.6
                if landed || expired {
                    splitDrag = nil
                } else {
                    applyFrame(bodyQuartz: drag.currentBodyQuartz, chrome: cachedChrome, primaryHeight: primaryHeight)
                    return
                }
            } else {
                applyFrame(bodyQuartz: drag.currentBodyQuartz, chrome: cachedChrome, primaryHeight: primaryHeight)
                return
            }
        }

        let needFullList = (cachedRexWin == nil) || !isShown || (tickCount % 6 == 0)
        var allWindows: [[String: Any]]? = nil
        var rexWin = cachedRexWin

        if let existing = rexWin, let liveBounds = WindowServer.bounds(of: existing.number) {
            rexWin = RexWindow(number: existing.number, pid: existing.pid, bounds: liveBounds)
            cachedRexWin = rexWin
        } else {
            let list = WindowServer.list()
            allWindows = list
            rexWin = WindowServer.rexWindows(list).first
            cachedRexWin = rexWin
        }

        var bodyQuartz: CGRect? = nil
        var chrome = cachedChrome
        var covered = false

        if let rexWin, let placement = latestPlacement {
            if needFullList {
                let fullScreen = WindowServer.isFullScreen(rexWin.number)
                chrome = Chrome.current(fullScreen: fullScreen)
                cachedChrome = chrome
            }
            if let body = chrome.body(placement, in: rexWin.bounds) {
                bodyQuartz = body
                cachedBodyQuartz = body
                if needFullList {
                    let list = allWindows ?? WindowServer.list()
                    let above = WindowServer.above(rexWin.number)
                    covered = WindowServer.coveredByOtherApp(body, above: above, rexPID: rexWin.pid)
                        || WindowServer.rexOverlayCovering(body, rexNumber: rexWin.number, rexPID: rexWin.pid, list: list)
                } else {
                    covered = visibility.covered
                }
            } else {
                covered = true
            }
        } else {
            covered = true
        }

        let effects = visibility.reduce(.localTick(onOurSession: true, covered: covered))
        handleEffects(effects)

        guard visibility.isShown, let rexWin, let bodyQuartz else {
            hideWindow()
            return
        }

        applyFrame(bodyQuartz: bodyQuartz, chrome: chrome, primaryHeight: primaryHeight)

        let frontPID = NSWorkspace.shared.frontmostApplication?.processIdentifier
        updateWindowLevel(frontPID: frontPID)

        if !isShown {
            if window.level == .floating {
                window.orderFrontRegardless()
            } else {
                window.order(.above, relativeTo: Int(rexWin.number))
            }
            isShown = true
        } else if window.level == .normal && !directlyAbove(rexWin.number) {
            window.order(.above, relativeTo: Int(rexWin.number))
        }
    }
}

/// Thread-safe newline frame accumulator for `FileHandle.readabilityHandler`.
nonisolated final class LockedBuffer: @unchecked Sendable {
    private let lock = NSLock()
    private var buf = Data()

    init() {}

    func appendAndExtractLines(_ chunk: Data) -> [Data] {
        lock.lock()
        defer { lock.unlock() }
        buf.append(chunk)
        var lines: [Data] = []
        while let nl = buf.firstIndex(of: UInt8(ascii: "\n")) {
            lines.append(Data(buf[buf.startIndex..<nl]))
            buf.removeSubrange(buf.startIndex...nl)
        }
        return lines
    }
}

// MARK: - Main

@main
struct OverlayMain {
    static func main() {
        let cfg = Config.parse()
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let controller = OverlayController(config: cfg)
        app.delegate = controller
        app.run()
    }
}
