import { useEffect, useState, type KeyboardEvent } from 'react';
import type { EvidenceCitation } from '../evidence';
import { EvidenceView } from './evidence-view';
import { ProcessingPanel } from './processing-panel';
import { KnowledgeGraph } from './knowledge-graph';

const tabs = [
  { id: 'evidence', label: 'Evidence' },
  { id: 'knowledge-graph', label: 'Graph' },
] as const;

export function CaseTabs({ caseId, citation, importEnabled, onOpenCitation, openGraphRequest }: {
  caseId: string; citation?: EvidenceCitation; importEnabled: boolean; openGraphRequest?: { item?: import('../graph').GraphReference }; onOpenCitation: (citation: EvidenceCitation) => void;
}) {
  const [activeTab, setActiveTab] = useState<(typeof tabs)[number]['id']>('evidence');
  const [unseen, setUnseen] = useState(false);

  useEffect(() => {
    if (citation) setActiveTab('evidence');
  }, [citation]);

  useEffect(() => { if (openGraphRequest !== undefined) setActiveTab('knowledge-graph'); }, [openGraphRequest]);
  useEffect(() => {
    if (activeTab === 'knowledge-graph') setUnseen(false);
    return window.knowledgeGraph.onUpdate(update => {
      if (update.caseId === caseId && activeTab !== 'knowledge-graph') setUnseen(true);
    });
  }, [caseId, activeTab]);

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    const current = tabs.findIndex(({ id }) => id === activeTab);
    let next;
    switch (event.key) {
      case 'ArrowLeft': next = (current + tabs.length - 1) % tabs.length; break;
      case 'ArrowRight': next = (current + 1) % tabs.length; break;
      case 'Home': next = 0; break;
      case 'End': next = tabs.length - 1; break;
      default: return;
    }
    event.preventDefault();
    setActiveTab(tabs[next].id);
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  }

  return (
    <>
      <ProcessingPanel caseId={caseId} onOpenCitation={onOpenCitation} />
      <div className="case-tabs" role="tablist" aria-label="Case workspace" onKeyDown={navigate}>
        {tabs.map(({ id, label }) => (
          <button key={id} type="button" role="tab" id={`tab-${id}`}
            aria-selected={activeTab === id} aria-controls={`panel-${id}`}
            tabIndex={activeTab === id ? 0 : -1} onClick={() => setActiveTab(id)}>
            {label}{id === 'knowledge-graph' && unseen && <span className="graph-tab-update" aria-label="Graph updated"> •</span>}
          </button>
        ))}
      </div>
      <div role="tabpanel" id="panel-evidence" aria-labelledby="tab-evidence" hidden={activeTab !== 'evidence'}>
        <EvidenceView caseId={caseId} citation={citation} visible={activeTab === 'evidence'} importEnabled={importEnabled} />
      </div>
      <div role="tabpanel" id="panel-knowledge-graph" aria-labelledby="tab-knowledge-graph"
        tabIndex={0} hidden={activeTab !== 'knowledge-graph'}>
        <KnowledgeGraph caseId={caseId} focusItem={openGraphRequest?.item} visible={activeTab === 'knowledge-graph'} onOpenCitation={onOpenCitation} />
      </div>
    </>
  );
}
