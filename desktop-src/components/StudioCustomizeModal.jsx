import { useEffect, useState } from 'react'
import { Icon } from '../sdk.js'

const REPORT_TEMPLATES = [
  { id: 'briefing', label: 'Briefing' },
  { id: 'study_guide', label: 'Study Guide' },
  { id: 'deep_dossier', label: 'Deep Dossier' },
  { id: 'literature_review', label: 'Literature Review' },
  { id: 'technical_audit', label: 'Technical Audit' },
  { id: 'exec_memo', label: 'Exec Memo' },
  { id: 'timeline', label: 'Timeline' },
  { id: 'faq', label: 'FAQ' },
  { id: 'blog', label: 'Blog Post' }
]

const AUDIO_DURATIONS = [
  { id: 'short', mins: 2, label: '2 min Quick' },
  { id: 'medium', mins: 5, label: '5 min Standard' },
  { id: 'long', mins: 12, label: '12 min Deep Dive' },
  { id: 'deep', mins: 20, label: '20 min Extended' }
]

const DEPTH_OPTIONS = [
  { id: 'concise', label: 'Concise' },
  { id: 'standard', label: 'Standard' },
  { id: 'comprehensive', label: 'Comprehensive' }
]

const DIFFICULTIES = [
  { id: 'mixed', label: 'Mixed' },
  { id: 'foundational', label: 'Foundational' },
  { id: 'applied', label: 'Applied' },
  { id: 'expert', label: 'Expert' }
]

const AUDIO_STYLES = [
  { id: 'deep_dive', label: 'Deep Dive' },
  { id: 'debate', label: 'Debate' },
  { id: 'brief', label: 'Quick Brief' },
  { id: 'critique', label: 'Critique' }
]

const KIND_TITLES = {
  report: 'Customize Study Guide',
  audio: 'Customize Audio Overview',
  mindmap: 'Customize Mind Map',
  flashcards: 'Customize Flashcards',
  quiz: 'Customize Quiz',
  table: 'Customize Data Table',
  infographic: 'Customize Infographic'
}

export function StudioCustomizeModal({
  open,
  kind,
  sources,
  capabilities,
  initialFocus = '',
  initialDefaults = {},
  onClose,
  onGenerate
}) {
  const [focus, setFocus] = useState('')
  const [template, setTemplate] = useState('briefing')
  const [audioStyle, setAudioStyle] = useState('deep_dive')
  const [targetMinutes, setTargetMinutes] = useState(5)
  const [depth, setDepth] = useState('standard')
  const [difficulty, setDifficulty] = useState('mixed')
  const [count, setCount] = useState(12)
  const [language, setLanguage] = useState('English')
  const [includeImages, setIncludeImages] = useState(false)
  const [selectedIds, setSelectedIds] = useState([])
  const [srcQuery, setSrcQuery] = useState('')

  const enabledSources = (sources || []).filter(s => s.enabled)

  useEffect(() => {
    if (!open) return
    setFocus(initialFocus || '')
    setTemplate(initialDefaults.template || 'briefing')
    setAudioStyle(initialDefaults.style || 'deep_dive')
    setTargetMinutes(Number(initialDefaults.targetMinutes || 5))
    setDepth(initialDefaults.depth || (kind === 'mindmap' || kind === 'table' ? 'comprehensive' : 'standard'))
    setDifficulty(initialDefaults.difficulty || 'mixed')
    setCount(
      kind === 'table'
        ? 20
        : kind === 'flashcards'
          ? 20
          : kind === 'quiz'
            ? 12
            : kind === 'infographic'
              ? 8
              : Number(initialDefaults.count || 12)
    )
    setLanguage(initialDefaults.language || 'English')
    setIncludeImages(Boolean(initialDefaults.includeImages))
    setSelectedIds(enabledSources.map(s => s.id))
    setSrcQuery('')
  }, [open, kind])

  if (!open || !kind) return null

  const filteredSources = srcQuery.trim()
    ? enabledSources.filter(s => String(s.title || '').toLowerCase().includes(srcQuery.trim().toLowerCase()))
    : enabledSources

  const durationPresetId =
    targetMinutes <= 3 ? 'short' : targetMinutes <= 7 ? 'medium' : targetMinutes <= 15 ? 'long' : 'deep'

  function handleSubmit(e) {
    e.preventDefault()
    if (!selectedIds.length) return
    const params = {
      ...(focus.trim() ? { focus: focus.trim(), instructions: focus.trim() } : {}),
      depth,
      language,
      ...(selectedIds.length < enabledSources.length ? { source_ids: selectedIds } : {})
    }
    if (kind === 'report') {
      params.template = template
    } else if (kind === 'audio') {
      params.style = audioStyle
      params.target_minutes = Math.max(2, Math.min(30, Number(targetMinutes) || 5))
      params.duration = durationPresetId
    } else if (kind === 'flashcards' || kind === 'quiz') {
      params.count = Math.max(3, Math.min(50, Number(count) || 12))
      params.difficulty = difficulty
    } else if (kind === 'table' || kind === 'infographic') {
      params.count = Math.max(4, Math.min(40, Number(count) || 12))
      if (kind === 'infographic' && includeImages && capabilities?.image_generate) {
        params.include_images = true
      }
    }
    onClose?.()
    onGenerate?.(kind, params)
  }

  return (
    <div className="sb-modal-backdrop" onClick={onClose}>
      <form className="sb-modal sb-modal-wide" onClick={e => e.stopPropagation()} onSubmit={handleSubmit}>
        <div className="sb-modal-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Icon name="SlidersHorizontal" size={14} style={{ color: 'var(--ui-accent)' }} />
            <span>{KIND_TITLES[kind] || `Customize ${kind}`}</span>
          </div>
          <button type="button" className="sb-btn sb-btn-ghost sb-btn-icon" onClick={onClose}>
            <Icon name="X" size={14} />
          </button>
        </div>

        <div className="sb-modal-body sb-scroll" style={{ maxHeight: '72vh', gap: 12 }}>
          <label className="sb-field">
            <span className="sb-label">Focus, steering prompt, or specific questions to answer</span>
            <textarea
              className="sb-textarea"
              rows={3}
              value={focus}
              onChange={e => setFocus(e.target.value)}
              placeholder={
                kind === 'audio'
                  ? 'e.g. Focus on disagreements between benchmarks, tradeoffs, and production caveats...'
                  : kind === 'mindmap'
                    ? 'e.g. Map architectural dependencies, bottlenecks, and how each paper addresses memory limits...'
                    : kind === 'table'
                      ? 'e.g. Compare latency, memory footprint, license, and limitations across all 40 sources...'
                      : 'Optional custom focus, columns, structure, or angle...'
              }
            />
          </label>

          {kind === 'audio' ? (
            <>
              <div className="sb-field">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span className="sb-label">Episode duration</span>
                  <span className="sb-mono" style={{ fontSize: 11.5, color: 'var(--ui-accent)' }}>
                    ~{targetMinutes} min ({Math.max(6, Math.round(targetMinutes * 3))} turns)
                  </span>
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
                  {AUDIO_DURATIONS.map(d => (
                    <button
                      key={d.id}
                      type="button"
                      className="sb-btn"
                      data-active={targetMinutes === d.mins}
                      onClick={() => setTargetMinutes(d.mins)}
                    >
                      {d.label}
                    </button>
                  ))}
                </div>
                <input
                  type="range"
                  min={2}
                  max={30}
                  step={1}
                  value={targetMinutes}
                  onChange={e => setTargetMinutes(Number(e.target.value))}
                  aria-label="Audio duration in minutes"
                  style={{ width: '100%' }}
                />
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <label className="sb-field">
                  <span className="sb-label">Conversation style</span>
                  <select className="sb-select" value={audioStyle} onChange={e => setAudioStyle(e.target.value)}>
                    {AUDIO_STYLES.map(s => <option key={s.id} value={s.id}>{s.label}</option>)}
                  </select>
                </label>
                <label className="sb-field">
                  <span className="sb-label">Language</span>
                  <select className="sb-select" value={language} onChange={e => setLanguage(e.target.value)}>
                    {['English', 'Spanish', 'French', 'German', 'Japanese', 'Portuguese', 'Farsi'].map(l => (
                      <option key={l} value={l}>{l}</option>
                    ))}
                  </select>
                </label>
              </div>
            </>
          ) : null}

          {kind === 'report' ? (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
              <label className="sb-field">
                <span className="sb-label">Template</span>
                <select className="sb-select" value={template} onChange={e => setTemplate(e.target.value)}>
                  {REPORT_TEMPLATES.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
                </select>
              </label>
              <label className="sb-field">
                <span className="sb-label">Depth</span>
                <select className="sb-select" value={depth} onChange={e => setDepth(e.target.value)}>
                  {DEPTH_OPTIONS.map(d => <option key={d.id} value={d.id}>{d.label}</option>)}
                </select>
              </label>
              <label className="sb-field">
                <span className="sb-label">Language</span>
                <select className="sb-select" value={language} onChange={e => setLanguage(e.target.value)}>
                  {['English', 'Spanish', 'French', 'German', 'Japanese', 'Portuguese', 'Farsi'].map(l => (
                    <option key={l} value={l}>{l}</option>
                  ))}
                </select>
              </label>
            </div>
          ) : null}

          {kind === 'mindmap' ? (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
              <label className="sb-field">
                <span className="sb-label">Map depth</span>
                <select className="sb-select" value={depth} onChange={e => setDepth(e.target.value)}>
                  {DEPTH_OPTIONS.map(d => <option key={d.id} value={d.id}>{d.label}</option>)}
                </select>
              </label>
              <label className="sb-field">
                <span className="sb-label">Language</span>
                <select className="sb-select" value={language} onChange={e => setLanguage(e.target.value)}>
                  {['English', 'Spanish', 'French', 'German', 'Japanese', 'Portuguese', 'Farsi'].map(l => (
                    <option key={l} value={l}>{l}</option>
                  ))}
                </select>
              </label>
            </div>
          ) : null}

          {kind === 'flashcards' || kind === 'quiz' ? (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
              <label className="sb-field">
                <span className="sb-label">{kind === 'quiz' ? 'Questions' : 'Cards'}</span>
                <select className="sb-select" value={count} onChange={e => setCount(Number(e.target.value))}>
                  {[5, 10, 15, 20, 30, 40].map(n => <option key={n} value={n}>{n}</option>)}
                </select>
              </label>
              <label className="sb-field">
                <span className="sb-label">Difficulty</span>
                <select className="sb-select" value={difficulty} onChange={e => setDifficulty(e.target.value)}>
                  {DIFFICULTIES.map(d => <option key={d.id} value={d.id}>{d.label}</option>)}
                </select>
              </label>
              <label className="sb-field">
                <span className="sb-label">Language</span>
                <select className="sb-select" value={language} onChange={e => setLanguage(e.target.value)}>
                  {['English', 'Spanish', 'French', 'German', 'Japanese', 'Portuguese', 'Farsi'].map(l => (
                    <option key={l} value={l}>{l}</option>
                  ))}
                </select>
              </label>
            </div>
          ) : null}

          {kind === 'table' || kind === 'infographic' ? (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
              <label className="sb-field">
                <span className="sb-label">{kind === 'table' ? 'Target rows' : 'Blocks'}</span>
                <select className="sb-select" value={count} onChange={e => setCount(Number(e.target.value))}>
                  {(kind === 'table' ? [8, 15, 25, 36] : [6, 8, 10, 12]).map(n => (
                    <option key={n} value={n}>{n}</option>
                  ))}
                </select>
              </label>
              <label className="sb-field">
                <span className="sb-label">Depth</span>
                <select className="sb-select" value={depth} onChange={e => setDepth(e.target.value)}>
                  {DEPTH_OPTIONS.map(d => <option key={d.id} value={d.id}>{d.label}</option>)}
                </select>
              </label>
              <label className="sb-field">
                <span className="sb-label">Language</span>
                <select className="sb-select" value={language} onChange={e => setLanguage(e.target.value)}>
                  {['English', 'Spanish', 'French', 'German', 'Japanese', 'Portuguese', 'Farsi'].map(l => (
                    <option key={l} value={l}>{l}</option>
                  ))}
                </select>
              </label>
            </div>
          ) : null}

          {kind === 'infographic' && capabilities?.image_generate ? (
            <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12, color: 'var(--ui-text-secondary)', cursor: 'pointer' }}>
              <input
                type="checkbox"
                className="sb-checkbox"
                checked={includeImages}
                onChange={e => setIncludeImages(e.target.checked)}
              />
              Generate AI illustration banner via Hermes ImageGen
            </label>
          ) : null}

          <div className="sb-field">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
              <span className="sb-label">
                Sources included ({selectedIds.length}/{enabledSources.length})
              </span>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="sb-btn sb-btn-ghost"
                  style={{ height: 22, padding: '0 6px', fontSize: 11 }}
                  onClick={() => setSelectedIds(enabledSources.map(s => s.id))}
                >
                  All
                </button>
                <button
                  type="button"
                  className="sb-btn sb-btn-ghost"
                  style={{ height: 22, padding: '0 6px', fontSize: 11 }}
                  onClick={() => setSelectedIds([])}
                >
                  None
                </button>
              </div>
            </div>
            {enabledSources.length > 6 ? (
              <input
                className="sb-input"
                style={{ height: 28, fontSize: 12 }}
                value={srcQuery}
                onChange={e => setSrcQuery(e.target.value)}
                placeholder="Filter sources..."
              />
            ) : null}
            <div className="sb-scope-list sb-scroll" style={{ maxHeight: 150 }}>
              {filteredSources.map(s => {
                const checked = selectedIds.includes(s.id)
                return (
                  <label key={s.id} className="sb-scope-item">
                    <input
                      type="checkbox"
                      className="sb-checkbox"
                      checked={checked}
                      onChange={() =>
                        setSelectedIds(prev => (checked ? prev.filter(id => id !== s.id) : [...prev, s.id]))
                      }
                    />
                    <span className="sb-src-title" style={{ flex: 1 }}>{s.title}</span>
                    <span className="sb-kind-tag">{s.kind}</span>
                  </label>
                )
              })}
            </div>
          </div>
        </div>

        <div className="sb-modal-foot">
          <button type="button" className="sb-btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="sb-btn sb-btn-primary" disabled={selectedIds.length === 0}>
            <Icon name="Sparkles" size={13} /> Generate
          </button>
        </div>
      </form>
    </div>
  )
}
