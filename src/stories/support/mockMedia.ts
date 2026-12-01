const audioBlobUrls = new Map<string, string>()
const pluginBlobUrls = new Map<string, string>()

function writeAscii(view: DataView, offset: number, text: string) {
  for (let index = 0; index < text.length; index += 1) {
    view.setUint8(offset + index, text.charCodeAt(index))
  }
}

/** Synthesize a clean, pleasant stereo WAV blob URL for audio previews & editor waveforms. */
export function getMockAudioUrl(key = 'default', durationSeconds = 12): string {
  const normalizedKey = `${key}:${durationSeconds}`
  const existing = audioBlobUrls.get(normalizedKey)
  if (existing) return existing

  const sampleRate = 22050
  const channels = 2
  const frames = Math.max(1, Math.round(sampleRate * durationSeconds))
  const dataSize = frames * channels * 2
  const buffer = new ArrayBuffer(44 + dataSize)
  const view = new DataView(buffer)

  writeAscii(view, 0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  writeAscii(view, 8, 'WAVEfmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, channels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * channels * 2, true)
  view.setUint16(32, channels * 2, true)
  view.setUint16(34, 16, true)
  writeAscii(view, 36, 'data')
  view.setUint32(40, dataSize, true)

  const lower = key.toLowerCase()
  const baseFreq = lower.includes('vocal')
    ? 440
    : lower.includes('drum')
      ? 146.83
      : lower.includes('bass')
        ? 110
        : 261.63

  for (let frame = 0; frame < frames; frame += 1) {
    const t = frame / sampleRate
    const env = Math.min(1, t * 4, Math.max(0, (durationSeconds - t) * 4))
    const pulse = 0.65 + 0.35 * Math.sin(t * Math.PI * 2)
    const sampleL = Math.sin(t * Math.PI * 2 * baseFreq) * 0.14 * env * pulse
    const sampleR = Math.sin(t * Math.PI * 2 * baseFreq * 1.25) * 0.12 * env * pulse
    const offset = 44 + frame * 4
    view.setInt16(offset, Math.round(sampleL * 32767), true)
    view.setInt16(offset + 2, Math.round(sampleR * 32767), true)
  }

  const url = URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }))
  audioBlobUrls.set(normalizedKey, url)
  return url
}

/** Synthesize deterministic stereo PCM Float32Array chunks for Editor preview chunk reader. */
export function getMockPreviewChunk(path: string, sampleRate = 48000, channels = 2, index = 0, totalDuration = 18): ArrayBuffer {
  const rate = Math.max(8000, Math.min(96000, Number(sampleRate) || 48000))
  const ch = channels === 1 ? 1 : 2
  const chunkIndex = Math.max(0, Number(index) || 0)
  const remaining = Math.max(0, Math.min(4, totalDuration - chunkIndex * 4))
  const frames = Math.round(remaining * rate)
  const pcm = new Float32Array(frames * ch)
  const lower = String(path || '').toLowerCase()
  const freq = lower.includes('vocal') ? 392 : lower.includes('bass') ? 110 : lower.includes('drum') ? 164.81 : 261.63

  for (let frame = 0; frame < frames; frame += 1) {
    const t = chunkIndex * 4 + frame / rate
    const val = Math.sin(t * Math.PI * 2 * freq) * 0.08 * (0.7 + 0.3 * Math.sin(t * 3.1))
    for (let c = 0; c < ch; c += 1) {
      pcm[frame * ch + c] = c === 0 ? val : val * 0.92
    }
  }
  return pcm.buffer
}

/** Generate a theme-reactive interactive sandboxed plugin tool HTML Blob URL for PluginViewHost. */
export function getMockPluginToolUrl(pluginKey: string, locale = 'zh-CN'): string {
  const cacheKey = `${pluginKey}::${locale}`
  const existing = pluginBlobUrls.get(cacheKey)
  if (existing) return existing

  const isEn = locale === 'en'
  const lower = pluginKey.toLowerCase()
  const toolKind = lower.includes('asr') || lower.includes('recognize')
    ? 'asr'
    : lower.includes('bpm') || lower.includes('analyz')
      ? 'analyze'
      : lower.includes('trim') || lower.includes('edit')
        ? 'edit'
        : 'convert'

  const copy = {
    convert: isEn
      ? { title: 'Audio Format Converter', badge: 'Convert', desc: 'Batch transcode separated stems to WAV, FLAC, MP3, or M4A with custom sample rate.', cta: 'Start Conversion', status: 'Ready — 2 files queued (44.1 kHz → 48 kHz FLAC)' }
      : { title: '音频格式转换', badge: '格式转换', desc: '将分离后的分轨批量转码为 WAV、FLAC、MP3 或 M4A，并支持自定义采样率与位深。', cta: '开始转换', status: '就绪 — 已选择 2 个文件（44.1 kHz → 48 kHz FLAC）' },
    analyze: isEn
      ? { title: 'BPM & Musical Key Analyzer', badge: 'Analyze', desc: 'Detect tempo, musical key, integrated LUFS loudness, and true peak headroom.', cta: 'Analyze Audio', status: 'Result: 124.0 BPM · F# Minor · -11.4 LUFS · -0.8 dBTP' }
      : { title: 'BPM 与调性分析', badge: '音频分析', desc: '自动识别曲速、调性、综合响度（LUFS）与真实峰值余量。', cta: '开始分析', status: '分析结果：124.0 BPM · F# 小调 · -11.4 LUFS · -0.8 dBTP' },
    asr: isEn
      ? { title: 'Lyrics & Speech Recognition (FunASR)', badge: 'Recognize', desc: 'Transcribe vocal stems into timestamped SRT / LRC lyrics using local ASR models.', cta: 'Transcribe Vocals', status: 'Model loaded: Paraformer-zh + VAD + Punctuation' }
      : { title: '人声歌词识别（FunASR）', badge: '语音识别', desc: '使用本地语音识别模型将人声分轨转写为带时间戳的 SRT / LRC 歌词文件。', cta: '开始识别', status: '已就绪：Paraformer-zh + VAD + 标点模型' },
    edit: isEn
      ? { title: 'Silence Trim & Loudness Normalize', badge: 'Edit', desc: 'Trim leading/trailing silence and normalize stems to target integrated loudness.', cta: 'Process Stems', status: 'Target loudness: -14.0 LUFS · Silence threshold: -48 dB' }
      : { title: '静音裁剪与响度归一化', badge: '音频处理', desc: '自动裁除首尾静音段，并将分轨响度规范至目标 LUFS 标准。', cta: '开始处理', status: '目标响度：-14.0 LUFS · 静音阈值：-48 dB' },
  }[toolKind]

  const html = `<!doctype html>
<html lang="${isEn ? 'en' : 'zh-CN'}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 20px 24px;
    font: 13px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif;
    background: var(--surface-1, #191c21);
    color: var(--on-surface, #c9cdd4);
  }
  .head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 14px; }
  .head h2 { margin: 0; font-size: 16px; color: var(--on-surface-heading, #e5e7eb); }
  .badge {
    font-size: 11px; padding: 2px 8px; border-radius: 999px;
    background: var(--primary-soft, rgba(124,158,217,0.16));
    color: var(--primary-strong, #b7ccee);
    border: 1px solid var(--primary-border, rgba(124,158,217,0.32));
  }
  .desc { margin: 0 0 16px; color: var(--on-surface-muted, #969da8); }
  .panel {
    display: grid; gap: 12px; padding: 14px; border-radius: 12px;
    border: 1px solid var(--outline, rgba(229,231,235,0.1));
    background: var(--surface-2, #23272e);
  }
  .row { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  label { display: grid; gap: 6px; font-size: 12px; color: var(--on-surface-muted, #969da8); }
  select, input {
    width: 100%; padding: 8px 10px; border-radius: 8px; font: inherit;
    border: 1px solid var(--outline-strong, rgba(229,231,235,0.16));
    background: var(--surface-1, #191c21); color: var(--on-surface, #c9cdd4);
  }
  .status {
    margin: 0; padding: 10px 12px; border-radius: 8px; font-size: 12px;
    background: var(--surface-1, #191c21); border: 1px dashed var(--outline-strong, rgba(229,231,235,0.16));
    color: var(--on-surface, #c9cdd4);
  }
  .actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
  button {
    padding: 8px 14px; border-radius: 10px; font: inherit; cursor: pointer;
    border: 1px solid transparent;
    background: var(--primary, #7c9ed9); color: #fff; font-weight: 500;
  }
  button.secondary {
    background: var(--surface-2, #23272e); color: var(--on-surface, #c9cdd4);
    border-color: var(--outline-strong, rgba(229,231,235,0.16));
  }
</style>
</head>
<body>
  <div class="head">
    <h2>${copy.title}</h2>
    <span class="badge">${copy.badge}</span>
  </div>
  <p class="desc">${copy.desc}</p>
  <div class="panel">
    <div class="row">
      <label>${isEn ? 'Input Track' : '输入音频'}<input value="D:/Studio/Output/Midnight_City/Vocals.wav" readonly /></label>
      <label>${isEn ? 'Preset' : '预设方案'}
        <select>
          <option>${isEn ? 'High Quality (48 kHz / 24-bit)' : '高质量（48 kHz / 24-bit）'}</option>
          <option>${isEn ? 'Standard (44.1 kHz / 16-bit)' : '标准质量（44.1 kHz / 16-bit）'}</option>
        </select>
      </label>
    </div>
    <p class="status" id="status">${copy.status}</p>
  </div>
  <div class="actions">
    <button class="secondary" id="reset">${isEn ? 'Reset' : '重置'}</button>
    <button id="run">${copy.cta}</button>
  </div>
  <script>
    const statusEl = document.getElementById('status');
    const initialText = statusEl.textContent;
    document.getElementById('run').onclick = () => {
      statusEl.textContent = ${JSON.stringify(isEn ? 'Completed successfully (mock preview)' : '处理完成（Storybook 交互预览）')};
    };
    document.getElementById('reset').onclick = () => { statusEl.textContent = initialText; };
    window.addEventListener('message', (event) => {
      if (event.source !== parent || !event.data) return;
      if (event.data.method === 'host.theme' && event.data.params) {
        const vars = event.data.params.cssVariables || {};
        for (const [k, v] of Object.entries(vars)) document.documentElement.style.setProperty(k, String(v));
        if (event.data.params.colorMode) document.documentElement.style.colorScheme = event.data.params.colorMode;
      }
    });
    parent.postMessage({ jsonrpc: '2.0', method: 'pymss.ready' }, '*');
    parent.postMessage({ jsonrpc: '2.0', method: 'pymss.resize', params: { height: 340 } }, '*');
  </script>
</body>
</html>`

  const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }))
  pluginBlobUrls.set(cacheKey, url)
  return url
}
