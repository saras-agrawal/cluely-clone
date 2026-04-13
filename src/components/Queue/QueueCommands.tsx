import React, { useState, useEffect, useRef } from "react"
import { IoLogOutOutline } from "react-icons/io5"

interface QueueCommandsProps {
  onTooltipVisibilityChange: (visible: boolean, height: number) => void
  screenshots: Array<{ path: string; preview: string }>
  onChatToggle: () => void
  onChatOpen: () => void
  onSettingsToggle: () => void
  onVoiceAnswer: (transcript: string, answer: string) => void
  onLiveQuestion: (question: string) => Promise<void>
}

type RecordingSource = {
  label: "mixed" | "mic" | "system"
  recorder: MediaRecorder
  chunks: Blob[]
}

type ActiveRecording = {
  sources: RecordingSource[]
  streams: MediaStream[]
  audioContext?: AudioContext
}

type AudioCaptureSession = {
  micStream: MediaStream
  systemStream: MediaStream | null
  mixedStream: MediaStream
  streams: MediaStream[]
  sourceLabel: string
  audioContext?: AudioContext
}

type LiveQuestionSession = {
  active: boolean
  capture: AudioCaptureSession
}

const LIVE_CHUNK_MS = 3500
const QUESTION_STARTERS = [
  "what",
  "why",
  "how",
  "when",
  "where",
  "who",
  "which",
  "whose",
  "can",
  "could",
  "would",
  "should",
  "do",
  "does",
  "did",
  "is",
  "are",
  "am",
  "was",
  "were",
  "will",
  "have",
  "has",
  "had",
  "tell me",
  "explain",
  "describe"
]

const QueueCommands: React.FC<QueueCommandsProps> = ({
  onTooltipVisibilityChange,
  screenshots,
  onChatToggle,
  onChatOpen,
  onSettingsToggle,
  onVoiceAnswer,
  onLiveQuestion
}) => {
  const [isTooltipVisible, setIsTooltipVisible] = useState(false)
  const tooltipRef = useRef<HTMLDivElement>(null)
  const [isRecording, setIsRecording] = useState(false)
  const [isLiveAnswering, setIsLiveAnswering] = useState(false)
  const [audioResult, setAudioResult] = useState<string | null>(null)
  const activeRecording = useRef<ActiveRecording | null>(null)
  const liveSession = useRef<LiveQuestionSession | null>(null)
  const recentLiveQuestions = useRef<string[]>([])

  useEffect(() => {
    let tooltipHeight = 0
    if (tooltipRef.current && isTooltipVisible) {
      tooltipHeight = tooltipRef.current.offsetHeight + 10
    }
    onTooltipVisibilityChange(isTooltipVisible, tooltipHeight)
  }, [isTooltipVisible])

  const handleMouseEnter = () => {
    setIsTooltipVisible(true)
  }

  const handleMouseLeave = () => {
    setIsTooltipVisible(false)
  }

  const stopStream = (stream: MediaStream) => {
    stream.getTracks().forEach((track) => track.stop())
  }

  const getSystemAudioStream = async (): Promise<MediaStream | null> => {
    if (!navigator.mediaDevices.getDisplayMedia) {
      return null
    }

    const stream = await navigator.mediaDevices.getDisplayMedia({
      audio: true,
      video: true
    })

    if (stream.getAudioTracks().length === 0) {
      stopStream(stream)
      return null
    }

    return stream
  }

  const createMixedAudioStream = async (
    sourceStreams: MediaStream[]
  ): Promise<{ stream: MediaStream; audioContext?: AudioContext }> => {
    const audioStreams = sourceStreams.filter((stream) => stream.getAudioTracks().length > 0)

    if (audioStreams.length === 0) {
      throw new Error("No audio tracks were available to record.")
    }

    if (audioStreams.length === 1) {
      return { stream: new MediaStream(audioStreams[0].getAudioTracks()) }
    }

    const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext
    const audioContext = new AudioContextClass()
    const destination = audioContext.createMediaStreamDestination()

    audioStreams.forEach((stream) => {
      const audioOnlyStream = new MediaStream(stream.getAudioTracks())
      audioContext.createMediaStreamSource(audioOnlyStream).connect(destination)
    })

    await audioContext.resume()

    return { stream: destination.stream, audioContext }
  }

  const createAudioCaptureSession = async (): Promise<AudioCaptureSession> => {
    const micStream = await navigator.mediaDevices.getUserMedia({ audio: true })
    let systemStream: MediaStream | null = null
    let mixedStream: MediaStream | null = null
    let audioContext: AudioContext | undefined

    try {
      try {
        systemStream = await getSystemAudioStream()
      } catch (error) {
        console.warn("Could not capture system audio, using mic only:", error)
      }

      const mixedAudio = await createMixedAudioStream(
        [micStream, systemStream].filter((stream): stream is MediaStream => Boolean(stream))
      )
      mixedStream = mixedAudio.stream
      audioContext = mixedAudio.audioContext

      return {
        micStream,
        systemStream,
        mixedStream,
        streams: [micStream, systemStream, mixedStream].filter((stream): stream is MediaStream => Boolean(stream)),
        sourceLabel: systemStream ? "mic + system audio" : "mic only. System audio was not available",
        audioContext
      }
    } catch (error) {
      ;[micStream, systemStream, mixedStream].forEach((stream) => {
        if (stream) stopStream(stream)
      })
      await audioContext?.close()
      throw error
    }
  }

  const stopAudioCaptureSession = async (session: AudioCaptureSession) => {
    session.streams.forEach(stopStream)
    await session.audioContext?.close()
  }

  const createRecordingSource = (
    label: RecordingSource["label"],
    stream: MediaStream
  ): RecordingSource => {
    const source: RecordingSource = {
      label,
      recorder: new MediaRecorder(stream),
      chunks: []
    }

    source.recorder.ondataavailable = (event) => {
      if (event.data.size > 0) {
        source.chunks.push(event.data)
      }
    }

    return source
  }

  const stopRecordingSource = (source: RecordingSource): Promise<Blob> => {
    return new Promise((resolve) => {
      const buildBlob = () => {
        resolve(new Blob(source.chunks, { type: source.chunks[0]?.type || "audio/webm" }))
      }

      if (source.recorder.state === "inactive") {
        buildBlob()
        return
      }

      source.recorder.onstop = buildBlob
      source.recorder.stop()
    })
  }

  const blobToBase64 = (blob: Blob): Promise<string> => {
    return new Promise((resolve, reject) => {
      const reader = new FileReader()

      reader.onloadend = () => {
        resolve((reader.result as string).split(",")[1])
      }
      reader.onerror = () => reject(reader.error || new Error("Could not read audio recording."))
      reader.readAsDataURL(blob)
    })
  }

  const isNoSpeechError = (error: unknown) => {
    return String(error).toLowerCase().includes("no speech was detected")
  }

  const analyzeRecordedSources = async (
    blobsBySource: Array<{ label: RecordingSource["label"]; blob: Blob }>
  ) => {
    let lastError: unknown = null
    const readableLabels: Record<RecordingSource["label"], string> = {
      mixed: "mic + system",
      mic: "mic",
      system: "system audio"
    }

    for (const { label, blob } of blobsBySource) {
      if (blob.size === 0) continue

      try {
        setAudioResult(`Transcribing ${readableLabels[label]}...`)
        const base64Data = await blobToBase64(blob)
        const result = await window.electronAPI.analyzeAudioFromBase64(base64Data, blob.type)

        return {
          sourceLabel: readableLabels[label],
          result
        }
      } catch (error) {
        lastError = error

        if (!isNoSpeechError(error)) {
          throw error
        }
      }
    }

    throw lastError || new Error("No speech was detected in the recording.")
  }

  const normalizeQuestion = (question: string) => {
    return question.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim()
  }

  const extractQuestions = (transcript: string): string[] => {
    const cleanTranscript = transcript.replace(/\s+/g, " ").trim()

    if (!cleanTranscript) {
      return []
    }

    const sentenceCandidates = cleanTranscript
      .split(/(?<=[?.!])\s+/)
      .map((sentence) => sentence.trim())
      .filter(Boolean)

    const candidates = sentenceCandidates.length > 0 ? sentenceCandidates : [cleanTranscript]

    return candidates.filter((candidate) => {
      const normalized = normalizeQuestion(candidate)
      const withoutFiller = normalized.replace(/^(so|okay|ok|now|um|uh|and|then)\s+/, "")

      if (!withoutFiller || withoutFiller.split(" ").length < 3) {
        return false
      }

      return candidate.includes("?") || QUESTION_STARTERS.some((starter) => withoutFiller.startsWith(`${starter} `))
    })
  }

  const rememberLiveQuestion = (question: string) => {
    const normalized = normalizeQuestion(question)

    if (!normalized) {
      return false
    }

    if (recentLiveQuestions.current.includes(normalized)) {
      return false
    }

    recentLiveQuestions.current = [...recentLiveQuestions.current.slice(-8), normalized]
    return true
  }

  const recordLiveChunk = async (capture: AudioCaptureSession) => {
    const sources = [
      createRecordingSource("mixed", capture.mixedStream),
      ...(capture.systemStream ? [createRecordingSource("system", new MediaStream(capture.systemStream.getAudioTracks()))] : []),
      createRecordingSource("mic", new MediaStream(capture.micStream.getAudioTracks()))
    ]

    sources.forEach((source) => source.recorder.start())
    await new Promise((resolve) => setTimeout(resolve, LIVE_CHUNK_MS))

    return Promise.all(
      sources.map(async (source) => ({
        label: source.label,
        blob: await stopRecordingSource(source)
      }))
    )
  }

  const transcribeLiveSources = async (
    blobsBySource: Array<{ label: RecordingSource["label"]; blob: Blob }>
  ) => {
    const readableLabels: Record<RecordingSource["label"], string> = {
      mixed: "mic + system",
      mic: "mic",
      system: "system audio"
    }

    for (const { label, blob } of blobsBySource) {
      if (blob.size === 0) continue

      try {
        const base64Data = await blobToBase64(blob)
        const result = await window.electronAPI.transcribeAudioFromBase64(base64Data, blob.type)
        const transcript = result.transcript.trim()

        if (transcript) {
          return { sourceLabel: readableLabels[label], transcript }
        }
      } catch (error) {
        if (!isNoSpeechError(error)) {
          console.warn("Live transcription failed:", error)
        }
      }
    }

    return null
  }

  const runLiveQuestionLoop = async (session: LiveQuestionSession) => {
    try {
      while (session.active) {
        try {
          const blobs = await recordLiveChunk(session.capture)

          if (!session.active) {
            break
          }

          const transcription = await transcribeLiveSources(blobs)

          if (!transcription) {
            setAudioResult(`Live Q&A listening (${session.capture.sourceLabel})...`)
            continue
          }

          setAudioResult(`Live heard from ${transcription.sourceLabel}: ${transcription.transcript}`)

          const questions = extractQuestions(transcription.transcript)
            .filter((question) => rememberLiveQuestion(question))

          for (const question of questions) {
            void onLiveQuestion(question)
          }
        } catch (error) {
          console.warn("Live Q&A loop failed:", error)
          setAudioResult("Live Q&A chunk failed: " + String(error))
        }
      }
    } finally {
      await stopAudioCaptureSession(session.capture)

      if (liveSession.current === session) {
        liveSession.current = null
        setIsLiveAnswering(false)
        setAudioResult("Live Q&A stopped.")
      }
    }
  }

  const handleRecordClick = async () => {
    if (!isRecording) {
      let capture: AudioCaptureSession | null = null

      try {
        if (isLiveAnswering) {
          if (liveSession.current) {
            liveSession.current.active = false
          }
          setIsLiveAnswering(false)
        }

        capture = await createAudioCaptureSession()
        const sources = [
          createRecordingSource("mixed", capture.mixedStream),
          createRecordingSource("mic", new MediaStream(capture.micStream.getAudioTracks())),
          ...(capture.systemStream ? [createRecordingSource("system", new MediaStream(capture.systemStream.getAudioTracks()))] : [])
        ]

        activeRecording.current = {
          sources,
          streams: capture.streams,
          audioContext: capture.audioContext
        }
        setAudioResult(`Recording ${capture.sourceLabel}...`)
        sources.forEach((source) => source.recorder.start())
        setIsRecording(true)
      } catch (err) {
        if (capture) {
          await stopAudioCaptureSession(capture)
        }
        activeRecording.current = null
        setAudioResult("Could not start recording: " + String(err))
      }
    } else {
      const recording = activeRecording.current

      if (!recording) {
        setIsRecording(false)
        return
      }

      setIsRecording(false)
      setAudioResult("Preparing recording...")

      try {
        const blobs = await Promise.all(
          recording.sources.map(async (source) => ({
            label: source.label,
            blob: await stopRecordingSource(source)
          }))
        )

        recording.streams.forEach(stopStream)
        await recording.audioContext?.close()
        activeRecording.current = null

        if (blobs.every(({ blob }) => blob.size === 0)) {
          setAudioResult("No audio was recorded. Try again.")
          return
        }

        const { sourceLabel, result } = await analyzeRecordedSources(blobs)
        const transcript = result.transcript || "Voice question"

        setAudioResult(`Heard from ${sourceLabel}: ${transcript}`)
        onVoiceAnswer(transcript, result.text)
      } catch (err) {
        recording.streams.forEach(stopStream)
        await recording.audioContext?.close()
        activeRecording.current = null
        setAudioResult("Voice answer failed: " + String(err))
      }
    }
  }

  const handleLiveQuestionClick = async () => {
    if (!isLiveAnswering) {
      try {
        if (isRecording) {
          setAudioResult("Stop the current recording before starting Live Q&A.")
          return
        }

        const capture = await createAudioCaptureSession()
        const session: LiveQuestionSession = { active: true, capture }

        recentLiveQuestions.current = []
        liveSession.current = session
        setIsLiveAnswering(true)
        setAudioResult(`Live Q&A listening (${capture.sourceLabel})...`)
        onChatOpen()
        runLiveQuestionLoop(session)
      } catch (error) {
        setIsLiveAnswering(false)
        liveSession.current = null
        setAudioResult("Could not start Live Q&A: " + String(error))
      }
    } else if (liveSession.current) {
      liveSession.current.active = false
      setIsLiveAnswering(false)
      setAudioResult("Stopping Live Q&A...")
    }
  }

  return (
    <div className="w-fit">
      <div className="text-xs text-white/90 liquid-glass-bar py-1 px-4 flex items-center justify-center gap-4 draggable-area">
        {/* Show/Hide */}
        <div className="flex items-center gap-2">
          <span className="text-[11px] leading-none">Show/Hide</span>
          <div className="flex gap-1">
            <button className="bg-white/10 hover:bg-white/20 transition-colors rounded-md px-1.5 py-1 text-[11px] leading-none text-white/70">
              ⌘
            </button>
            <button className="bg-white/10 hover:bg-white/20 transition-colors rounded-md px-1.5 py-1 text-[11px] leading-none text-white/70">
              B
            </button>
          </div>
        </div>

        {/* Screenshot */}
        {/* Removed screenshot button from main bar for seamless screenshot-to-LLM UX */}

        {/* Solve Command */}
        {screenshots.length > 0 && (
          <div className="flex items-center gap-2">
            <span className="text-[11px] leading-none">Solve</span>
            <div className="flex gap-1">
              <button className="bg-white/10 hover:bg-white/20 transition-colors rounded-md px-1.5 py-1 text-[11px] leading-none text-white/70">
                ⌘
              </button>
              <button className="bg-white/10 hover:bg-white/20 transition-colors rounded-md px-1.5 py-1 text-[11px] leading-none text-white/70">
                ↵
              </button>
            </div>
          </div>
        )}

        {/* Voice Recording Button */}
        <div className="flex items-center gap-2">
          <button
            className={`bg-white/10 hover:bg-white/20 transition-colors rounded-md px-2 py-1 text-[11px] leading-none text-white/70 flex items-center gap-1 ${isRecording ? 'bg-red-500/70 hover:bg-red-500/90' : ''}`}
            onClick={handleRecordClick}
            type="button"
          >
            {isRecording ? (
              <span className="animate-pulse">● Stop Recording</span>
            ) : (
              <span>🎤 Record Voice</span>
            )}
          </button>
        </div>

        {/* Live Question Answering Button */}
        <div className="flex items-center gap-2">
          <button
            className={`bg-white/10 hover:bg-white/20 transition-colors rounded-md px-2 py-1 text-[11px] leading-none text-white/70 flex items-center gap-1 ${isLiveAnswering ? 'bg-emerald-500/70 hover:bg-emerald-500/90 text-white' : ''}`}
            onClick={handleLiveQuestionClick}
            type="button"
          >
            {isLiveAnswering ? (
              <span className="animate-pulse">● Stop Live Q&A</span>
            ) : (
              <span>Live Q&A</span>
            )}
          </button>
        </div>

        {/* Chat Button */}
        <div className="flex items-center gap-2">
          <button
            className="bg-white/10 hover:bg-white/20 transition-colors rounded-md px-2 py-1 text-[11px] leading-none text-white/70 flex items-center gap-1"
            onClick={onChatToggle}
            type="button"
          >
            💬 Chat
          </button>
        </div>

        {/* Settings Button */}
        <div className="flex items-center gap-2">
          <button
            className="bg-white/10 hover:bg-white/20 transition-colors rounded-md px-2 py-1 text-[11px] leading-none text-white/70 flex items-center gap-1"
            onClick={onSettingsToggle}
            type="button"
          >
            ⚙️ Models
          </button>
        </div>

        {/* Add this button in the main button row, before the separator and sign out */}
        {/* Remove the Chat button */}

        {/* Question mark with tooltip */}
        <div
          className="relative inline-block"
          onMouseEnter={handleMouseEnter}
          onMouseLeave={handleMouseLeave}
        >
          <div className="w-6 h-6 rounded-full bg-white/10 hover:bg-white/20 backdrop-blur-sm transition-colors flex items-center justify-center cursor-help z-10">
            <span className="text-xs text-white/70">?</span>
          </div>

          {/* Tooltip Content */}
          {isTooltipVisible && (
            <div
              ref={tooltipRef}
              className="absolute top-full right-0 mt-2 w-80"
            >
              <div className="p-3 text-xs bg-black/80 backdrop-blur-md rounded-lg border border-white/10 text-white/90 shadow-lg">
                <div className="space-y-4">
                  <h3 className="font-medium truncate">Keyboard Shortcuts</h3>
                  <div className="space-y-3">
                    {/* Toggle Command */}
                    <div className="space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="truncate">Toggle Window</span>
                        <div className="flex gap-1 flex-shrink-0">
                          <span className="bg-white/10 px-1.5 py-0.5 rounded text-[10px] leading-none">
                            ⌘
                          </span>
                          <span className="bg-white/10 px-1.5 py-0.5 rounded text-[10px] leading-none">
                            B
                          </span>
                        </div>
                      </div>
                      <p className="text-[10px] leading-relaxed text-white/70 truncate">
                        Show or hide this window.
                      </p>
                    </div>
                    {/* Screenshot Command */}
                    <div className="space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="truncate">Take Screenshot</span>
                        <div className="flex gap-1 flex-shrink-0">
                          <span className="bg-white/10 px-1.5 py-0.5 rounded text-[10px] leading-none">
                            ⌘
                          </span>
                          <span className="bg-white/10 px-1.5 py-0.5 rounded text-[10px] leading-none">
                            H
                          </span>
                        </div>
                      </div>
                      <p className="text-[10px] leading-relaxed text-white/70 truncate">
                        Take a screenshot of the problem description. The tool
                        will extract and analyze the problem. The 5 latest
                        screenshots are saved.
                      </p>
                    </div>

                    {/* Solve Command */}
                    <div className="space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="truncate">Solve Problem</span>
                        <div className="flex gap-1 flex-shrink-0">
                          <span className="bg-white/10 px-1.5 py-0.5 rounded text-[10px] leading-none">
                            ⌘
                          </span>
                          <span className="bg-white/10 px-1.5 py-0.5 rounded text-[10px] leading-none">
                            ↵
                          </span>
                        </div>
                      </div>
                      <p className="text-[10px] leading-relaxed text-white/70 truncate">
                        Generate a solution based on the current problem.
                      </p>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Separator */}
        <div className="mx-2 h-4 w-px bg-white/20" />

        {/* Sign Out Button - Moved to end */}
        <button
          className="text-red-500/70 hover:text-red-500/90 transition-colors hover:cursor-pointer"
          title="Sign Out"
          onClick={() => window.electronAPI.quitApp()}
        >
          <IoLogOutOutline className="w-4 h-4" />
        </button>
      </div>
      {/* Audio Result Display */}
      {audioResult && (
        <div className="mt-2 p-2 bg-white/10 rounded text-white text-xs max-w-md">
          <span className="font-semibold">Audio Result:</span> {audioResult}
        </div>
      )}
      {/* Chat Dialog Overlay */}
      {/* Remove the Dialog component */}
    </div>
  )
}

export default QueueCommands
