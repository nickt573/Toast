import { useState, useEffect, useRef } from "react";
import { logError } from "./logger";
import { IS_MOBILE } from "./platform";
import { holdAwake } from "./mobile/keepAwake";

// 16 kHz is plenty for voice and keeps the WAV and its IPC payload far smaller
const WAV_RATE = 16000;

// Turns mic audio into 16 kHz 16-bit samples chunk by chunk, so a long take never sits in memory whole
export function makeResampler(srcRate) {
    const step = Math.max(1, srcRate / WAV_RATE);
    // Where the next sample falls, counted from the start of the coming chunk
    let pos = 0;
    let last = 0;
    return {
        rate: srcRate / step,
        push(data) {
            const out = new Int16Array(Math.max(0, Math.ceil((data.length - 1 - pos) / step)));
            let n = 0;
            for (; pos < data.length - 1 && n < out.length; pos += step) {
                const j = Math.floor(pos);
                const a = j < 0 ? last : data[j];
                const s = Math.max(-1, Math.min(1, a + (data[j + 1] - a) * (pos - j)));
                out[n++] = s < 0 ? s * 0x8000 : s * 0x7fff;
            }
            pos -= data.length;
            last = data[data.length - 1];
            return n === out.length ? out : out.subarray(0, n);
        },
    };
}

function encodeWav(chunks, rate) {
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const buf = new ArrayBuffer(44 + total * 2);
    const v = new DataView(buf);
    const ws = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    ws(0, "RIFF"); v.setUint32(4, 36 + total * 2, true); ws(8, "WAVE");
    ws(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    ws(36, "data"); v.setUint32(40, total * 2, true);
    let at = 44;
    for (const c of chunks) for (let i = 0; i < c.length; i++, at += 2) v.setInt16(at, c[i], true);
    return new Uint8Array(buf);
}

// Recorded time as m:ss
export function fmtRecTime(secs) {
    return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
}

// MediaRecorder is deliberately not used, WebKitGTK advertises a type but emits zero bytes.
// save stores the WAV bytes and resolves to the stored path handed to onAudioChange
export function useAudioRecorder({ save, onAudioChange, onError }) {
    const [recording, setRecording] = useState(false);
    const [paused, setPaused] = useState(false);
    // Whole seconds of captured audio, so it holds still while paused
    const [elapsed, setElapsed] = useState(0);
    const samplesRef = useRef(0);
    const ctxRef = useRef(null);
    const nodesRef = useRef([]);
    const chunksRef = useRef([]);
    const pausedRef = useRef(false);
    const streamRef = useRef(null);
    const startingRef = useRef(false);
    const mountedRef = useRef(true);
    const recordingRef = useRef(false);
    const rateRef = useRef(44100);

    function teardown() {
        streamRef.current?.getTracks().forEach(t => t.stop());
        streamRef.current = null;
        nodesRef.current.forEach(n => { try { n.disconnect(); } catch { /* already gone */ } });
        nodesRef.current = [];
        ctxRef.current?.close().catch(() => {});
        ctxRef.current = null;
    }

    useEffect(() => {
        mountedRef.current = true;
        return () => { mountedRef.current = false; teardown(); };
    }, []);

    async function startRecording() {
        // A second click while the mic is still opening would leave the first stream running
        if (startingRef.current || recordingRef.current) return;
        startingRef.current = true;
        try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            // Gone while the mic was opening, so release it rather than record into nothing
            if (!mountedRef.current) { stream.getTracks().forEach(t => t.stop()); return; }
            streamRef.current = stream;
            const ctx = new AudioContext();
            ctxRef.current = ctx;
            const resampler = makeResampler(ctx.sampleRate);
            rateRef.current = Math.round(resampler.rate);
            if (ctx.state === "suspended") await ctx.resume().catch(() => {});
            const source = ctx.createMediaStreamSource(stream);
            const proc = ctx.createScriptProcessor(4096, 1, 1);
            // A zero-gain sink keeps the mic from echoing while the processor stays wired
            const sink = ctx.createGain();
            sink.gain.value = 0;
            chunksRef.current = [];
            pausedRef.current = false;
            samplesRef.current = 0;
            setElapsed(0);
            proc.onaudioprocess = (e) => {
                if (pausedRef.current) return;
                const data = e.inputBuffer.getChannelData(0);
                chunksRef.current.push(resampler.push(data));
                const before = Math.floor(samplesRef.current / ctx.sampleRate);
                samplesRef.current += data.length;
                const after = Math.floor(samplesRef.current / ctx.sampleRate);
                if (after !== before && mountedRef.current) setElapsed(after);
            };
            source.connect(proc);
            proc.connect(sink);
            sink.connect(ctx.destination);
            nodesRef.current = [source, proc, sink];
            recordingRef.current = true;
            setRecording(true);
            setPaused(false);
        } catch (e) {
            logError("microphone_access", e);
            teardown();
            onError?.("Couldn't start the microphone. Check that Toast is allowed to use it.");
        } finally {
            startingRef.current = false;
        }
    }

    function pauseRecording() { pausedRef.current = true; setPaused(true); }
    function resumeRecording() { pausedRef.current = false; setPaused(false); }

    // Resolves to the stored path, or null when nothing was captured or the save failed
    async function finish() {
        if (!recordingRef.current) return null;
        recordingRef.current = false;
        // The rate is kept from the start, since an unmount may have torn the context down already
        const rate = rateRef.current;
        teardown();
        if (mountedRef.current) { setRecording(false); setPaused(false); }
        const chunks = chunksRef.current;
        chunksRef.current = [];
        if (!chunks.some((c) => c.length > 0)) return null;
        try {
            return await save(encodeWav(chunks, rate));
        } catch (e) {
            logError("save_recording", e);
            onError?.("Couldn't save the recording.");
            return null;
        }
    }

    async function stopRecording() {
        const path = await finish();
        if (path) onAudioChange(path);
    }

    // Only clears the reference, since deleting from disk here broke Cancel, and the real
    // cleanup happens on save or when orphaned media is swept
    function deleteAudio() { onAudioChange(null); }

    // A call or the app going to the background cuts the mic, so the take saves instead of vanishing
    const stopRef = useRef(stopRecording);
    stopRef.current = stopRecording;
    useEffect(() => {
        if (!IS_MOBILE || !recording) return;
        const stop = () => stopRef.current();
        const onHide = () => { if (document.hidden) stop(); };
        const track = streamRef.current?.getAudioTracks()[0];
        document.addEventListener("visibilitychange", onHide);
        track?.addEventListener("ended", stop);
        return () => {
            document.removeEventListener("visibilitychange", onHide);
            track?.removeEventListener("ended", stop);
        };
    }, [recording]);

    useEffect(() => (IS_MOBILE && recording ? holdAwake() : undefined), [recording]);

    return { recording, paused, elapsed, startRecording, pauseRecording, resumeRecording, stopRecording, finish, deleteAudio, isRecording: () => recordingRef.current };
}
