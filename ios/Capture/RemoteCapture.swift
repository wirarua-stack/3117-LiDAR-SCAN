import Foundation

enum CaptureOutbox {
    static var directory: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("3117LiDARScan/ProcessingOutbox", isDirectory: true)
    }
}

enum ProcessingEndpoint {
    static func validate(_ text: String) throws -> URL {
        guard let parts = URLComponents(string: text.trimmingCharacters(in: .whitespacesAndNewlines)),
              parts.scheme?.lowercased() == "https", let host = parts.host, !host.isEmpty,
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              parts.path.isEmpty || parts.path == "/", let url = parts.url else {
            throw URLError(.badURL)
        }
        return url
    }
}

struct RecordingProgress: Sendable { let frames: Int; let samples: Int; let full: Bool }

/// Bounded, file-backed input for server reconstruction. No camera buffers or full scan array retained.
actor RemoteCaptureRecorder {
    let id: UUID
    let directory: URL
    private var handle: FileHandle?
    private var frames = 0, samples = 0, bytes = 0
    private var sealed = false
    private let maximumFrames: Int
    private let maximumBytes: Int
    var fileURL: URL { directory.appendingPathComponent(id.uuidString.lowercased() + ".ndjson") }

    init(directory: URL = CaptureOutbox.directory, id: UUID = UUID(), maximumFrames: Int = 300, maximumBytes: Int = 64 * 1024 * 1024) {
        self.directory = directory; self.id = id; self.maximumFrames = maximumFrames; self.maximumBytes = maximumBytes
    }

    func append(_ frame: DepthFrameSample) throws -> RecordingProgress {
        guard !sealed else { throw RemoteCaptureError.closed }
        guard !frame.pixels.isEmpty else { return RecordingProgress(frames: frames, samples: samples, full: false) }
        guard frame.pixels.count <= 4096 else { throw RemoteCaptureError.frameLimit }
        var data = try JSONEncoder().encode(frame)
        data.append(0x0a)
        guard frames < maximumFrames, samples + frame.pixels.count <= 600_000, bytes + data.count + 128 < maximumBytes else {
            return RecordingProgress(frames: frames, samples: samples, full: true)
        }
        if handle == nil {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            // UUID destination must never overwrite another capture.
            guard !FileManager.default.fileExists(atPath: fileURL.path) else { throw RemoteCaptureError.exists }
            let header = Data("{\"version\":1,\"kind\":\"3117-depth-frames\",\"units\":\"metres\",\"coordinates\":\"ARKit-Y-up\"}\n".utf8)
            try header.write(to: fileURL, options: .withoutOverwriting)
            handle = try FileHandle(forWritingTo: fileURL)
            try handle?.seekToEnd()
            bytes = header.count
        }
        try handle?.write(contentsOf: data)
        try handle?.synchronize()
        frames += 1; samples += frame.pixels.count; bytes += data.count
        return RecordingProgress(frames: frames, samples: samples, full: frames >= maximumFrames || samples >= 600_000)
    }

    func finish() throws -> URL {
        guard frames > 0 else { throw RemoteCaptureError.empty }
        try handle?.synchronize(); try handle?.close(); handle = nil; sealed = true
        return fileURL
    }
}

enum RemoteCaptureError: LocalizedError {
    case closed, frameLimit, empty, exists
    var errorDescription: String? {
        switch self {
        case .closed: return "Capture is closed. Start a new scan."
        case .frameLimit: return "Depth frame exceeds the upload limit."
        case .empty: return "No depth frames yet. Scan a nearby surface with normal tracking."
        case .exists: return "Capture already exists. Original data was not overwritten."
        }
    }
}
