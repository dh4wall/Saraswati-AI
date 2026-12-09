'use client'

import React, { useMemo } from 'react'
import katex from 'katex'
import 'katex/dist/katex.min.css'
import { MarkdownMessage } from '@/components/MarkdownMessage'

export interface PaperAsset {
  name: string
  dataUrl: string
}

interface LatexPaperPreviewProps {
  source: string
  assets: PaperAsset[]
  formatMode: 'latex' | 'markdown'
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function renderKatex(tex: string, displayMode: boolean): string {
  try {
    return katex.renderToString(tex.trim(), {
      displayMode,
      throwOnError: false,
      strict: false,
    })
  } catch {
    return `<code>${escapeHtml(tex)}</code>`
  }
}

/** Convert LaTeX length strings (e.g. 12pt, 1.5em, 1cm, 10mm, 0.5in) to CSS px. */
function parseLatexLengthToPx(raw: string): number {
  const m = raw.trim().match(/^(-?\d+(?:\.\d+)?)\s*(pt|em|ex|cm|mm|in|px)?$/i)
  if (!m) return 12
  const val = parseFloat(m[1])
  const unit = (m[2] || 'pt').toLowerCase()
  const factors: Record<string, number> = {
    pt: 1.333,
    px: 1,
    em: 14,
    ex: 7,
    mm: 3.78,
    cm: 37.8,
    in: 96,
  }
  return Math.max(0, Math.round(val * (factors[unit] ?? 1.333)))
}

/** Extract balanced `{...}` argument for `\macro{...}`. */
function extractBraceArg(text: string, macro: string): string | null {
  const re = new RegExp(`\\\\${macro}\\s*\\{`)
  const m = re.exec(text)
  if (!m) return null
  let depth = 0
  const start = m.index + m[0].length
  for (let i = start; i < text.length; i++) {
    if (text[i] === '{' && text[i - 1] !== '\\') depth++
    else if (text[i] === '}' && text[i - 1] !== '\\') {
      if (depth === 0) return text.slice(start, i).trim()
      depth--
    }
  }
  return null
}

/** Replace `\macro{...}` with balanced brace matching so nested macros work. */
function replaceBalancedMacro(
  input: string,
  macro: string,
  replacer: (inner: string) => string,
): string {
  let out = input
  const needle = `\\${macro}{`
  let guard = 0
  while (guard++ < 200) {
    const idx = out.indexOf(needle)
    if (idx === -1) break
    let depth = 0
    const start = idx + needle.length
    let end = -1
    for (let i = start; i < out.length; i++) {
      if (out[i] === '{' && out[i - 1] !== '\\') depth++
      else if (out[i] === '}' && out[i - 1] !== '\\') {
        if (depth === 0) {
          end = i
          break
        }
        depth--
      }
    }
    if (end === -1) break
    const inner = out.slice(start, end)
    out = out.slice(0, idx) + replacer(inner) + out.slice(end + 1)
  }
  return out
}

function renderInlineLatex(raw: string): string {
  // Protect math spans first
  const mathTokens: string[] = []
  let text = raw
    .replace(/\$\$([\s\S]+?)\$\$/g, (_, expr) => {
      const id = `@@MATH_${mathTokens.length}@@`
      mathTokens.push(`<div class="my-3 text-center overflow-x-auto">${renderKatex(expr, true)}</div>`)
      return id
    })
    .replace(/\\\[([\s\S]+?)\\\]/g, (_, expr) => {
      const id = `@@MATH_${mathTokens.length}@@`
      mathTokens.push(`<div class="my-3 text-center overflow-x-auto">${renderKatex(expr, true)}</div>`)
      return id
    })
    .replace(/\\\(([\s\S]+?)\\\)/g, (_, expr) => {
      const id = `@@MATH_${mathTokens.length}@@`
      mathTokens.push(renderKatex(expr, false))
      return id
    })
    .replace(/(?<!\\)\$([^$\n]+?)\$/g, (_, expr) => {
      const id = `@@MATH_${mathTokens.length}@@`
      mathTokens.push(renderKatex(expr, false))
      return id
    })

  text = escapeHtml(text)

  // Balanced-brace inline macros (run multiple passes for nesting)
  for (let pass = 0; pass < 3; pass++) {
    text = replaceBalancedMacro(text, 'textbf', inner => `<strong>${inner}</strong>`)
    text = replaceBalancedMacro(text, 'textit', inner => `<em>${inner}</em>`)
    text = replaceBalancedMacro(text, 'emph', inner => `<em>${inner}</em>`)
    text = replaceBalancedMacro(text, 'underline', inner => `<u>${inner}</u>`)
    text = replaceBalancedMacro(text, 'textsc', inner => `<span style="font-variant: small-caps">${inner}</span>`)
    text = replaceBalancedMacro(text, 'textsuperscript', inner => `<sup>${inner}</sup>`)
    text = replaceBalancedMacro(text, 'textsubscript', inner => `<sub>${inner}</sub>`)
    text = replaceBalancedMacro(
      text,
      'texttt',
      inner => `<code class="rounded bg-slate-100 px-1 py-0.5 font-mono text-[11px] text-slate-800">${inner}</code>`,
    )
    text = replaceBalancedMacro(
      text,
      'url',
      inner => `<a href="${inner}" target="_blank" rel="noopener noreferrer" class="text-blue-700 underline">${inner}</a>`,
    )
    text = replaceBalancedMacro(
      text,
      'cite',
      inner => `<span class="text-blue-700 font-semibold">[${inner}]</span>`,
    )
    text = replaceBalancedMacro(
      text,
      'ref',
      inner => `<span class="text-slate-700 font-semibold">${inner}</span>`,
    )
    text = replaceBalancedMacro(
      text,
      'eqref',
      inner => `<span class="text-slate-700 font-semibold">(${inner})</span>`,
    )
    text = replaceBalancedMacro(
      text,
      'footnote',
      inner => `<span class="text-[11px] text-slate-500 italic"> (${inner})</span>`,
    )
    text = replaceBalancedMacro(text, 'label', () => '')
  }

  text = text
    .replace(/\\href\{([^}]*)\}\{([^}]*)\}/g, '<a href="$1" target="_blank" rel="noopener noreferrer" class="text-blue-700 underline">$2</a>')
    .replace(/\\hspace\*?\{([^}]+)\}/g, (_, len) => `<span style="display:inline-block;width:${parseLatexLengthToPx(len)}px"></span>`)
    .replace(/\\vspace\*?\{([^}]+)\}/g, (_, len) => `<span style="display:block;height:${parseLatexLengthToPx(len)}px"></span>`)
    .replace(/\\qquad\b/g, '<span style="display:inline-block;width:2em"></span>')
    .replace(/\\quad\b/g, '<span style="display:inline-block;width:1em"></span>')
    .replace(/\\(smallskip|medskip|bigskip)\b/g, (_, kind) => {
      const h = kind === 'smallskip' ? 4 : kind === 'medskip' ? 10 : 18
      return `<span style="display:block;height:${h}px"></span>`
    })
    .replace(/\\(?:noindent|centering|raggedright|raggedleft|bfseries|itshape|scshape|normalsize|small|footnotesize|tiny|large|Large|LARGE|huge|Huge)\b/g, '')
    .replace(/\\(?:newline|\\)\s*(?:\[([^\]]+)\])?/g, (_, len) =>
      len
        ? `<br/><span style="display:block;height:${parseLatexLengthToPx(len)}px"></span>`
        : '<br/>'
    )
    .replace(/~/g, '&nbsp;')
    .replace(/``/g, '&ldquo;')
    .replace(/''/g, '&rdquo;')
    .replace(/---/g, '&mdash;')
    .replace(/--/g, '&ndash;')
    .replace(/\\%/g, '%')
    .replace(/\\&amp;/g, '&amp;')
    .replace(/\\_/g, '_')
    .replace(/\\#/g, '#')
    .replace(/\\\$/g, '$')

  mathTokens.forEach((html, idx) => {
    text = text.replace(`@@MATH_${idx}@@`, html)
  })
  return text
}

type ParsedBlock =
  | { type: 'maketitle'; title: string; author: string | null; date: string | null }
  | { type: 'abstract'; text: string }
  | { type: 'section'; level: 1 | 2 | 3; number: string; title: string; numbered: boolean }
  | { type: 'paragraph'; html: string; align?: 'center' | 'left' | 'right'; noindent?: boolean }
  | { type: 'math'; html: string }
  | { type: 'vspace'; px: number }
  | { type: 'pagebreak' }
  | { type: 'rule' }
  | { type: 'quote'; html: string }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'figure'; filename: string; caption: string }
  | { type: 'table'; caption: string; rows: string[][]; alignments: string[] }
  | { type: 'bibliography'; items: { key: string; text: string }[] }

function parseLatexDocument(source: string) {
  // Strip comments
  const noComments = source.replace(/(?<!\\)%.*$/gm, '')

  const title = extractBraceArg(noComments, 'title')
  const author = extractBraceArg(noComments, 'author')
  const date = extractBraceArg(noComments, 'date')
  const isTwoColumn = /\\documentclass\[[^\]]*\btwocolumn\b[^\]]*\]/.test(noComments)

  const docMatch = noComments.match(/\\begin\{document\}([\s\S]*?)\\end\{document\}/)
  let body = docMatch
    ? docMatch[1]
    : noComments
        // If user didn't wrap in \begin{document}, strip preamble commands so they don't render as text
        .replace(/^\\(?:documentclass|usepackage|geometry|hypersetup|bibliographystyle|newcommand|renewcommand|title|author|date)(?:\[[^\]]*\])?\{[^\n]*\}\s*$/gm, '')

  const blockTokens: ParsedBlock[] = []
  const pushToken = (block: ParsedBlock): string => {
    const token = `\n\n@@BLOCK_${blockTokens.length}@@\n\n`
    blockTokens.push(block)
    return token
  }

  // \maketitle — only render title/author/date if \maketitle is in the code AND \title exists
  body = body.replace(/\\maketitle\b/g, () => {
    if (!title) return ''
    return pushToken({ type: 'maketitle', title, author, date })
  })

  // Abstract
  body = body.replace(/\\begin\{abstract\}([\s\S]*?)\\end\{abstract\}/g, (_, inner) =>
    pushToken({ type: 'abstract', text: inner.trim() })
  )

  // Equations
  body = body.replace(/\\begin\{equation\*?\}([\s\S]*?)\\end\{equation\*?\}/g, (_, expr) =>
    pushToken({ type: 'math', html: renderKatex(expr, true) })
  )
  body = body.replace(/\\begin\{align\*?\}([\s\S]*?)\\end\{align\*?\}/g, (_, expr) =>
    pushToken({ type: 'math', html: renderKatex(`\\begin{aligned}${expr}\\end{aligned}`, true) })
  )
  body = body.replace(/\$\$([\s\S]+?)\$\$/g, (_, expr) =>
    pushToken({ type: 'math', html: renderKatex(expr, true) })
  )
  body = body.replace(/\\\[([\s\S]+?)\\\]/g, (_, expr) =>
    pushToken({ type: 'math', html: renderKatex(expr, true) })
  )

  // Figures
  body = body.replace(/\\begin\{figure\*?\}(?:\[[^\]]*\])?([\s\S]*?)\\end\{figure\*?\}/g, (_, inner) => {
    const imgMatch = inner.match(/\\includegraphics(?:\[[^\]]*\])?\{([^}]+)\}/)
    const caption = extractBraceArg(inner, 'caption') ?? ''
    return pushToken({
      type: 'figure',
      filename: imgMatch ? imgMatch[1].trim() : '',
      caption,
    })
  })

  body = body.replace(/\\includegraphics(?:\[[^\]]*\])?\{([^}]+)\}/g, (_, filename) =>
    pushToken({ type: 'figure', filename: filename.trim(), caption: '' })
  )

  // Tables
  body = body.replace(/\\begin\{table\*?\}(?:\[[^\]]*\])?([\s\S]*?)\\end\{table\*?\}/g, (_, inner) => {
    const caption = extractBraceArg(inner, 'caption') ?? ''
    const tabMatch = inner.match(/\\begin\{tabular\}\{([^}]*)\}([\s\S]*?)\\end\{tabular\}/)
    const colSpec = tabMatch ? tabMatch[1] : ''
    const alignments = colSpec.replace(/[^lcr]/g, '').split('')
    const tabBody = tabMatch ? tabMatch[2] : inner
    const cleaned = tabBody
      .replace(/\\(toprule|midrule|bottomrule|hline|cline\{[^}]*\})/g, '')
      .trim()
    const rows = cleaned
      .split(/\\\\/)
      .map((r: string) => r.trim())
      .filter(Boolean)
      .map((r: string) => r.split('&').map((c: string) => c.trim()))
    return pushToken({ type: 'table', caption, rows, alignments })
  })

  // Center / flushleft / flushright / quote environments
  body = body.replace(/\\begin\{(center|flushleft|flushright)\}([\s\S]*?)\\end\{\1\}/g, (_, env, inner) => {
    const align = env === 'center' ? 'center' : env === 'flushright' ? 'right' : 'left'
    return pushToken({ type: 'paragraph', html: renderInlineLatex(inner.trim()), align, noindent: true })
  })
  body = body.replace(/\\begin\{quote\}([\s\S]*?)\\end\{quote\}/g, (_, inner) =>
    pushToken({ type: 'quote', html: renderInlineLatex(inner.trim()) })
  )

  // Lists
  body = body.replace(/\\begin\{(itemize|enumerate)\}([\s\S]*?)\\end\{\1\}/g, (_, kind, inner) => {
    const items = inner
      .split(/\\item\b/)
      .map((s: string) => s.trim())
      .filter(Boolean)
    return pushToken({ type: 'list', ordered: kind === 'enumerate', items })
  })

  // Bibliography
  body = body.replace(/\\begin\{thebibliography\}\{[^}]*\}([\s\S]*?)\\end\{thebibliography\}/g, (_, inner) => {
    const parts = inner.split(/\\bibitem(?:\[[^\]]*\])?\{([^}]+)\}/)
    const items: { key: string; text: string }[] = []
    for (let i = 1; i < parts.length; i += 2) {
      items.push({ key: parts[i].trim(), text: (parts[i + 1] ?? '').trim() })
    }
    return pushToken({ type: 'bibliography', items })
  })

  // Standalone vertical spacing, pagebreaks, rules
  body = body.replace(/\\vspace\*?\{([^}]+)\}/g, (_, len) =>
    pushToken({ type: 'vspace', px: parseLatexLengthToPx(len) })
  )
  body = body.replace(/\\(smallskip|medskip|bigskip)\b/g, (_, kind) => {
    const px = kind === 'smallskip' ? 6 : kind === 'medskip' ? 14 : 24
    return pushToken({ type: 'vspace', px })
  })
  body = body.replace(/\\(newpage|clearpage|pagebreak)\b/g, () => pushToken({ type: 'pagebreak' }))
  body = body.replace(/\\(?:hrule|rule\{[^}]*\}\{[^}]*\})/g, () => pushToken({ type: 'rule' }))

  // Sections & paragraphs
  const blocks: ParsedBlock[] = []
  let s1 = 0
  let s2 = 0
  let s3 = 0

  body = body.replace(/(\\(?:sub){0,2}section\*?\{[^}]+\})/g, '\n\n$1\n\n')

  const chunks = body.split(/\n\s*\n/)
  for (const rawChunk of chunks) {
    const chunk = rawChunk.trim()
    if (!chunk) continue

    const tokenMatch = chunk.match(/^@@BLOCK_(\d+)@@$/)
    if (tokenMatch) {
      blocks.push(blockTokens[Number(tokenMatch[1])])
      continue
    }

    if (chunk.includes('@@BLOCK_')) {
      const subParts = chunk.split(/(@@BLOCK_\d+@@)/)
      for (const sp of subParts) {
        const trimmed = sp.trim()
        if (!trimmed) continue
        const tm = trimmed.match(/^@@BLOCK_(\d+)@@$/)
        if (tm) {
          blocks.push(blockTokens[Number(tm[1])])
        } else {
          blocks.push({
            type: 'paragraph',
            html: renderInlineLatex(trimmed),
            noindent: trimmed.startsWith('\\noindent'),
          })
        }
      }
      continue
    }

    const secMatch = chunk.match(/^\\(section|subsection|subsubsection)(\*?)\{([\s\S]+)\}$/)
    if (secMatch) {
      const kind = secMatch[1]
      const numbered = secMatch[2] !== '*'
      const secTitle = secMatch[3].trim()
      if (kind === 'section') {
        if (numbered) { s1 += 1; s2 = 0; s3 = 0 }
        blocks.push({ type: 'section', level: 1, number: `${s1}`, title: secTitle, numbered })
      } else if (kind === 'subsection') {
        if (numbered) { s2 += 1; s3 = 0 }
        blocks.push({ type: 'section', level: 2, number: `${s1}.${s2}`, title: secTitle, numbered })
      } else {
        if (numbered) { s3 += 1 }
        blocks.push({ type: 'section', level: 3, number: `${s1}.${s2}.${s3}`, title: secTitle, numbered })
      }
      continue
    }

    blocks.push({
      type: 'paragraph',
      html: renderInlineLatex(chunk),
      noindent: chunk.startsWith('\\noindent'),
    })
  }

  return { isTwoColumn, blocks }
}

export function extractTitleFromLatex(source: string): string | null {
  return extractBraceArg(source, 'title')
}

export function buildLatexDocument(content: string): string {
  if (/\\documentclass|\\begin\{document\}/.test(content)) {
    return content
  }
  const body = content
    .replace(/^### (.+)$/gm, '\\subsubsection{$1}')
    .replace(/^## (.+)$/gm, '\\section{$1}')
    .replace(/^# (.+)$/gm, '\\section*{$1}')
    .replace(/\*\*(.+?)\*\*/g, '\\textbf{$1}')
    .replace(/\*(.+?)\*/g, '\\textit{$1}')
    .trim()

  return `\\documentclass[11pt,a4paper]{article}
\\usepackage[utf8]{inputenc}
\\usepackage{amsmath,amssymb,graphicx,booktabs,hyperref}

\\begin{document}

${body}

\\end{document}
`
}

export function LatexPaperPreview({ source, assets, formatMode }: LatexPaperPreviewProps) {
  const assetMap = useMemo(() => {
    const map = new Map<string, string>()
    for (const a of assets) {
      map.set(a.name.toLowerCase(), a.dataUrl)
    }
    return map
  }, [assets])

  const parsed = useMemo(() => {
    if (formatMode !== 'latex') return null
    return parseLatexDocument(source)
  }, [source, formatMode])

  if (formatMode === 'markdown') {
    return (
      <div className="paper-sheet mx-auto max-w-[760px] bg-white shadow-md border border-slate-200 rounded-lg px-10 py-12 min-h-full">
        <MarkdownMessage content={source} />
      </div>
    )
  }

  if (!parsed) return null

  return (
    <div
      className="paper-sheet mx-auto max-w-[794px] bg-white shadow-md border border-slate-200 rounded-sm px-14 py-14 text-slate-900 min-h-full"
      style={{ fontFamily: "'Latin Modern Roman', 'Computer Modern', 'Georgia', 'Times New Roman', serif" }}
    >
      <div className={parsed.isTwoColumn ? 'columns-2 gap-7' : 'space-y-3.5'}>
        {parsed.blocks.map((block, idx) => {
          if (block.type === 'maketitle') {
            return (
              <header key={idx} className="text-center mb-6 pb-4 [column-span:all]">
                <h1
                  className="text-[22px] font-bold leading-snug text-slate-900 mb-2"
                  dangerouslySetInnerHTML={{ __html: renderInlineLatex(block.title) }}
                />
                {block.author && (
                  <p
                    className="text-[14px] text-slate-800"
                    dangerouslySetInnerHTML={{ __html: renderInlineLatex(block.author) }}
                  />
                )}
                {block.date && (
                  <p className="text-[12px] text-slate-600 mt-1">
                    {block.date === '\\today' ? new Date().toLocaleDateString() : block.date}
                  </p>
                )}
              </header>
            )
          }

          if (block.type === 'abstract') {
            return (
              <section key={idx} className="mb-6 px-8 [column-span:all]">
                <h2 className="text-[12px] font-bold text-slate-900 text-center mb-1.5">
                  Abstract
                </h2>
                <p
                  className="text-[12.5px] leading-[1.6] text-slate-800 text-justify"
                  dangerouslySetInnerHTML={{ __html: renderInlineLatex(block.text) }}
                />
              </section>
            )
          }

          if (block.type === 'section') {
            if (block.level === 1) {
              return (
                <h2 key={idx} className="text-[17px] font-bold text-slate-900 pt-3 pb-0.5">
                  {block.numbered ? `${block.number} ` : ''}
                  <span dangerouslySetInnerHTML={{ __html: renderInlineLatex(block.title) }} />
                </h2>
              )
            }
            if (block.level === 2) {
              return (
                <h3 key={idx} className="text-[15px] font-bold text-slate-900 pt-2">
                  {block.numbered ? `${block.number} ` : ''}
                  <span dangerouslySetInnerHTML={{ __html: renderInlineLatex(block.title) }} />
                </h3>
              )
            }
            return (
              <h4 key={idx} className="text-[13.5px] font-bold text-slate-800 pt-1">
                {block.numbered ? `${block.number} ` : ''}
                <span dangerouslySetInnerHTML={{ __html: renderInlineLatex(block.title) }} />
              </h4>
            )
          }

          if (block.type === 'paragraph') {
            const alignCls =
              block.align === 'center'
                ? 'text-center'
                : block.align === 'right'
                ? 'text-right'
                : 'text-justify'
            return (
              <p
                key={idx}
                className={`text-[13.5px] leading-[1.7] text-slate-900 ${alignCls}`}
                dangerouslySetInnerHTML={{ __html: block.html }}
              />
            )
          }

          if (block.type === 'vspace') {
            return <div key={idx} style={{ height: `${block.px}px` }} aria-hidden="true" />
          }

          if (block.type === 'pagebreak') {
            return (
              <div key={idx} className="my-6 border-t border-dashed border-slate-300 relative [column-span:all]">
                <span className="absolute -top-2.5 left-1/2 -translate-x-1/2 bg-white px-2 text-[10px] font-sans text-slate-400 uppercase tracking-widest">
                  Page Break
                </span>
              </div>
            )
          }

          if (block.type === 'rule') {
            return <hr key={idx} className="my-3 border-slate-800" />
          }

          if (block.type === 'quote') {
            return (
              <blockquote
                key={idx}
                className="my-2 px-6 text-[13px] leading-relaxed text-slate-800 italic"
                dangerouslySetInnerHTML={{ __html: block.html }}
              />
            )
          }

          if (block.type === 'math') {
            return (
              <div
                key={idx}
                className="my-2.5 py-1 text-center overflow-x-auto"
                dangerouslySetInnerHTML={{ __html: block.html }}
              />
            )
          }

          if (block.type === 'list') {
            const Tag = block.ordered ? 'ol' : 'ul'
            return (
              <Tag
                key={idx}
                className={`${block.ordered ? 'list-decimal' : 'list-disc'} pl-6 space-y-1 text-[13.5px] leading-relaxed text-slate-900`}
              >
                {block.items.map((item, i) => (
                  <li key={i} dangerouslySetInnerHTML={{ __html: renderInlineLatex(item) }} />
                ))}
              </Tag>
            )
          }

          if (block.type === 'figure') {
            const base = block.filename.split('/').pop()?.toLowerCase() ?? ''
            const src = assetMap.get(block.filename.toLowerCase()) ?? assetMap.get(base)
            return (
              <figure key={idx} className="my-4 flex flex-col items-center break-inside-avoid">
                {src ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={src}
                    alt={block.caption || block.filename}
                    className="max-h-72 object-contain"
                  />
                ) : (
                  <div className="w-full max-w-md border border-dashed border-slate-300 rounded p-4 text-center bg-slate-50">
                    <p className="text-xs font-sans font-semibold text-slate-500">
                      Image not uploaded: <code>{block.filename || 'unnamed'}</code>
                    </p>
                  </div>
                )}
                {block.caption && (
                  <figcaption
                    className="mt-2 text-[12px] text-slate-700 text-center max-w-lg"
                    dangerouslySetInnerHTML={{ __html: `<strong>Figure:</strong> ${renderInlineLatex(block.caption)}` }}
                  />
                )}
              </figure>
            )
          }

          if (block.type === 'table') {
            const [header, ...bodyRows] = block.rows
            return (
              <div key={idx} className="my-4 break-inside-avoid">
                {block.caption && (
                  <p
                    className="text-[12px] text-slate-800 text-center mb-1.5"
                    dangerouslySetInnerHTML={{ __html: `<strong>Table:</strong> ${renderInlineLatex(block.caption)}` }}
                  />
                )}
                <div className="overflow-x-auto">
                  <table className="mx-auto border-y-2 border-slate-900 text-[12px]">
                    {header && (
                      <thead className="border-b border-slate-600">
                        <tr>
                          {header.map((cell, ci) => {
                            const al = block.alignments[ci] === 'c' ? 'text-center' : block.alignments[ci] === 'r' ? 'text-right' : 'text-left'
                            return (
                              <th
                                key={ci}
                                className={`px-3.5 py-1.5 font-bold text-slate-900 ${al}`}
                                dangerouslySetInnerHTML={{ __html: renderInlineLatex(cell) }}
                              />
                            )
                          })}
                        </tr>
                      </thead>
                    )}
                    <tbody className="divide-y divide-slate-200">
                      {bodyRows.map((row, ri) => (
                        <tr key={ri}>
                          {row.map((cell, ci) => {
                            const al = block.alignments[ci] === 'c' ? 'text-center' : block.alignments[ci] === 'r' ? 'text-right' : 'text-left'
                            return (
                              <td
                                key={ci}
                                className={`px-3.5 py-1.5 text-slate-800 ${al}`}
                                dangerouslySetInnerHTML={{ __html: renderInlineLatex(cell) }}
                              />
                            )
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )
          }

          if (block.type === 'bibliography') {
            return (
              <section key={idx} className="pt-4 mt-4 border-t border-slate-200">
                <h2 className="text-[16px] font-bold text-slate-900 mb-2">References</h2>
                <ol className="space-y-1.5 text-[12px] leading-relaxed text-slate-800">
                  {block.items.map((item, i) => (
                    <li key={i}>
                      <span className="font-semibold text-slate-900">[{item.key}]</span>{' '}
                      <span dangerouslySetInnerHTML={{ __html: renderInlineLatex(item.text) }} />
                    </li>
                  ))}
                </ol>
              </section>
            )
          }

          return null
        })}
      </div>
    </div>
  )
}
