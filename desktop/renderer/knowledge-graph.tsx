import { GraphCheckpoints, type Preview } from './graph-checkpoints';
import { useEffect, useMemo, useRef, useState } from 'react';
import cytoscape, { type Core, type CoseLayoutOptions, type Position } from 'cytoscape';
import type { EvidenceCitation } from '../evidence';
import type { CaseGraph, GraphApi, GraphReference, GraphSnapshot } from '../graph';

declare global { interface Window { knowledgeGraph: GraphApi } }

const colors = {
  entity: '#9ce8d2', evidence: '#83a7ef', observation: '#c0cbd5', inference: '#edbd72', question: '#c2a8ef',
};

const automaticLayout: CoseLayoutOptions = {
  name: 'cose', animate: false, padding: 42, nodeDimensionsIncludeLabels: true,
  nodeRepulsion: () => 9000, idealEdgeLength: () => 100,
};

function resolveReference(graph: CaseGraph, item: GraphReference) {
  if (graph.caseId !== item.caseId || graph.revision < item.revision) return;
  const candidates = item.kind === 'relationship' ? graph.relationships : graph.nodes;
  const matches = candidates.filter(candidate => candidate.id === item.id);
  if (matches.length !== 1) return;
  const match = matches[0];
  if (match.kind !== item.kind || !match.findings.some(finding => finding.id === item.findingId)) return;
  if (match.kind === 'relationship' && (match.source !== item.source || match.target !== item.target)) return;
  return match;
}

export function KnowledgeGraph({ caseId, visible, onOpenCitation, focusItem }: {
  focusItem?: GraphReference;
  caseId: string; visible: boolean; onOpenCitation: (citation: EvidenceCitation) => void;
}) {
  const [snapshot, setSnapshot] = useState<GraphSnapshot>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [changedItems, setChangedItems] = useState<Set<string>>(new Set());
  const [refresh, setRefresh] = useState(0);
  const [selection, setSelection] = useState('');
  const [pending, setPending] = useState<GraphReference>();
  const [reference, setReference] = useState<GraphReference>();
  const handled = useRef<GraphReference | undefined>(undefined);
  const [dataOpen, setDataOpen] = useState(false);
  const dataDialog = useRef<HTMLDialogElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const instance = useRef<Core | undefined>(undefined);
  const loaded = useRef<GraphSnapshot | undefined>(undefined);
  const savedLayout = useRef<{ positions: Map<string, Position>; zoom: number; pan: Position } | undefined>(undefined);
  const [preview, setPreview] = useState<Preview>();
  const graph = preview?.graph ?? snapshot?.graph;
  useEffect(() => {
    setSelection('');
    setReference(undefined);
    dataDialog.current?.close();
  }, [preview]);
  useEffect(() => {
    if (focusItem && focusItem !== handled.current) setPreview(undefined);
  }, [focusItem]);
  const resolved = graph && reference && resolveReference(graph, reference);
  const selected = reference ? resolved : graph?.nodes.find(item => item.id === selection) ?? graph?.relationships.find(item => item.id === selection);

  useEffect(() => {
    if (!visible) return;
    let active = true;
    setLoading(true);
    setError('');
    void window.knowledgeGraph.load(caseId).then(result => {
      if (active) {
        if (focusItem && focusItem !== handled.current) setPending(focusItem);
        const previous = loaded.current;
        if (previous && previous.graph.revision === result.graph.revision && previous.cleanupError === result.cleanupError && previous.cleanupPending === result.cleanupPending) return;
        if (previous && previous.graph.revision !== result.graph.revision) {
          const old = new Map([...previous.graph.nodes, ...previous.graph.relationships].map(item => [item.id, JSON.stringify(item)]));
          setChangedItems(new Set([...result.graph.nodes, ...result.graph.relationships].filter(item => old.get(item.id) !== JSON.stringify(item)).map(item => item.id)));
        }
        loaded.current = result;
        setSnapshot(result);
      }
    }).catch((failure: unknown) => {
      if (active) setError(failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']+': Error: /, '') : 'Unable to load the knowledge graph.');
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [caseId, visible, refresh, focusItem]);

  useEffect(() => {
    if (!visible) return;
    const graphUpdates = window.knowledgeGraph.onUpdate(update => { if (update.caseId === caseId) setRefresh(value => value + 1); });
    const removals = window.evidence.onChange(event => { if (event.caseId === caseId && event.kind === 'removed') setRefresh(value => value + 1); });
    const processing = window.evidenceProcessing.onChange(changedCase => {
      if (changedCase === caseId && loaded.current?.cleanupPending) setRefresh(value => value + 1);
    });
    return () => { graphUpdates(); removals(); processing(); };
  }, [caseId, visible]);

  useEffect(() => {
    if (!graph?.nodes.length || !container.current) return;
    const canvas = container.current;
    const cy = cytoscape({
      container: canvas,
      elements: [
        ...graph.nodes.map(node => ({ grabbable: true, locked: false, classes: !preview && changedItems.has(node.id) ? 'recent' : '',
          data: { id: node.id, kind: node.kind, label: node.label, color: colors[node.kind] } })),
        ...graph.relationships.map(relationship => ({ classes: !preview && changedItems.has(relationship.id) ? 'recent' : '', data: { id: relationship.id, kind: relationship.kind,
          source: relationship.source, target: relationship.target, label: relationship.kind === 'relationship' ? relationship.label : '' } })),
      ],
      style: [
        { selector: 'node', style: { 'background-color': 'data(color)', 'label': 'data(label)', color: '#e2e9ed',
          'font-size': 11, 'text-wrap': 'ellipsis', 'text-max-width': '120px', 'text-valign': 'bottom',
          'text-events': 'yes', 'text-margin-y': 6, 'width': 32, 'height': 32,
          'border-width': 1, 'border-color': '#132027' } },
        { selector: 'node[kind = "evidence"]', style: { shape: 'round-rectangle', width: 36, height: 29 } },
        { selector: 'node[kind = "question"], node[kind = "inference"]', style: { shape: 'diamond' } },
        { selector: 'edge', style: { 'curve-style': 'bezier', 'width': 1.3, 'line-color': '#46565f',
          'target-arrow-shape': 'triangle', 'target-arrow-color': '#46565f', 'arrow-scale': 0.7 } },
        { selector: 'edge[kind = "relationship"]', style: { 'label': 'data(label)', color: '#d3e8e6',
          'font-size': 9, 'text-wrap': 'ellipsis', 'text-max-width': '90px', 'text-background-color': '#152128',
          'text-background-opacity': 1, 'text-background-padding': '2px', 'width': 2, 'line-color': '#80bea9', 'target-arrow-color': '#80bea9' } },
        { selector: 'edge[kind = "citation"]', style: { 'line-style': 'dashed', 'target-arrow-shape': 'none' } },
        { selector: 'node:selected', style: { 'border-color': '#fff', 'border-width': 3 } },
        { selector: 'node:grabbed', style: { 'border-color': '#fff', 'border-width': 3 } },
        { selector: 'node.recent', style: { 'border-color': '#f4c873', 'border-width': 3 } },
        { selector: 'edge.recent', style: { 'line-color': '#f4c873', 'target-arrow-color': '#f4c873' } },
        { selector: 'node.endpoint', style: { 'border-color': '#fff', 'border-width': 3 } },
        { selector: 'edge:selected', style: { 'line-color': '#fff', 'target-arrow-color': '#fff', width: 3 } },
      ],
      layout: automaticLayout,
      minZoom: 0.15, maxZoom: 3, selectionType: 'single', autoungrabify: false, autolock: false,
      userZoomingEnabled: true, userPanningEnabled: true,
    });
    instance.current = cy;
    const previous = preview ? undefined : savedLayout.current;
    if (previous) {
      cy.nodes().forEach(node => {
        const position = previous.positions.get(node.id());
        if (position) node.position(position);
      });
      cy.viewport({ zoom: previous.zoom, pan: previous.pan });
    }
    cy.on('tap dragfree', () => setReference(undefined));
    cy.on('tap', 'node, edge', event => setSelection(event.target.id()));
    cy.on('dragfree', 'node', event => setSelection(event.target.id()));
    cy.on('tap', event => { if (event.target === cy) { setSelection(''); cy.elements().unselect(); } });
    const resize = new ResizeObserver(() => cy.resize());
    resize.observe(canvas);
    return () => {
      if (!preview) savedLayout.current = {
        positions: new Map(cy.nodes().map(node => [node.id(), node.position()])),
        zoom: cy.zoom(), pan: cy.pan(),
      };
      resize.disconnect();
      cy.destroy();
      instance.current = undefined;
    };
  }, [graph, changedItems, preview]);

  useEffect(() => {
    if (visible) instance.current?.resize();
  }, [visible]);

  useEffect(() => {
    const cy = instance.current;
    if (!cy) return;
    cy.elements().unselect().removeClass('endpoint');
    if (selected) {
      const item = cy.getElementById(selected.id);
      item.select();
      if (item.isEdge()) item.connectedNodes().addClass('endpoint');
    }
  }, [selected, graph]);

  useEffect(() => {
    if (!visible || !pending || !graph || pending !== focusItem || preview) return;
    handled.current = pending;
    setPending(undefined);
    setReference(pending);
    const match = resolveReference(graph, pending);
    setSelection(match?.id ?? '');
    const cy = instance.current;
    if (!cy || !match) return;
    cy.resize();
    const item = cy.getElementById(match.id);
    if (item.isEdge()) {
      cy.fit(item.union(item.connectedNodes()), 56);
    } else {
      cy.zoom(1.6);
      cy.center(item);
    }
  }, [pending, visible, graph, focusItem, preview]);

  const actualRelationships = graph?.relationships.filter(edge => edge.kind === 'relationship').length ?? 0;

  function zoomGraph(factor: number) {
    const cy = instance.current;
    if (cy) cy.zoom({ level: cy.zoom() * factor, renderedPosition: { x: cy.width() / 2, y: cy.height() / 2 } });
  }

  return <section className="knowledge-graph" aria-label="Case knowledge graph">
    <GraphCheckpoints caseId={caseId} visible={visible} refresh={refresh} revision={snapshot?.graph.revision ?? 0}
      preview={preview} onPreview={setPreview} summary={graph?.revision ? <p className="muted graph-counts">{graph.nodes.length} nodes &middot; {actualRelationships} relationships</p> : null} tools={<>
        {graph?.revision ? <button className="secondary" type="button" aria-haspopup="dialog"
          onClick={() => { setDataOpen(true); dataDialog.current?.showModal(); }}>View Graph Data</button> : null}
      </>}>
      {reference && !selected && <p role="status">This chat reference is no longer available in the current graph. You can still check the original citations in Chat.</p>}
      {loading && <p className="muted" role="status">Loading saved graph…</p>}
      {error && <p role="alert" className="graph-error">{error}</p>}
      {snapshot?.cleanupError && <p role="alert">Graph update pending. {snapshot.cleanupError} <button className="secondary" onClick={() => void window.knowledgeGraph.retryCleanup(caseId)}>Retry update</button></p>}
      {snapshot?.cleanupPending && !snapshot.cleanupError && <p className="muted" role="status">Updating the saved knowledge graph…</p>}
      {!loading && !error && !graph?.nodes.length && <div className="workspace-empty"><p>No analyzed findings yet. The graph will appear as evidence is analyzed.</p></div>}
      {graph && graph.nodes.length > 0 && <>
        <div className="graph-legend" aria-label="Graph legend">{Object.entries(colors).map(([kind, color]) =>
          <span key={kind}><i style={{ background: color }} />{kind}</span>)}<span><i className="graph-citation-line" />citation</span></div>
        <p className="muted graph-gestures">Drag nodes or labels to move them. Drag the background to pan. Scroll to zoom.</p>
        <div className="graph-layout">
          <div className="graph-stage">
            <div ref={container} className="graph-canvas" aria-label="Interactive Neo4j graph" />
            <div className="graph-controls">
              <button className="secondary" type="button" aria-label="Zoom in" onClick={() => zoomGraph(1.25)}>+</button>
              <button className="secondary" type="button" aria-label="Zoom out" onClick={() => zoomGraph(0.8)}>−</button>
              <button className="secondary" type="button" onClick={() => instance.current?.fit(undefined, 40)}>Fit graph</button>
              <button className="secondary" type="button" onClick={() => instance.current?.layout(automaticLayout).run()}>Reset layout</button>
            </div>
          </div>
          <aside className="graph-details" aria-label="Graph item details">
            <label htmlFor="graph-item-picker">Graph details</label>
            <select id="graph-item-picker" value={selected?.id ?? ''} onChange={event => { setReference(undefined); setSelection(event.target.value); }}>
              <option value="">Select an item</option>
              <optgroup label="Nodes">{graph.nodes.map(node => <option key={node.id} value={node.id}>{node.label}</option>)}</optgroup>
              <optgroup label="Relationships">{graph.relationships.filter(edge => edge.kind === 'relationship').map(edge =>
                <option key={edge.id} value={edge.id}>{edge.label}</option>)}</optgroup>
            </select>
            {selected ? <>
              <h3>{selected.label}</h3>
              {selected.kind === 'relationship' && <p className="graph-direction">
                {graph.nodes.find(node => node.id === selected.source)?.label} → {graph.nodes.find(node => node.id === selected.target)?.label}
              </p>}
              <p className="muted graph-kind">{selected.kind}</p>
              {selected.inferred && <p className="muted">Inferred connection</p>}
              {selected.uncertainty && <p className="muted">Uncertainty – {selected.uncertainty}</p>}
              {selected.findings.map(finding => <article key={finding.id} className="graph-finding">
                <p>{finding.text}</p>
                {finding.uncertainty && <p className="muted">Uncertainty – {finding.uncertainty}</p>}
                {finding.citations.map((citation, index) => <button className="graph-source" key={`${citation.id}:${index}`} type="button"
                  onClick={() => onOpenCitation(citation)}>{citation.name}{citation.location ? ` · ${citation.location}` : ''}</button>)}
              </article>)}
            </> : <p className="muted">Select a node or relationship to inspect its saved findings and source citations.</p>}
          </aside>
        </div>
      </>}
    </GraphCheckpoints>
    {graph?.revision ? <dialog ref={dataDialog} className="remove-dialog graph-data" aria-labelledby="graph-data-title"
      onClose={() => setDataOpen(false)}>
      <div className="heading">
        <h2 id="graph-data-title">Graph data</h2>
        <button className="secondary provider-close" type="button" aria-label="Close graph data" onClick={() => dataDialog.current?.close()}>×</button>
      </div>
      {dataOpen && <GraphData graph={graph} onOpenCitation={citation => {
        dataDialog.current?.close();
        onOpenCitation(citation);
      }} />}
    </dialog> : null}
  </section>;
}

const itemTypes = {
  entity: ['Entity', 'Entities'],
  relationship: ['Relationship', 'Relationships'],
  evidence: ['Source', 'Sources'],
  observation: ['Observation', 'Observations'],
  inference: ['Inference', 'Inferences'],
  question: ['Question', 'Questions'],
};

function graphRows(graph: CaseGraph) {
  const labels = new Map(graph.nodes.map(node => [node.id, node.label]));
  // Show citations as links beside each item instead of repeating them as relationship rows.
  return [...graph.nodes, ...graph.relationships].flatMap(item => {
    if (item.kind === 'citation') return [];
    const citations = new Map<string, EvidenceCitation>();
    for (const finding of item.findings) {
      for (const ref of finding.citations) {
        citations.set(JSON.stringify([ref.id, ref.location, ref.start, ref.end]), ref);
      }
    }
    const sources = [...citations.values()];
    const connection = 'source' in item ? `${labels.get(item.source)} → ${labels.get(item.target)}` : '';
    const search = [item.label, connection, ...item.findings.map(finding => finding.text),
      ...sources.flatMap(ref => [ref.name, ref.location])].join(' ').toLowerCase();
    return [{ item, kind: item.kind, connection, sources, search }];
  }).sort((a, b) => a.item.label.localeCompare(b.item.label));
}

function GraphData({ graph, onOpenCitation }: {
  graph: CaseGraph;
  onOpenCitation: (citation: EvidenceCitation) => void;
}) {
  const { revision: _revision, ...displayGraph } = graph;
  const [view, setView] = useState<'table' | 'raw'>('table');
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState('');
  const rows = useMemo(() => graphRows(graph), [graph]);
  const term = query.trim().toLowerCase();
  const matches = rows.filter(row => (!kind || row.kind === kind) && row.search.includes(term));

  return <>
    <div className="graph-actions">
      <button className="secondary" aria-pressed={view === 'table'} onClick={() => setView('table')}>Table</button>
      <button className="secondary" aria-pressed={view === 'raw'} onClick={() => setView('raw')}>Raw Data</button>
    </div>
    {view === 'table' ? <>
      <div className="graph-filters">
        <input type="search" aria-label="Search graph data" placeholder="Search names, connections, findings or sources"
          value={query} onChange={event => setQuery(event.target.value)} />
        <select id="graph-data-kind" aria-label="Filter by type" value={kind} onChange={event => setKind(event.target.value)}>
          <option value="">All types</option>
          {Object.entries(itemTypes).map(([value, labels]) => <option key={value} value={value}>{labels[1]}</option>)}
        </select>
        <span className="muted" role="status">{matches.length} of {rows.length}</span>
      </div>
      <div className="table-scroll graph-table">
        <table aria-label="Graph items">
          <thead><tr><th>Type</th><th>Name or connection</th><th>Sources</th></tr></thead>
          <tbody>
            {matches.map(({ item, kind, connection, sources }) => <tr key={item.id}>
              <td>{itemTypes[kind][0]}</td>
              <td>
                <strong>{item.label}</strong>
                {connection && <div>{connection}</div>}
                {item.inferred && <div className="muted">Inferred connection</div>}
                {item.uncertainty && <div className="muted">Uncertainty – {item.uncertainty}</div>}
                {item.findings.length > 0 && <details>
                  <summary>Findings ({item.findings.length})</summary>
                  {item.findings.map(finding => <p key={finding.id}>{finding.text}
                    {finding.uncertainty && <span> · Uncertainty – {finding.uncertainty}</span>}</p>)}
                </details>}
              </td>
              <td>{sources.map((ref, index) => <button className="graph-source" key={index} type="button"
                onClick={() => onOpenCitation(ref)}>{ref.name}{ref.location ? ` · ${ref.location}` : ''}</button>)}</td>
            </tr>)}
            {!matches.length && <tr><td colSpan={3}>No matching items. Try a different search or type.</td></tr>}
          </tbody>
        </table>
      </div>
    </> : <pre tabIndex={0}>{JSON.stringify(displayGraph, null, 2)}</pre>}
  </>;
}
