/**
 * Shared implementation of the `mimo-video` DSH plugin bundle.
 *
 * The bundle links this file into the profile from the workspace, outside any
 * `node_modules` tree, so it cannot import Harness packages by name. The thin
 * entry point resolves the Host's `@deepseek-ai/dsh-tools` and
 * `@deepseek-ai/schemastery` from the DSH installation and hands them here
 * through {@link bind}, which also builds the exported {@link Config}.
 * @module @vainhappy/dsh-mimo-video
 */

import { readFile, stat } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'

import { loadShared } from './shared.js'

/**
 * MiMo rejects a base64 data URL whose encoded string exceeds this size.
 *
 * Base64 encodes three bytes into four characters, so the string is 4/3 the
 * file size: a 50 MB (decimal) encoded string carries at most 37.5 MB of
 * original video. The plugin's own default cap sits below that on purpose, so
 * an ordinary "about 35 MB" file is not re-encoded only to be refused.
 */
const MIMO_MAX_BASE64_BYTES = 50 * 1000 * 1000

/** Largest original file whose base64 encoding still fits {@link MIMO_MAX_BASE64_BYTES}. */
const MIMO_MAX_EMBEDDED_BYTES = Math.floor(MIMO_MAX_BASE64_BYTES / 4) * 3

/**
 * Media MIME types by file extension.
 *
 * Video: MP4, MOV, AVI, WMV (MiMo video-understanding docs).
 * Audio: MP3, WAV, FLAC, M4A, OGG (MiMo audio-understanding docs).
 * Image: JPEG, PNG, GIF, WebP, BMP (MiMo image-understanding docs).
 * The media kind determines the request content block type.
 */
const MEDIA_MIME = {
  // Video
  '.mp4': { mime: 'video/mp4', kind: 'video' },
  '.m4v': { mime: 'video/mp4', kind: 'video' },
  '.mov': { mime: 'video/quicktime', kind: 'video' },
  '.avi': { mime: 'video/x-msvideo', kind: 'video' },
  '.wmv': { mime: 'video/x-ms-wmv', kind: 'video' },
  // Audio
  '.mp3': { mime: 'audio/mpeg', kind: 'audio' },
  '.wav': { mime: 'audio/wav', kind: 'audio' },
  '.flac': { mime: 'audio/flac', kind: 'audio' },
  '.m4a': { mime: 'audio/mp4', kind: 'audio' },
  '.ogg': { mime: 'audio/ogg', kind: 'audio' },
  // Image
  '.jpg': { mime: 'image/jpeg', kind: 'image' },
  '.jpeg': { mime: 'image/jpeg', kind: 'image' },
  '.png': { mime: 'image/png', kind: 'image' },
  '.gif': { mime: 'image/gif', kind: 'image' },
  '.webp': { mime: 'image/webp', kind: 'image' },
  '.bmp': { mime: 'image/bmp', kind: 'image' },
}

/** Backward-compatible alias for tests that reference VIDEO_MIME. */
const VIDEO_MIME = Object.fromEntries(
  Object.entries(MEDIA_MIME).filter(([, v]) => v.kind === 'video').map(([k, v]) => [k, v.mime]),
)

/** Tool-definition helper supplied by the Host. */
let defineToolForHost

/**
 * Hand the Host's `defineTool` to this module.
 * @param toolKit - the `@deepseek-ai/dsh-tools` module namespace.
 */
export function bind(toolKit) {
  defineToolForHost = toolKit?.defineTool
}

/** The tool's own failure vocabulary, surfaced to the model through `error.code`. */
class MimoVideoError extends Error {
  /**
   * @param message - actionable text describing what failed and what to do next.
   * @param code - stable failure code.
   */
  constructor(message, code) {
    super(message)
    this.name = 'MimoVideoError'
    this.code = code
  }
}

/** Reasonable upper bound for `timeoutSeconds`: one hour. */
const MAX_TIMEOUT_SECONDS = 3_600

/** Default per-request frame sampling rate. */
const DEFAULT_FPS = 2

/** Default per-frame resolution tier. */
const DEFAULT_MEDIA_RESOLUTION = 'default'

/**
 * Endpoint presets.
 *
 * MiMo serves the same models over three wire protocols, and Xiaomi issues a
 * region-specific Base URL + key pair that do not interoperate (mainland,
 * token-plan, overseas). Only the OpenAI-compatible route exposes the
 * `video_url` block with `fps` and `media_resolution`, which is what this tool
 * needs, so the presets stay on that protocol.
 * https://mimo.mi.com/docs/zh-CN/faq
 */
const BASE_URL_PRESETS = {
  'pay-as-you-go': 'https://api.xiaomimimo.com/v1',
  'token-plan-cn': 'https://token-plan-cn.xiaomimimo.com/v1',
  'token-plan-sgp': 'https://token-plan-sgp.xiaomimimo.com/v1',
  'token-plan-ams': 'https://token-plan-ams.xiaomimimo.com/v1',
}

/** Schema factory from the DSH installation; see `./shared.js`. */
const schemaModule = await loadShared('@deepseek-ai/schemastery')
const z = schemaModule.default ?? schemaModule

/**
 * The plugin's configuration, validated by the Loader at activation.
 *
 * Built at module scope on purpose: the Loader captures `plugin.Config` once,
 * when it loads this module, so a schema assigned later is never seen and the
 * Settings page cannot find this plugin.
 *
 * Only deployment facts live here. The API key is never a config field: it is
 * a credential reference resolved through DSH credentials and the environment.
 * Every field is live (`.volatile()`), so the Settings page can change it
 * without restarting the plugin.
 */
export const Config = z.object({
  model: z.string()
    .description('MiMo model id sent as the request `model`.')
    .default('mimo-v2.6-flash')
    .volatile(),
  provider: z.string()
    .description('A provider from Settings > Models to reuse, such as `xiaomi-token-plan-cn`. Its credential'
      + ' and endpoint are taken from there, so the key never has to be entered twice. Empty uses the fields below.')
    .default('')
    .volatile(),
  activeAccount: z.string()
    .description('Which entry of `accounts` to use. Empty means the single `apiKeyEnv`/`baseURL` pair below.')
    .default('')
    .volatile(),
  accounts: z.dict(z.object({
    apiKeyEnv: z.string()
      .role('credential-ref')
      .description('Credential reference for this account.')
      .default('MIMO_API_KEY'),
    baseURL: z.string()
      .description('Endpoint this account\'s key belongs to. A `tp-` Token Plan key only works against its'
        + ' regional token-plan host.')
      .default(BASE_URL_PRESETS['pay-as-you-go']),
  }))
    .description('Named accounts, each pairing a credential reference with the endpoint that key belongs to.'
      + ' Add one per MiMo subscription; `activeAccount` selects the one in use.')
    .default({})
    .volatile(),
  baseURL: z.string()
    .description('Endpoint base URL when no named account is selected; `/chat/completions` is appended.'
      + ' A `tp-` Token Plan key only works against its regional token-plan host, not api.xiaomimimo.com.')
    .default(BASE_URL_PRESETS['pay-as-you-go'])
    .volatile(),
  apiKeyEnv: z.string()
    .role('credential-ref')
    .description('Credential reference used when no named account is selected, resolved through DSH'
      + ' credentials then the environment.')
    .default('MIMO_API_KEY')
    .volatile(),
  fps: z.number()
    .min(0.1)
    .max(10)
    .step(0.1)
    .description('Frames sampled per second, 0.1 to 10.')
    .default(DEFAULT_FPS)
    .volatile(),
  mediaResolution: z.union(['default', 'max'])
    .description('Per-frame resolution tier; "max" reads small objects and text better and costs more tokens.')
    .default(DEFAULT_MEDIA_RESOLUTION)
    .volatile(),
  maxLocalMegabytes: z.natural()
    .min(1)
    .description('Largest original local video this plugin embeds, in MB. Base64 grows the payload by 4/3,'
      + ' and MiMo caps the encoded string at 50 MB, so a local file can never exceed about 37.5 MB;'
      + ' this default stays under that line. Larger files must be passed as a URL.')
    .default(35)
    .volatile(),
  timeoutSeconds: z.natural()
    .min(1)
    .max(MAX_TIMEOUT_SECONDS)
    .description('Per-request timeout in seconds. This is the plugin\'s own budget, not a MiMo limit.')
    .default(600)
    .volatile(),
})

/**
 * Read the live configuration into plain values.
 * @param config - the validated plugin configuration.
 * @returns detached scalar configuration.
 */
function resolveConfig(config) {
  const accounts = config.accounts.get() ?? {}
  const wanted = config.activeAccount.get() ?? ''
  const selected = wanted === '' ? undefined : accounts[wanted]
  return {
    model: config.model.get(),
    // A named account owns both its credential and its endpoint, so the pair
    // can never be mixed up; the flat fields serve a single-account setup.
    baseURL: selected?.baseURL ?? config.baseURL.get(),
    apiKeyEnv: selected?.apiKeyEnv ?? config.apiKeyEnv.get(),
    account: wanted === '' ? undefined : wanted,
    accountNames: Object.keys(accounts),
    provider: config.provider.get() ?? '',
    fps: config.fps.get(),
    mediaResolution: config.mediaResolution.get(),
    maxLocalBytes: config.maxLocalMegabytes.get() * 1_000_000,
    timeoutMs: config.timeoutSeconds.get() * 1_000,
  }
}

/**
 * Read one provider from the Settings > Models directory.
 *
 * The Models page owns each provider's credential reference and endpoint; the
 * directory exposes both, so a provider configured once there can be reused
 * here instead of typing the key again into the plugin.
 * @param ctx - plugin context carrying the optional `llm` service.
 * @param name - provider route id, such as `xiaomi-token-plan-cn`.
 * @returns the credential reference and endpoint, or `undefined` when the
 *   provider is not configured in this deployment.
 */
function providerRoute(ctx, name) {
  const llm = ctx.get('llm')
  if (llm === undefined || typeof llm.listConfigurableProviders !== 'function') return undefined
  let entries
  try {
    entries = llm.listConfigurableProviders()
  } catch {
    return undefined
  }
  const entry = entries.find((candidate) => candidate?.provider === name)
  if (entry === undefined) return undefined
  // The profile object holds the facts; read it from the owning namespace.
  const settings = ctx.get('settings')
  let profile
  if (settings !== undefined && typeof settings.describe === 'function') {
    try {
      const namespace = settings.describe().find((row) => row.ns === entry.settingsNs)
      profile = entry.settingsPath.reduce((node, key) => (node == null ? node : node[key]), namespace?.value)
    } catch {
      profile = undefined
    }
  }
  const apiKeyEnv = typeof profile?.apiKeyEnv === 'string' && profile.apiKeyEnv !== ''
    ? profile.apiKeyEnv
    : undefined
  const baseURL = typeof profile?.baseURL === 'string' && profile.baseURL !== ''
    ? profile.baseURL
    : entry.defaultBaseURL
  return { apiKeyEnv, baseURL, displayName: entry.displayName ?? name }
}

/**
 * Resolve the provider an account selection defers to.
 * @param ctx - plugin context.
 * @param config - the resolved configuration.
 * @returns the route facts and its provider name, or `undefined`.
 */
function resolveProvider(ctx, config) {
  if (config.provider === '') return undefined
  const route = providerRoute(ctx, config.provider)
  return route === undefined ? undefined : { ...route, provider: config.provider }
}

/**
 * Reject a selected provider that this deployment does not expose.
 * @param ctx - plugin context.
 * @param config - the resolved configuration.
 * @throws MimoVideoError when `provider` names no configured Models provider.
 */
function assertProviderAvailable(ctx, config) {
  if (config.provider === '' || resolveProvider(ctx, config) !== undefined) return
  throw new MimoVideoError(
    `provider "${config.provider}" is not configured on Settings > Models; pick one there, or clear the`
      + ' provider field to use the endpoint below',
    'MIMO_VIDEO_UNKNOWN_PROVIDER',
  )
}

/**
 * Reject a selected account that no longer exists.
 *
 * Reported before the request so a renamed or deleted preset names itself,
 * instead of failing later as a missing credential.
 * @param config - the resolved configuration.
 * @throws MimoVideoError when `activeAccount` names no configured account.
 */
function assertAccountSelectable(config) {
  if (config.account === undefined || config.accountNames.includes(config.account)) return
  const known = config.accountNames.length === 0
    ? 'no accounts are configured'
    : `configured accounts: ${config.accountNames.join(', ')}`
  throw new MimoVideoError(
    `account "${config.account}" is not configured; ${known}. Pick one on Settings > MiMo video`,
    'MIMO_VIDEO_UNKNOWN_ACCOUNT',
  )
}

/**
 * Read one `.env` file without depending on a parser package.
 * @param path - absolute file path; a missing or unreadable file yields no entries.
 * @returns key/value pairs declared in the file.
 */
function readEnvFile(path) {
  const values = {}
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return values
  }
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/u.exec(trimmed)
    if (match === null) continue
    let value = match[2].trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    values[match[1]] = value
  }
  return values
}

/**
 * Credential references tried after the configured one.
 *
 * `MIMO_API_KEY` is what Xiaomi's own documentation uses; the rest are the
 * references the DSH Models page derives from a MiMo provider id, so a key
 * configured there is found without pointing the plugin at it by hand.
 */
const FALLBACK_KEY_REFS = [
  'XIAOMI_TOKEN_PLAN_CN_API_KEY',
  'XIAOMI_TOKEN_PLAN_SGP_API_KEY',
  'XIAOMI_TOKEN_PLAN_AMS_API_KEY',
  'MIMO_API_KEY',
  'XIAOMI_API_KEY',
]

/**
 * Resolve the MiMo API key through the Harness's own credential precedence.
 *
 * The configured reference comes first; a deployment that stored the key under
 * a different name — for example the reference the Models page derives for a
 * `xiaomi-token-plan-cn` provider — still works through the fallbacks.
 * @param ctx - plugin context providing the optional credential service.
 * @param ref - the configured credential reference (environment-variable name).
 * @param cwd - session working directory, searched for `.env` after the launch environment.
 * @param options - `exclusive` restricts the lookup to `ref` alone, for a named account.
 * @returns the key and the reference that supplied it, or `undefined` when nothing is configured.
 */
async function resolveApiKey(ctx, ref, cwd, { exclusive = false } = {}) {
  const credentials = ctx.get('credentials')
  // A named account owns exactly one reference: falling back to another
  // account's key would silently bill a subscription the user did not pick.
  const candidates = exclusive ? [ref] : [ref, ...FALLBACK_KEY_REFS]
  const refs = [...new Set(candidates.filter((name) => typeof name === 'string' && name !== ''))]
  const envFiles = []
  if (typeof cwd === 'string' && cwd !== '') envFiles.push(resolve(cwd, '.env'))
  const home = process.env.DSH_HOME
  if (typeof home === 'string' && home !== '') envFiles.push(resolve(home, '.env'))

  for (const name of refs) {
    if (credentials !== undefined) {
      try {
        const record = await credentials.readRecord(name)
        const payload = record?.payload
        if (typeof payload === 'string' && payload.trim() !== '') return { key: payload.trim(), ref: name }
        if (payload !== null && typeof payload === 'object'
          && typeof payload.key === 'string' && payload.key.trim() !== '') {
          return { key: payload.key.trim(), ref: name }
        }
      } catch {
        // A missing or unreadable record falls through to the reference lookups.
      }
      try {
        const hit = await credentials.resolve(name)
        if (typeof hit?.value === 'string' && hit.value.trim() !== '') {
          return { key: hit.value.trim(), ref: name }
        }
      } catch {
        // An unresolvable reference falls through to the environment.
      }
    }
    const fromLaunch = process.env[name]
    if (typeof fromLaunch === 'string' && fromLaunch.trim() !== '') return { key: fromLaunch.trim(), ref: name }
    for (const file of envFiles) {
      const value = readEnvFile(file)[name]
      if (typeof value === 'string' && value.trim() !== '') return { key: value.trim(), ref: name }
    }
  }
  return undefined
}

/**
 * Turn the caller's reference into a MiMo media payload.
 * Detects video vs audio by extension and returns the appropriate content block.
 * @param reference - public URL, absolute local path, or relative to cwd.
 * @param cwd - session working directory.
 * @param maxLocalBytes - largest local file allowed.
 * @returns {{ url: string, source: string, kind: 'video'|'audio', mimeType: string }}
 */
async function toMediaUrl(reference, cwd, maxLocalBytes) {
  if (/^https?:\/\//iu.test(reference)) {
    // For URLs, detect kind from extension; default to video.
    const dot = reference.lastIndexOf('.')
    const ext = dot > reference.lastIndexOf('/') ? reference.slice(dot).split('?')[0].toLowerCase() : ''
    const entry = MEDIA_MIME[ext]
    return { url: reference, source: reference, kind: entry?.kind ?? 'video', mimeType: entry?.mime ?? 'video/mp4' }
  }
  const path = isAbsolute(reference)
    ? reference
    : resolve(typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd(), reference)
  let info
  try { info = await stat(path) } catch {
    throw new MimoVideoError(
      `cannot read "${reference}": not found; pass an existing local file path or a public http(s) URL`,
      'MIMO_VIDEO_NOT_FOUND')
  }
  if (!info.isFile()) {
    throw new MimoVideoError(`cannot read "${reference}": not a regular file`, 'MIMO_VIDEO_NOT_FILE')
  }
  const mib = (value) => `${Math.round((value / 1000 / 1000) * 10) / 10} MB`
  if (info.size > maxLocalBytes) {
    throw new MimoVideoError(
      `"${reference}" is ${mib(info.size)}, above the ${mib(maxLocalBytes)} local cap; `
        + `base64 grows it by 4/3, so a local file may not exceed ${mib(MIMO_MAX_EMBEDDED_BYTES)}. `
        + 'Use a public URL or a smaller copy.',
      'MIMO_VIDEO_TOO_LARGE')
  }
  const dot = path.lastIndexOf('.')
  const extension = dot > Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) ? path.slice(dot).toLowerCase() : ''
  const entry = MEDIA_MIME[extension]
  if (entry === undefined) {
    const supported = Object.keys(MEDIA_MIME).join(', ')
    throw new MimoVideoError(
      `unsupported format "${extension || '(none)'}"; MiMo accepts ${supported}, or pass a public URL`,
      'MIMO_VIDEO_UNSUPPORTED_FORMAT')
  }
  const encoded = (await readFile(path)).toString('base64')
  if (encoded.length > MIMO_MAX_BASE64_BYTES) {
    throw new MimoVideoError(
      `"${reference}" encodes to ${Math.round(encoded.length / 1e6)} MB of base64, above MiMo's 50 MB limit; `
        + `a local file must be at most ${mib(MIMO_MAX_EMBEDDED_BYTES)}. Use a public URL instead`,
      'MIMO_VIDEO_TOO_LARGE')
  }
  return { url: `data:${entry.mime};base64,${encoded}`, source: path, kind: entry.kind, mimeType: entry.mime }
}


/**
 * Estimate video input tokens using the official MiMo formula.
 * Source: https://mimo.mi.com/docs/zh-CN/quick-start/usage-guide/multimodal-understanding/video-understanding
 * @param {object} opts
 * @param {number} opts.duration - seconds
 * @param {number} opts.width - pixels
 * @param {number} opts.height - pixels
 * @param {number} [opts.fps=2]
 * @param {string} [opts.mediaResolution='default']
 * @param {boolean} [opts.mute=false]
 * @returns {{ vision: number, audio: number, total: number, frames: number }}
 */
function estimateVideoTokens({ duration, width, height, fps = 2, mediaResolution = 'default', mute = false }) {
  const PATCH = 16, MERGE = 2, T_PATCH = 2
  const SPATIAL = PATCH * MERGE
  const PIX_PER_TOKEN = SPATIAL ** 2
  const MAX_TOTAL_TOKENS = 131072
  const TOTAL_MAX_PIX = MAX_TOTAL_TOKENS * PIX_PER_TOKEN
  const MIN_PIX = 8192, MAX_PIX = 8388608
  const MAX_FRAMES = 2048
  const DEFAULT_MAX_FRAME_TOKEN = 300

  let nframes = Math.ceil(duration * fps)
  nframes = Math.min(nframes, MAX_FRAMES)
  nframes = Math.max(Math.ceil(nframes / T_PATCH) * T_PATCH, T_PATCH)

  let maxPix = TOTAL_MAX_PIX * T_PATCH / nframes
  if (mediaResolution !== 'max') maxPix = Math.min(maxPix, DEFAULT_MAX_FRAME_TOKEN * PIX_PER_TOKEN)
  maxPix = Math.max(MIN_PIX, Math.min(maxPix, MAX_PIX))

  let h = height, w = width
  if (Math.min(h, w) < SPATIAL) {
    if (h < w) { w = Math.round(w * SPATIAL / h); h = SPATIAL }
    else { h = Math.round(h * SPATIAL / w); w = SPATIAL }
  }
  let hBar = Math.round(h / SPATIAL) * SPATIAL
  let wBar = Math.round(w / SPATIAL) * SPATIAL
  if (hBar * wBar > maxPix) {
    const beta = Math.sqrt(h * w / maxPix)
    hBar = Math.floor(h / beta / SPATIAL) * SPATIAL
    wBar = Math.floor(w / beta / SPATIAL) * SPATIAL
  } else if (hBar * wBar < MIN_PIX) {
    const beta = Math.sqrt(MIN_PIX / (h * w))
    hBar = Math.ceil(h * beta / SPATIAL) * SPATIAL
    wBar = Math.ceil(w * beta / SPATIAL) * SPATIAL
  }

  const grids = nframes / T_PATCH
  const tokensPerGrid = (hBar / PATCH) * (wBar / PATCH) / (MERGE ** 2)
  const vision = grids * tokensPerGrid
  const timestamps = grids * (fps > 2 ? 5 : 3)
  const special = grids * 2 + 2

  let audio = 0
  if (!mute) {
    const specLen = Math.floor(duration * 24000 / 240) + 1
    let t = Math.floor((specLen - 1) / 2) + 1
    t = Math.floor(t / 2) + (t % 2 !== 0 ? 1 : 0)
    audio = Math.ceil(t / 4) + 2
  }

  return { vision: Math.round(vision), audio, total: Math.round(vision + timestamps + special + audio), frames: nframes }
}

/**
 * Estimate audio-only tokens.
 * @param {number} duration - seconds
 * @returns {number}
 */
function estimateAudioTokens(duration) {
  return Math.ceil(duration * 6.25)
}

/**
 * Extract the assistant text and token usage from one MiMo chat completion.
 * @param body - parsed response body.
 * @returns the answer and reported usage, or `undefined` when the answer is empty.
 */
function readCompletion(body) {
  const choices = Array.isArray(body?.choices) ? body.choices : []
  const first = choices[0]
  const rawContent = first?.message?.content
  let answer
  if (typeof rawContent === 'string') {
    answer = rawContent
  } else if (Array.isArray(rawContent)) {
    answer = rawContent
      .map((part) => (typeof part?.text === 'string' ? part.text : ''))
      .filter((text) => text !== '')
      .join('\n')
  }
  if (typeof answer !== 'string' || answer.trim() === '') return undefined
  const usage = body?.usage
  const details = usage?.prompt_tokens_details
  const count = (value) => (typeof value === 'number' ? value : null)
  return {
    answer: answer.trim(),
    finishReason: typeof first?.finish_reason === 'string' ? first.finish_reason : null,
    usage: {
      promptTokens: count(usage?.prompt_tokens),
      completionTokens: count(usage?.completion_tokens),
      totalTokens: count(usage?.total_tokens),
      videoTokens: count(details?.video_tokens),
      audioTokens: count(details?.audio_tokens),
      imageTokens: count(details?.image_tokens),
    },
  }
}

/**
 * Read the provider's error text out of a failed response body.
 * @param text - raw response body.
 * @returns a short message, falling back to the raw text.
 */
function readProviderError(text) {
  try {
    const body = JSON.parse(text)
    const message = body?.error?.message ?? body?.message
    if (typeof message === 'string' && message.trim() !== '') return message.trim()
  } catch {
    // Not JSON: report the truncated body instead.
  }
  const trimmed = text.trim()
  return trimmed === '' ? '(empty body)' : trimmed.slice(0, 500)
}

/**
 * Whether a provider error text indicates content-moderation rejection.
 * MiMo gives no frame or category detail, so this only classifies the message.
 * @param detail - the provider error message.
 * @returns true when the text looks like a risk/moderation rejection.
 */
function isRiskRejection(detail) {
  return /high risk|content.*(risk|policy|moderat)|风控|审核|敏感/i.test(String(detail ?? ''))
}

/** Model-facing description of the tool. */
function mimoVideoDescription() {
  return 'Ask a question about one video, audio, or image file and get the MiMo model\'s written answer. '
    + '`video` takes a public http(s) media URL or a local file path (absolute, or relative to the session workspace). '
    // Direct links
    + 'It must point at the media BYTES, not a page that plays them. Share/watch pages (Bilibili, YouTube, etc.), '
    + 'cloud-drive previews, and SPA players return HTML, not media. For such sites: use yt-dlp or platform APIs '
    + 'to download the file first, then pass the local path. Links needing cookies, Referer, or expiring tokens '
    + 'will fail server-side. '
    // Formats
    + 'Video: MP4, MOV, AVI, WMV. Audio: MP3, WAV, FLAC, M4A, OGG. Image: JPEG, PNG, GIF, WebP, BMP. '
    + 'Other formats are rejected before the request. '
    // Size
    + 'URL videos up to 300 MB, URL audio up to 100 MB, URL images up to 50 MB. Local files are base64-encoded (4/3 inflation); '
    + 'MiMo caps the encoded string at 50 MB, so local files must be under ~37.5 MB. '
    // Sampling
    + 'For video, `fps` (0.1-10, default 2) controls frame sampling and `media_resolution` (default/max) controls '
    + 'per-frame detail. Both raise token cost. These parameters are ignored for audio and image files. '
    // Timestamp precision
    + 'Timestamp accuracy depends on fps: at fps=2 each frame covers 0.5s, so timestamps are approximate to ±0.5s. '
    + 'At fps<1 the error exceeds 1 second per mark. For precise alignment, raise fps or analyse shorter excerpts. '
    // Answer shape
    + 'Only text comes back. Timestamps are NOT included unless explicitly requested. Audio is not transcribed '
    + 'unless asked. Request a specific output shape (timestamps, per-scene, N-point summary) when needed. '
    // Token warning
    + 'The result includes an estimated token count when video metadata is available. If the estimate exceeds '
    + '100k tokens, consider lowering fps or resolution, or splitting the video into shorter segments. '
    // Latency
    + 'Calls are synchronous and can take tens of seconds. Very long inputs may exceed the configured timeout. '
    + 'Independent calls (e.g. different segments or images) are concurrency-safe and may be issued in parallel.'

}

/**
 * Present a call by its question, with the video shown as expanded detail.
 * @param args - parsed call arguments.
 * @returns a generic card naming the video being analysed.
 */
function presentCall(args) {
  const video = typeof args?.video === 'string' ? args.video : ''
  const question = typeof args?.question === 'string' ? args.question : ''
  const short = video.length > 72 ? `${video.slice(0, 69)}...` : video
  return {
    card: 'generic',
    title: question === '' ? 'Ask MiMo about a video' : `Ask MiMo about ${short}`,
    kind: 'read',
    rawInput: video,
    content: question === '' ? undefined : [{ type: 'text', text: question }],
  }
}

/**
 * Register the `mimo_video` tool.
 * @param ctx - plugin context.
 * @param config - the validated configuration produced by {@link Config}.
 */
export function apply(ctx, config) {
  const defineTool = defineToolForHost
  if (typeof defineTool !== 'function') {
    throw new Error('mimo-video: the Host did not provide @deepseek-ai/dsh-tools defineTool')
  }
  // Every field is live, so the values the Settings page saves apply to the
  // next call; nothing here captures a snapshot of the configuration.
  const settings = () => resolveConfig(config)

  const tool = defineTool({
    name: 'mimo_video',
    description: mimoVideoDescription(),
    // Each call is an independent HTTP request with no shared mutable state,
    // so sibling calls (e.g. several segments of one video) may run in parallel.
    isConcurrencySafe: () => true,
    parameters: {
      video: {
        type: 'string',
        required: true,
        description: 'Public http(s) media URL, or a local video/audio/image file path (absolute, or relative to the session workspace).',
      },
      question: {
        type: 'string',
        required: true,
        description: 'What to answer about the video. Ask for timestamps explicitly when the answer needs them.',
      },
      fps: {
        type: 'number',
        description: `Frames sampled per second, 0.1 to 10 (default ${DEFAULT_FPS}). Higher is more precise over time and costs more tokens.`,
      },
      media_resolution: {
        type: 'string',
        enum: ['default', 'max'],
        description: `Per-frame resolution tier (default ${DEFAULT_MEDIA_RESOLUTION}): "max" reads small objects and text better and costs more tokens.`,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          answer: { type: 'string', required: true },
          model: { type: 'string', required: true },
          source: { type: 'string', required: true },
          mediaKind: { type: 'string', enum: ['video', 'audio', 'image'] },
          finishReason: { type: 'string' },
          estimate: {
            type: 'object',
            additionalProperties: false,
            properties: {
              videoTokens: { type: 'integer' },
              audioTokens: { type: 'integer' },
              imageTokens: { type: 'integer' },
            },
          },
          usage: {
            type: 'object',
            additionalProperties: false,
            properties: {
              promptTokens: { type: 'integer' },
              completionTokens: { type: 'integer' },
              totalTokens: { type: 'integer' },
              videoTokens: { type: 'integer' },
              audioTokens: { type: 'integer' },
              imageTokens: { type: 'integer' },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.answer }],  // Markdown preserved as-is
      presentationMeta: (_args, value) => ({ model: value.model, source: value.source }),
    },
    async execute(rawArgs, exec) {
      const args = rawArgs ?? {}
      const config = settings()
      assertAccountSelectable(config)
      assertProviderAvailable(ctx, config)
      const video = typeof args.video === 'string' ? args.video.trim() : ''
      const question = typeof args.question === 'string' ? args.question.trim() : ''
      if (video === '') throw new MimoVideoError('video must be a non-empty string', 'MIMO_VIDEO_INVALID_ARGS')
      if (question === '') throw new MimoVideoError('question must be a non-empty string', 'MIMO_VIDEO_INVALID_ARGS')
      const fps = args.fps === undefined ? config.fps : args.fps
      if (!(typeof fps === 'number' && fps >= 0.1 && fps <= 10)) {
        throw new MimoVideoError(`fps must be a number between 0.1 and 10, got ${JSON.stringify(fps)}`, 'MIMO_VIDEO_INVALID_ARGS')
      }
      const mediaResolution = args.media_resolution === undefined ? config.mediaResolution : args.media_resolution
      if (mediaResolution !== 'default' && mediaResolution !== 'max') {
        throw new MimoVideoError(
          `media_resolution must be "default" or "max", got ${JSON.stringify(mediaResolution)}`,
          'MIMO_VIDEO_INVALID_ARGS',
        )
      }

      const workingDirectory = ctx.get('workingDirectory')
      const cwd = exec.agent !== undefined && workingDirectory !== undefined
        ? workingDirectory.get(exec.agent.session)
        : undefined
      const source = await toMediaUrl(video, cwd, config.maxLocalBytes)
      // A Models provider owns both facts; otherwise the account or flat pair applies.
      const route = resolveProvider(ctx, config)
      const apiKeyEnv = route?.apiKeyEnv ?? config.apiKeyEnv
      const baseURL = route?.baseURL ?? config.baseURL
      if (apiKeyEnv === undefined) {
        throw new MimoVideoError(
          `provider "${config.provider}" names no credential on Settings > Models; give it an API key there,`
            + ' or clear the provider field to use the endpoint below',
          'MIMO_VIDEO_MISSING_CREDENTIAL',
        )
      }
      const credential = await resolveApiKey(ctx, apiKeyEnv, cwd, {
        exclusive: route !== undefined || config.account !== undefined,
      })
      if (credential === undefined) {
        throw new MimoVideoError(
          `no MiMo API key for ${route !== undefined
            ? `provider "${route.provider}" on Settings > Models: give that provider an API key there`
              + ' (the plugin reads it, it is not stored here)'
            : config.account !== undefined
              ? `account "${config.account}": store its ${apiKeyEnv} credential on Settings > Models, or point`
                + ' the account at a configured reference'
              : `the ${apiKeyEnv} credential or environment variable`}, then retry`,
          'MIMO_VIDEO_MISSING_CREDENTIAL',
        )
      }
      exec.signal.throwIfAborted()

      const url = `${String(baseURL).replace(/\/+$/u, '')}/chat/completions`
      let response
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${credential.key}`,
          },
          body: JSON.stringify({
            model: config.model,
            messages: [{
              role: 'user',
              content: [
                source.kind === 'audio'
                  ? { type: 'input_audio', input_audio: { data: source.url } }
                  : source.kind === 'image'
                    ? { type: 'image_url', image_url: { url: source.url } }
                    : { type: 'video_url', video_url: { url: source.url }, fps, media_resolution: mediaResolution },
                { type: 'text', text: question },
              ],
            }],
            max_completion_tokens: 65536,
            stream: false,
          }),
          signal: AbortSignal.any([exec.signal, AbortSignal.timeout(config.timeoutMs)]),
        })
      } catch (error) {
        if (exec.signal.aborted) throw error
        throw new MimoVideoError(
          `network error reaching MiMo (${error?.message ?? error}); this is usually transient — retry the call`,
          'MIMO_VIDEO_NETWORK',
        )
      }
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        const detail = readProviderError(text)
        const others = config.accountNames.filter((name) => name !== config.account)
        const switchHint = config.account !== undefined && others.length > 0
          ? `; if this account is exhausted, switch to ${others.join(' or ')} on Settings > MiMo video`
          : route === undefined
            ? ''
            : '; if this provider is exhausted, pick another one on Settings > MiMo video'
        // Name the surface that actually supplied the request, so a 401 points
        // at the right place to fix.
        const source = route !== undefined
          ? `provider "${route.provider}" on Settings > Models`
          : config.account !== undefined ? `account "${config.account}"` : 'the configured endpoint'
        const riskRejected = isRiskRejection(detail)
        const hint = riskRejected
          ? 'MiMo content moderation rejected this input (the API gives no frame or category detail). '
            + 'Sampling is partly random, so a retry may pass; otherwise lower fps to resample, or split the '
            + 'clip and analyse a shorter segment'
          : response.status === 401 || response.status === 403
          ? `check that the ${credential.ref} credential holds a valid MiMo key, and that the endpoint for`
            + ` ${source} matches it`
          : response.status === 429
            ? `${source} is rate-limited or out of quota${switchHint}`
            : response.status === 413
              ? 'the video is too large for the provider; pass a public URL or a smaller copy'
              : 'retry, or switch the model in the plugin configuration'
        throw new MimoVideoError(`MiMo returned HTTP ${response.status}: ${detail}; ${hint}`, 'MIMO_VIDEO_PROVIDER_ERROR')
      }
      const completion = readCompletion(await response.json())
      if (completion === undefined) {
        throw new MimoVideoError('MiMo returned no text answer; rephrase the question and retry', 'MIMO_VIDEO_EMPTY_RESPONSE')
      }
      const usage = {}
      for (const [key, value] of Object.entries(completion.usage)) {
        if (value !== null) usage[key] = value
      }
      // Attach token estimate only for fields that are actual numbers.
      const est = {}
      if (typeof completion.usage.videoTokens === 'number') est.videoTokens = completion.usage.videoTokens
      if (typeof completion.usage.audioTokens === 'number') est.audioTokens = completion.usage.audioTokens
      if (typeof completion.usage.imageTokens === 'number') est.imageTokens = completion.usage.imageTokens
      const estimate = Object.keys(est).length > 0 ? est : undefined
      return {
        answer: completion.answer,
        model: config.model,
        source: source.source,
        mediaKind: source.kind,
        ...completion.finishReason === null ? {} : { finishReason: completion.finishReason },
        ...Object.keys(usage).length === 0 ? {} : { usage },
        ...estimate === undefined ? {} : { estimate },
      }
    },
    presentCall,
  })

  const dispose = ctx.tools.register(tool)

  // The Web client ships its own page for this entry id, so the generated
  // schema form stays off. Optional: a composition without Settings keeps the
  // tool working and simply has no page.
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })

  return () => {
    dispose()
  }
}

/**
 * Internals exposed for the test suite only.
 *
 * These are pure helpers with no Host dependency, so tests can exercise the
 * size, format, and response rules without booting a Harness.
 */
export const internals = {
  MEDIA_MIME,
  VIDEO_MIME,
  MIMO_MAX_BASE64_BYTES,
  MIMO_MAX_EMBEDDED_BYTES,
  BASE_URL_PRESETS,
  FALLBACK_KEY_REFS,
  resolveConfig,
  assertAccountSelectable,
  resolveApiKey,
  resolveProvider,
  assertProviderAvailable,
  readEnvFile,
  readCompletion,
  readProviderError,
  isRiskRejection,
  toMediaUrl,
  estimateVideoTokens,
  estimateAudioTokens,
  mimoVideoDescription,
  presentCall,
}
