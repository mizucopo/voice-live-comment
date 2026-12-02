import AVFoundation
import Foundation
import Speech

typealias Report = @convention(c) (UnsafeMutableRawPointer, Int32, UnsafePointer<CChar>, Double, Double) -> Void
typealias Release = @convention(c) (UnsafeMutableRawPointer) -> Void

// Values are shared with the Rust callbacks in apple_speech.rs.
private enum Event: Int32 {
    case unsupported, downloadRequired, downloading, modelReady, downloadFailed
    case ready, final, error, stopped
}

// Rust transfers ownership of the callback context. Callers may report from any Swift task.
private final class Listener: @unchecked Sendable {
    private let context: UnsafeMutableRawPointer
    private let report: Report
    private let release: Release

    init(_ context: UnsafeMutableRawPointer, _ report: Report, _ release: Release) {
        self.context = context
        self.report = report
        self.release = release
    }

    deinit { release(context) }

    func send(_ kind: Event, _ text: String = "", from: Double = 0, to: Double = 0) {
        text.withCString { report(context, kind.rawValue, $0, from, to) }
    }
}

@available(macOS 26, *)
private enum AppleSpeechError: LocalizedError {
    case device, locale, model, format, ended

    var errorDescription: String? {
        switch self {
        case .device: "この Mac は Apple（ローカル）の音声認識に対応していません。"
        case .locale: "この Mac では Apple（ローカル）の日本語モデルを利用できません。"
        case .model: "日本語モデルをダウンロードしてください。"
        case .format: "Apple（ローカル）でマイクの音声形式を処理できません。"
        case .ended: "Apple（ローカル）の音声認識が終了しました。"
        }
    }
}

@available(macOS 26, *)
private func japaneseTranscriber() async throws -> (Locale, SpeechTranscriber) {
    guard SpeechTranscriber.isAvailable else { throw AppleSpeechError.device }
    guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: "ja-JP"))
    else { throw AppleSpeechError.locale }
    return (locale, SpeechTranscriber(locale: locale, preset: .progressiveTranscription))
}

@available(macOS 26, *)
private func modelStatus(_ locale: Locale, _ transcriber: SpeechTranscriber) async -> AssetInventory.Status {
    if await SpeechTranscriber.installedLocales.contains(locale) { return .installed }
    return await AssetInventory.status(forModules: [transcriber])
}

@_cdecl("vlc_apple_model")
func appleModel(_ install: Bool, _ context: UnsafeMutableRawPointer, _ report: Report, _ release: Release) {
    let listener = Listener(context, report, release)
    guard #available(macOS 26, *) else {
        listener.send(.unsupported, "Apple（ローカル）には macOS 26 以降が必要です。")
        return
    }
    Task.detached {
        let locale: Locale
        let transcriber: SpeechTranscriber
        do {
            (locale, transcriber) = try await japaneseTranscriber()
        } catch {
            listener.send(.unsupported, error.localizedDescription)
            return
        }
        var status = await modelStatus(locale, transcriber)
        if install && status == .supported {
            do {
                if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
                    try await request.downloadAndInstall()
                }
                status = await modelStatus(locale, transcriber)
                if status == .supported {
                    listener.send(.downloadFailed)
                    return
                }
            } catch {
                listener.send(.downloadFailed)
                return
            }
        }
        switch status {
        case .unsupported: listener.send(.unsupported, AppleSpeechError.locale.localizedDescription)
        case .supported: listener.send(.downloadRequired)
        case .downloading: listener.send(.downloading)
        case .installed: listener.send(.modelReady)
        @unknown default: listener.send(.unsupported, AppleSpeechError.locale.localizedDescription)
        }
    }
}

// Owns the format converter and timeline for one sequential input sequence.
@available(macOS 26, *)
private final class AudioInput: @unchecked Sendable {
    static let sampleRate: Int32 = 16_000

    let source: AVAudioFormat
    let target: AVAudioFormat
    private let converter: AVAudioConverter?
    private var offset: Int64 = 0

    init(source: AVAudioFormat, target: AVAudioFormat) throws {
        self.source = source
        self.target = target
        if source == target {
            converter = nil
        } else if let converter = AVAudioConverter(from: source, to: target) {
            converter.primeMethod = .none
            self.converter = converter
        } else {
            throw AppleSpeechError.format
        }
    }

    func convert(_ samples: [Int16]) throws -> AnalyzerInput {
        guard let pcm = AVAudioPCMBuffer(pcmFormat: source, frameCapacity: AVAudioFrameCount(samples.count)),
              let destination = pcm.int16ChannelData?[0]
        else { throw AppleSpeechError.format }
        pcm.frameLength = pcm.frameCapacity
        samples.withUnsafeBufferPointer {
            if let start = $0.baseAddress { destination.update(from: start, count: $0.count) }
        }

        let buffer: AVAudioPCMBuffer
        if let converter {
            let capacity = ceil(Double(samples.count) * target.sampleRate / source.sampleRate)
            guard let output = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: AVAudioFrameCount(capacity))
            else { throw AppleSpeechError.format }
            // AVAudioConverter reads synchronously. Supply each input buffer exactly once.
            let input = UncheckedAudioBuffer(pcm)
            var failure: NSError?
            let status = converter.convert(to: output, error: &failure) { _, state in
                input.read(state)
            }
            guard status != .error, output.frameLength > 0 else { throw AppleSpeechError.format }
            buffer = output
        } else {
            buffer = pcm
        }
        let start = CMTime(value: offset, timescale: Self.sampleRate)
        offset += Int64(samples.count)
        return AnalyzerInput(buffer: buffer, bufferStartTime: start)
    }
}

private final class UncheckedAudioBuffer: @unchecked Sendable {
    private var buffer: AVAudioPCMBuffer?

    init(_ buffer: AVAudioPCMBuffer) { self.buffer = buffer }

    func read(_ state: UnsafeMutablePointer<AVAudioConverterInputStatus>) -> AVAudioBuffer? {
        let next = buffer
        buffer = nil
        state.pointee = next == nil ? .noDataNow : .haveData
        return next
    }
}

@available(macOS 26, *)
private func recognize(_ frames: AsyncStream<[Int16]>, _ listener: Listener) async throws {
    let (locale, transcriber) = try await japaneseTranscriber()
    guard await modelStatus(locale, transcriber) == .installed else { throw AppleSpeechError.model }
    guard let source = AVAudioFormat(
        commonFormat: .pcmFormatInt16, sampleRate: Double(AudioInput.sampleRate), channels: 1, interleaved: true
    ), let target = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber], considering: source)
    else { throw AppleSpeechError.format }
    let audio = try AudioInput(source: source, target: target)
    try Task.checkCancellation()
    let analyzer = SpeechAnalyzer(modules: [transcriber])
    do {
        try await analyzer.prepareToAnalyze(in: target)
        try Task.checkCancellation()
    } catch {
        await analyzer.cancelAndFinishNow()
        throw error
    }
    listener.send(.ready)
    try await withThrowingTaskGroup(of: Void.self) { group in
        group.addTask {
            _ = try await analyzer.analyzeSequence(frames.map { try audio.convert($0) })
        }
        group.addTask {
            for try await result in transcriber.results where result.isFinal {
                try Task.checkCancellation()
                listener.send(.final, String(result.text.characters),
                              from: result.range.start.seconds, to: result.range.end.seconds)
            }
        }
        let outcome = await group.nextResult()
        group.cancelAll()
        await analyzer.cancelAndFinishNow()
        try outcome?.get()
    }
    try Task.checkCancellation()
    throw AppleSpeechError.ended
}

@available(macOS 26, *)
private final class Session {
    let input: AsyncStream<[Int16]>.Continuation
    let task: Task<Void, Never>

    init(_ listener: Listener) {
        let (frames, input) = AsyncStream.makeStream(of: [Int16].self, bufferingPolicy: .bufferingOldest(24))
        self.input = input
        self.task = Task.detached {
            do {
                try await recognize(frames, listener)
            } catch {
                if !Task.isCancelled { listener.send(.error, error.localizedDescription) }
            }
        }
    }

    deinit { cancel() }

    func cancel() {
        task.cancel()
        input.finish()
    }
}

@_cdecl("vlc_apple_start")
func appleStart(_ context: UnsafeMutableRawPointer, _ report: Report, _ release: Release)
    -> UnsafeMutableRawPointer?
{
    let listener = Listener(context, report, release)
    guard #available(macOS 26, *) else { return nil }
    return Unmanaged.passRetained(Session(listener)).toOpaque()
}

@_cdecl("vlc_apple_feed")
func appleFeed(_ handle: UnsafeMutableRawPointer, _ samples: UnsafePointer<Int16>, _ count: Int) -> Bool {
    guard #available(macOS 26, *) else { return false }
    let session = Unmanaged<Session>.fromOpaque(handle).takeUnretainedValue()
    if case .enqueued = session.input.yield(Array(UnsafeBufferPointer(start: samples, count: count))) {
        return true
    }
    return false
}

@_cdecl("vlc_apple_stop")
func appleStop(_ handle: UnsafeMutableRawPointer, _ context: UnsafeMutableRawPointer?, _ report: Report?,
               _ release: Release?) {
    guard #available(macOS 26, *) else { return }
    let session = Unmanaged<Session>.fromOpaque(handle).takeRetainedValue()
    session.cancel()
    if let context, let report, let release {
        let listener = Listener(context, report, release)
        let task = session.task
        Task.detached {
            await task.value
            listener.send(.stopped)
        }
    }
}
