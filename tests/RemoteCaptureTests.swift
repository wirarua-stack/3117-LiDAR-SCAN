import XCTest
import simd
@testable import LiDARScan

final class RemoteCaptureTests: XCTestCase {
    private func frame() -> DepthFrameSample {
        DepthFrameSample(fx: 1000, fy: 1000, cx: 0, cy: 0, cameraToWorld: Matrix4x4(matrix_identity_float4x4),
                         pixels: [.init(x: 0, y: 0, depth: 1, confidence: 2, color: .init(r: 255, g: 0, b: 0))])
    }
    func testRecorderWritesServerProtocolAndRetainsFrames() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let recorder = RemoteCaptureRecorder(directory: directory, maximumFrames: 1)
        let progress = try await recorder.append(frame())
        XCTAssertTrue(progress.full)
        XCTAssertEqual(progress.frames, 1)
        let refused = try await recorder.append(frame())
        XCTAssertEqual(refused.frames, 1)
        let url = try await recorder.finish()
        let data = try Data(contentsOf: url)
        let lines = String(decoding: data, as: UTF8.self).split(separator: "\n")
        XCTAssertEqual(lines.count, 2)
        let header = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(lines[0].utf8)) as? [String: Any])
        XCTAssertEqual(header["kind"] as? String, "3117-depth-frames")
        XCTAssertEqual(header["coordinates"] as? String, "ARKit-Y-up")
        let decoded = try JSONDecoder().decode(DepthFrameSample.self, from: Data(lines[1].utf8))
        XCTAssertEqual(decoded.worldPoint(decoded.pixels[0]), SIMD3<Float>(0, 0, -1))
        XCTAssertEqual(decoded.pixels[0].color.r, 255)
        do { _ = try await recorder.append(frame()); XCTFail("Must not append after finishing") } catch { }
        XCTAssertEqual(try Data(contentsOf: url), data)
        let secondFinish = try await recorder.finish()
        XCTAssertEqual(secondFinish, url)
    }
    func testEmptyAndByteLimitedCaptureCannotBeSentAsValidScan() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let recorder = RemoteCaptureRecorder(directory: directory, maximumBytes: 100)
        do { _ = try await recorder.finish(); XCTFail("Must reject empty capture") } catch { }
        let result = try await recorder.append(frame())
        XCTAssertTrue(result.full)
        XCTAssertEqual(result.frames, 0)
        XCTAssertFalse(FileManager.default.fileExists(atPath: directory.path))
    }
    func testRecorderCannotOverwriteAnotherCapture() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let first = RemoteCaptureRecorder(directory: directory)
        _ = try await first.append(frame())
        let url = try await first.finish()
        let originalID = try XCTUnwrap(UUID(uuidString: url.deletingPathExtension().lastPathComponent))
        let duplicate = RemoteCaptureRecorder(directory: directory, id: originalID)
        do { _ = try await duplicate.append(frame()); XCTFail("Must not overwrite capture") } catch { }
        XCTAssertTrue(FileManager.default.fileExists(atPath: url.path))
    }
    func testEndpointRequiresHTTPSOriginWithoutCredentialsOrQuery() throws {
        XCTAssertEqual(try ProcessingEndpoint.validate("https://scan.example.com").host, "scan.example.com")
        for input in ["http://scan.example.com", "https://user:pass@example.com", "https://example.com/api", "https://example.com?key=abc", "https://example.com/#token", "file:///tmp/data", "not a URL"] {
            XCTAssertThrowsError(try ProcessingEndpoint.validate(input), input)
        }
    }
}
