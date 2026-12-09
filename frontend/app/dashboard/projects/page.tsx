'use client'

import { useState, useEffect } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { useRouter } from 'next/navigation'
import { AppShell } from '@/components/AppShell'
import { Project, listProjects, createProject } from '@/lib/api'

const statusConfig: Record<string, { label: string; color: string; bg: string }> = {
  active:   { label: 'Active',   color: 'text-green-600',                       bg: 'bg-green-50 border-green-200' },
  draft:    { label: 'Draft',    color: 'text-slate-500',                       bg: 'bg-slate-100 border-slate-200' },
  complete: { label: 'Complete', color: 'text-indigo-600',                      bg: 'bg-indigo-50 border-indigo-200' },
}

export default function ProjectsPage() {
  const router = useRouter()
  const [projects, setProjects] = useState<Project[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [filter, setFilter] = useState('all')
  const [showCreate, setShowCreate] = useState(false)
  const [creating, setCreating] = useState(false)
  const [newTitle, setNewTitle] = useState('')
  const [newDesc, setNewDesc] = useState('')
  const [selectedProject, setSelectedProject] = useState<Project | null>(null)

  useEffect(() => {
    const load = async () => {
      setLoading(true)
      setError(null)
      try {
        const data = await listProjects()
        setProjects(data)
      } catch (err) {
        console.error('Failed to load projects:', err)
        setError('Could not load projects. Make sure the backend is running.')
      } finally {
        setLoading(false)
      }
    }
    load()
  }, [])

  const handleCreate = async () => {
    if (!newTitle.trim() || creating) return
    setCreating(true)
    try {
      const created = await createProject(newTitle.trim(), newDesc.trim() || undefined)
      setProjects(prev => [created, ...prev])
      setSelectedProject(created)
      setNewTitle('')
      setNewDesc('')
      setShowCreate(false)
    } catch (err) {
      console.error('Failed to create project:', err)
      setError('Failed to create project.')
    } finally {
      setCreating(false)
    }
  }

  const filtered = filter === 'all' ? projects : projects.filter(p => p.status === filter)

  return (
    <AppShell currentPath="/dashboard/projects">
      {/* Header row */}
      <div className="flex items-center justify-between mb-8">
        <div>
          <h1 className="text-2xl font-black text-[color:var(--color-deep-indigo)]">Projects</h1>
          <p className="text-slate-500 font-medium text-sm mt-0.5">{projects.length} total project{projects.length !== 1 ? 's' : ''}</p>
        </div>
        <button
          onClick={() => setShowCreate(true)}
          className="flex items-center gap-2 bg-[color:var(--color-primary)] hover:bg-[color:var(--color-primary-dark)] text-white px-5 py-2.5 rounded-xl font-bold text-sm transition-all shadow-sm"
        >
          <span className="material-symbols-outlined text-lg">add</span>
          New Project
        </button>
      </div>

      {error && (
        <div className="mb-6 p-3.5 bg-red-50 border border-red-100 rounded-2xl text-sm text-red-600 font-medium flex items-center gap-2">
          <span className="material-symbols-outlined" style={{ fontSize: '17px' }}>error_outline</span>
          {error}
        </div>
      )}

      {/* Filter tabs */}
      <div className="flex items-center gap-2 mb-6">
        {['all', 'active', 'draft', 'complete'].map((f) => (
          <button
            key={f}
            onClick={() => setFilter(f)}
            className={`px-4 py-2 rounded-xl text-xs font-bold capitalize transition-all ${
              filter === f ? 'bg-[color:var(--color-primary)] text-white' : 'bg-white border border-slate-200 text-slate-500 hover:bg-slate-50'
            }`}
          >
            {f}
          </button>
        ))}
      </div>

      {/* Split layout: cards left, detail panel right */}
      <div className="grid grid-cols-1 lg:grid-cols-5 gap-6">
        {/* Project cards */}
        <div className="lg:col-span-3 space-y-4">
          <p className="text-xs font-bold text-slate-400 uppercase tracking-widest mb-4">
            {filtered.length} project{filtered.length !== 1 ? 's' : ''}
          </p>

          {loading ? (
            <div className="space-y-4">
              {[1, 2, 3].map(i => (
                <div key={i} className="bg-white rounded-2xl border border-slate-100 p-5 h-36 animate-pulse" />
              ))}
            </div>
          ) : filtered.length === 0 ? (
            <div className="bg-white rounded-2xl border border-dashed border-slate-200 p-10 text-center">
              <span className="material-symbols-outlined text-4xl text-slate-300 mb-2 block">folder_off</span>
              <p className="text-sm font-semibold text-slate-500">No projects found</p>
              <p className="text-xs text-slate-400 mt-1">Create a new project to start researching and writing.</p>
            </div>
          ) : (
            <AnimatePresence>
              {filtered.map((project, i) => {
                const sc = statusConfig[project.status] ?? statusConfig.draft
                return (
                  <motion.div
                    key={project.id}
                    layout
                    initial={{ opacity: 0, y: 20 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, scale: 0.95 }}
                    transition={{ delay: i * 0.04, duration: 0.25 }}
                    onClick={() => setSelectedProject(project)}
                    className={`bg-white rounded-2xl border-2 p-5 cursor-pointer transition-all hover:shadow-md ${
                      selectedProject?.id === project.id
                        ? 'border-[color:var(--color-primary)] shadow-md'
                        : 'border-slate-100 hover:border-slate-200'
                    }`}
                  >
                    {/* Status & created */}
                    <div className="flex items-center justify-between mb-3">
                      <span className={`text-xs font-bold px-2.5 py-1 rounded-full border ${sc.bg} ${sc.color}`}>{sc.label}</span>
                      <span className="text-xs text-slate-400 font-medium">{new Date(project.created_at).toLocaleDateString()}</span>
                    </div>

                    {/* Title & desc */}
                    <h3 className="font-black text-[color:var(--color-deep-indigo)] mb-1.5 text-sm">{project.title}</h3>
                    {project.description && (
                      <p className="text-slate-500 text-xs leading-relaxed mb-4 line-clamp-2">{project.description}</p>
                    )}

                    {/* Stats */}
                    <div className="flex items-center gap-4 text-xs font-semibold text-slate-400 border-t border-slate-100 pt-4">
                      <span className="flex items-center gap-1">
                        <span className="material-symbols-outlined text-sm">article</span>
                        {project.paper_count} papers
                      </span>
                    </div>
                  </motion.div>
                )
              })}
            </AnimatePresence>
          )}
        </div>

        {/* Detail panel */}
        <div className="lg:col-span-2">
          <AnimatePresence mode="wait">
            {selectedProject ? (
              <motion.div
                key={selectedProject.id}
                initial={{ opacity: 0, x: 20 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: 20 }}
                transition={{ duration: 0.25 }}
                className="bg-white rounded-2xl border border-slate-100 p-6 sticky top-0"
              >
                {/* Status badge */}
                <div className="flex items-center justify-between mb-4">
                  <span className={`text-xs font-bold px-2.5 py-1 rounded-full border ${(statusConfig[selectedProject.status] ?? statusConfig.draft).bg} ${(statusConfig[selectedProject.status] ?? statusConfig.draft).color}`}>
                    {(statusConfig[selectedProject.status] ?? statusConfig.draft).label}
                  </span>
                  <button
                    onClick={() => setSelectedProject(null)}
                    className="text-slate-400 hover:text-slate-600 transition-colors"
                  >
                    <span className="material-symbols-outlined text-lg">close</span>
                  </button>
                </div>

                <h3 className="font-black text-[color:var(--color-deep-indigo)] text-base leading-tight mb-2">
                  {selectedProject.title}
                </h3>
                <p className="text-xs text-slate-400 font-medium mb-4">
                  Created {new Date(selectedProject.created_at).toLocaleDateString()}
                </p>

                {/* Description */}
                <div className="bg-blue-50 rounded-xl p-4 mb-5">
                  <p className="text-xs font-bold text-[color:var(--color-primary)] uppercase tracking-widest mb-2">Description</p>
                  <p className="text-xs text-slate-600 leading-relaxed">
                    {selectedProject.description || 'No description provided yet.'}
                  </p>
                </div>

                {/* Stats */}
                <div className="bg-slate-50 rounded-xl p-3 text-center mb-5">
                  <p className="text-xl font-black text-[color:var(--color-deep-indigo)]">{selectedProject.paper_count}</p>
                  <p className="text-xs text-slate-400 font-semibold mt-0.5">Papers</p>
                </div>

                {/* Actions */}
                <div className="space-y-3">
                  <button
                    onClick={() => router.push(`/dashboard/explore/${selectedProject.id}?title=${encodeURIComponent(selectedProject.title)}`)}
                    className="w-full flex items-center justify-center gap-2 bg-[color:var(--color-primary)] text-white py-3 rounded-xl font-bold text-sm hover:bg-[color:var(--color-primary-dark)] transition-all"
                  >
                    <span className="material-symbols-outlined text-sm">travel_explore</span>
                    Explore &amp; Research Chat
                  </button>
                  <button
                    onClick={() => router.push(`/dashboard/projects/${selectedProject.id}/canvas`)}
                    className="w-full flex items-center justify-center gap-2 border border-slate-200 text-slate-700 py-3 rounded-xl font-bold text-sm hover:bg-slate-50 transition-all"
                  >
                    <span className="material-symbols-outlined text-sm">edit_note</span>
                    Open Writing Canvas
                  </button>
                </div>
              </motion.div>
            ) : (
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                className="bg-white rounded-2xl border border-dashed border-slate-200 p-10 flex flex-col items-center justify-center text-center"
              >
                <span className="material-symbols-outlined text-5xl text-slate-300 mb-3">folder_open</span>
                <p className="text-slate-400 font-semibold text-sm">Select a project to view details</p>
                <p className="text-slate-300 text-xs mt-1 font-medium">or create a new one above</p>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </div>

      {/* Create project modal */}
      <AnimatePresence>
        {showCreate && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 bg-black/40 backdrop-blur-sm z-50 flex items-center justify-center p-6"
            onClick={() => setShowCreate(false)}
          >
            <motion.div
              initial={{ scale: 0.9, opacity: 0, y: 30 }}
              animate={{ scale: 1, opacity: 1, y: 0 }}
              exit={{ scale: 0.9, opacity: 0, y: 30 }}
              transition={{ type: 'spring', stiffness: 300, damping: 25 }}
              onClick={(e) => e.stopPropagation()}
              className="bg-white rounded-3xl p-8 w-full max-w-md shadow-2xl"
            >
              <h3 className="text-xl font-black text-[color:var(--color-deep-indigo)] mb-6">New Research Project</h3>
              <div className="space-y-4 mb-6">
                <div>
                  <label className="block text-xs font-bold text-slate-600 mb-1.5 uppercase tracking-widest">Project Title</label>
                  <input
                    autoFocus
                    type="text"
                    placeholder="e.g. Survey of LLM Reasoning"
                    value={newTitle}
                    onChange={(e) => setNewTitle(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && handleCreate()}
                    className="w-full border-2 border-slate-200 focus:border-[color:var(--color-primary)] rounded-xl px-4 py-3 text-sm font-medium outline-none transition-colors"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-600 mb-1.5 uppercase tracking-widest">Description (Optional)</label>
                  <textarea
                    placeholder="Brief description of your research goal…"
                    value={newDesc}
                    onChange={(e) => setNewDesc(e.target.value)}
                    rows={3}
                    className="w-full border-2 border-slate-200 focus:border-[color:var(--color-primary)] rounded-xl px-4 py-3 text-sm font-medium outline-none transition-colors resize-none"
                  />
                </div>
              </div>
              <div className="flex gap-3">
                <button
                  onClick={() => setShowCreate(false)}
                  className="flex-1 border-2 border-slate-200 text-slate-600 py-3 rounded-2xl font-bold hover:bg-slate-50 transition-all"
                >
                  Cancel
                </button>
                <button
                  disabled={!newTitle.trim() || creating}
                  onClick={handleCreate}
                  className="flex-1 bg-[color:var(--color-primary)] text-white py-3 rounded-2xl font-bold disabled:opacity-40 hover:bg-[color:var(--color-primary-dark)] transition-all"
                >
                  {creating ? 'Creating…' : 'Create Project'}
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </AppShell>
  )
}
