import { useEffect, useRef, useState } from 'react';
import cytoscape, { type Core, type CoseLayoutOptions, type Position } from 'cytoscape';
import type { EvidenceCitation } from '../evidence';
import type { GraphApi, GraphSnapshot } from '../graph';

declare global { interface Window { knowledgeGraph: GraphApi } }

const colors = {
  entity: '#9ce8d2', evidence: '#83a7ef', observation: '#c0cbd5', inference: '#edbd72', question: '#c2a8ef',
};

const automaticLayout: CoseLayoutOptions = {
  name: 'cose', animate: false, padding: 42, nodeDimensionsIncludeLabels: true,
  nodeRepulsion: () => 9000, idealEdgeLength: () => 100,
};

export function KnowledgeGraph({ caseId, visible, onOpenCitation }: {
  caseId: string; visible: boolean; onOpenCitation: (citation: EvidenceCitation) => void;
}) {
  const [snapshot, setSnapshot] = useState<GraphSnapshot>();
  const [loading, setLoading] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [error, setError] = useState('');
  const [changedItems, setChangedItems] = useState<Set<string>>(new Set());
  const [refresh, setRefresh] = useState(0);
  const [selection, setSelection] = useState('');
  const [dataView, setDataView] = useState<'graph' | 'schema'>();
  const container = useRef<HTMLDivElement>(null);
  const instance = useRef<Core | undefined>(undefined);
  const loaded = useRef<GraphSnapshot | undefined>(undefined);
  const savedLayout = useRef<{ positions: Map<string, Position>; zoom: number; pan: Position } | undefined>(undefined);
  const graph = snapshot?.graph;
  const selected = graph?.nodes.find(item => item.id === selection) ?? graph?.relationships.find(item => item.id === selection);

  useEffect(() => {
    if (!visible) return;
    let active = true;
    setLoading(true);
    setError('');
    void window.knowledgeGraph.load(caseId).then(result => {
      if (active) {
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
  }, [caseId, visible, refresh]);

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
        ...graph.nodes.map(node => ({ grabbable: true, locked: false, classes: changedItems.has(node.id) ? 'recent' : '',
          data: { id: node.id, kind: node.kind, label: node.label, color: colors[node.kind] } })),
        ...graph.relationships.map(relationship => ({ classes: changedItems.has(relationship.id) ? 'recent' : '', data: { id: relationship.id, kind: relationship.kind,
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
        { selector: 'edge:selected', style: { 'line-color': '#fff', 'target-arrow-color': '#fff', width: 3 } },
      ],
      layout: automaticLayout,
      minZoom: 0.15, maxZoom: 3, selectionType: 'single', autoungrabify: false, autolock: false,
      userZoomingEnabled: true, userPanningEnabled: true,
    });
    instance.current = cy;
    const previous = savedLayout.current;
    if (previous) {
      cy.nodes().forEach(node => {
        const position = previous.positions.get(node.id());
        if (position) node.position(position);
      });
      cy.viewport({ zoom: previous.zoom, pan: previous.pan });
    }
    cy.on('tap', 'node, edge', event => setSelection(event.target.id()));
    cy.on('dragfree', 'node', event => setSelection(event.target.id()));
    cy.on('tap', event => { if (event.target === cy) { setSelection(''); cy.elements().unselect(); } });
    const resize = new ResizeObserver(() => cy.resize());
    resize.observe(canvas);
    return () => {
      savedLayout.current = {
        positions: new Map(cy.nodes().map(node => [node.id(), node.position()])),
        zoom: cy.zoom(), pan: cy.pan(),
      };
      resize.disconnect();
      cy.destroy();
      instance.current = undefined;
    };
  }, [graph, changedItems]);

  useEffect(() => {
    if (visible) instance.current?.resize();
  }, [visible]);

  useEffect(() => {
    const cy = instance.current;
    if (!cy) return;
    cy.elements().unselect();
    if (selection) cy.getElementById(selection).select();
  }, [selection, graph]);

  const actualRelationships = graph?.relationships.filter(edge => edge.kind === 'relationship').length ?? 0;

  function zoomGraph(factor: number) {
    const cy = instance.current;
    if (cy) cy.zoom({ level: cy.zoom() * factor, renderedPosition: { x: cy.width() / 2, y: cy.height() / 2 } });
  }

  async function reconcileGraph() {
    setReconciling(true);
    setError('');
    try { await window.knowledgeGraph.reconcile(caseId); setRefresh(value => value + 1); }
    catch (failure) { setError(failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : 'Could not reconcile entities.'); }
    finally { setReconciling(false); }
  }

  return <section className="knowledge-graph" aria-label="Case knowledge graph">
    <div className="graph-toolbar">
      <div>
        <strong>Knowledge Graph</strong>
        {graph?.revision ? <p className="muted">{graph.nodes.length} nodes · {actualRelationships} relationships · Revision {graph.revision}</p> : null}
      </div>
      <div className="graph-actions">
        <button className="secondary" type="button" disabled={loading} onClick={() => setRefresh(value => value + 1)}>Refresh graph</button>
        {graph?.revision ? <div className="graph-reconcile-action">
          <button className="secondary" type="button" disabled={reconciling || snapshot?.cleanupPending}
            aria-describedby="graph-reconcile-help" onClick={() => void reconcileGraph()}>Reconcile entities</button>
          <div className="graph-reconcile-help" id="graph-reconcile-help" role="tooltip">
            Combines duplicate graph nodes for the same person, company, or place across evidence files. Keeps their citations and connections. Uses saved findings and costs zero API tokens.
          </div>
        </div> : null}
        {graph?.revision ? <button className="secondary" type="button" onClick={() => setDataView(value => value ? undefined : 'graph')}
          aria-expanded={Boolean(dataView)}>Graph data</button> : null}
      </div>
    </div>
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
          <select id="graph-item-picker" value={selected?.id ?? ''} onChange={event => setSelection(event.target.value)}>
            <option value="">Select an item</option>
            <optgroup label="Nodes">{graph.nodes.map(node => <option key={node.id} value={node.id}>{node.label}</option>)}</optgroup>
            <optgroup label="Relationships">{graph.relationships.filter(edge => edge.kind === 'relationship').map(edge =>
              <option key={edge.id} value={edge.id}>{edge.label}</option>)}</optgroup>
          </select>
          {selected ? <>
            <h3>{selected.label}</h3>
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
    {graph && dataView && <div className="graph-data">
        <div className="graph-actions">
          <button className="secondary" type="button" aria-pressed={dataView === 'graph'} onClick={() => setDataView('graph')}>JSON</button>
          <button className="secondary" type="button" aria-pressed={dataView === 'schema'} onClick={() => setDataView('schema')}>JSON Schema</button>
        </div>
        <pre>{JSON.stringify(dataView === 'graph' ? graph : snapshot?.schema, null, 2)}</pre>
      </div>}
  </section>;
}
