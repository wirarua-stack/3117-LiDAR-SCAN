import SwiftUI
import RealityKit
import Security

private struct ProcessingJob: Codable { let id: String; let status: String; let pointCount: Int?; let error: String? }
private struct ProcessingReceipt: Codable { let origin: String; let id: String }
private struct PendingCapture: Identifiable { let id: String; let url: URL; let date: Date; let result: URL? }
private struct ProcessingFailure: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

private final class RejectRedirects: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        // Never forward the bearer credential or scan body to a redirected destination.
        completionHandler(nil)
    }
}

private enum ProcessingCredential {
    private static var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "3117-processing", kSecAttrAccount as String: "single-owner"]
    }
    static func read() -> String {
        var q = query; q[kSecReturnData as String] = true; q[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &result) == errSecSuccess, let data = result as? Data else { return "" }
        return String(decoding: data, as: UTF8.self)
    }
    static func save(_ value: String) throws {
        let data = Data(value.utf8)
        let updated = SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if updated == errSecSuccess { return }
        guard updated == errSecItemNotFound else { throw ProcessingFailure(message: "Cannot update the Keychain credential.") }
        var q = query; q[kSecValueData as String] = data; q[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        guard SecItemAdd(q as CFDictionary, nil) == errSecSuccess else { throw ProcessingFailure(message: "Cannot save the Keychain credential.") }
    }
}

@MainActor
private final class ProcessingModel: ObservableObject {
    @Published var origin = UserDefaults.standard.string(forKey: "processingOrigin") ?? ""
    @Published var token = ProcessingCredential.read()
    @Published private(set) var captures: [PendingCapture] = []
    @Published private(set) var busy = false
    @Published private(set) var status = "พร้อมสแกน — เก็บข้อมูลบน iPad ได้โดยยังไม่ต้องเชื่อมเซิร์ฟเวอร์"
    @Published var error: String?
    private let session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 180
        configuration.timeoutIntervalForResource = 300
        configuration.httpShouldSetCookies = false
        return URLSession(configuration: configuration, delegate: RejectRedirects(), delegateQueue: nil)
    }()
    var configured: Bool { (try? ProcessingEndpoint.validate(origin)) != nil && token.count >= 32 }

    init() { refresh() }
    func configure(origin: String, token: String) throws {
        let base = try ProcessingEndpoint.validate(origin)
        guard token.count >= 32, token.count <= 256, token.utf8.allSatisfy({ (33...126).contains($0) }) else {
            throw ProcessingFailure(message: "Enter the processing server's access key (32–256 printable characters).")
        }
        try ProcessingCredential.save(token)
        self.origin = base.absoluteString; self.token = token
        UserDefaults.standard.set(self.origin, forKey: "processingOrigin")
        status = "พร้อมสแกน — ส่งไปยัง \(base.host ?? "server") เมื่อกดจบและส่ง"
    }
    func refresh() {
        do {
            try FileManager.default.createDirectory(at: CaptureOutbox.directory, withIntermediateDirectories: true)
            captures = try FileManager.default.contentsOfDirectory(at: CaptureOutbox.directory, includingPropertiesForKeys: [.creationDateKey])
                .filter { $0.pathExtension == "ndjson" && UUID(uuidString: $0.deletingPathExtension().lastPathComponent) != nil }
                .map { url in
                    let result = url.deletingPathExtension().appendingPathExtension("ply")
                    return PendingCapture(id: url.deletingPathExtension().lastPathComponent, url: url,
                                          date: (try? url.resourceValues(forKeys: [.creationDateKey]).creationDate) ?? .distantPast,
                                          result: FileManager.default.fileExists(atPath: result.path) ? result : nil)
                }.sorted { $0.date > $1.date }
        } catch { self.error = "Cannot read retained scans: \(error.localizedDescription)" }
    }

    func process(_ file: URL) async {
        guard !busy else { return }
        busy = true; error = nil
        defer { busy = false; refresh() }
        do {
            let base = try ProcessingEndpoint.validate(origin), secret = token
            let id = file.deletingPathExtension().lastPathComponent.lowercased()
            guard UUID(uuidString: id) != nil, file.standardizedFileURL.deletingLastPathComponent() == CaptureOutbox.directory.standardizedFileURL else { throw URLError(.badURL) }
            let endpoint = base.appendingPathComponent("v1/jobs/\(id)")
            let receiptFile = file.deletingPathExtension().appendingPathExtension("receipt.json")
            func request(_ url: URL) -> URLRequest {
                var request = URLRequest(url: url)
                request.setValue("Bearer \(secret)", forHTTPHeaderField: "Authorization")
                return request
            }
            if FileManager.default.fileExists(atPath: receiptFile.path) {
                let receipt = try JSONDecoder().decode(ProcessingReceipt.self, from: Data(contentsOf: receiptFile))
                guard receipt.origin == base.absoluteString, receipt.id == id else {
                    throw ProcessingFailure(message: "This scan belongs to the previously configured server. Restore that server address to retrieve it.")
                }
            } else {
                status = "กำลังส่งข้อมูลสแกน… เก็บต้นฉบับบน iPad ไว้จนกว่าจะได้ผลลัพธ์"
                var upload = request(endpoint); upload.httpMethod = "PUT"
                upload.setValue("application/x-ndjson", forHTTPHeaderField: "Content-Type")
                let size = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
                guard size > 0, size <= 64 * 1024 * 1024 else { throw ProcessingFailure(message: "Capture is empty or exceeds 64 MB.") }
                upload.setValue(String(size), forHTTPHeaderField: "Content-Length")
                let (data, response) = try await session.upload(for: upload, fromFile: file)
                try check(response)
                let job = try JSONDecoder().decode(ProcessingJob.self, from: data)
                guard job.id == id else { throw URLError(.badServerResponse) }
                try JSONEncoder().encode(ProcessingReceipt(origin: base.absoluteString, id: id)).write(to: receiptFile, options: .atomic)
            }
            for _ in 0..<120 {
                try Task.checkCancellation()
                let (data, response) = try await session.data(for: request(endpoint))
                try check(response)
                let job = try JSONDecoder().decode(ProcessingJob.self, from: data)
                guard job.id == id else { throw URLError(.badServerResponse) }
                if job.status == "failed" { throw ProcessingFailure(message: job.error ?? "Server processing failed. Original capture is retained.") }
                if job.status == "done" {
                    status = "กำลังรับไฟล์ Point Cloud…"
                    for ext in ["ply", "xyz"] {
                        let destination = file.deletingPathExtension().appendingPathExtension(ext)
                        if FileManager.default.fileExists(atPath: destination.path) { continue }
                        let (download, resultResponse) = try await session.download(for: request(endpoint.appendingPathComponent("result.\(ext)")))
                        try check(resultResponse)
                        let count = try download.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
                        guard count > 0, count <= 32 * 1024 * 1024 else { throw URLError(.dataLengthExceedsMaximum) }
                        try FileManager.default.moveItem(at: download, to: destination)
                    }
                    status = "เสร็จแล้ว — \(job.pointCount ?? 0) จุด • แชร์ไฟล์ PLY หรือ XYZ ได้"
                    return
                }
                guard ["queued", "processing"].contains(job.status) else { throw URLError(.badServerResponse) }
                status = job.status == "queued" ? "ส่งสำเร็จ — รอคิวประมวลผล" : "เซิร์ฟเวอร์กำลังสร้าง Point Cloud…"
                try await Task.sleep(for: .seconds(2))
            }
            status = "งานยังประมวลผลอยู่ — กดรับผล/ลองอีกครั้งภายหลัง"
        } catch {
            status = "ข้อมูลยังอยู่บน iPad — กลับมาลองอีกครั้งได้"
            self.error = error.localizedDescription
        }
    }
    private func check(_ response: URLResponse) throws {
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        guard (200...299).contains(http.statusCode) else {
            throw ProcessingFailure(message: "Processing server HTTP \(http.statusCode). Check the server address, access key and queue. Original scan retained.")
        }
    }
}

struct SimpleScanHome: View {
    @StateObject private var model = ProcessingModel()
    @State private var scanning = false
    @State private var settings = false
    @State private var oldLibrary = false
    @State private var origin = ""
    @State private var token = ""
    var body: some View {
        NavigationStack {
            List {
                Section {
                    Text("สแกนพื้นที่ → ส่งประมวลผล → รับ Point Cloud").font(.title2.bold())
                    Text("ข้อมูลความลึก สี และตำแหน่งกล้องจะส่งไปยังเซิร์ฟเวอร์ที่ตั้งค่าไว้เมื่อกด ‘จบและส่ง’ ไม่ส่งข้อมูลไปยังบริการอื่น").font(.footnote)
                    Button("เริ่มสแกน", systemImage: "viewfinder") { scanning = true }
                        .buttonStyle(.borderedProminent).disabled(model.busy || model.captures.count >= 20)
                    if !model.configured { Text("สแกนและเก็บต้นฉบับบน iPad ได้ก่อน ตั้งค่า HTTPS และกุญแจเข้าถึงเมื่อต้องการส่งประมวลผลเป็น Point Cloud").font(.caption) }
                    if model.captures.count >= 20 { Text("เก็บครบ 20 งานแล้ว กรุณาสำรองและให้ผู้ดูแลจัดพื้นที่ก่อนสแกนเพิ่ม ระบบไม่ได้ลบงานเก่า") }
                    Text(model.status)
                    if model.busy { ProgressView() }
                    Text("รุ่นทดสอบ • ต้องใช้ iPad ที่มี LiDAR • ยังไม่รับรองความแม่นยำหน้างาน").font(.caption).foregroundStyle(.secondary)
                }
                Section("งานสแกนที่เก็บไว้") {
                    if model.captures.isEmpty { Text("ยังไม่มีงานใหม่ งานเดิมยังอยู่ในคลังเดิม") }
                    ForEach(model.captures) { capture in
                        VStack(alignment: .leading, spacing: 8) {
                            Text(capture.date.formatted(date: .abbreviated, time: .shortened))
                            Text(String(capture.id.prefix(8))).font(.caption).foregroundStyle(.secondary)
                            if let result = capture.result {
                                ShareLink("แชร์ Point Cloud สี (PLY)", item: result)
                                let xyz = capture.url.deletingPathExtension().appendingPathExtension("xyz")
                                if FileManager.default.fileExists(atPath: xyz.path) { ShareLink("แชร์พิกัด (XYZ)", item: xyz) }
                            }
                            Button("ส่ง / รับผล / ลองอีกครั้ง") { Task { await model.process(capture.url) } }.disabled(!model.configured || model.busy)
                            ShareLink("สำรองข้อมูลสแกนต้นฉบับ", item: capture.url)
                        }
                    }
                }
                Section { Button("งานเดิม / เครื่องมือเพิ่มเติม") { oldLibrary = true }.disabled(model.busy) }
            }
            .navigationTitle("3117 Scan")
            .toolbar { Button("ตั้งค่าปลายทาง", systemImage: "gearshape") { origin = model.origin; token = model.token; settings = true }.disabled(model.busy) }
            .sheet(isPresented: $settings) {
                NavigationStack {
                    Form {
                        Text("ผู้ดูแลตั้งค่าครั้งเดียว ต้องเป็นเซิร์ฟเวอร์ที่ติดตั้ง 3117 Processing แล้ว ไม่ใช่ที่อยู่เว็บไซต์ทั่วไป")
                        TextField("https://processing.example.com", text: $origin).textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                        SecureField("Processing access key", text: $token).textInputAutocapitalization(.never).autocorrectionDisabled()
                        Text("กุญแจเก็บใน Keychain และส่งเฉพาะปลายทาง HTTPS ที่กำหนด ไม่มีเซิร์ฟเวอร์สาธารณะติดตั้งมาให้").font(.caption)
                    }.navigationTitle("ปลายทางประมวลผล")
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) { Button("ยกเลิก") { settings = false } }
                        ToolbarItem(placement: .confirmationAction) { Button("บันทึก") {
                            do { try model.configure(origin: origin, token: token); settings = false }
                            catch { model.error = "กรุณาตรวจ HTTPS URL และกุญแจเข้าถึง: \(error.localizedDescription)"; settings = false }
                        } }
                    }
                }
            }
            .fullScreenCover(isPresented: $scanning, onDismiss: { model.refresh() }) {
                SimpleCaptureView(canSend: model.configured) { file, send in
                    scanning = false
                    if send, let file { Task { await model.process(file) } }
                }
            }
            .sheet(isPresented: $oldLibrary) { DashboardView().toolbar { Button("กลับ") { oldLibrary = false } } }
            .alert("สถานะงานสแกน", isPresented: Binding(get: { model.error != nil }, set: { if !$0 { model.error = nil } })) {
                Button("ตกลง") { model.error = nil }
            } message: { Text(model.error ?? "") }
        }.tint(.orange)
    }
}

private struct SimpleCaptureView: View {
    let canSend: Bool
    let finished: (URL?, Bool) -> Void
    @Environment(\.scenePhase) private var phase
    @StateObject private var scan = ScanCoordinator(remoteRecording: true)
    @State private var busy = false
    @State private var error: String?
    var body: some View {
        NavigationStack {
            ZStack(alignment: .bottom) {
                ProcessingARView(view: scan.arView).ignoresSafeArea()
                VStack(spacing: 12) {
                    Text("เดินช้า ๆ ให้เห็นพื้นที่ต่อเนื่อง").font(.headline)
                    Text(scan.status).font(.caption)
                    Text(scan.trackingStatus).font(.caption)
                    Text("บันทึกแล้ว \(scan.depthFrameCount) เฟรม • \(scan.pointCount) ตัวอย่างความลึก")
                    HStack {
                        Button(scan.isScanning ? "พัก" : "สแกนต่อ") { if scan.isScanning { scan.pause() } else { scan.resume() } }
                        Button(canSend ? "จบและส่งประมวลผล" : "จบและเก็บบน iPad") { finish(send: canSend) }.buttonStyle(.borderedProminent).disabled(scan.depthFrameCount == 0)
                    }
                    Text(canSend ? "ข้อมูลบันทึกบน iPad ก่อนส่ง • หนึ่งงานไม่เกิน 300 เฟรม" : "ยังไม่ส่งข้อมูลออกจาก iPad • ตั้งค่าปลายทางภายหลังได้ • ไม่เกิน 300 เฟรม").font(.caption)
                    if busy { ProgressView("กำลังปิดไฟล์สแกน…") }
                }.padding().background(.ultraThinMaterial).disabled(busy)
            }.navigationTitle("สแกนพื้นที่").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("เก็บไว้ก่อน / กลับ") { finish(send: false) }.disabled(busy) }
            .interactiveDismissDisabled()
            .onAppear { scan.requestCameraAndStart() }
            .onDisappear { scan.close() }
            .onChange(of: phase) { _, value in if value != .active { scan.pause(reason: "App inactive. Return to the same area, then resume.") } }
            .onReceive(NotificationCenter.default.publisher(for: ProcessInfo.thermalStateDidChangeNotification)) { _ in scan.thermalStateChanged() }
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)) { _ in scan.memoryWarning() }
            .alert("บันทึกสแกน", isPresented: Binding(get: { error != nil }, set: { if !$0 { error = nil } })) {
                Button("ตกลง") { error = nil }
            } message: { Text(error ?? "") }
        }
    }
    private func finish(send: Bool) {
        guard !busy else { return }
        busy = true
        Task {
            do { let file = try await scan.finishRemoteCapture(); finished(file, send) }
            catch {
                if !send { finished(nil, false) }
                else { self.error = error.localizedDescription; busy = false }
            }
        }
    }
}

private struct ProcessingARView: UIViewRepresentable {
    let view: ARView
    func makeUIView(context: Context) -> ARView { view }
    func updateUIView(_ uiView: ARView, context: Context) { }
}
