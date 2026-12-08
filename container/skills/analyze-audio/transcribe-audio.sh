#!/bin/sh
# transcribe-audio.sh <audio-file> [outdir]
# Transcribe a voice note / audio file (any format: ogg/opus, mp3, m4a, wav,
# aac…) to text. Prints where the transcript landed; the agent then reads it
# and acts on it.
#
# Language: auto-detected first. Auto-detection is weak on Gujarati, Hindi and
# mixed speech (Hinglish, Gujlish): it can pick the wrong language and return
# garbage for a perfectly clear note. So when the first result looks garbled it
# tries again with Gujarati, Hindi and English forced, and keeps the best. Set
# WHISPER_LANG=ta (etc.) to force one language and skip all that.
set -e
AUDIO="$1"
OUT="${2:-/tmp/audio-analysis}"
if [ -z "$AUDIO" ] || [ ! -f "$AUDIO" ]; then
  echo "usage: transcribe-audio.sh <audio-file> [outdir]" >&2
  exit 1
fi
mkdir -p "$OUT"
rm -f "$OUT"/transcript.txt "$OUT"/audio.wav "$OUT"/try-*.txt 2>/dev/null || true

# Convert to 16kHz mono PCM wav — whisper's expected input. ffmpeg decodes
# ogg/opus (WhatsApp voice notes), mp3, m4a, aac, wav, etc.
ffmpeg -hide_banner -loglevel error -y -i "$AUDIO" -ar 16000 -ac 1 -c:a pcm_s16le "$OUT/audio.wav"
DUR=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$OUT/audio.wav" 2>/dev/null | cut -d. -f1)
DUR=${DUR:-0}
MODEL="${WHISPER_MODEL:-/opt/whisper/ggml-small.bin}"

# run <lang> <name>: one transcription attempt into $OUT/try-<name>.txt
run() {
  whisper-cli -m "$MODEL" -f "$OUT/audio.wav" -l "$1" -t "$(nproc 2>/dev/null || echo 2)" -bs 1 -bo 1 -nf -otxt -np -of "$OUT/try-$2" 2>/dev/null || true
  [ -f "$OUT/try-$2.txt" ] || : > "$OUT/try-$2.txt"
}

# score <file>: higher is better; 0 = nothing usable. Distinct real words,
# with markers like [BLANK_AUDIO] / (music) dropped and heavy repetition (the
# usual sign of a wrong-language run) cut down.
score() {
  sed -e 's/\[[^]]*\]//g' -e 's/([^)]*)//g' "$1" | tr -s '[:space:]' '\n' | awk '
    length($0) > 0 { total++; seen[$0]++ }
    END {
      uniq = 0; for (w in seen) uniq++
      if (total == 0) { print 0; exit }
      ratio = uniq / total
      s = uniq; if (ratio < 0.35) s = int(s * ratio)
      print s
    }'
}

# looks_garbled <score>: too little for the length of the note (people speak ~2 words a second).
looks_garbled() {
  min=$((DUR / 2)); [ "$min" -lt 2 ] && min=2
  [ "$1" -lt "$min" ]
}

BEST=""
BEST_SCORE=0
BEST_LANG=""
try_lang() {
  run "$1" "$1"
  s=$(score "$OUT/try-$1.txt")
  if [ "$s" -gt "$BEST_SCORE" ]; then BEST="$OUT/try-$1.txt"; BEST_SCORE=$s; BEST_LANG=$1; fi
}

if [ -n "$WHISPER_LANG" ]; then
  try_lang "$WHISPER_LANG"
else
  try_lang auto
  if looks_garbled "$BEST_SCORE"; then
    for l in gu hi en; do
      try_lang "$l"
      looks_garbled "$BEST_SCORE" || break
    done
  fi
fi
rm -f "$OUT/audio.wav"

if [ -n "$BEST" ] && [ "$BEST_SCORE" -gt 0 ]; then
  cp "$BEST" "$OUT/transcript.txt"
  rm -f "$OUT"/try-*.txt
  QUALITY=clear
  looks_garbled "$BEST_SCORE" && QUALITY="unclear (tried auto, gu, hi, en)"
  echo "transcript: $OUT/transcript.txt (${DUR}s, $(wc -w < "$OUT/transcript.txt" | tr -d ' ') words, language: $BEST_LANG, quality: $QUALITY)"
else
  rm -f "$OUT"/try-*.txt
  echo "transcript: empty (no speech detected after trying auto, gu, hi, en)"
fi
