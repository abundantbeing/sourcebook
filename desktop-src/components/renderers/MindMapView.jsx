import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Icon, sdk } from '../../sdk.js'
import { api, bakeSvgVariables, copyText, downloadSvgAsPng, downloadTextFile, pollJob } from '../../api.js'
import { HermesSpinner } from '../DitherSurface.jsx'

const BRANCH_COLORS = ['#3b82f6', '#10b981', '#38bdf8', '#f59e0b', '#f43f5e', '#8b5cf6']
const NODE_W = 224

function wrapLabel(label, maxChars = 25, maxLines = 3) {
  const words = String(label || 'Node').trim().split(/\s+/).filter(Boolean)
  if (!words.length) return ['Node']
  const lines = []
  let cur = ''
  let used = 0
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i]
    if (!cur) {
      cur = w
      used = i + 1
    } else if (cur.length + 1 + w.length <= maxChars) {
      cur += ` ${w}`
      used = i + 1
    } else {
      lines.push(cur)
      cur = w
      used = i + 1
      if (lines.length >= maxLines - 1) {
        for (let j = i + 1; j < words.length; j += 1) {
          if (cur.length + 1 + words[j].length <= maxChars - 3) {
            cur += ` ${words[j]}`
            used = j + 1
          } else {
            break
          }
        }
        break
      }
    }
  }
  if (cur && lines.length < maxLines) {
    lines.push(used < words.length ? `${cur.replace(/[.,;:\-]+$/, '')}...` : cur)
  }
  return lines.length ? lines : ['Node']
}

function layoutTree(root, collapsed) {
  const nodes = []
  const edges = []
  const parentMap = new Map()
  let cursorY = 44
  const xStep = 268
  const gapY = 16

  function walk(node, depth, parentId, branchIdx) {
    const id = String(node.id || `${depth}-${nodes.length}`)
    const lines = wrapLabel(node.label || 'Node', 24, 3)
    const height = Math.max(42, 22 + lines.length * 16)
    const kids = !collapsed[id] && Array.isArray(node.children) ? node.children : []
    const item = {
      id,
      parentId,
      label: String(node.label || 'Node'),
      lines,
      height,
      summary: String(node.summary || ''),
      keyPoints: Array.isArray(node.key_points) ? node.key_points : [],
      cites: Array.isArray(node.cites) ? node.cites : [],
      depth,
      branchIdx,
      color: depth === 0 ? 'var(--ui-accent)' : BRANCH_COLORS[branchIdx % BRANCH_COLORS.length],
      hasChildren: Array.isArray(node.children) && node.children.length > 0,
      childCount: Array.isArray(node.children) ? node.children.length : 0,
      collapsed: Boolean(collapsed[id]),
      x: 36 + depth * xStep,
      y: 0
    }
    if (parentId) parentMap.set(id, parentId)
    if (!kids.length) {
      item.y = cursorY + height / 2
      cursorY += height + gapY
      nodes.push(item)
    } else {
      const childPositions = kids.map((k, kIdx) => walk(k, depth + 1, id, depth === 0 ? kIdx : branchIdx))
      item.y = (childPositions[0].y + childPositions[childPositions.length - 1].y) / 2
      nodes.push(item)
    }
    if (parentId) {
      edges.push({ from: parentId, to: id, color: item.color })
    }
    return item
  }

  if (root) walk(root, 0, null, 0)
  const byId = new Map(nodes.map(n => [n.id, n]))
  const maxX = Math.max(760, ...nodes.map(n => n.x + NODE_W + 64))
  const maxY = Math.max(400, ...nodes.map(n => n.y + n.height / 2 + 52))
  return { nodes, edges, byId, parentMap, width: maxX, height: maxY }
}

export function MindMapView({
  ctx,
  nbId,
  artifact,
  expanded,
  onToggleExpand,
  onOpenChunk,
  onArtifactUpdated,
  onAskChat,
  onSaveNote
}) {
  const root = artifact?.spec?.root
  const specLinks = Array.isArray(artifact?.spec?.links) ? artifact.spec.links : []
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 20, y: 20 })
  const [dragging, setDragging] = useState(null)
  const [collapsed, setCollapsed] = useState({})
  const [selected, setSelected] = useState(null)
  const [showLinks, setShowLinks] = useState(true)
  const [nodeQuery, setNodeQuery] = useState('')
  const [matchCursor, setMatchCursor] = useState(0)
  const [expandPrompt, setExpandPrompt] = useState('')
  const [expanding, setExpanding] = useState(false)
  const [exportingPng, setExportingPng] = useState(false)
  const stageRef = useRef(null)
  const svgRef = useRef(null)
  const cancelPollRef = useRef(null)
  const fittedKeyRef = useRef('')

  const graph = useMemo(() => layoutTree(root, collapsed), [root, collapsed])
  const uid = String(artifact?.id || 'map').replace(/[^a-zA-Z0-9_-]/g, '')
  const titleId = `sb-mm-title-${uid}`
  const descId = `sb-mm-desc-${uid}`

  const visibleLinks = useMemo(
    () => specLinks.filter(lk => graph.byId.has(String(lk.from)) && graph.byId.has(String(lk.to))),
    [specLinks, graph.byId]
  )

  const matchedNodes = useMemo(() => {
    const q = nodeQuery.trim().toLowerCase()
    if (!q) return []
    return graph.nodes.filter(
      n =>
        n.label.toLowerCase().includes(q) ||
        n.summary.toLowerCase().includes(q) ||
        n.keyPoints.some(kp => String(kp).toLowerCase().includes(q))
    )
  }, [nodeQuery, graph.nodes])

  const matchedIds = useMemo(() => new Set(matchedNodes.map(n => n.id)), [matchedNodes])

  const fitToView = useCallback(() => {
    const stage = stageRef.current
    if (!stage || !graph.width || !graph.height) return
    const sw = Math.max(260, stage.clientWidth || 640)
    const sh = Math.max(220, stage.clientHeight || 420)
    const targetZoom = Math.max(0.22, Math.min(1.05, Math.min((sw - 36) / graph.width, (sh - 36) / graph.height)))
    const z = Number(targetZoom.toFixed(2))
    const px = Math.round((sw - graph.width * z) / 2)
    const py = Math.round((sh - graph.height * z) / 2)
    setZoom(z)
    setPan({ x: px, y: Math.max(12, py) })
  }, [graph.width, graph.height])

  const centerOnNode = useCallback((node, targetZoom = null) => {
    const stage = stageRef.current
    if (!stage || !node) return
    const sw = Math.max(260, stage.clientWidth || 640)
    const sh = Math.max(220, stage.clientHeight || 420)
    const nextZ = targetZoom != null ? targetZoom : Math.max(zoom, 1.05)
    setZoom(nextZ)
    setPan({
      x: Math.round(sw / 2 - (node.x + NODE_W / 2) * nextZ),
      y: Math.round(sh / 2 - node.y * nextZ)
    })
  }, [zoom])

  useEffect(() => {
    return () => cancelPollRef.current?.()
  }, [])

  useEffect(() => {
    setCollapsed({})
    setSelected(null)
    setNodeQuery('')
    setMatchCursor(0)
    fittedKeyRef.current = ''
  }, [artifact?.id])

  useEffect(() => {
    if (!artifact?.id || fittedKeyRef.current === `${artifact.id}:${expanded ? 'exp' : 'dock'}`) return
    fittedKeyRef.current = `${artifact.id}:${expanded ? 'exp' : 'dock'}`
    fitToView()
  }, [artifact?.id, expanded, fitToView])

  useEffect(() => {
    const el = stageRef.current
    if (!el) return undefined
    const onWheel = e => {
      e.preventDefault()
      const rect = el.getBoundingClientRect()
      const mx = e.clientX - rect.left
      const my = e.clientY - rect.top
      const factor = e.deltaY < 0 ? 1.12 : 0.89
      setZoom(prevZ => {
        const nextZ = Math.max(0.15, Math.min(4.0, Number((prevZ * factor).toFixed(3))))
        const ratio = nextZ / prevZ
        setPan(prevPan => ({
          x: Math.round(mx - (mx - prevPan.x) * ratio),
          y: Math.round(my - (my - prevPan.y) * ratio)
        }))
        return nextZ
      })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  if (!root) {
    return <div className="sb-empty">No mind map structure available.</div>
  }

  const activeNode = selected ? (graph.byId.get(selected) || graph.nodes.find(n => n.depth === 0)) : graph.nodes.find(n => n.depth === 0)
  const hasCollapsed = Object.values(collapsed).some(Boolean)

  const breadcrumb = []
  if (activeNode) {
    let cur = activeNode
    let guard = 0
    while (cur && guard < 12) {
      breadcrumb.unshift(cur)
      const pid = graph.parentMap.get(cur.id)
      cur = pid ? graph.byId.get(pid) : null
      guard += 1
    }
  }

  async function handleCopySvg() {
    const svgText = bakeSvgVariables(svgRef.current)
    await copyText(svgText)
    sdk.host?.notify?.({ kind: 'success', title: 'SourceBook', message: 'Copied standalone SVG to clipboard.' })
  }

  function handleDownloadSvg() {
    const svgText = bakeSvgVariables(svgRef.current)
    downloadTextFile(`${artifact.id || 'mindmap'}.svg`, svgText, 'image/svg+xml;charset=utf-8')
  }

  async function handleDownloadPng() {
    if (exportingPng) return
    setExportingPng(true)
    try {
      await downloadSvgAsPng(svgRef.current, `${artifact.id || 'mindmap'}.png`, 2)
      sdk.host?.notify?.({ kind: 'success', title: 'SourceBook', message: 'Downloaded 2x PNG mind map.' })
    } catch {
      sdk.host?.notify?.({ kind: 'error', title: 'SourceBook', message: 'Could not render PNG export.' })
    } finally {
      setExportingPng(false)
    }
  }

  function handleDownloadOpml() {
    const esc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    const walk = node => {
      const kids = (node.children || []).map(walk).join('')
      return kids
        ? `<outline text="${esc(node.label)}" _note="${esc(node.summary)}">${kids}</outline>`
        : `<outline text="${esc(node.label)}" _note="${esc(node.summary)}" />`
    }
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0"><head><title>${esc(artifact?.spec?.title || 'Mind Map')}</title></head><body>${walk(root)}</body></opml>`
    downloadTextFile(`${artifact.id || 'mindmap'}.opml`, xml, 'text/xml;charset=utf-8')
  }

  async function handleExpandBranch() {
    if (!nbId || !artifact?.id || !activeNode || expanding) return
    setExpanding(true)
    try {
      const { job } = await api(
        `/notebooks/${encodeURIComponent(nbId)}/artifacts/${encodeURIComponent(artifact.id)}/mindmap/expand`,
        {
          method: 'POST',
          body: { node_id: activeNode.id, prompt: expandPrompt.trim() }
        }
      )
      cancelPollRef.current?.()
      cancelPollRef.current = pollJob(
        ctx,
        job,
        () => {},
        updated => {
          setExpanding(false)
          setExpandPrompt('')
          setCollapsed(prev => ({ ...prev, [activeNode.id]: false }))
          if (updated) onArtifactUpdated?.(updated)
          sdk.host?.notify?.({
            kind: 'success',
            title: 'SourceBook',
            message: `Expanded '${activeNode.label}' from notebook sources.`
          })
        },
        err => {
          setExpanding(false)
          sdk.host?.notify?.({ kind: 'error', title: 'SourceBook', message: err.message || 'Could not expand branch.' })
        }
      )
    } catch (err) {
      setExpanding(false)
      sdk.host?.notify?.({ kind: 'error', title: 'SourceBook', message: err.message || 'Could not expand branch.' })
    }
  }

  function jumpToMatch(delta) {
    if (!matchedNodes.length) return
    const idx = (matchCursor + delta + matchedNodes.length) % matchedNodes.length
    setMatchCursor(idx)
    const target = matchedNodes[idx]
    setSelected(target.id)
    centerOnNode(target, Math.max(zoom, 1.0))
  }

  function handleSaveActiveBranch() {
    if (!activeNode || !onSaveNote) return
    const kids = (function findRaw(node) {
      if (!node) return null
      if (String(node.id) === activeNode.id) return node
      for (const ch of node.children || []) {
        const hit = findRaw(ch)
        if (hit) return hit
      }
      return null
    })(root)
    const lines = [`# ${activeNode.label}`, '']
    if (activeNode.summary) lines.push(activeNode.summary, '')
    if (activeNode.keyPoints.length) {
      lines.push('## Key Points', '')
      activeNode.keyPoints.forEach(kp => lines.push(`- ${kp}`))
      lines.push('')
    }
    if (kids?.children?.length) {
      lines.push('## Sub-topics', '')
      kids.children.forEach(ch => {
        lines.push(`- **${ch.label}**${ch.summary ? `: ${ch.summary}` : ''}`)
      })
    }
    onSaveNote({
      title: `Mind Map: ${activeNode.label}`,
      markdown: lines.join('\n').trim(),
      citations: activeNode.cites || []
    })
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="sb-inf-toolbar">
        <div style={{ display: 'flex', gap: 4, alignItems: 'center', flexWrap: 'wrap' }}>
          <button
            type="button"
            className="sb-btn sb-btn-icon"
            title="Zoom out"
            onClick={() => setZoom(z => Math.max(0.15, Number((z / 1.18).toFixed(2))))}
          >
            <Icon name="Minus" size={13} />
          </button>
          <button
            type="button"
            className="sb-btn"
            title="Reset to 100% readable size"
            onClick={() => {
              if (activeNode) centerOnNode(activeNode, 1)
              else {
                setZoom(1)
                setPan({ x: 24, y: 24 })
              }
            }}
          >
            <span className="sb-mono">{Math.round(zoom * 100)}%</span>
          </button>
          <button
            type="button"
            className="sb-btn sb-btn-icon"
            title="Zoom in"
            onClick={() => setZoom(z => Math.min(4, Number((z * 1.18).toFixed(2))))}
          >
            <Icon name="Plus" size={13} />
          </button>
          <button type="button" className="sb-btn" title="Fit entire map in viewport" onClick={fitToView}>
            Fit
          </button>
          {visibleLinks.length > 0 ? (
            <button
              type="button"
              className="sb-btn"
              data-active={showLinks}
              onClick={() => setShowLinks(v => !v)}
              title="Toggle cross-branch relationship connections"
            >
              <Icon name="Link" size={12} /> Links ({visibleLinks.length})
            </button>
          ) : null}
          {hasCollapsed ? (
            <button type="button" className="sb-btn" onClick={() => setCollapsed({})}>
              Expand all
            </button>
          ) : null}
          {onToggleExpand && !expanded ? (
            <button
              type="button"
              className="sb-btn"
              onClick={onToggleExpand}
              title="Open Mind Map in full workspace canvas"
            >
              <Icon name="Maximize2" size={12} /> Full canvas
            </button>
          ) : null}
          <span className="sb-mono" style={{ fontSize: 11, color: 'var(--ui-text-tertiary)', marginLeft: 4 }}>
            {graph.nodes.length} nodes
          </span>
        </div>
        <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', alignItems: 'center' }}>
          <div className="sb-mm-search">
            <Icon name="Search" size={11} style={{ color: 'var(--ui-text-tertiary)' }} />
            <input
              className="sb-mm-search-input"
              value={nodeQuery}
              onChange={e => {
                setNodeQuery(e.target.value)
                setMatchCursor(0)
              }}
              onKeyDown={e => {
                if (e.key === 'Enter' && matchedNodes.length) {
                  e.preventDefault()
                  jumpToMatch(e.shiftKey ? -1 : 1)
                }
              }}
              placeholder="Find node..."
              aria-label="Search mind map nodes"
            />
            {matchedNodes.length > 0 ? (
              <button
                type="button"
                className="sb-btn sb-btn-ghost"
                style={{ height: 20, padding: '0 5px', fontSize: 10.5 }}
                onClick={() => jumpToMatch(1)}
                title="Jump to next matching node"
              >
                {matchCursor + 1}/{matchedNodes.length}
              </button>
            ) : null}
          </div>
          <button type="button" className="sb-btn" onClick={handleCopySvg}>
            <Icon name="Copy" size={12} /> SVG
          </button>
          <button type="button" className="sb-btn" onClick={handleDownloadSvg}>
            <Icon name="Download" size={12} /> .svg
          </button>
          <button type="button" className="sb-btn" onClick={handleDownloadOpml} title="Export outline for XMind, MindNode, or FreeMind">
            <Icon name="Download" size={12} /> OPML
          </button>
          <button type="button" className="sb-btn sb-btn-primary" disabled={exportingPng} onClick={handleDownloadPng}>
            <Icon name="ImageDown" size={12} /> {exportingPng ? 'Exporting...' : 'PNG'}
          </button>
        </div>
      </div>

      <div
        ref={stageRef}
        className="sb-svg-stage sb-mm-stage"
        data-expanded={Boolean(expanded)}
        style={{ cursor: dragging ? 'grabbing' : 'grab', userSelect: 'none' }}
        onPointerDown={e => {
          if (e.target.closest('g[data-node]')) return
          setDragging({ sx: e.clientX, sy: e.clientY, ox: pan.x, oy: pan.y })
        }}
        onPointerMove={e => {
          if (!dragging) return
          setPan({ x: dragging.ox + (e.clientX - dragging.sx), y: dragging.oy + (e.clientY - dragging.sy) })
        }}
        onPointerUp={() => setDragging(null)}
        onPointerLeave={() => setDragging(null)}
      >
        <div
          className="sb-mm-viewport"
          style={{
            width: graph.width,
            height: graph.height,
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
            transformOrigin: '0 0'
          }}
        >
          <svg
            ref={svgRef}
            role="img"
            aria-labelledby={`${titleId} ${descId}`}
            width={graph.width}
            height={graph.height}
            viewBox={`0 0 ${graph.width} ${graph.height}`}
            style={{ display: 'block', background: 'var(--sb-bg)' }}
          >
            <title id={titleId}>{artifact?.spec?.title || 'Concept Mind Map'}</title>
            <desc id={descId}>Interactive hierarchical concept map with {graph.nodes.length} nodes grounded in notebook sources.</desc>
            <defs>
              <pattern id={`sb-mm-dots-${uid}`} width="20" height="20" patternUnits="userSpaceOnUse">
                <circle cx="2" cy="2" r="1" fill="var(--ui-stroke-tertiary)" />
              </pattern>
            </defs>
            <rect x="0" y="0" width={graph.width} height={graph.height} fill="var(--sb-bg)" />
            <rect x="0" y="0" width={graph.width} height={graph.height} fill={`url(#sb-mm-dots-${uid})`} opacity="0.65" />

            {graph.edges.map((ed, i) => {
              const a = graph.byId.get(ed.from)
              const b = graph.byId.get(ed.to)
              if (!a || !b) return null
              const sx = a.x + NODE_W
              const sy = a.y
              const tx = b.x
              const ty = b.y
              const mx = (sx + tx) / 2
              const highlighted = activeNode && (activeNode.id === a.id || activeNode.id === b.id)
              return (
                <path
                  key={`e-${i}`}
                  d={`M ${sx} ${sy} C ${mx} ${sy}, ${mx} ${ty}, ${tx} ${ty}`}
                  fill="none"
                  stroke={ed.color}
                  strokeOpacity={highlighted ? '0.92' : '0.52'}
                  strokeWidth={highlighted ? '2.4' : (a.depth === 0 ? '2' : '1.5')}
                />
              )
            })}

            {showLinks
              ? visibleLinks.map((lk, i) => {
                  const a = graph.byId.get(String(lk.from))
                  const b = graph.byId.get(String(lk.to))
                  if (!a || !b) return null
                  const ax = a.x + NODE_W / 2
                  const ay = a.y
                  const bx = b.x + NODE_W / 2
                  const by = b.y
                  const cx = (ax + bx) / 2
                  const cy = Math.min(ay, by) - 64
                  const active = activeNode && (activeNode.id === a.id || activeNode.id === b.id)
                  const lx = 0.25 * ax + 0.5 * cx + 0.25 * bx
                  const ly = 0.25 * ay + 0.5 * cy + 0.25 * by
                  return (
                    <g key={`lk-${i}`}>
                      <path
                        d={`M ${ax} ${ay} Q ${cx} ${cy} ${bx} ${by}`}
                        fill="none"
                        stroke="var(--ui-accent)"
                        strokeDasharray="5 4"
                        strokeOpacity={active ? '0.88' : '0.35'}
                        strokeWidth={active ? '1.8' : '1.2'}
                      />
                      {active && lk.label ? (
                        <g transform={`translate(${lx}, ${ly})`}>
                          <rect x="-54" y="-10" width="108" height="20" rx="10" fill="var(--sb-surface)" stroke="var(--ui-accent)" strokeWidth="1" />
                          <text textAnchor="middle" y="3.5" fontSize="9.5" fill="var(--ui-text-primary)" fontFamily="system-ui, -apple-system, sans-serif">
                            {String(lk.label).slice(0, 20)}
                          </text>
                        </g>
                      ) : null}
                    </g>
                  )
                })
              : null}

            {graph.nodes.map(n => {
              const isRoot = n.depth === 0
              const isSel = activeNode && activeNode.id === n.id
              const isMatch = matchedIds.has(n.id)
              return (
                <g
                  key={n.id}
                  data-node={n.id}
                  transform={`translate(${n.x}, ${n.y - n.height / 2})`}
                  style={{ cursor: 'pointer' }}
                  onClick={() => setSelected(n.id)}
                  onDoubleClick={() => {
                    if (n.hasChildren) {
                      setCollapsed(prev => ({ ...prev, [n.id]: !prev[n.id] }))
                    } else {
                      centerOnNode(n, 1.15)
                    }
                  }}
                >
                  <rect
                    width={NODE_W}
                    height={n.height}
                    rx="10"
                    fill={isRoot ? 'var(--sb-accent-soft)' : isSel ? n.color : isMatch ? 'var(--sb-accent-soft)' : 'var(--sb-surface)'}
                    fillOpacity={isRoot ? '1' : isSel ? '0.18' : '1'}
                    stroke={isRoot || isSel || isMatch ? n.color : 'var(--ui-stroke-secondary)'}
                    strokeWidth={isRoot || isSel || isMatch ? '2' : '1'}
                  />
                  {!isRoot ? (
                    <rect x="0" y="7" width="3.5" height={n.height - 14} rx="1.75" fill={n.color} />
                  ) : null}
                  <text
                    x="14"
                    y="20"
                    fill="var(--ui-text-primary)"
                    fontSize="12.5"
                    fontWeight={isRoot || n.depth === 1 ? '650' : '550'}
                    fontFamily="system-ui, -apple-system, sans-serif"
                  >
                    {n.lines.map((line, lIdx) => (
                      <tspan key={lIdx} x="14" dy={lIdx === 0 ? 0 : 16}>
                        {line}
                      </tspan>
                    ))}
                  </text>
                  {n.hasChildren ? (
                    <g
                      transform={`translate(${NODE_W}, ${n.height / 2})`}
                      onClick={e => {
                        e.stopPropagation()
                        setCollapsed(prev => ({ ...prev, [n.id]: !prev[n.id] }))
                      }}
                    >
                      <circle r="9.5" fill="var(--sb-surface)" stroke={n.color} strokeWidth="1.4" />
                      <text textAnchor="middle" y="3.5" fill={n.color} fontSize="11" fontWeight="700">
                        {n.collapsed ? `+${n.childCount}` : '-'}
                      </text>
                    </g>
                  ) : null}
                </g>
              )
            })}
          </svg>
        </div>

        <div className="sb-mm-hud">
          <span>Scroll to zoom · Drag to pan · Click node to inspect · Double-click to toggle</span>
        </div>
      </div>

      {activeNode ? (
        <div className="sb-ledger-row sb-mm-inspector" style={{ borderLeft: `3px solid ${activeNode.color}` }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8, flexWrap: 'wrap' }}>
            <div style={{ minWidth: 0, flex: '1 1 240px' }}>
              {breadcrumb.length > 1 ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap', fontSize: 10.5, color: 'var(--ui-text-tertiary)', marginBottom: 3 }}>
                  {breadcrumb.map((b, i) => (
                    <span key={b.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      {i > 0 ? <span>/</span> : null}
                      <button
                        type="button"
                        className="sb-btn sb-btn-ghost"
                        style={{ height: 18, padding: '0 4px', fontSize: 10.5 }}
                        onClick={() => {
                          setSelected(b.id)
                          centerOnNode(b, Math.max(zoom, 1))
                        }}
                      >
                        {b.label}
                      </button>
                    </span>
                  ))}
                </div>
              ) : null}
              <strong style={{ fontSize: 13.5 }}>{activeNode.label}</strong>
            </div>
            <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center' }}>
              {(activeNode.cites || []).map((cid, idx) => (
                <button key={cid} type="button" className="sb-cite" onClick={() => onOpenChunk?.(cid)} title={`Inspect ${cid}`}>
                  {idx + 1}
                </button>
              ))}
              <button
                type="button"
                className="sb-btn"
                style={{ height: 24, padding: '0 7px', fontSize: 11 }}
                onClick={() => centerOnNode(activeNode, Math.max(zoom, 1.15))}
                title="Center and zoom on this node"
              >
                <Icon name="ZoomIn" size={11} /> Focus
              </button>
              {onAskChat ? (
                <button
                  type="button"
                  className="sb-btn"
                  style={{ height: 24, padding: '0 7px', fontSize: 11 }}
                  onClick={() =>
                    onAskChat({
                      text: `Explain "${activeNode.label}" in depth with concrete details and citations from the sources.${activeNode.summary ? ` Context: ${activeNode.summary}` : ''}`,
                      mode: 'deep_find',
                      autoSend: true
                    })
                  }
                >
                  <Icon name="MessageSquare" size={11} /> Ask Chat
                </button>
              ) : null}
              {onSaveNote ? (
                <button
                  type="button"
                  className="sb-btn"
                  style={{ height: 24, padding: '0 7px', fontSize: 11 }}
                  onClick={handleSaveActiveBranch}
                >
                  <Icon name="BookmarkPlus" size={11} /> Save note
                </button>
              ) : null}
            </div>
          </div>

          {activeNode.summary ? (
            <div style={{ fontSize: 12.5, color: 'var(--ui-text-secondary)', lineHeight: 1.58 }}>
              {activeNode.summary}
            </div>
          ) : null}

          {activeNode.keyPoints.length > 0 ? (
            <ul style={{ margin: '2px 0 0', paddingLeft: 18, fontSize: 12, color: 'var(--ui-text-secondary)', lineHeight: 1.5 }}>
              {activeNode.keyPoints.map((kp, i) => (
                <li key={i}>{kp}</li>
              ))}
            </ul>
          ) : null}

          {nbId && artifact?.id ? (
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', paddingTop: 6, borderTop: '1px solid var(--ui-stroke-tertiary)' }}>
              <input
                className="sb-input"
                style={{ flex: '1 1 180px', height: 28, fontSize: 12 }}
                value={expandPrompt}
                onChange={e => setExpandPrompt(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    handleExpandBranch()
                  }
                }}
                placeholder={`Optional angle to drill deeper into "${activeNode.label}"...`}
                disabled={expanding}
              />
              <button
                type="button"
                className="sb-btn sb-btn-primary"
                style={{ height: 28 }}
                disabled={expanding}
                onClick={handleExpandBranch}
              >
                {expanding ? <HermesSpinner size={12} /> : <Icon name="GitBranch" size={12} />}
                {expanding ? 'Expanding...' : 'Expand Branch'}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
