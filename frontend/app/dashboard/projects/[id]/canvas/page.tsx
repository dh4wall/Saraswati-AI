'use client'

import { useState, useEffect, useRef } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { useParams, useRouter } from 'next/navigation'
import { AppShell } from '@/components/AppShell'
import { compileLatex, getProject, getProjectNotes, type Note, type Project } from '@/lib/api'
import { createClient } from '@/lib/supabase/client'
import { MarkdownMessage } from '@/components/MarkdownMessage'
import {
  LatexPaperPreview,
  buildLatexDocument,
  extractTitleFromLatex,
  type PaperAsset,
} from '@/components/LatexPaperPreview'

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000'

interface CanvasMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  tag?: string
}

function defaultLatexTemplate(title: string, description?: string): string {
  return `\\documentclass[11pt,a4paper]{article}
\\usepackage[utf8]{inputenc}
\\usepackage{amsmath,amssymb,graphicx,booktabs,hyperref}

\\title{${title || 'Research Paper Title'}}
\\author{Author Name}
\\date{\\today}

\\begin{document}
\\maketitle

\\begin{abstract}
${description || 'Write a concise summary of your research problem, methodology, and key findings here.'}
\\end{abstract}

\\section{Introduction}
Introduce the motivation, problem statement, and main contributions of your work. You can cite prior work using \\cite{vaswani2017} and write inline math such as $\\text{Attention}(Q,K,V) = \\text{softmax}(\\frac{QK^T}{\\sqrt{d_k}})V$.

\\section{Methodology}
Describe your proposed approach here.

\\begin{equation}
\\mathcal{L}(\\theta) = \\sum_{i=1}^{N} \\ell(f_\\theta(x_i), y_i)
\\end{equation}

\\section{Results and Discussion}
Present your quantitative comparisons and qualitative analysis.

\\begin{thebibliography}{9}
\\bibitem{vaswani2017}
A. Vaswani et al., \x60\x60Attention Is All You Need,'' NeurIPS, 2017.
\\end{thebibliography}

\\end{document}
`
}

export default function CanvasPage() {
  const router = useRouter()
  const params = useParams()
  const projectId = params?.id as string

  const [project, setProject] = useState<Project | null>(null)
  const [notes, setNotes] = useState<Note[]>([])
  const [doc, setDoc] = useState('')
  const [formatMode, setFormatMode] = useState<'latex' | 'markdown'>('latex')
  const [viewMode, setViewMode] = useState<'code' | 'split' | 'preview'>('split')
  const [assets, setAssets] = useState<PaperAsset[]>([])
  const [showAi, setShowAi] = useState(true)
  const [showAssets, setShowAssets] = useState(false)
  const [showExport, setShowExport] = useState(false)
  const [showCritiqueModal, setShowCritiqueModal] = useState(false)
  const [customGuidelines, setCustomGuidelines] = useState('')
  const [savedAt, setSavedAt] = useState<string | null>(null)
  const [chatInput, setChatInput] = useState('')
  const [messages, setMessages] = useState<CanvasMessage[]>([
    {
      id: 'init',
      role: 'assistant',
      content:
        "Hello! I'm your AI LaTeX & writing assistant. Ask me to draft a section, format a LaTeX table/equation, or run **Critique** with your custom review guidelines.",
    },
  ])
  const [sending, setSending] = useState(false)
  const [critiquing, setCritiquing] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [compiling, setCompiling] = useState(false)
  const [compiledPdfUrl, setCompiledPdfUrl] = useState<string | null>(null)
  const [compileError, setCompileError] = useState<string | null>(null)
  const [compileLog, setCompileLog] = useState<string>('')
  const [showCompileLog, setShowCompileLog] = useState(false)
  const [hasUncompiledChanges, setHasUncompiledChanges] = useState(false)

  const chatEndRef = useRef<HTMLDivElement>(null)
  const editorRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const storageKey = `saraswati_canvas_doc_${projectId}`
  const assetsKey = `saraswati_canvas_assets_${projectId}`
  const modeKey = `saraswati_canvas_mode_${projectId}`
  const guidelinesKey = `saraswati_canvas_guidelines_${projectId}`
  const canvasChatId = `${projectId}:canvas`

  const persistMessage = async (
    msgType: 'user' | 'assistant',
    content: string,
    metadata?: Record<string, unknown>,
  ) => {
    try {
      const supabase = createClient()
      const { data: { session } } = await supabase.auth.getSession()
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (session?.access_token) {
        headers['Authorization'] = `Bearer ${session.access_token}`
      }
      await fetch(`${API_URL}/api/v1/projects/${encodeURIComponent(canvasChatId)}/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ msg_type: msgType, content, metadata }),
      })
    } catch {
      // non-fatal
    }
  }

  useEffect(() => {
    if (!projectId) return
    let active = true

    const load = async () => {
      const savedDraft = typeof window !== 'undefined' ? localStorage.getItem(storageKey) : null
      const savedAssets = typeof window !== 'undefined' ? localStorage.getItem(assetsKey) : null
      const savedMode = typeof window !== 'undefined' ? localStorage.getItem(modeKey) : null
      const savedGuides = typeof window !== 'undefined' ? localStorage.getItem(guidelinesKey) : null

      if (savedAssets) {
        try { setAssets(JSON.parse(savedAssets) as PaperAsset[]) } catch { /* ignore */ }
      }
      if (savedMode === 'latex' || savedMode === 'markdown') {
        setFormatMode(savedMode)
      }
      if (savedGuides) {
        setCustomGuidelines(savedGuides)
      }

      try {
        const supabase = createClient()
        const { data: { session } } = await supabase.auth.getSession()
        const msgHeaders: Record<string, string> = {}
        if (session?.access_token) {
          msgHeaders['Authorization'] = `Bearer ${session.access_token}`
        }

        const [proj, projNotes, msgResp] = await Promise.all([
          getProject(projectId).catch(() => null),
          getProjectNotes(projectId).catch(() => [] as Note[]),
          fetch(`${API_URL}/api/v1/projects/${encodeURIComponent(canvasChatId)}/messages`, { headers: msgHeaders }).catch(() => null),
        ])
        if (!active) return
        if (proj) {
          setProject(proj)
          setDoc(savedDraft ?? defaultLatexTemplate(proj.title, proj.description))
        } else {
          setDoc(savedDraft ?? defaultLatexTemplate('Research Paper'))
        }
        setNotes(projNotes)

        if (msgResp && msgResp.ok) {
          const rows = (await msgResp.json()) as Array<{
            id: number
            msg_type: string
            content?: string
            metadata?: Record<string, unknown>
          }>
          const restored = rows
            .filter(r => (r.msg_type === 'user' || r.msg_type === 'assistant') && r.content)
            .map(r => ({
              id: `db_${r.id}`,
              role: r.msg_type as 'user' | 'assistant',
              content: r.content ?? '',
              tag: typeof r.metadata?.tag === 'string' ? r.metadata.tag : undefined,
            }))
          if (restored.length > 0) {
            setMessages(restored)
          }
        }
      } catch {
        if (!active) return
        setDoc(savedDraft ?? defaultLatexTemplate('Research Paper'))
      }
    }
    load()
    return () => { active = false }
  }, [projectId])

  useEffect(() => {
    if (!projectId || !doc) return
    const t = setTimeout(() => {
      localStorage.setItem(storageKey, doc)
      localStorage.setItem(modeKey, formatMode)
      setSavedAt(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))
    }, 350)
    return () => clearTimeout(t)
  }, [doc, formatMode, projectId, storageKey, modeKey])

  useEffect(() => {
    if (!projectId) return
    try {
      localStorage.setItem(assetsKey, JSON.stringify(assets))
    } catch {
      // ignore storage quota overflow
    }
  }, [assets, projectId, assetsKey])

  useEffect(() => {
    if (!projectId) return
    localStorage.setItem(guidelinesKey, customGuidelines)
  }, [customGuidelines, projectId, guidelinesKey])

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages])

  useEffect(() => {
    return () => {
      if (compiledPdfUrl) URL.revokeObjectURL(compiledPdfUrl)
    }
  }, [compiledPdfUrl])

  const handleCompile = async (): Promise<string | null> => {
    if (compiling) return null
    if (formatMode === 'markdown') {
      setHasUncompiledChanges(false)
      return null
    }
    setCompiling(true)
    setCompileError(null)
    try {
      const res = await compileLatex(
        doc,
        assets.map(a => ({ name: a.name, data_url: a.dataUrl })),
      )
      setCompileLog(res.log || '')
      if (res.success && res.pdf_base64) {
        const binary = atob(res.pdf_base64)
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
        const blob = new Blob([bytes], { type: 'application/pdf' })
        const url = URL.createObjectURL(blob)
        setCompiledPdfUrl(prev => {
          if (prev) URL.revokeObjectURL(prev)
          return url
        })
        setHasUncompiledChanges(false)
        if (viewMode === 'code') setViewMode('split')
        return url
      } else {
        setCompileError(res.error || 'LaTeX compilation failed.')
        setShowCompileLog(true)
        return null
      }
    } catch (err) {
      setCompileError(err instanceof Error ? err.message : 'Failed to reach compiler.')
      return null
    } finally {
      setCompiling(false)
    }
  }

  const insertAtCursor = (snippet: string) => {
    const el = editorRef.current
    if (!el) {
      setDoc(prev => prev + '\n' + snippet)
      return
    }
    const start = el.selectionStart ?? doc.length
    const end = el.selectionEnd ?? doc.length
    const next = doc.slice(0, start) + snippet + doc.slice(end)
    setDoc(next)
    setTimeout(() => {
      el.focus()
      const pos = start + snippet.length
      el.setSelectionRange(pos, pos)
    }, 0)
  }

  const handleImageUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files
    if (!files) return
    Array.from(files).forEach(file => {
      const reader = new FileReader()
      reader.onload = () => {
        const dataUrl = typeof reader.result === 'string' ? reader.result : ''
        if (!dataUrl) return
        const safeName = file.name.replace(/\s+/g, '_')
        setAssets(prev => {
          const filtered = prev.filter(a => a.name !== safeName)
          return [...filtered, { name: safeName, dataUrl }]
        })
      }
      reader.readAsDataURL(file)
    })
    e.target.value = ''
  }

  const streamEndpoint = async (
    endpoint: string,
    body: Record<string, unknown>,
    userVisiblePrompt: string,
    tag?: string,
  ) => {
    if (sending || !projectId) return
    const userMsg: CanvasMessage = { id: `u_${Date.now()}`, role: 'user', content: userVisiblePrompt }
    const assistantId = `a_${Date.now()}`

    setMessages(prev => [...prev, userMsg, { id: assistantId, role: 'assistant', content: '', tag }])
    setSending(true)
    void persistMessage('user', userVisiblePrompt)

    let assistantContent = ''
    try {
      const supabase = createClient()
      const { data: { session } } = await supabase.auth.getSession()
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (session?.access_token) {
        headers['Authorization'] = `Bearer ${session.access_token}`
      }

      const resp = await fetch(`${API_URL}${endpoint}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      })
      if (!resp.ok || !resp.body) throw new Error(`API error ${resp.status}`)

      const reader = resp.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''

      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue
          try {
            const event = JSON.parse(line.slice(6)) as { type: string; content?: string }
            if (event.type === 'text' && event.content) {
              assistantContent += event.content
              setMessages(prev =>
                prev.map(m => (m.id === assistantId ? { ...m, content: m.content + event.content } : m))
              )
            } else if (event.type === 'error' && event.content) {
              setMessages(prev =>
                prev.map(m => (m.id === assistantId ? { ...m, content: event.content ?? 'Error generating response.' } : m))
              )
            }
          } catch {
            // ignore malformed SSE chunk
          }
        }
      }
    } catch {
      setMessages(prev =>
        prev.map(m =>
          m.id === assistantId ? { ...m, content: 'Failed to reach the backend. Is FastAPI running?' } : m
        )
      )
    } finally {
      setSending(false)
      setCritiquing(false)
      if (assistantContent) {
        void persistMessage('assistant', assistantContent, tag ? { tag } : undefined)
      }
    }
  }

  const effectiveTitle = extractTitleFromLatex(doc) ?? project?.title ?? 'Research Paper'

  const sendMessage = () => {
    if (!chatInput.trim() || sending) return
    const text = chatInput.trim()
    setChatInput('')
    const history = messages.map(m => ({ role: m.role, content: m.content }))
    const notesContext = notes.length > 0
      ? `\n\nSaved research notes (${notes.length}):\n` + notes.slice(0, 5).map(n => `- ${n.content}`).join('\n')
      : ''
    const assetsContext = assets.length > 0
      ? `\n\nUploaded image files available for \\includegraphics{filename}: ${assets.map(a => a.name).join(', ')}`
      : ''
    const prompt =
      `You are helping write an academic paper in ${formatMode.toUpperCase()} format.\n` +
      `Current draft:\n\`\`\`${formatMode}\n${doc.slice(0, 4500)}\n\`\`\`${notesContext}${assetsContext}\n\n` +
      `User request: ${text}\n` +
      `When providing edits or new sections, output clean ${formatMode === 'latex' ? 'LaTeX' : 'Markdown'} code blocks ready to insert.`

    void streamEndpoint(
      '/api/v1/chat/research',
      { project_id: projectId, message: prompt, history },
      text,
    )
  }

  const runCritique = () => {
    if (sending || critiquing) return
    setShowCritiqueModal(false)
    setCritiquing(true)
    const label = customGuidelines.trim()
      ? 'Critique draft (default rubric + custom guidelines)'
      : 'Critique draft (default academic rubric)'

    void streamEndpoint(
      '/api/v1/chat/critique',
      {
        project_id: projectId,
        title: effectiveTitle,
        content: doc,
        format_mode: formatMode,
        custom_guidelines: customGuidelines.trim() || null,
      },
      label,
      'Critique Agent',
    )
  }

  const downloadBlob = (content: string, ext: string, mime: string) => {
    const slug = effectiveTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
    const blob = new Blob([content], { type: mime })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${slug || 'research-paper'}.${ext}`
    a.click()
    URL.revokeObjectURL(url)
    setShowExport(false)
  }

  const handleExportPdf = async () => {
    setShowExport(false)
    if (formatMode === 'markdown') {
      if (viewMode === 'code') {
        setViewMode('split')
        setTimeout(() => window.print(), 150)
      } else {
        window.print()
      }
      return
    }
    const pdfUrl = (!compiledPdfUrl || hasUncompiledChanges) ? await handleCompile() : compiledPdfUrl
    if (!pdfUrl) return
    const slug = effectiveTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
    const a = document.createElement('a')
    a.href = pdfUrl
    a.download = `${slug || 'research-paper'}.pdf`
    a.click()
  }

  const handleCopy = (id: string, text: string) => {
    void navigator.clipboard.writeText(text)
    setCopiedId(id)
    setTimeout(() => setCopiedId(null), 1500)
  }

  return (
    <AppShell currentPath="/dashboard/projects">
      {/* Print stylesheet — prints ONLY the compiled paper sheet as clean PDF */}
      <style>{`
        @media print {
          body * { visibility: hidden !important; }
          .paper-print-root, .paper-print-root * { visibility: visible !important; }
          .paper-print-root {
            position: fixed !important;
            inset: 0 !important;
            overflow: visible !important;
            background: white !important;
            padding: 0 !important;
          }
          .paper-sheet {
            box-shadow: none !important;
            border: none !important;
            max-width: 100% !important;
            padding: 0.5in !important;
          }
        }
      `}</style>

      {/* Canvas toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4 -mt-2">
        <div className="flex items-center gap-3">
          <button
            onClick={() => router.push('/dashboard/projects')}
            className="flex items-center gap-1.5 text-xs font-bold text-slate-500 hover:text-[color:var(--color-primary)] transition-colors"
          >
            <span className="material-symbols-outlined text-sm">arrow_back</span>
            Projects
          </button>
          <span className="text-slate-300">/</span>
          <span className="text-xs font-black text-[color:var(--color-deep-indigo)] truncate max-w-[180px]">
            {project?.title ?? 'Canvas'}
          </span>

          {/* Format toggle */}
          <div className="flex items-center bg-slate-100 rounded-lg p-0.5 border border-slate-200">
            {(['latex', 'markdown'] as const).map(m => (
              <button
                key={m}
                onClick={() => setFormatMode(m)}
                className={`px-2.5 py-1 rounded-md text-[11px] font-bold uppercase transition-all ${
                  formatMode === m ? 'bg-white text-[color:var(--color-primary)] shadow-xs' : 'text-slate-500'
                }`}
              >
                {m === 'latex' ? 'LaTeX' : 'MD'}
              </button>
            ))}
          </div>

          {/* Overleaf View mode switcher */}
          <div className="flex items-center bg-slate-100 rounded-lg p-0.5 border border-slate-200">
            {([
              { id: 'code', label: 'Code' },
              { id: 'split', label: 'Split' },
              { id: 'preview', label: 'Paper' },
            ] as const).map(v => (
              <button
                key={v.id}
                onClick={() => setViewMode(v.id)}
                className={`px-2.5 py-1 rounded-md text-[11px] font-bold transition-all ${
                  viewMode === v.id ? 'bg-white text-[color:var(--color-deep-indigo)] shadow-xs' : 'text-slate-500'
                }`}
              >
                {v.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2 relative">
          <button
            onClick={() => router.push(`/dashboard/explore/${projectId}?title=${encodeURIComponent(project?.title ?? effectiveTitle)}`)}
            className="flex items-center gap-1.5 text-xs font-bold px-3 py-2 rounded-xl border border-slate-200 text-slate-600 hover:bg-slate-50 transition-all"
          >
            <span className="material-symbols-outlined text-sm">travel_explore</span>
            Explore
          </button>

          {/* AI Assistant toggle */}
          <button
            onClick={() => setShowAi(s => !s)}
            className={`flex items-center gap-1.5 text-xs font-bold px-3 py-2 rounded-xl border transition-all ${
              showAi ? 'bg-blue-50 border-blue-200 text-[color:var(--color-primary)]' : 'border-slate-200 text-slate-600 hover:bg-slate-50'
            }`}
          >
            <span className="material-symbols-outlined text-sm">smart_toy</span>
            AI
          </button>

          {/* Images / Assets dropdown */}
          <div className="relative">
            <button
              onClick={() => { setShowAssets(s => !s); setShowExport(false) }}
              className={`flex items-center gap-1.5 text-xs font-bold px-3 py-2 rounded-xl border transition-all ${
                showAssets ? 'bg-blue-50 border-blue-200 text-[color:var(--color-primary)]' : 'border-slate-200 text-slate-600 hover:bg-slate-50'
              }`}
            >
              <span className="material-symbols-outlined text-sm">image</span>
              Images {assets.length > 0 ? `(${assets.length})` : ''}
              <span className="material-symbols-outlined text-sm">expand_more</span>
            </button>

            {showAssets && (
              <div className="absolute right-0 mt-2 w-80 bg-white rounded-2xl shadow-xl border border-slate-200 p-3.5 z-40">
                <div className="flex items-center justify-between mb-2.5">
                  <p className="text-xs font-black text-[color:var(--color-deep-indigo)]">Project Images</p>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    multiple
                    onChange={handleImageUpload}
                    className="hidden"
                  />
                  <button
                    onClick={() => fileInputRef.current?.click()}
                    className="flex items-center gap-1 text-[11px] font-bold px-2.5 py-1 rounded-lg bg-blue-50 text-[color:var(--color-primary)] hover:bg-blue-100 transition-colors"
                  >
                    <span className="material-symbols-outlined text-sm">upload</span>
                    Upload
                  </button>
                </div>

                {assets.length === 0 ? (
                  <p className="text-xs text-slate-400 italic py-3 text-center">No images uploaded yet.</p>
                ) : (
                  <div className="space-y-2 max-h-64 overflow-y-auto pr-0.5">
                    {assets.map(asset => (
                      <div key={asset.name} className="flex items-center gap-2.5 bg-slate-50 border border-slate-200 rounded-xl p-2">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={asset.dataUrl} alt={asset.name} className="w-9 h-9 rounded object-cover border border-slate-200 shrink-0" />
                        <div className="min-w-0 flex-1">
                          <p className="text-[11px] font-bold text-slate-700 truncate">{asset.name}</p>
                          <div className="flex items-center gap-2 mt-0.5">
                            <button
                              onClick={() => {
                                insertAtCursor(
                                  `\n\\begin{figure}[h]\n\\centering\n\\includegraphics[width=0.8\\linewidth]{${asset.name}}\n\\caption{Caption for ${asset.name}.}\n\\label{fig:${asset.name.replace(/[^a-zA-Z0-9]/g, '_')}}\n\\end{figure}\n`
                                )
                                setShowAssets(false)
                              }}
                              className="text-[10px] font-bold text-[color:var(--color-primary)] hover:underline"
                            >
                              + Insert Figure
                            </button>
                            <button
                              onClick={() => void navigator.clipboard.writeText(asset.name)}
                              className="text-[10px] font-semibold text-slate-400 hover:text-slate-600"
                            >
                              Copy name
                            </button>
                          </div>
                        </div>
                        <button
                          onClick={() => setAssets(prev => prev.filter(a => a.name !== asset.name))}
                          className="text-slate-300 hover:text-red-500 shrink-0"
                          title="Remove"
                        >
                          <span className="material-symbols-outlined text-sm">close</span>
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Compile button (Overleaf-style) */}
          {formatMode === 'latex' && (
            <button
              onClick={() => void handleCompile()}
              disabled={compiling}
              title="Compile LaTeX (Ctrl+S)"
              className="flex items-center gap-1.5 text-xs font-bold px-3.5 py-2 rounded-xl bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-60 transition-all shadow-xs"
            >
              <span className={`material-symbols-outlined text-sm ${compiling ? 'animate-spin' : ''}`}>
                {compiling ? 'progress_activity' : 'play_arrow'}
              </span>
              {compiling ? 'Compiling…' : hasUncompiledChanges ? 'Recompile *' : 'Compile'}
            </button>
          )}

          {/* Critique button (opens guidelines modal) */}
          <button
            onClick={() => setShowCritiqueModal(true)}
            disabled={critiquing || sending}
            className={`flex items-center gap-1.5 text-xs font-bold px-3.5 py-2 rounded-xl transition-all ${
              critiquing ? 'bg-amber-50 text-amber-600 border border-amber-200' : 'border border-slate-200 text-slate-700 hover:bg-slate-50'
            }`}
          >
            {critiquing ? (
              <><span className="w-2 h-2 rounded-full bg-amber-400 animate-pulse" /> Critiquing…</>
            ) : (
              <><span className="material-symbols-outlined text-sm">rate_review</span> Critique</>
            )}
          </button>

          {/* Export dropdown */}
          <div className="relative">
            <button
              onClick={() => { setShowExport(s => !s); setShowAssets(false) }}
              className="flex items-center gap-1.5 text-xs font-bold px-3.5 py-2 rounded-xl bg-[color:var(--color-primary)] text-white hover:bg-[color:var(--color-primary-dark)] transition-all"
            >
              <span className="material-symbols-outlined text-sm">download</span>
              Export
              <span className="material-symbols-outlined text-sm">expand_more</span>
            </button>

            {showExport && (
              <div className="absolute right-0 mt-2 w-48 bg-white rounded-2xl shadow-xl border border-slate-200 py-1.5 z-40">
                <button
                  onClick={() => downloadBlob(buildLatexDocument(doc), 'tex', 'application/x-tex;charset=utf-8')}
                  className="w-full px-4 py-2.5 text-left text-xs font-semibold text-slate-700 hover:bg-slate-50 flex items-center gap-2"
                >
                  <span className="material-symbols-outlined text-sm text-[color:var(--color-primary)]">code</span>
                  Export LaTeX (.tex)
                </button>
                <button
                  onClick={handleExportPdf}
                  className="w-full px-4 py-2.5 text-left text-xs font-semibold text-slate-700 hover:bg-slate-50 flex items-center gap-2"
                >
                  <span className="material-symbols-outlined text-sm text-rose-500">picture_as_pdf</span>
                  Export PDF (.pdf)
                </button>
                <button
                  onClick={() => downloadBlob(doc, 'md', 'text/markdown;charset=utf-8')}
                  className="w-full px-4 py-2.5 text-left text-xs font-semibold text-slate-700 hover:bg-slate-50 flex items-center gap-2"
                >
                  <span className="material-symbols-outlined text-sm text-slate-500">description</span>
                  Export Markdown (.md)
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Main 3-pane Overleaf Studio: AI Assistant | Code Editor | Compiled Paper */}
      <div className="flex gap-4" style={{ height: 'calc(100vh - 8.5rem)' }}>
        {/* Left — AI Writing & Critique Assistant */}
        {showAi && (
        <div className="w-80 shrink-0 flex flex-col bg-white rounded-2xl border border-slate-200 overflow-hidden">
          <div className="p-3.5 border-b border-slate-100 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-xl bg-[color:var(--color-primary)] flex items-center justify-center">
                <span className="material-symbols-outlined text-white text-sm">smart_toy</span>
              </div>
              <div>
                <p className="text-xs font-black text-[color:var(--color-deep-indigo)]">AI Writing Partner</p>
                <p className="text-[11px] text-green-500 font-semibold">● GraphRAG + Critique</p>
              </div>
            </div>
            {notes.length > 0 && (
              <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-blue-50 text-[color:var(--color-primary)]">
                {notes.length} note{notes.length !== 1 ? 's' : ''}
              </span>
            )}
          </div>

          <div className="flex-1 overflow-y-auto p-3.5 space-y-3">
            {messages.map((m) => (
              <motion.div
                key={m.id}
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}
              >
                <div className={`max-w-[92%] rounded-2xl px-3.5 py-2.5 text-xs leading-relaxed ${
                  m.role === 'user'
                    ? 'bg-[color:var(--color-primary)] text-white rounded-br-sm'
                    : 'bg-slate-50 text-slate-700 border border-slate-200 rounded-bl-sm'
                }`}>
                  {m.role === 'assistant' ? (
                    <>
                      <div className="flex items-center justify-between gap-2 mb-1">
                        <p className="text-[10px] font-bold text-[color:var(--color-primary)]">
                          {m.tag ?? 'Saraswati Agent'}
                        </p>
                        {m.content && (
                          <button
                            onClick={() => handleCopy(m.id, m.content)}
                            className="text-[10px] font-semibold text-slate-400 hover:text-[color:var(--color-primary)]"
                          >
                            {copiedId === m.id ? 'Copied' : 'Copy'}
                          </button>
                        )}
                      </div>
                      {m.content ? (
                        <MarkdownMessage content={m.content} className="text-xs" />
                      ) : (
                        <p className="text-slate-400 italic">{sending ? 'Thinking…' : ''}</p>
                      )}
                    </>
                  ) : (
                    <p className="whitespace-pre-wrap font-medium">{m.content}</p>
                  )}
                </div>
              </motion.div>
            ))}
            <div ref={chatEndRef} />
          </div>

          <div className="p-3 border-t border-slate-100">
            <div className="flex gap-2">
              <input
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && !e.shiftKey && sendMessage()}
                disabled={sending}
                placeholder="Ask AI for LaTeX, tables, edits…"
                className="flex-1 text-xs font-medium border border-slate-200 rounded-xl px-3 py-2.5 outline-none focus:border-[color:var(--color-primary)] transition-colors disabled:opacity-50"
              />
              <button
                onClick={sendMessage}
                disabled={sending || !chatInput.trim()}
                className="w-9 h-9 rounded-xl bg-[color:var(--color-primary)] text-white flex items-center justify-center hover:bg-[color:var(--color-primary-dark)] transition-colors shrink-0 disabled:opacity-40"
              >
                <span className="material-symbols-outlined text-sm">send</span>
              </button>
            </div>
          </div>
        </div>
        )}

        {/* Center — Source Code Editor */}
        {viewMode !== 'preview' && (
          <div className="flex-1 min-w-0 flex flex-col bg-white rounded-2xl border border-slate-200 overflow-hidden">
            <div className="flex items-center justify-between px-4 py-2.5 border-b border-slate-100 bg-slate-50/60">
              <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                {formatMode === 'latex' ? 'main.tex' : 'draft.md'}
              </span>
              <span className="text-[10px] font-medium text-slate-400">Source Code</span>
            </div>

            <textarea
              ref={editorRef}
              value={doc}
              onChange={(e) => {
                setDoc(e.target.value)
                setHasUncompiledChanges(true)
              }}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                  e.preventDefault()
                  void handleCompile()
                }
              }}
              spellCheck={false}
              className="flex-1 p-5 text-[13px] leading-relaxed text-slate-800 resize-none outline-none font-mono bg-slate-50/20"
            />

            <div className="px-4 py-2 border-t border-slate-100 flex items-center justify-between text-[11px] text-slate-400">
              <span className="font-semibold">{doc.trim() ? doc.trim().split(/\s+/).length : 0} words</span>
              <span className="text-green-600 font-bold flex items-center gap-1">
                <span className="w-1.5 h-1.5 rounded-full bg-green-400" />
                {savedAt ? `Saved ${savedAt}` : 'Auto-save ready'}
              </span>
            </div>
          </div>
        )}

        {/* Right — Compiled Paper Output (Real PDF for LaTeX, Markdown sheet for MD) */}
        {viewMode !== 'code' && (
          <div className="paper-print-root flex-1 min-w-0 flex flex-col bg-slate-200/70 rounded-2xl border border-slate-200 overflow-hidden">
            {formatMode === 'latex' ? (
              <>
                {(compileError || compileLog) && (
                  <div className={`px-4 py-2 border-b text-xs flex items-center justify-between ${compileError ? 'bg-red-50 border-red-200 text-red-700' : 'bg-slate-50 border-slate-200 text-slate-600'}`}>
                    <span className="font-semibold truncate">
                      {compileError ? `Error: ${compileError}` : 'Compiled with Tectonic'}
                    </span>
                    {compileLog && (
                      <button
                        onClick={() => setShowCompileLog(s => !s)}
                        className="text-[11px] font-bold underline ml-3 shrink-0"
                      >
                        {showCompileLog ? 'Hide Log' : 'View Log'}
                      </button>
                    )}
                  </div>
                )}

                {showCompileLog && compileLog && (
                  <pre className="max-h-44 overflow-auto bg-slate-900 text-slate-100 p-3 text-[11px] font-mono border-b border-slate-700">
                    {compileLog}
                  </pre>
                )}

                {compiledPdfUrl ? (
                  <iframe
                    key={compiledPdfUrl}
                    src={compiledPdfUrl}
                    title="Compiled LaTeX PDF"
                    className="flex-1 w-full border-0 bg-slate-300"
                  />
                ) : (
                  <div className="flex-1 flex flex-col items-center justify-center text-center p-8">
                    <div className="w-16 h-16 rounded-2xl bg-white shadow-xs flex items-center justify-center mb-4">
                      <span className="material-symbols-outlined text-3xl text-emerald-600">play_circle</span>
                    </div>
                    <p className="text-sm font-bold text-slate-700 mb-1">Ready to Compile LaTeX</p>
                    <p className="text-xs text-slate-500 max-w-xs mb-4">
                      Edit your LaTeX code on the left, then click <strong>Compile</strong> (or press <code>Ctrl+S</code>) to render the PDF here.
                    </p>
                    <button
                      onClick={() => void handleCompile()}
                      disabled={compiling}
                      className="flex items-center gap-1.5 text-xs font-bold px-4 py-2 rounded-xl bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-60 transition-all"
                    >
                      <span className="material-symbols-outlined text-sm">play_arrow</span>
                      {compiling ? 'Compiling…' : 'Compile Now'}
                    </button>
                  </div>
                )}
              </>
            ) : (
              <div className="flex-1 overflow-y-auto p-6">
                <LatexPaperPreview
                  source={doc}
                  assets={assets}
                  formatMode={formatMode}
                />
              </div>
            )}
          </div>
        )}
      </div>

      {/* Critique Guidelines Modal */}
      <AnimatePresence>
        {showCritiqueModal && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 bg-black/40 backdrop-blur-xs z-50 flex items-center justify-center p-6"
            onClick={() => setShowCritiqueModal(false)}
          >
            <motion.div
              initial={{ scale: 0.94, opacity: 0, y: 16 }}
              animate={{ scale: 1, opacity: 1, y: 0 }}
              exit={{ scale: 0.94, opacity: 0, y: 16 }}
              onClick={(e) => e.stopPropagation()}
              className="bg-white rounded-3xl p-7 w-full max-w-lg shadow-2xl border border-slate-100"
            >
              <div className="flex items-center gap-2.5 mb-2">
                <span className="material-symbols-outlined text-[color:var(--color-primary)]">rate_review</span>
                <h3 className="text-lg font-black text-[color:var(--color-deep-indigo)]">Run Critique Agent</h3>
              </div>
              <p className="text-xs text-slate-500 mb-4 leading-relaxed">
                By default, the Critique Agent evaluates <strong>Structure, Technical Rigor, Citations, Academic Tone, and LaTeX Formatting</strong>. Add strict custom guidelines below if needed.
              </p>

              <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-600 mb-1.5">
                Strict User Guidelines (Optional)
              </label>
              <textarea
                rows={4}
                value={customGuidelines}
                onChange={(e) => setCustomGuidelines(e.target.value)}
                placeholder="e.g. Follow IEEE conference style; abstract under 150 words; no first-person pronouns (we/I); every claim must have a \cite{} key."
                className="w-full border-2 border-slate-200 focus:border-[color:var(--color-primary)] rounded-2xl p-3.5 text-xs font-medium outline-none resize-none mb-5"
              />

              <div className="flex gap-3">
                <button
                  onClick={() => setShowCritiqueModal(false)}
                  className="flex-1 border-2 border-slate-200 text-slate-600 py-2.5 rounded-2xl text-xs font-bold hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  onClick={runCritique}
                  className="flex-1 bg-[color:var(--color-primary)] text-white py-2.5 rounded-2xl text-xs font-bold hover:bg-[color:var(--color-primary-dark)]"
                >
                  Evaluate Draft
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </AppShell>
  )
}
