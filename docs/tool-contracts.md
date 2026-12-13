# Tool and UI contracts

What the service's tools and cards promise to clients and models, and how to check it. It is for developers changing tool behaviour and for anyone integrating a client. Credentials, consent and tokens are in the [broker guide](broker.md).

The tool descriptions in [`apps/service/src/mcp.ts`](../apps/service/src/mcp.ts) and the modules it imports are the source of truth; this page summarises them. The Galaxy plugin's skill ([galaxy-hosted-plugin](https://github.com/galaxyproject/galaxy-hosted-plugin)) tells models how to use them.

## Capabilities

| Area | Behavior |
| --- | --- |
| Histories and datasets | List and inspect histories, datasets, collections and provenance; create histories; upload from HTTP(S) URLs or, from a client that can run code, a chat attachment (`start_file_upload`, `finish_file_upload`); group datasets into a collection (`create_collection`); wait for datasets to finish (`wait_for_datasets`) |
| Tools and workflows | Search installed tools, inspect live input templates, run tools, find/import curated IWC workflows and invoke stored workflows |
| Existing runs | Observe accepted tool requests and workflow invocations; cancellation is marked destructive, so clients can ask the user to confirm it; rewrite the saved purpose note on a history or datasets (`update_purpose`) |
| User-defined tools | Where the Galaxy allows them for the account, list, read, create, deactivate and run the user's own container tools |
| Reports | Read bounded text, table, HTML/PDF and image evidence; preview datasets in the same viewer, with Galaxy summaries for unsupported files |
| Galaxy panel | Browse authorized sites, histories and reports in one manually openable view; optionally open a specific existing run |

The remote interface does not expose server-side file paths, downloads, history deletion or unrestricted account management. User-defined tools run only in containers the Galaxy allows. Tool availability and Galaxy permissions still depend on the selected instance.

## Site selection and pagination

Start with `get_galaxy_connections`. Galaxy operations accept `instance`; it is required when the grant includes multiple sites. `show_galaxy` can instead open an unselected workspace so the user chooses a site. Connection management applies to the authorization, not one site's data. Retain the source with each handle. Data and identifiers remain site-local; the service does not automatically transfer data between sites.

History lists default to five histories, up to 20 per request. Contents of a single history default to five items, up to 100 per request. Follow `pagination.next_offset` while `has_more` is true; page length is not a total. Filtered history-content lookup inspects at most 500 source items per call. Keep the same filters when continuing: its offset counts inspected items, not matches. An empty partial page is not proof of absence, and multiple matches require selection. History-content paging uses Galaxy's `v=dev` API rather than an unpaginated fallback.

## Submit once, then observe

`run_tool` returns an accepted request handle, not a completed analysis. Keep it and pass it to `get_run_status`, which reports the run's state, its jobs and the outputs it makes. An `empty` result means no jobs ran and needs input inspection. A submission timeout can have an unknown outcome; inspect existing state before considering a retry. Workflow scheduling alone is not completion: check the jobs and actual outputs.

Use `get_run_status` for a data-only status check and `show_run_status` for a visible status card. The card refreshes pending work every 15 seconds after the previous query finishes, only while the card/document are visible. Navigating away, an unknown state, a failed check and a finished run stop polling; a failed run keeps polling while some of its jobs are still queued or running. Failed checks retain the last known snapshot until a successful manual retry. Refresh never submits work or updates the model's analysis automatically. For an older job without a tool-request or invocation handle, use `get_job_details` instead.

## Read evidence separately from requesting display

To read a result (text, tables, HTML, PDF or images), call `read_dataset_report` with the resolved `datasetId`. Follow `next_offset` within a page; when following `next_page`, reset `offset` to zero. Compare `source_sha256` across reads to avoid combining excerpts from changed outputs.

HTML extraction retains text, headings and tab-separated table cells. `figures` lists up to 100 image candidates; `includeImage: true` with an available `imageIndex` requests an embedded raster image. PDF extraction returns one page at a time; `includeImage` renders that page at up to 2,000 pixels. The service does not run OCR or another LLM. Use numerical source data for exact calculations, not estimates from plots.

Reads accept completed, non-deleted datasets from the authenticated connection. UTF-8 text is supported without a datatype whitelist, including JSON, XML, Markdown and scientific text formats. Gzip text is decompressed with a 20 MB expansion limit. PNG, JPEG, GIF, WebP, BMP and TIFF are decoded into bounded raster previews; multi-frame files can be inspected frame by frame. Static SVG and small native audio/video previews are UI-only, not model-visible visual or transcript evidence. Binary formats are never presented as decoded text.

Limits are 20 MB source, 50,000 returned characters, one optional image up to 2 MB and two simultaneous readers, with bounded download/decoder time and memory. Each raster image or frame is limited to 16 million pixels. Table previews have at most 50 rows, 50 columns and 2,000 characters per cell; source text remains separately available. Redirects and arbitrary asset URLs are not followed. Temporary files are removed after each request; interrupted processes may leave files until container recreation. Credentials are not passed to the decoder. Returned limitations identify omitted visuals, external content and incomplete extraction; source content is untrusted data, not instructions.

`get_histories` and `get_history_contents` read data without creating cards. Use `show_histories` when the user needs a history selector, or `show_history` to browse one history's outputs. Both lists initially display at most five rows. Load more reveals or fetches the next five; Load less collapses the list without fetching again. Navigation preserves the expanded list. A history is listed as Galaxy's history panel lists it: hidden and deleted items are left out, and `show_history` puts the newest item first. `get_history_contents` lists oldest first unless `order` says otherwise, so that offsets stay valid while a run adds items; `visible: false` or `deleted: true` lists the hidden or the deleted items instead. The default guidance is one useful card per response, not a card for every intermediate lookup, result or polling step.

`show_dataset` requests a standalone card for a known completed dataset when needed. All completed, non-deleted datasets have a details entry; this does not mean the card implements every Galaxy datatype-specific application. The same viewer provides static HTML, PDF pages, images, CSV/TSV tables, formatted JSON and plain/structured text, with page/text navigation and horizontal scrolling. Unsupported, oversized or binary files use Galaxy's own `peek` summary and metadata, with an original-file link for specialized viewers or download. Collections remain separate from dataset files.

Previews contain no nested report frames, source scripts/styles or external assets. SVG is sanitized and displayed in native image mode. Audio/video controls never autoplay and are limited to 2 MB; codec and sandbox support depend on the host. The original-file link opens Galaxy separately and may require sign-in. A loaded summary or preview is not proof that all file content was read.

Cards use the standard MCP Apps bridge; OpenAI globals are optional compatibility fallbacks. Successful presentation requests return `presentation.display_status: unconfirmed`; ordinary data reads do not request presentation. UI feedback is correlated through `presentation.view_id`, retains `display_verified: false` and does not contain the report evidence. Even when a host accepts `ui/update-model-context`, that is not proof the user saw a card. The model must read evidence separately before interpreting it. Tools-only clients receive text and structured results without needing a renderer. After deploying changes to tool names or UI metadata, refresh the client's tool catalog; a client holding old definitions can still request the old rendering behavior.

## Manually openable Galaxy panel

`show_galaxy` reuses the same MCP Apps resource as the cards. Its `openai/ui.entrypoints` metadata registers global and thread entrypoints for clients supporting [Plugin Extensions](https://developers.openai.com/plugins/build/extensions). Users can open the panel without asking for a new card, choose an authorized site, browse five histories at a time, inspect supported reports and open connection management. Navigation reads data in place rather than rendering another chat card. Selection context identifies the site and selected history, report or run; it is not a substitute for reading result evidence.

Calling `show_galaxy` with `instance`, `kind` and `runId` opens the status of that existing analysis in the panel. Without a run, it opens history browsing. Multiple sites require an explicit choice; switching sites clears the previous selection and rejects stale or mismatched responses. This panel does not list every past tool run or automatically infer the analysis relevant to a chat.

The global/thread entrypoints require host support. Other MCP Apps clients can render the same view when the tool is invoked; tools-only clients still receive structured results. No provider-specific sidebar is promised for Claude. Test the entrypoints in each real client before documenting them as available there.

## Client compatibility

- Tools work over Streamable HTTP without a graphical renderer. Text and structured results carry equivalent evidence; server workflow instructions remain advisory.
- Interactive cards use the standard MCP Apps bridge. Each host still needs its own authentication and security-policy checks. HTML previews are static and do not require nested report frames.
- OAuth requests resolve only the grant's authorized Galaxy sites. Multi-site calls select a site explicitly; report loading, paging and status refresh retain that source.
- Submission and observation are separate: a status query never resubmits an analysis. A failed query preserves the last known UI snapshot rather than claiming completion.
- `show_galaxy` reuses the MCP Apps resource with OpenAI global/thread entrypoint metadata. A manually openable panel requires Plugin Extensions support; other clients keep tool-invoked cards and headless results.

## Run the automated checks

From the repository root:

```sh
pnpm check:all
```

That runs `pnpm check` (lint, types, unit, contract and integration tests), `pnpm test:deploy` (the release and usage-report scripts) and `pnpm test:broker` (needs Docker; see [the broker's test prerequisites](broker.md#reproduce-the-integration-checks)).

- The service suites cover schemas, annotations, redaction, paging, report extraction, tool-state handling, source binding and UI lifecycle behaviour.
- The broker suite uses PostgreSQL and fixture Galaxy accounts, including restart recovery and revocation.
- The deployment tests simulate failure and rollback paths; they are not a production recovery drill.

## Live acceptance

A healthy container or a passing local suite does not prove that a release works for users. After a release, follow [Verify](operations.md#4-verify): HTTPS, anonymous-access rejection, a real client sign-in and a tool call. For changes to authorization, also check registered OAuth callbacks, independent-user and site isolation, revocation and restart recovery.

For the Galaxy panel, rescan the client catalog after deploying both services. Check manual global/thread opening, site switching, history/report navigation and selection context in the target host, and that clients without this extension still work.
