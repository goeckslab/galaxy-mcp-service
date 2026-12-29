/**
 * The tools this service offers, each with its human-readable name, as the Claude directory and
 * other clients list it. A galaxy-mcp tool that is not here stays hidden, so an update never adds
 * one unseen. Some clients take at most 50 tools.
 * show_* tools display a card; the others only read or change Galaxy data.
 */
export const toolTitles: Readonly<Record<string, string>> = {
  get_collection_details: "Read a dataset collection",
  get_connection_management_link: "Manage Galaxy connections",
  get_dataset_details: "Read dataset details",
  get_galaxy_connections: "List connected Galaxy sites",
  get_histories: "List Galaxy histories",
  get_history_contents: "List history contents",
  get_history_details: "Read history details",
  get_invocations: "Read workflow invocation",
  get_iwc_workflow_details: "Read IWC workflow details",
  get_job_details: "Read job details",
  get_job_logs: "Read job logs",
  get_server_info: "Read Galaxy server info",
  get_tool_citations: "Get tool citations",
  get_tool_details: "Read tool details",
  get_tool_input_template: "Get tool input template",
  get_tool_run_examples: "Get tool run examples",
  get_user: "Read current Galaxy user",
  get_workflow_details: "Read workflow details",
  get_workflow_input_template: "Get workflow input template",
  list_workflows: "List workflows",
  recommend_biocontainer: "Find a tool container",
  recommend_iwc_workflows: "Recommend IWC workflows",
  search_iwc_workflows: "Search IWC workflows",
  search_tools_by_name: "Search Galaxy tools",
  wait_for_datasets: "Wait for datasets",
  show_datasets: "Show datasets",
  // For the cards alone: hosts keep these two from the model.
  read_dataset_bytes: "Read a figure for a card",
  read_pdf_library: "Read the PDF viewer for a card",
  show_histories: "Show Galaxy histories",
  show_history: "Show history contents",
  cancel_workflow_invocation: "Cancel workflow invocation",
  create_collection: "Create dataset collection",
  create_dataset: "Save a table or figure",
  create_history: "Create history",
  import_workflow_from_iwc: "Import IWC workflow",
  invoke_workflow: "Run workflow",
  run_tool: "Run tool",
  upload_file_from_url: "Upload file from URL",
  update_purpose: "Update purpose note",
  start_file_upload: "Start file upload",
  finish_file_upload: "Finish file upload",
  list_user_tools: "List user-defined tools",
  get_user_tool: "Read user-defined tool",
  // Notebooks, on the test server only.
  create_page: "Create a Notebook",
  get_page: "Read a Notebook",
  list_pages: "List Notebooks",
  update_page: "Update a Notebook",
  create_user_tool: "Create user-defined tool",
  delete_user_tool: "Deactivate user-defined tool",
  run_user_tool: "Run user-defined tool",
};

/**
 * Tools that reach beyond the user's own Galaxy account: public catalogs, fetched URLs, and runs of
 * installed tools or workflow steps, which may contact external services.
 */
export const openWorldTools: ReadonlySet<string> = new Set([
  "get_server_info",
  "search_tools_by_name",
  "get_tool_details",
  "get_tool_citations",
  "get_tool_run_examples",
  "get_tool_input_template",
  "upload_file_from_url",
  "run_tool",
  "invoke_workflow",
  "search_iwc_workflows",
  "recommend_iwc_workflows",
  "get_iwc_workflow_details",
  "import_workflow_from_iwc",
  "run_user_tool",
  "recommend_biocontainer",
]);
