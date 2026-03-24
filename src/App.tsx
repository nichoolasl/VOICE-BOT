/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import { GoogleGenAI, Modality, LiveServerMessage } from "@google/genai";
import { Mic, MicOff, Volume2, VolumeX, Sparkles, Music, Zap } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { SYSTEM_INSTRUCTION } from './constants';
import { floatTo16BitPCM, arrayBufferToBase64, base64ToArrayBuffer } from './lib/audio-utils';

const MODEL = "gemini-2.5-flash-native-audio-preview-12-2025";

export default function App() {
  const [isActive, setIsActive] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [status, setStatus] = useState<'idle' | 'connecting' | 'active' | 'error'>('idle');
  const [transcript, setTranscript] = useState<string>("");
  const [mayaSpeaking, setMayaSpeaking] = useState(false);
  const [volume, setVolume] = useState(0);
  const [hasApiKey, setHasApiKey] = useState(true);

  const audioContextRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const sessionRef = useRef<any>(null);
  const audioQueueRef = useRef<Int16Array[]>([]);
  const isPlayingRef = useRef(false);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const nextStartTimeRef = useRef<number>(0);

  useEffect(() => {
    // Check if API key is selected on mount
    const checkKey = async () => {
      if (window.aistudio?.hasSelectedApiKey) {
        const selected = await window.aistudio.hasSelectedApiKey();
        setHasApiKey(selected || !!process.env.GEMINI_API_KEY);
      }
    };
    checkKey();
  }, []);

  const handleOpenKeySelector = async () => {
    if (window.aistudio?.openSelectKey) {
      await window.aistudio.openSelectKey();
      setHasApiKey(true);
    }
  };

  // Initialize Audio Context
  const initAudio = async () => {
    if (!audioContextRef.current) {
      audioContextRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 16000 });
    }
    if (audioContextRef.current.state === 'suspended') {
      await audioContextRef.current.resume();
    }
  };

  // Play PCM audio chunks with smooth scheduling
  const playNextInQueue = useCallback(async () => {
    if (!audioContextRef.current || audioQueueRef.current.length === 0) {
      if (audioQueueRef.current.length === 0 && isPlayingRef.current) {
        // Check if we should stop the speaking animation
        setTimeout(() => {
          if (audioQueueRef.current.length === 0) setMayaSpeaking(false);
        }, 200);
      }
      return;
    }

    setMayaSpeaking(true);
    isPlayingRef.current = true;
    
    const chunk = audioQueueRef.current.shift()!;
    const audioBuffer = audioContextRef.current.createBuffer(1, chunk.length, 16000);
    const channelData = audioBuffer.getChannelData(0);
    for (let i = 0; i < chunk.length; i++) {
      channelData[i] = chunk[i] / 32768.0;
    }

    const source = audioContextRef.current.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(audioContextRef.current.destination);

    // Schedule playback for gapless sound
    const currentTime = audioContextRef.current.currentTime;
    if (nextStartTimeRef.current < currentTime) {
      nextStartTimeRef.current = currentTime + 0.05; 
    }

    source.start(nextStartTimeRef.current);
    nextStartTimeRef.current += audioBuffer.duration;

    source.onended = () => {
      if (audioQueueRef.current.length === 0) {
        isPlayingRef.current = false;
        setMayaSpeaking(false);
      }
      playNextInQueue();
    };
  }, []);

  const stopSession = useCallback(() => {
    setIsActive(false);
    setStatus('idle');
    setMayaSpeaking(false);
    setVolume(0);
    nextStartTimeRef.current = 0;
    
    if (processorRef.current) {
      processorRef.current.disconnect();
      processorRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach(track => track.stop());
      streamRef.current = null;
    }
    if (sessionRef.current) {
      sessionRef.current = null;
    }
    audioQueueRef.current = [];
    isPlayingRef.current = false;
  }, []);

  const startSession = async () => {
    try {
      setStatus('connecting');
      await initAudio();

      const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY! });
      
      const sessionPromise = ai.live.connect({
        model: MODEL,
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: "Zephyr" } },
          },
          systemInstruction: SYSTEM_INSTRUCTION,
        },
        callbacks: {
          onopen: () => {
            setStatus('active');
            setIsActive(true);
            startMic();
            // Trigger the initial greeting
            if (sessionRef.current) {
              sessionRef.current.sendRealtimeInput({
                text: "Please start the conversation with your greeting."
              });
            }
          },
          onmessage: async (message: LiveServerMessage) => {
            if (message.serverContent?.modelTurn?.parts) {
              for (const part of message.serverContent.modelTurn.parts) {
                if (part.inlineData) {
                  const audioData = base64ToArrayBuffer(part.inlineData.data);
                  audioQueueRef.current.push(new Int16Array(audioData));
                  playNextInQueue();
                }
              }
            }
            if (message.serverContent?.interrupted) {
              audioQueueRef.current = [];
              isPlayingRef.current = false;
              setMayaSpeaking(false);
            }
          },
          onclose: () => stopSession(),
          onerror: (e) => {
            console.error("Live API Error:", e);
            setStatus('error');
            stopSession();
          }
        }
      });

      sessionRef.current = await sessionPromise;

    } catch (err) {
      console.error("Failed to start session:", err);
      setStatus('error');
    }
  };

  const startMic = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      
      const source = audioContextRef.current!.createMediaStreamSource(stream);
      const analyser = audioContextRef.current!.createAnalyser();
      analyser.fftSize = 256;
      analyserRef.current = analyser;

      const processor = audioContextRef.current!.createScriptProcessor(4096, 1, 1);
      processorRef.current = processor;

      const dataArray = new Uint8Array(analyser.frequencyBinCount);
      
      processor.onaudioprocess = (e) => {
        if (isMuted) {
          setVolume(0);
          return;
        }
        
        const inputData = e.inputBuffer.getChannelData(0);
        
        // Calculate volume for the meter
        analyser.getByteFrequencyData(dataArray);
        const avg = dataArray.reduce((a, b) => a + b) / dataArray.length;
        setVolume(avg);

        const pcmData = floatTo16BitPCM(inputData);
        const base64Data = arrayBufferToBase64(pcmData);
        
        if (sessionRef.current) {
          sessionRef.current.sendRealtimeInput({
            audio: { data: base64Data, mimeType: 'audio/pcm;rate=16000' }
          });
        }
      };

      source.connect(analyser);
      analyser.connect(processor);
      processor.connect(audioContextRef.current!.destination);
    } catch (err) {
      console.error("Mic access denied:", err);
      setStatus('error');
      stopSession();
    }
  };

  const toggleMute = () => setIsMuted(!isMuted);

  return (
    <div className="min-h-screen flex flex-col festival-grid relative overflow-hidden">
      {/* Marquee Header */}
      <div className="bg-festival-black text-festival-yellow py-2 border-b-4 border-festival-black overflow-hidden whitespace-nowrap">
        <div className="animate-marquee">
          {[...Array(10)].map((_, i) => (
            <span key={i} className="text-2xl font-display uppercase mx-8 flex items-center gap-2">
              <Sparkles className="w-6 h-6" /> MAYA FESTIVAL 2026 <Zap className="w-6 h-6" /> NICHOLAS LOUBSER <Music className="w-6 h-6" />
            </span>
          ))}
        </div>
      </div>

      <main className="flex-1 flex flex-col items-center justify-center p-8 relative z-10">
        {/* Maya Avatar Area */}
        <div className="relative mb-12">
          <motion.div
            animate={mayaSpeaking ? {
              scale: [1, 1.1, 1],
              rotate: [0, 2, -2, 0],
            } : { scale: 1 }}
            transition={{ repeat: Infinity, duration: 0.5 }}
            className="w-64 h-64 rounded-full bg-festival-yellow border-8 border-festival-black flex items-center justify-center shadow-[12px_12px_0px_0px_rgba(26,26,26,1)]"
          >
            <div className="text-center">
              <span className="text-8xl">🇯🇲</span>
              <h2 className="font-display text-4xl mt-4 uppercase tracking-tighter">MAYA</h2>
            </div>
          </motion.div>
          
          {/* Decorative Elements */}
          <div className="absolute -top-4 -right-4 bg-festival-green p-3 border-4 border-festival-black rotate-12">
            <Sparkles className="w-8 h-8" />
          </div>
          <div className="absolute -bottom-4 -left-4 bg-festival-yellow p-3 border-4 border-festival-black -rotate-12">
            <Zap className="w-8 h-8" />
          </div>
        </div>

        {/* Interaction Controls */}
        <div className="flex flex-col items-center gap-8 max-w-md w-full">
          <div className="text-center">
            <h1 className="font-display text-6xl uppercase leading-none mb-4 tracking-tighter">
              {status === 'idle' ? "READY TO PARTY?" : status === 'connecting' ? "TUNING IN..." : "LIVE ON STAGE"}
            </h1>
            <p className="text-xl font-bold uppercase opacity-80">
              {status === 'active' ? "Maya is listening to your vibes" : "Talk to Nicholas's personal assistant"}
            </p>
          </div>

          <div className="flex flex-col items-center gap-4 w-full">
            <div className="flex flex-wrap justify-center items-center gap-6">
              {status === 'idle' || status === 'error' ? (
                <>
                  <button
                    onClick={startSession}
                    className="bg-festival-green text-festival-black font-display text-4xl px-12 py-6 border-4 border-festival-black shadow-[8px_8px_0px_0px_rgba(26,26,26,1)] hover:translate-x-1 hover:translate-y-1 hover:shadow-none transition-all uppercase"
                  >
                    START VIBING
                  </button>
                  <button
                    onClick={handleOpenKeySelector}
                    className="bg-festival-yellow text-festival-black font-display text-2xl px-6 py-4 border-4 border-festival-black shadow-[4px_4px_0px_0px_rgba(26,26,26,1)] hover:translate-x-1 hover:translate-y-1 hover:shadow-none transition-all uppercase"
                  >
                    SET API KEY
                  </button>
                </>
              ) : (
                <>
                  <button
                    onClick={toggleMute}
                    className={`p-6 border-4 border-festival-black shadow-[6px_6px_0px_0px_rgba(26,26,26,1)] transition-all ${isMuted ? 'bg-red-500' : 'bg-festival-yellow'}`}
                  >
                    {isMuted ? <MicOff className="w-10 h-10" /> : <Mic className="w-10 h-10" />}
                  </button>
                  <button
                    onClick={stopSession}
                    className="bg-festival-black text-festival-yellow font-display text-2xl px-8 py-6 border-4 border-festival-black shadow-[6px_6px_0px_0px_rgba(255,215,0,1)] hover:translate-x-1 hover:translate-y-1 hover:shadow-none transition-all uppercase"
                  >
                    STOP SHOW
                  </button>
                </>
              )}
            </div>

            {/* Volume Meter */}
            {status === 'active' && !isMuted && (
              <div className="w-full h-4 bg-festival-black border-2 border-festival-black rounded-full overflow-hidden">
                <motion.div 
                  className="h-full bg-festival-green"
                  animate={{ width: `${Math.min(100, (volume / 128) * 100)}%` }}
                  transition={{ type: 'spring', stiffness: 300, damping: 30 }}
                />
              </div>
            )}
          </div>

          {status === 'error' && (
            <div className="bg-red-500 text-white p-4 border-4 border-festival-black font-bold uppercase">
              Something went wrong with the sound system!
            </div>
          )}
        </div>
      </main>

      {/* Bottom Marquee */}
      <div className="bg-festival-green text-festival-black py-4 border-t-4 border-festival-black mt-auto">
        <div className="animate-marquee" style={{ animationDirection: 'reverse' }}>
          {[...Array(10)].map((_, i) => (
            <span key={i} className="text-xl font-bold uppercase mx-12">
              SPEAKING ENGLISH & FRENCH • JAMAICAN ACCENT • NICHOLAS LOUBSER • FASHION BUSINESS • ESMOD PARIS • 2026
            </span>
          ))}
        </div>
      </div>

      {/* Floating Background Shapes */}
      <div className="absolute top-20 left-10 w-32 h-32 bg-festival-yellow rounded-full opacity-20 blur-2xl animate-pulse" />
      <div className="absolute bottom-40 right-20 w-48 h-48 bg-festival-green rounded-full opacity-20 blur-3xl animate-pulse" />
    </div>
  );
}
