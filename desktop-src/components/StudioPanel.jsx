import { useEffect, useRef, useState } from 'react'
import { Icon, sdk } from '../sdk.js'
import { api, downloadBinaryBase64, pollJob } from '../api.js'
import { HermesSpinner } from './DitherSurface.jsx'
import { SlideDeckModal } from './SlideDeckModal.jsx'
import { StudioCustomizeModal } from './StudioCustomizeModal.jsx'
import { StudyGuideView } from './renderers/StudyGuideView.jsx'
import { AudioOverviewView } from './renderers/AudioOverviewView.jsx'
import { FlashcardsView } from './renderers/FlashcardsView.jsx'
import { QuizView } from './renderers/QuizView.jsx'
import { MindMapView } from './renderers/MindMapView.jsx'
import { InfographicView } from './renderers/InfographicView.jsx'
import { DataTableView } from './renderers/DataTableView.jsx'
import { SlideDeckView } from './renderers/SlideDeckView.jsx'

const STUDIO_FORMATS = [
  { kind: 'report', label: 'Study Guide', icon: 'FileText' },
  { kind: 'audio', label: 'Audio Overview', icon: 'Headphones' },
  { kind: 'mindmap', label: 'Mind Map', icon: 'GitBranch' },
  { kind: 'flashcards', label: 'Flashcards', icon: 'Layers' },
  { kind: 'quiz', label: 'Quiz', icon: 'CheckSquare' },
  { kind: 'infographic', label: 'Infographic', icon: 'LayoutGrid' },
  { kind: 'table', label: 'Data Table', icon: 'Table' },
  { kind: 'slides', label: 'Slide Deck', icon: 'Presentation' }
]

const KIND_META = Object.fromEntries(STUDIO_FORMATS.map(f => [f.kind, f]))

const DURATION_MINUTES = {
  short: 2,
  medium: 5,
  long: 12,
  deep: 20
}

const REFINE_CHIPS = {
  report: ['Go deeper with examples', 'Add comparison table', 'List open questions'],
  audio: ['Extend +5 min deeper', 'Focus on disagreements', 'Add practical takeaways'],
  mindmap: ['Add deeper sub-branches', 'Add cross-branch links', 'Expand node summaries'],
  flashcards: ['Add 10 harder cards', 'Focus on mechanisms', 'Add memory hints'],
  quiz: ['Make questions harder', 'Add scenario questions', 'Cover more sources'],
  table: ['Cover all active sources', 'Add pros and caveats', 'Highlight numeric metrics'],
  infographic: ['Add deeper metric details', 'Focus on comparisons', 'Include more blocks'],
  slides: ['Tighten into executive deck', 'Add concrete numbers', 'Strengthen action titles']
}

export function StudioPanel({
  ctx,
  nbId,
  sources,
  hasActiveSources,
  capabilities,
  artifacts,
  selectedArtifactId,
  expanded,
  onToggleExpand,
  onSelectArtifact,
  onOpenChunk,
  onAskChat,
  onSaveNote,
  onRefresh,
  onError
}) {
  const [activeArt, setActiveArt] = useState(null)
  const [loadingArt, setLoadingArt] = useState(false)
  const [runningKind, setRunningKind] = useState('')
  const [stage, setStage] = useState('')
  const [focusPrompt, setFocusPrompt] = useState('')
  const [showOpts, setShowOpts] = useState(false)
  const [template, setTemplate] = useState('briefing')
  const [audioStyle, setAudioStyle] = useState('deep_dive')
  const [audioDuration, setAudioDuration] = useState('medium')
  const [depth, setDepth] = useState('standard')
  const [count, setCount] = useState(8)
  const [language, setLanguage] = useState('English')
  const [includeImages, setIncludeImages] = useState(false)
  const [slideModalOpen, setSlideModalOpen] = useState(false)
  const [slideModalMode, setSlideModalMode] = useState('create')
  const [slideModalArt, setSlideModalArt] = useState(null)
  const [customModalKind, setCustomModalKind] = useState('')
  const [refineDraft, setRefineDraft] = useState('')
  const [openMenuId, setOpenMenuId] = useState('')
  const [autoPresentId, setAutoPresentId] = useState('')
  const [renameTarget, setRenameTarget] = useState(null)
  const [renameValue, setRenameValue] = useState('')
  const [inspectTarget, setInspectTarget] = useState(null)
  const cancelPollRef = useRef(null)

  useEffect(() => {
    setRefineDraft('')
  }, [selectedArtifactId])

  useEffect(() => {
    return () => cancelPollRef.current?.()
  }, [])

  useEffect(() => {
    if (!nbId || !selectedArtifactId) {
      setActiveArt(null)
      return
    }
    let alive = true
    setLoadingArt(true)
    api(`/notebooks/${encodeURIComponent(nbId)}/artifacts/${encodeURIComponent(selectedArtifactId)}`)
      .then(res => {
        if (alive) setActiveArt(res)
      })
      .catch(err => {
        if (alive) onError?.(err.message || 'Could not load artifact.')
      })
      .finally(() => {
        if (alive) setLoadingArt(false)
      })
    return () => {
      alive = false
    }
  }, [nbId, selectedArtifactId])

  async function runGenerator(kind, overrideParams) {
    if (!nbId || !hasActiveSources || runningKind) return
    setRunningKind(kind)
    setStage(`Generating ${KIND_META[kind]?.label || kind}...`)
    const params = overrideParams || {
      ...(focusPrompt.trim() ? { focus: focusPrompt.trim(), instructions: focusPrompt.trim() } : {}),
      template,
      style: audioStyle,
      duration: audioDuration,
      target_minutes: DURATION_MINUTES[audioDuration] || 5,
      depth,
      count: Number(count) || 8,
      language,
      ...(includeImages && capabilities?.image_generate ? { include_images: true } : {})
    }
    try {
      const body = { kind, params }
      if (Array.isArray(params.source_ids) && params.source_ids.length > 0) {
        body.source_ids = params.source_ids
      }
      const { job } = await api(`/notebooks/${encodeURIComponent(nbId)}/studio`, {
        method: 'POST',
        body
      })
      cancelPollRef.current?.()
      cancelPollRef.current = pollJob(
        ctx,
        job,
        j => setStage(j.stage || 'Working...'),
        async result => {
          setRunningKind('')
          setStage('')
          await onRefresh()
          if (result?.id) {
            onSelectArtifact?.(result.id)
          }
        },
        err => {
          setRunningKind('')
          setStage('')
          onError?.(err.message || `Could not generate ${kind}.`)
        }
      )
    } catch (err) {
      setRunningKind('')
      setStage('')
      onError?.(err.message || `Could not start ${kind}.`)
    }
  }

  async function runArtifactRevision(aid, revisionPrompt, params, kindHint = 'slides') {
    if (!nbId || !aid || runningKind || !String(revisionPrompt || '').trim()) return
    setRunningKind(kindHint)
    setStage(`Refining ${KIND_META[kindHint]?.label || kindHint}...`)
    try {
      const { job } = await api(`/notebooks/${encodeURIComponent(nbId)}/artifacts/${encodeURIComponent(aid)}/revise`, {
        method: 'POST',
        body: {
          prompt: String(revisionPrompt).trim(),
          params: params || {},
          source_ids: params?.source_ids
        }
      })
      cancelPollRef.current?.()
      cancelPollRef.current = pollJob(
        ctx,
        job,
        j => setStage(j.stage || 'Refining...'),
        async result => {
          setRunningKind('')
          setStage('')
          setRefineDraft('')
          await onRefresh()
          if (result?.id) {
            setActiveArt(result)
            onSelectArtifact?.(result.id)
          }
        },
        err => {
          setRunningKind('')
          setStage('')
          onError?.(err.message || 'Could not refine artifact.')
        }
      )
    } catch (err) {
      setRunningKind('')
      setStage('')
      onError?.(err.message || 'Could not start artifact revision.')
    }
  }

  async function deleteArtifact(e, aid) {
    e?.stopPropagation?.()
    setOpenMenuId('')
    try {
      await api(`/notebooks/${encodeURIComponent(nbId)}/artifacts/${encodeURIComponent(aid)}`, { method: 'DELETE' })
      if (selectedArtifactId === aid) {
        onSelectArtifact?.(null)
        setActiveArt(null)
      }
      await onRefresh()
    } catch (err) {
      onError?.(err.message || 'Could not delete artifact.')
    }
  }

  async function submitRename() {
    if (!renameTarget || !renameValue.trim()) return
    try {
      const updated = await api(`/notebooks/${encodeURIComponent(nbId)}/artifacts/${encodeURIComponent(renameTarget.id)}`, {
        method: 'PATCH',
        body: { title: renameValue.trim() }
      })
      if (activeArt?.id === renameTarget.id) setActiveArt(updated)
      setRenameTarget(null)
      await onRefresh()
    } catch (err) {
      onError?.(err.message || 'Could not rename artifact.')
    }
  }

  async function quickDownloadSlideDeck(art, fmt) {
    setOpenMenuId('')
    try {
      const theme = art?.spec?.theme || art?.params?.theme || 'keynote'
      const res = await api(
        `/notebooks/${encodeURIComponent(nbId)}/artifacts/${encodeURIComponent(art.id)}/export-binary?fmt=${encodeURIComponent(fmt)}&theme=${encodeURIComponent(theme)}`
      )
      if (res?.b64) {
        downloadBinaryBase64(res.filename || `${art.id}.${fmt}`, res.b64, res.media_type)
        sdk.host?.notify?.({ kind: 'success', title: 'SourceBook', message: `Downloaded ${res.filename || fmt.toUpperCase()}.` })
      }
    } catch (err) {
      onError?.(err.message || `Could not download ${fmt.toUpperCase()}.`)
    }
  }

  function openCustomizeSlides(mode = 'create', art = null) {
    setOpenMenuId('')
    setSlideModalMode(mode)
    setSlideModalArt(art)
    setSlideModalOpen(true)
  }

  function handleTileClick(kind) {
    if (kind === 'slides') {
      openCustomizeSlides('create', null)
      return
    }
    runGenerator(kind)
  }

  function sourceNamesForArtifact(art) {
    const map = Object.fromEntries((sources || []).map(s => [s.id, s.title]))
    return (art?.source_ids || []).map(sid => map[sid] || sid)
  }

  function renderViewer() {
    if (loadingArt) return <div className="sb-empty">Loading artifact...</div>
    if (!activeArt) return null
    switch (activeArt.kind) {
      case 'report':
        return <StudyGuideView artifact={activeArt} onOpenChunk={onOpenChunk} />
      case 'audio':
        return (
          <AudioOverviewView
            nbId={nbId}
            artifact={activeArt}
            onOpenChunk={onOpenChunk}
            onArtifactUpdated={setActiveArt}
          />
        )
      case 'flashcards':
        return (
          <FlashcardsView
            nbId={nbId}
            artifact={activeArt}
            onOpenChunk={onOpenChunk}
            onArtifactUpdated={setActiveArt}
            onStateSaved={onRefresh}
          />
        )
      case 'quiz':
        return <QuizView artifact={activeArt} onOpenChunk={onOpenChunk} />
      case 'mindmap':
        return (
          <MindMapView
            ctx={ctx}
            nbId={nbId}
            artifact={activeArt}
            expanded={expanded}
            onToggleExpand={onToggleExpand}
            onOpenChunk={onOpenChunk}
            onArtifactUpdated={updated => {
              setActiveArt(updated)
              onRefresh?.()
            }}
            onAskChat={onAskChat}
            onSaveNote={onSaveNote}
          />
        )
      case 'infographic':
        return <InfographicView artifact={activeArt} onOpenChunk={onOpenChunk} />
      case 'table':
        return <DataTableView artifact={activeArt} onOpenChunk={onOpenChunk} />
      case 'slides':
        return (
          <SlideDeckView
            ctx={ctx}
            nbId={nbId}
            artifact={activeArt}
            capabilities={capabilities}
            autoPresent={autoPresentId === activeArt.id}
            onClearAutoPresent={() => setAutoPresentId('')}
            onOpenChunk={onOpenChunk}
            onArtifactUpdated={updated => {
              setActiveArt(updated)
              onRefresh?.()
            }}
            onRequestRevise={art => openCustomizeSlides('revise', art)}
            onRequestRename={art => {
              setRenameTarget(art)
              setRenameValue(art.title || '')
            }}
            onRequestInspect={art => setInspectTarget(art)}
            onRequestDelete={aid => deleteArtifact(null, aid)}
          />
        )
      default:
        return <pre className="sb-mono" style={{ fontSize: 11 }}>{JSON.stringify(activeArt.spec, null, 2)}</pre>
    }
  }

  return (
    <aside className="sb-pane sb-pane-right" aria-label="Studio">
      {selectedArtifactId && activeArt ? (
        <div className="sb-viewer">
          <div className="sb-viewer-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
              <button
                type="button"
                className="sb-btn sb-btn-ghost sb-btn-icon"
                title="Back to Studio"
                onClick={() => {
                  onSelectArtifact?.(null)
                  if (expanded) onToggleExpand?.()
                }}
              >
                <Icon name="ArrowLeft" size={14} />
              </button>
              <div style={{ minWidth: 0 }}>
                <div className="sb-src-title" title={activeArt.title}>{activeArt.title}</div>
                <div style={{ fontSize: 11, color: 'var(--ui-text-tertiary)', display: 'flex', gap: 6, alignItems: 'center' }}>
                  <span>{KIND_META[activeArt.kind]?.label || activeArt.kind}</span>
                  {activeArt.grounding?.model ? <span>| {activeArt.grounding.model}</span> : null}
                  {!activeArt.grounding?.model && activeArt.grounding?.mode === 'extractive' ? <span>| Local extractive</span> : null}
                  {activeArt.stale ? <span className="sb-verdict" data-v="partial">Stale</span> : null}
                </div>
              </div>
            </div>
            <div style={{ display: 'flex', gap: 4 }}>
              {activeArt.stale ? (
                <button
                  type="button"
                  className="sb-btn"
                  disabled={Boolean(runningKind)}
                  onClick={() => runGenerator(activeArt.kind, activeArt.params || {})}
                  title="Underlying source changed: regenerate artifact from updated sources"
                >
                  <Icon name="RefreshCw" size={12} /> Refresh
                </button>
              ) : null}
              {onToggleExpand ? (
                <button
                  type="button"
                  className="sb-btn sb-btn-icon"
                  title={expanded ? 'Dock Studio rail' : 'Expand Studio canvas'}
                  onClick={onToggleExpand}
                >
                  <Icon name={expanded ? 'Minimize2' : 'Maximize2'} size={13} />
                </button>
              ) : null}
            </div>
          </div>
          {runningKind ? (
            <div style={{ padding: '7px 14px', fontSize: 11.5, color: 'var(--ui-text-secondary)', display: 'flex', alignItems: 'center', gap: 7, borderBottom: '1px solid var(--ui-stroke-tertiary)' }}>
              <HermesSpinner size={12} />
              <span>{stage}</span>
            </div>
          ) : null}
          <div className="sb-viewer-body sb-scroll">{renderViewer()}</div>
          <div className="sb-refine-bar">
            <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', alignItems: 'center' }}>
              <span style={{ fontSize: 10.5, fontWeight: 650, color: 'var(--ui-text-tertiary)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                Refine
              </span>
              {(REFINE_CHIPS[activeArt.kind] || []).map(chip => (
                <button
                  key={chip}
                  type="button"
                  className="sb-chip-q"
                  style={{ fontSize: 11, padding: '2px 8px' }}
                  disabled={Boolean(runningKind)}
                  onClick={() => {
                    const nextParams =
                      activeArt.kind === 'audio' && chip.includes('+5 min')
                        ? { target_minutes: Math.min(30, Number(activeArt?.spec?.target_minutes || 5) + 5) }
                        : {}
                    runArtifactRevision(activeArt.id, chip, nextParams, activeArt.kind)
                  }}
                >
                  {chip}
                </button>
              ))}
            </div>
            <form
              onSubmit={e => {
                e.preventDefault()
                if (!refineDraft.trim()) return
                runArtifactRevision(activeArt.id, refineDraft.trim(), {}, activeArt.kind)
              }}
              style={{ display: 'flex', gap: 6, alignItems: 'center' }}
            >
              <input
                className="sb-input"
                style={{ flex: 1, height: 28, fontSize: 12 }}
                value={refineDraft}
                onChange={e => setRefineDraft(e.target.value)}
                placeholder={`Steer or deepen this ${KIND_META[activeArt.kind]?.label || 'artifact'} with Hermes...`}
                disabled={Boolean(runningKind)}
              />
              <button
                type="submit"
                className="sb-btn sb-btn-primary"
                style={{ height: 28 }}
                disabled={Boolean(runningKind) || !refineDraft.trim()}
              >
                <Icon name="Sparkles" size={12} /> Refine
              </button>
            </form>
          </div>
        </div>
      ) : (
        <>
          <div className="sb-pane-head">
            <span className="sb-pane-title">Studio</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <button
                type="button"
                className="sb-btn sb-btn-ghost"
                data-active={showOpts}
                onClick={() => setShowOpts(v => !v)}
                title="Configure report template, audio style, item count, language, and AI illustrations"
              >
                <Icon name="SlidersHorizontal" size={12} /> Options
              </button>
              <span className="sb-num" style={{ fontSize: 11, color: 'var(--ui-text-tertiary)' }}>
                {artifacts.length}
              </span>
            </div>
          </div>

          <div style={{ padding: '10px 12px 0', display: 'flex', flexDirection: 'column', gap: 8 }}>
            <input
              className="sb-input"
              value={focusPrompt}
              onChange={e => setFocusPrompt(e.target.value)}
              placeholder="Optional focus topic for next artifact..."
              aria-label="Studio focus topic"
            />

            {showOpts ? (
              <div className="sb-ledger-row" style={{ gap: 7, padding: '8px 10px' }}>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                  <label className="sb-field">
                    <span className="sb-label" style={{ fontSize: 10.5 }}>Report template</span>
                    <select className="sb-select" value={template} onChange={e => setTemplate(e.target.value)}>
                      <option value="briefing">Briefing</option>
                      <option value="study_guide">Study Guide</option>
                      <option value="deep_dossier">Deep Dossier</option>
                      <option value="literature_review">Literature Review</option>
                      <option value="technical_audit">Technical Audit</option>
                      <option value="faq">FAQ</option>
                      <option value="timeline">Timeline</option>
                      <option value="blog">Blog Post</option>
                      <option value="exec_memo">Exec Memo</option>
                    </select>
                  </label>
                  <label className="sb-field">
                    <span className="sb-label" style={{ fontSize: 10.5 }}>Audio style</span>
                    <select className="sb-select" value={audioStyle} onChange={e => setAudioStyle(e.target.value)}>
                      <option value="deep_dive">Deep Dive</option>
                      <option value="debate">Debate</option>
                      <option value="brief">Quick Brief</option>
                      <option value="critique">Critique</option>
                    </select>
                  </label>
                  <label className="sb-field">
                    <span className="sb-label" style={{ fontSize: 10.5 }}>Audio length</span>
                    <select className="sb-select" value={audioDuration} onChange={e => setAudioDuration(e.target.value)}>
                      <option value="short">2 min Quick</option>
                      <option value="medium">5 min Standard</option>
                      <option value="long">12 min Deep Dive</option>
                      <option value="deep">20 min Extended</option>
                    </select>
                  </label>
                  <label className="sb-field">
                    <span className="sb-label" style={{ fontSize: 10.5 }}>Depth</span>
                    <select className="sb-select" value={depth} onChange={e => setDepth(e.target.value)}>
                      <option value="concise">Concise</option>
                      <option value="standard">Standard</option>
                      <option value="comprehensive">Comprehensive</option>
                    </select>
                  </label>
                  <label className="sb-field">
                    <span className="sb-label" style={{ fontSize: 10.5 }}>Items / slides</span>
                    <select className="sb-select" value={count} onChange={e => setCount(Number(e.target.value))}>
                      <option value={5}>5</option>
                      <option value={8}>8</option>
                      <option value={12}>12</option>
                      <option value={20}>20</option>
                      <option value={30}>30</option>
                    </select>
                  </label>
                  <label className="sb-field">
                    <span className="sb-label" style={{ fontSize: 10.5 }}>Language</span>
                    <select className="sb-select" value={language} onChange={e => setLanguage(e.target.value)}>
                      <option value="English">English</option>
                      <option value="Spanish">Spanish</option>
                      <option value="French">French</option>
                      <option value="German">German</option>
                      <option value="Japanese">Japanese</option>
                      <option value="Portuguese">Portuguese</option>
                      <option value="Farsi">Farsi</option>
                    </select>
                  </label>
                </div>
                {capabilities?.image_generate ? (
                  <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 11.5, color: 'var(--ui-text-secondary)', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      className="sb-checkbox"
                      checked={includeImages}
                      onChange={e => setIncludeImages(e.target.checked)}
                    />
                    Generate AI illustrations for Slides &amp; Infographics
                  </label>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="sb-studio-grid">
            {STUDIO_FORMATS.map(fmt => (
              <div key={fmt.kind} className="sb-studio-tile-wrap">
                <button
                  type="button"
                  className="sb-studio-tile"
                  disabled={!hasActiveSources || Boolean(runningKind)}
                  onClick={() => handleTileClick(fmt.kind)}
                  title={fmt.kind === 'slides' ? 'Customize Slide Deck (format, sources, prompt, Hermes ImageGen, outline review)' : `Generate ${fmt.label}`}
                >
                  <Icon name={fmt.icon} size={14} style={{ color: 'var(--ui-accent)', flexShrink: 0 }} />
                  <span style={{ flex: 1, textAlign: 'left', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {runningKind === fmt.kind ? 'Generating...' : fmt.label}
                  </span>
                </button>
                {fmt.kind !== 'slides' ? (
                  <button
                    type="button"
                    className="sb-studio-tile-cfg"
                    disabled={!hasActiveSources || Boolean(runningKind)}
                    title={`Customize ${fmt.label} (duration, depth, sources, focus)`}
                    aria-label={`Customize ${fmt.label}`}
                    onClick={() => setCustomModalKind(fmt.kind)}
                  >
                    <Icon name="SlidersHorizontal" size={11} />
                  </button>
                ) : null}
              </div>
            ))}
          </div>

          {runningKind ? (
            <div style={{ padding: '0 12px 8px', fontSize: 11.5, color: 'var(--ui-text-secondary)', display: 'flex', alignItems: 'center', gap: 7 }}>
              <HermesSpinner size={12} />
              <span>{stage}</span>
            </div>
          ) : null}

          <div className="sb-pane-head" style={{ borderTop: '1px solid var(--ui-stroke-tertiary)' }}>
            <span className="sb-pane-title">Artifacts</span>
          </div>

          <div className="sb-art-list sb-scroll">
            {artifacts.length === 0 ? (
              <div className="sb-empty">
                <Icon name="Layers" size={22} />
                <div style={{ fontWeight: 600, color: 'var(--ui-text-secondary)' }}>No artifacts yet</div>
                <div style={{ fontSize: 11.5 }}>
                  Pick any format above to turn your active sources into an interactive artifact or Audio Overview.
                </div>
              </div>
            ) : (
              artifacts.map(art => {
                const meta = KIND_META[art.kind] || { label: art.kind, icon: 'FileText' }
                const isSlides = art.kind === 'slides'
                const srcCount = (art.source_ids || []).length
                const menuOpen = openMenuId === art.id
                return (
                  <div
                    key={art.id}
                    className="sb-art-item"
                    data-active={selectedArtifactId === art.id}
                    style={{ position: 'relative' }}
                    role="button"
                    tabIndex={0}
                    onClick={() => {
                      setOpenMenuId('')
                      onSelectArtifact?.(art.id)
                    }}
                    onKeyDown={e => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        onSelectArtifact?.(art.id)
                      }
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
                      <Icon name={meta.icon} size={14} style={{ color: 'var(--ui-accent)', flexShrink: 0 }} />
                      <div style={{ minWidth: 0 }}>
                        <div className="sb-src-title" title={art.title}>{art.title}</div>
                        <div style={{ fontSize: 11, color: 'var(--ui-text-tertiary)', display: 'flex', alignItems: 'center', gap: 5 }}>
                          <span>{meta.label}</span>
                          {srcCount > 0 ? <span>· {srcCount} src</span> : null}
                          {art.stale ? <span className="sb-verdict" data-v="partial">Stale</span> : null}
                        </div>
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
                      <button
                        type="button"
                        className="sb-btn sb-btn-ghost sb-btn-icon"
                        title="More options"
                        aria-label={`More options for ${art.title}`}
                        onClick={e => {
                          e.stopPropagation()
                          setOpenMenuId(cur => (cur === art.id ? '' : art.id))
                        }}
                      >
                        <Icon name="MoreVertical" size={13} />
                      </button>
                    </div>

                    {menuOpen ? (
                      <div className="sb-art-menu" style={{ top: 'calc(100% + 2px)', right: 8 }} onClick={e => e.stopPropagation()}>
                        <button
                          type="button"
                          className="sb-art-menu-item"
                          onClick={() => {
                            setOpenMenuId('')
                            setRenameTarget(art)
                            setRenameValue(art.title || '')
                          }}
                        >
                          <Icon name="Edit3" size={13} /> Rename
                        </button>
                        {isSlides ? (
                          <>
                            <button type="button" className="sb-art-menu-item" onClick={() => quickDownloadSlideDeck(art, 'pdf')}>
                              <Icon name="FileText" size={13} /> Download PDF Document (.pdf)
                            </button>
                            <button type="button" className="sb-art-menu-item" onClick={() => quickDownloadSlideDeck(art, 'pptx')}>
                              <Icon name="Presentation" size={13} /> Download PowerPoint (.pptx)
                            </button>
                            <button
                              type="button"
                              className="sb-art-menu-item"
                              onClick={() => {
                                setOpenMenuId('')
                                setAutoPresentId(art.id)
                                onSelectArtifact?.(art.id)
                              }}
                            >
                              <Icon name="Play" size={13} /> Start slideshow
                            </button>
                            <button type="button" className="sb-art-menu-item" onClick={() => openCustomizeSlides('revise', art)}>
                              <Icon name="Sparkles" size={13} /> Revise
                            </button>
                          </>
                        ) : null}
                        <button
                          type="button"
                          className="sb-art-menu-item"
                          onClick={() => {
                            setOpenMenuId('')
                            setInspectTarget(art)
                          }}
                        >
                          <Icon name="Info" size={13} /> View prompt and sources
                        </button>
                        <div className="sb-art-menu-sep" />
                        <button type="button" className="sb-art-menu-item sb-art-menu-danger" onClick={e => deleteArtifact(e, art.id)}>
                          <Icon name="Trash2" size={13} /> Delete
                        </button>
                      </div>
                    ) : null}
                  </div>
                )
              })
            )}
          </div>
        </>
      )}

      {/* Customize / Revise Slide Deck Modal */}
      <SlideDeckModal
        open={slideModalOpen}
        nbId={nbId}
        sources={sources}
        capabilities={capabilities}
        initialFocus={focusPrompt}
        initialArtifact={slideModalArt}
        mode={slideModalMode}
        onClose={() => setSlideModalOpen(false)}
        onGenerate={params => runGenerator('slides', params)}
        onRevise={(aid, prompt, params) => runArtifactRevision(aid, prompt, params, 'slides')}
      />

      <StudioCustomizeModal
        open={Boolean(customModalKind)}
        kind={customModalKind}
        sources={sources}
        capabilities={capabilities}
        initialFocus={focusPrompt}
        initialDefaults={{
          template,
          style: audioStyle,
          targetMinutes: DURATION_MINUTES[audioDuration] || 5,
          depth,
          count,
          language,
          includeImages
        }}
        onClose={() => setCustomModalKind('')}
        onGenerate={(k, params) => runGenerator(k, params)}
      />

      {/* Rename Artifact Modal */}
      {renameTarget ? (
        <div className="sb-modal-backdrop" onClick={() => setRenameTarget(null)}>
          <div className="sb-modal" onClick={e => e.stopPropagation()}>
            <div className="sb-modal-head">
              <span>Rename {KIND_META[renameTarget.kind]?.label || 'Artifact'}</span>
              <button type="button" className="sb-btn sb-btn-ghost sb-btn-icon" onClick={() => setRenameTarget(null)}>
                <Icon name="X" size={14} />
              </button>
            </div>
            <div className="sb-modal-body">
              <input
                className="sb-input"
                value={renameValue}
                onChange={e => setRenameValue(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') submitRename()
                }}
                autoFocus
              />
            </div>
            <div className="sb-modal-foot">
              <button type="button" className="sb-btn" onClick={() => setRenameTarget(null)}>Cancel</button>
              <button type="button" className="sb-btn sb-btn-primary" onClick={submitRename}>Save</button>
            </div>
          </div>
        </div>
      ) : null}

      {/* View Prompt & Sources Modal */}
      {inspectTarget ? (
        <div className="sb-modal-backdrop" onClick={() => setInspectTarget(null)}>
          <div className="sb-modal" onClick={e => e.stopPropagation()}>
            <div className="sb-modal-head">
              <span>Prompt &amp; Sources</span>
              <button type="button" className="sb-btn sb-btn-ghost sb-btn-icon" onClick={() => setInspectTarget(null)}>
                <Icon name="X" size={14} />
              </button>
            </div>
            <div className="sb-modal-body" style={{ gap: 12 }}>
              <div>
                <div className="sb-label" style={{ marginBottom: 4 }}>Title</div>
                <div style={{ fontSize: 13.5, fontWeight: 650, color: 'var(--ui-text-primary)' }}>{inspectTarget.title}</div>
              </div>
              <div>
                <div className="sb-label" style={{ marginBottom: 4 }}>Prompt / Instructions</div>
                <div className="sb-quote-box" style={{ fontSize: 12 }}>
                  {inspectTarget.params?.instructions || inspectTarget.params?.focus || 'Default notebook synthesis'}
                </div>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {inspectTarget.params?.target_minutes ? <span className="sb-kind-tag">Duration: ~{inspectTarget.params.target_minutes} min</span> : null}
                {inspectTarget.params?.depth ? <span className="sb-kind-tag">Depth: {inspectTarget.params.depth}</span> : null}
                {inspectTarget.params?.difficulty ? <span className="sb-kind-tag">Difficulty: {inspectTarget.params.difficulty}</span> : null}
                {inspectTarget.params?.template && inspectTarget.kind === 'report' ? <span className="sb-kind-tag">Template: {inspectTarget.params.template}</span> : null}
                {inspectTarget.params?.deck_format ? <span className="sb-kind-tag">Format: {inspectTarget.params.deck_format}</span> : null}
                {inspectTarget.params?.deck_purpose ? <span className="sb-kind-tag">Style: {inspectTarget.params.deck_purpose}</span> : null}
                {inspectTarget.params?.language ? <span className="sb-kind-tag">Lang: {inspectTarget.params.language}</span> : null}
                {inspectTarget.kind === 'slides' ? (
                  inspectTarget.params?.include_images ? (
                    <span className="sb-kind-tag">ImageGen: {inspectTarget.params.image_mode || 'on'}</span>
                  ) : (
                    <span className="sb-kind-tag">Native Vector Slides</span>
                  )
                ) : null}
              </div>
              <div>
                <div className="sb-label" style={{ marginBottom: 6 }}>Included Sources ({sourceNamesForArtifact(inspectTarget).length})</div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                  {sourceNamesForArtifact(inspectTarget).map((name, i) => (
                    <div key={i} className="sb-ledger-row" style={{ padding: '6px 9px', fontSize: 12 }}>
                      {name}
                    </div>
                  ))}
                </div>
              </div>
            </div>
            <div className="sb-modal-foot">
              <button type="button" className="sb-btn sb-btn-primary" onClick={() => setInspectTarget(null)}>Done</button>
            </div>
          </div>
        </div>
      ) : null}
    </aside>
  )
}
