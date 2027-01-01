import type { DirectLinkParams, M3U8Params, Options } from '../types'
import { readFile } from 'node:fs/promises'
import axios from 'axios'
import { DEFAULT_OPTIONS } from '../constants'
import { resolveConfig } from '../options'
import { logger } from '../utils/logger'
import { usePuppeteer } from '../utils/puppeteer'
import { sleep } from '../utils/sleep'
import { useRandomUserAgent } from '../utils/userAgent'
import { remoteM3U8ToMP4 } from './m3u8'

// Jable embeds its HLS playlist inline in the video page:
//   var hlsUrl = 'https://gmas-clena.mushroomtrack.com/hls/<token>/.../<id>.m3u8';
// The playlist and its AES-128 segments are served openly, but the page itself
// sits behind a Cloudflare challenge that rejects plain HTTP clients with a
// 403 "Just a moment..." interstitial, so the page is re-fetched through a
// real browser (puppeteer) when challenged. As an escape hatch, a manually
// saved HTML file can be passed as `jable:/path/to/file.html`, mirroring the
// missav:/xhamster: prefixes.
const JABLE_CHALLENGE_RE = /just a moment|challenges\.cloudflare\.com|cf_chl/i
const JABLE_HLS_RES = [
  /var\s+hlsUrl\s*=\s*['"]([^'"]+)['"]/,
  /"hls_url"\s*:\s*"([^"]+)"/,
]
const BROWSER_PAGE_TIMEOUT = 60000

function extractHlsUrl(html: string): string | null {
  for (const re of JABLE_HLS_RES) {
    const match = html.match(re)

    if (match) {
      return match[1]
    }
  }

  return null
}

async function fetchHtmlWithBrowser(url: string, config: Options): Promise<string> {
  const { proxy, puppeteer } = config
  const executablePath = puppeteer?.executablePath

  if (!executablePath) {
    throw new Error(
      'Jable is behind a Cloudflare challenge and puppeteer.executablePath is not configured. '
      + 'Set it in fast-dirpy.config (or pass --chromePath), or save the page HTML manually '
      + 'and use a "jable:/path/to/file.html" url.',
    )
  }

  const _proxy = proxy?.host !== ''
    ? proxy
    : undefined
  const browser = await usePuppeteer({
    executablePath,
    headless: puppeteer?.headless ?? true,
    // A persistent profile accumulates Cloudflare trust; point it at a
    // dedicated directory if the challenge keeps stalling.
    userDataDir: puppeteer?.userDataDir,
    args: _proxy
      ? [`--proxy-server=${_proxy.protocol ?? 'http'}://${_proxy.host}:${_proxy.port}`]
      : [],
  })

  try {
    const page = await browser.newPage()
    await page.setUserAgent(useRandomUserAgent())
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: BROWSER_PAGE_TIMEOUT })
    // The Cloudflare interstitial resolves itself; poll until the inline player script appears.
    const deadline = Date.now() + BROWSER_PAGE_TIMEOUT
    let html = await page.content()

    while (!extractHlsUrl(html) && Date.now() < deadline) {
      await sleep(500)
      html = await page.content()
    }

    if (!extractHlsUrl(html)) {
      throw new Error(
        `Jable page did not expose an HLS link within ${BROWSER_PAGE_TIMEOUT} ms; the Cloudflare `
        + 'challenge may need a trusted browser profile (puppeteer.userDataDir). '
        + 'Alternatively save the page HTML from a browser and use a "jable:/path/to/file.html" url.',
      )
    }

    return html
  }
  finally {
    await browser.close()
  }
}

async function fetchPageHtml(url: string, options: Partial<Options> = DEFAULT_OPTIONS, cwd?: string): Promise<string> {
  if (url.startsWith('jable:')) {
    return await readFile(url.slice('jable:'.length).trim(), 'utf8')
  }

  const config = await resolveConfig(options, cwd)
  const { proxy, timeout } = config
  const _proxy = proxy?.host !== ''
    ? proxy
    : undefined

  const { data } = await axios.get(url, {
    headers: {
      'User-Agent': useRandomUserAgent(),
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
    },
    // The Cloudflare challenge answers 403 with an HTML body; keep it for detection.
    validateStatus: () => true,
    proxy: _proxy,
    timeout,
  })

  const html = String(data)

  if (JABLE_CHALLENGE_RE.test(html)) {
    logger.warn('Jable served a Cloudflare challenge; re-fetching the page with puppeteer.')
    return await fetchHtmlWithBrowser(url, config)
  }

  return html
}

export async function getJableLink(params: DirectLinkParams, options: Partial<Options> = DEFAULT_OPTIONS): Promise<string> {
  const { url, cwd } = params

  if (!url) {
    logger.error('url is required for getJableLink.')
    return ''
  }

  const html = await fetchPageHtml(url, options, cwd)
  const hlsUrl = extractHlsUrl(html)

  if (!hlsUrl) {
    logger.error('Failed to extract the Jable HLS link from the page.')
    return ''
  }

  return hlsUrl
}

export async function downloadJable(params: M3U8Params | M3U8Params[], options: Partial<Options> = DEFAULT_OPTIONS): Promise<void> {
  const list = Array.isArray(params)
    ? params
    : [params]

  for (const param of list) {
    const { url, path: savePath } = param

    if (!url || !savePath) {
      logger.error('Jable download needs a url and an output path; skipping this item.')
      continue
    }

    const html = await fetchPageHtml(url, options, param.cwd)
    const hlsUrl = extractHlsUrl(html)

    if (!hlsUrl) {
      logger.error(`Failed to extract the Jable HLS link for ${url}; skipping this item.`)
      continue
    }

    logger.info(`Jable HLS stream: ${hlsUrl}`)

    await remoteM3U8ToMP4({ ...param, url: hlsUrl }, options)
  }
}
