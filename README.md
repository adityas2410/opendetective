# OpenDetective

OpenDetective is an open-source, evidence-grounded investigative environment for criminal, corporate, fraud, and OSINT investigations.

## Run the desktop development build

Use Node.js 22.12 or later and `uv`. From the repository root, run:

```sh
npm ci
uv sync --locked --no-install-project
npm start
```

Open **Settings → Graph database** in the top bar and connect Neo4j using one of the options below. Choose **New case**, enter a title and investigation description, and select a connected provider, investigation model and embedding model. Select **Create case** to save the case locally. Open **Model configuration** from the case's three-dot menu to change the investigation model. The provider and embedding model are fixed for the lifetime of the case. Quit OpenDetective, run `npm start` again, and select the case from the list to reopen it. Use a fresh case to test the current evidence-to-graph workflow.

### Model providers

Case-level configuration discovers investigation and embedding model catalogs from Gemini, OpenAI, OpenRouter and local Ollama. Choose the two model types from the same provider. Provider connections for individual Case Chat sessions are configured separately. Model discovery loads catalog metadata without generating embeddings or model responses.

**Gemini, OpenAI, Claude, Grok, or OpenRouter.** Open **Settings → API providers** and enter or edit any keys you want to use. To remove a configured key, clear its field. Select **Save changes** once to apply your edits together. The app stores saved keys using OS-protected encryption in its local data directory. Use the eye icon to show or hide a key.

Development also supports `GOOGLE_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `XAI_API_KEY`, and `OPENROUTER_API_KEY` from the process environment or a `.env` file in the repository root. A key entered in Settings takes priority. Clearing and saving a key turns off that provider’s environment fallback in the current app profile until a new key is saved. Settings leaves the development file as it was.

**Ollama.** Start Ollama on the same computer. Download the `qwen3:4b` example model with this command.

```sh
ollama pull qwen3:4b
```

Start a new Case Chat, choose **Ollama**, and select **qwen3:4b**. OpenDetective discovers installed models at `http://127.0.0.1:11434/v1`. After downloading the model, keep Ollama running to use Case Chat offline without an API key. [Ollama model listing](https://ollama.com/library/qwen3:4b) · [Ollama API documentation](https://docs.ollama.com/api/openai-compatibility)

**Custom endpoint.** In **Settings → API providers**, find **Custom endpoint** and enter an OpenAI-compatible Chat Completions base URL, a model ID, and a token if the server requires one. The same running Ollama server works for a local example.

| Setting | Example |
| --- | --- |
| OpenAI-compatible base URL | `http://127.0.0.1:11434/v1` |
| Model ID | `qwen3:4b` |
| API key or token | Leave blank |

Select **Save changes**, then choose **Custom endpoint** in a new Case Chat. OpenDetective appends `/chat/completions` to the base URL. For a hosted Hugging Face Inference Endpoint that supports Chat Completions, use the HTTPS base URL and model ID from the deployment’s usage example, plus its access token if required. OpenDetective accepts HTTP for loopback URLs and requires HTTPS for hosted URLs. A custom chat stays tied to its original endpoint URL. Image and PDF support depends on the model and endpoint. [Hugging Face endpoint walkthrough](https://huggingface.co/docs/inference-endpoints/tutorials/chat_bot)

### Open a case chat

Open a case and select **Open Chat**. The sidebar lists the case’s chats and lets you create, rename, or delete them. An existing conversation appears as **Chat 1**. Open a chat, select a provider, and choose a model. Manage connections in **Settings** under **API providers**. Each chat saves its own history locally, and its provider stays fixed after the first reply.

Ask about a connection across files or select a source with **@** and specify a page, row or line. Choose a model that supports tool calling. Case Chat can search the graph, inspect the original files and run CSV calculations in one turn. Follow a citation to check the source. If indexing is incomplete or Neo4j is offline, Chat can use saved local findings and inspect specific files.

Before the first hosted request in each chat, review the recipients and current evidence list. **Approve chat and send** covers all case files, including files you add later. Approval carries over to follow-ups, searches, calculations, retries and reopening the chat. Changing the provider, model or endpoint prompts another review. A hosted embedding model can receive search text even when the chat model runs locally.

You can cancel before sending. After sending, Chat shows progress and offers **Retry** or **Edit message** if the request fails.

You can ask an ordinary investigative question such as who recorded a transaction. Chat can propose a connection even when the recorder is already mentioned in a description. If the agent finishes with direct evidence and a possible addition still needs a decision, it can make an extra model call using the material already reviewed in the turn. A rejected proposal can get one correction attempt. The answer stays available if this check fails.

When Case Chat finds a new fact or connection, an **Update graph?** card can appear below the answer. Open the citations to check the evidence. Each finding starts selected. Uncheck any you want to omit, then choose **Yes** to apply the selection. A new entity and its connection appear together when the connection needs both. Use the links below the answer to inspect the published changes.

Choose **No** or send another message in the same chat to dismiss the proposal. Drafting a message, switching chats and reopening the case preserve your choices. If new evidence changes the proposed edit, review the revised card. Permission to share evidence with a provider is separate from permission to update the graph.

Open **Diagnostics** and choose a conversation under **All chats**. This selects **All events** and **Chat**. Expand **graph proposal** to see why the agent offered or skipped a change. The `blueLinks` count includes each clickable graph link in the final answer, including repeated mentions. It excludes the separate Graph references list.

**graph card shown** records when a pending **Update graph?** card first comes into view. **graph card decision** records Yes, No, dismissal by a new message in the same chat, or a retry. Expand the event to see the selected count, outcome and graph revision when applied. Match events by turn ID. Older events without a chat ID remain available under **All chats**.

Click an underlined name or relationship in a Case Chat answer to open it in **Graph**. A name centers the selected node. A relationship highlights the connection and both endpoints. The details panel shows direction, findings and original citations. Hover over the link to see the supporting filename when names repeat. If a graph update removes the item, use the file citations in the answer to check the original evidence.

When Chat reads a group of rows and then rereads one of them, both citations can lead to the same graph item. Reopening a saved answer can recover these links from its local search record.

Case Chat adds blue knowledge graph links automatically when graph results support a cited location. Hover over a blue link to see the supporting file and location. Expand **Sources used → Graph references** to compare same-name entries or check the rows behind separate payments. Green file links open the original evidence.

Reopen a saved conversation to see links recovered from its locally recorded graph results. Replies without saved graph targets or usable citations keep their original source links.

For troubleshooting, the local chat database saves the graph references offered during a search, their supporting source locations, and which links were used, corrected or rejected. These details are available for new searches only.

Expand **Sources used** beneath an answer to review the evidence for that turn. **Graph references** includes links from the answer and the **Graph updated** confirmation. The summary and expanded heading count each linked node and relationship once, even when both the answer and confirmation link to it. Click a name or relationship to open it in **Graph**. The filename beneath each link helps distinguish namesakes. New relationship links show the direction from one node to the other.

**Graph search** lists evidence linked to search results, including saved findings from file processing. If only saved findings matched, the heading reads **Saved findings**. **Evidence opened** lists original files read during the reply. Each section counts a file once, even when several rows or pages match. A file can appear in both sections. Click a row, page or line to inspect it. CSV calculations appear separately.

Each search shows its outcome, including unavailable searches, partial coverage and searches with no matches. **No case search** means Chat answered without using a case tool. Reopening the chat restores the summary for each recorded turn.

### Import and analyze evidence

Select **Import Evidence** to add one or more TXT, PDF, CSV or image files. OpenDetective prepares each file using the case configuration. For a hosted provider, select **Review batch** and approve the displayed investigation model, embedding model and sharing scope. Local Ollama processing starts automatically. The background LangGraph workflow saves the findings, embeds and indexes searchable evidence, retrieves related findings, generates graph JSON with the investigation model, validates it, and publishes the new Neo4j graph revision. Follow each stage from **Evidence processing** while working elsewhere in the app. Select **View analysis** to inspect stored chunks, findings, computations and source citations. Open **Settings → Diagnostics** to review local history across cases. Filter by component, case or file name, and date. **Issues only** shows the latest failure per failed file and outstanding app issues. **All events** keeps the earlier failures marked **Resolved** when the file completes, alongside successful operations and timings. Deleting a case removes its diagnostic history. App-wide events remain. The latest 200 matching events are shown. SQLite retains app, chat, worker and connection events for 30 days, checked at startup. File processing history stays with the evidence. Failed jobs can be retried, and unfinished work resumes from its saved stage when the app restarts.

OpenDetective prepares CSV evidence in a local, case-scoped DuckDB analytical store while preserving the original file and record numbers. The evidence viewer loads pages of records from this store and can jump directly to a cited row. Background analysis and Case Chat choose DuckDB for full-dataset queries, joins and aggregations, and the bundled Pyodide/pandas sandbox for specialized Python computations. A DuckDB query can supply a bounded intermediate dataset to pandas automatically. Both run locally without additional software setup. Long operations can be canceled and retried.

DuckDB can query CSV files larger than 32 MiB directly from disk. Python transfers remain bounded to 32 MiB and the model receives compact results. Large-file throughput depends on workstation resources and query complexity. Prepared chunks, analytical computations and citations are saved locally in SQLite for later indexing and graph construction.

### Set up and use the knowledge graph

In **Settings → Graph database**, choose either **Managed local database** or **Connect an existing local Neo4j database**.

- Managed setup uses Docker Desktop or Docker Engine. If Docker Desktop is installed, the app attempts to start it automatically. It provisions an application-owned Neo4j Community container, selects an available loopback port, saves protected credentials, and keeps graph data in a persistent Docker volume. OpenDetective stops its container on normal exit and restarts it automatically on the next launch. The settings screen shows progress and connection errors.
- Existing connection accepts a local Bolt URI, database name, username and password. Start the local server through its usual management tools and use **Connect database** to check it. Neo4j must support vector indexes. Changing to a different database after indexing case data requires transferring or removing the existing indexes first.

After each file is processed, OpenDetective automatically merges duplicate named entities supported by the saved findings, within that file and across other evidence files. Their citations and relationships are carried over to the shared node. The app publishes the updated graph and shows a **Knowledge graph updated** notification, including when you are working elsewhere. The **Graph** tab automatically displays the latest revision. Drag a node or its label to move it, pan or zoom, and select a node or relationship to follow citations.

Before publishing each file’s update, OpenDetective checks the entire case graph for duplicates and missing citations. Three files in one batch trigger three checks. This lets new evidence reveal gaps in older parts of the graph. The checks reuse saved findings and cited CSV rows without repeating file analysis, generating embeddings or calling a model.

For same-name groups of any size, the app checks pairs that lack explicit entity findings for at least two shared record identifiers across multiple findings on each side. It merges a group only when every pair in it has supporting evidence. It skips uncertain matches and directly connected pairs. For CSV observations it checks whole cells in the cited row against the saved description and a known related party. Ambiguous matches and uncited rows may still require review.

Open **View Graph Data** to search names, connections, findings and sources. Filter by type, expand **Findings** for supporting details or select a source to open the cited evidence. Choose **Raw Data** to view the graph as JSON. The app uses the revision number internally to refresh the graph.

### Save and restore graph checkpoints

In **Knowledge Graph**, choose **Checkpoint** to save the current graph locally. Enter a name or leave it blank to use the date and time. Only a manual save creates a checkpoint. Imports and Chat updates change the working graph in place.

In **Checkpoints**, choose **Rename** beside a saved copy, edit its name and select **Save name**. Use a unique name within the case, up to 120 characters. You can rename a checkpoint while previewing it.

Open **Checkpoints** and select a name to inspect the saved graph on the same canvas. You can follow citations and open **View Graph Data** during preview. Choose **Back to current** to see the latest working graph.

Choose **Restore** to make a saved graph current. If the working graph has changed, choose **Save and restore**, **Discard and restore** or **Cancel**. Later updates build on the restored graph. Evidence files and other checkpoints stay in the case. If publication is interrupted, use **Retry restore**.

**Delete** removes a saved copy after confirmation. The current graph stays intact. Removing an evidence file permanently deletes all checkpoints that cite it. Check the count in the removal dialog before confirming. The app also clears affected checkpoints when it detects a missing file. Reimporting the file lets you make a fresh checkpoint.

All cases share a local SQLite database for analysis findings, prepared chunks and processing status. Each case has its own validated `graph.json` and a case-specific vector index in Neo4j. CSV profiles and analysis findings are embedded instead of every raw record. The vector index powers cross-evidence reconciliation and Case Chat searches for connections across files. Opening an older case does not automatically index previously imported files.

The sections below describe the earlier terminal-first design.

## What OpenDetective does

- Create and manage investigation cases.
- Ingest documents, messages, images, recordings, and structured data as evidence.
- Build a persistent investigation graph of entities, events, claims, and relationships.
- Ask investigative questions in a terminal workspace.
- Explore relationships, reconstruct timelines, and identify contradictions or missing evidence.
- Trace findings back to the evidence that supports them.

## Install

OpenDetective requires Python 3.11 or later, `uv`, and a reachable Neo4j instance.

Install the application:

```bash
uv tool install opendetective
```

To run Neo4j locally with Docker Compose:

```bash
docker compose up -d neo4j
```

Neo4j is then available at `bolt://localhost:7687`.

## Configure

Copy the environment template and set the values for your environment:

```bash
cp .env.example .env
```

On PowerShell:

```powershell
Copy-Item .env.example .env
```

```env
NEO4J_URI=bolt://localhost:7687
NEO4J_USERNAME=neo4j
NEO4J_PASSWORD=your-neo4j-password

OPENDETECTIVE_MODEL_PROVIDER=your-provider
OPENDETECTIVE_MODEL_NAME=your-model
OPENDETECTIVE_MODEL_API_KEY=your-api-key
```

`OPENDETECTIVE_MODEL_PROVIDER` and `OPENDETECTIVE_MODEL_NAME` select the reasoning model used by the investigation workflow. OpenDetective owns the workflow; the model is a configurable component, so choose a hosted or local provider that fits your environment. Keep `.env` private and never commit credentials or case data.

## Quick start

Start OpenDetective:

```bash
opendetective
```

Create and open a case, ingest its evidence, then ask an investigative question:

```text
OpenDetective

> /case create acme-fraud
Case "acme-fraud" created.

> /case open acme-fraud
Case "acme-fraud" opened.

> /ingest ./evidence
Processing evidence and updating the investigation graph...

> /investigate suspicious payments involving Robert Hale
```

OpenDetective returns an evidence-backed finding, the relevant people, accounts, events, or relationships, and citations to the underlying evidence. Follow the citations before treating a finding as established.

## Slash commands

| Command | Purpose | Example |
| --- | --- | --- |
| `/case create <name>` | Create a new investigation case. | `/case create acme-fraud` |
| `/case open <name>` | Open an existing case. | `/case open acme-fraud` |
| `/ingest <path>` | Add a file or directory of evidence to the open case. | `/ingest ./evidence` |
| `/investigate <question>` | Investigate an evidence-grounded question. | `/investigate who authorized the transfer?` |
| `/evidence` | List evidence available in the open case. | `/evidence` |
| `/help` | Show command help. | `/help` |
| `/exit` | Close OpenDetective. | `/exit` |

## How it works

```text
evidence → extraction → provenance-aware knowledge graph → LangGraph investigation workflow → evidence-backed answer
```

Evidence is processed into structured investigative knowledge while retaining a link to its original source. Neo4j stores the persistent investigation graph: entities, events, claims, relationships, and their evidence. LangGraph controls the investigation workflow—its state, steps, and reasoning—rather than storing case knowledge. Together, semantic retrieval and graph traversal provide relevant context for each investigation.

## Evidence and provenance

OpenDetective keeps distinct the following types of investigative information:

- **Raw evidence** — the original file, record, or material provided to a case.
- **Extracted fact** — information observed or parsed from evidence.
- **Inference** — a model-generated interpretation or derived relationship.
- **Hypothesis** — an unproven explanation that can be investigated.
- **Conclusion** — a finding presented to the investigator, with its supporting evidence.

An inference does not silently become a fact. Findings identify their supporting evidence where available, so investigators can inspect the source, assess confidence, and review the reasoning before acting.

## Privacy and local operation

Case files, prepared chunks, analysis results and chat history are stored locally. Review the provider, model and file scope before approving background evidence analysis or sending a hosted chat request. A hosted model can receive case context, messages, recent chat history, evidence excerpts, visual content and selected CSV computation results within the approved scope. Review the provider’s data handling terms before using hosted models with sensitive material.

When you use a locally installed Ollama model, OpenDetective sends chat messages, case context, and selected evidence to Ollama on the same computer for local inference. To keep graph search text on this computer as well, choose a local embedding model when creating the case. Image and PDF evidence support varies by selected model and endpoint.

## Responsible use

Protect sensitive evidence, follow the laws and policies that apply to your investigation, and independently verify AI-assisted findings before relying on them. OpenDetective supports investigative work; it does not replace professional judgment.

## Development

```bash
git clone https://github.com/adityas2410/opendetective.git
cd opendetective
uv sync
uv run opendetective
uv run pytest
```

The build downloads checksum-verified pandas packages on first build and includes the runtime and packages in `dist/csv-sandbox`. They are loaded from those local assets when a calculation runs. The Python tests exercise disk-backed ingestion, restricted DuckDB queries, tool selection, source citations and CSV tool behavior. After `npm run build`, run the following Electron smoke tests using synthetic evidence and a fabricated local model endpoint:

```sh
npx electron tests/desktop-processing-smoke.cjs
npx electron tests/pyodide-sandbox-smoke.cjs
npx electron tests/pyodide-worker-smoke.cjs
```
