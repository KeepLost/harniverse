<!-- 英文源文件由 scripts/gen-doc-graphs.ts 生成；本中文文件是通过双语配对维护的经评审对侧。
     更新时先运行 `pnpm run gen-doc-graphs` 更新英文，再更新本文件并运行 `pnpm run verify-translation-pairing --write docs/capability-seams.md` 重新记录配对。 -->

# 能力 Seams 与核心服务

[English](capability-seams.md) | 中文

服务可以是核心主干服务、可替换的能力 seam，也可以是组合包／组合点。下图展示了拥有服务声明的包、已知实现包，以及直接消费该服务的包。

```mermaid
flowchart LR
  pkg_authentication["authentication"]
  svc_authentication["ctx.authentication<br/>Inbound network authentication"]
  pkg_authentication_local["authentication-local"]
  pkg_client_connection["client-connection"]
  pkg_chat_adapter["chat-adapter"]
  svc_chatAdapters["ctx.chatAdapters<br/>Chat platform adapters"]
  pkg_chat_adapter_telegram["chat-adapter-telegram"]
  pkg_chat_adapter_feishu["chat-adapter-feishu"]
  pkg_chat_adapter_qq["chat-adapter-qq"]
  pkg_chat_adapter_fake["chat-adapter-fake"]
  pkg_chat_bridge["chat-bridge"]
  pkg_chat_harniverse_client["chat-harniverse-client"]
  svc_harniverseClient["ctx.harniverseClient<br/>Operator client of the Harniverse /api"]
  svc_chatBridge["ctx.chatBridge<br/>Embedded chat bridge control surface"]
  pkg_chat_manager["chat-manager"]
  svc_chatManager["ctx.chatManager<br/>Settings-managed chat bots"]
  pkg_ui_settings_im["ui-settings-im"]
  pkg_speech["speech"]
  svc_speech["ctx.speech<br/>Speech recognition"]
  pkg_speech_sensevoice["speech-sensevoice"]
  pkg_speech_openai["speech-openai"]
  pkg_speech_deepseek["speech-deepseek"]
  pkg_speech_settings["speech-settings"]
  pkg_host_apiproxy["host-apiproxy"]
  pkg_text_to_speech["text-to-speech"]
  svc_textToSpeech["ctx.textToSpeech<br/>Speech synthesis"]
  pkg_text_to_speech_deepseek["text-to-speech-deepseek"]
  pkg_read_aloud["read-aloud"]
  svc_readAloud["ctx.readAloud<br/>Paced read-aloud Remote"]
  pkg_client_ui_read_aloud["client-ui-read-aloud"]
  pkg_global_rules["global-rules"]
  svc_globalRules["ctx.globalRules<br/>User-global rules file"]
  pkg_attachment["attachment"]
  svc_attachments["ctx.attachments<br/>Durable binary attachment storage"]
  pkg_attachment_local["attachment-local"]
  pkg_host_runtime["host-runtime"]
  pkg_llm_pi_ai["llm-pi-ai"]
  pkg_file_reference["file-reference"]
  svc_fileReferences["ctx.fileReferences<br/>Agent workspace file-reference discovery"]
  pkg_file_reference_local["file-reference-local"]
  pkg_client_ui_reference["client-ui-reference"]
  pkg_llm["llm"]
  svc_llm["ctx.llm<br/>LLM adapter registry"]
  pkg_llm_deepseek["llm-deepseek"]
  pkg_llm_replay["llm-replay"]
  pkg_agent_loop["agent-loop"]
  pkg_compaction_basic["compaction-basic"]
  pkg_compaction_lossless["compaction-lossless"]
  pkg_token_meter["token-meter"]
  svc_tokenMeter["ctx.tokenMeter<br/>Replay token measurement"]
  pkg_compaction_tool_result_pruner["compaction-tool-result-pruner"]
  svc_toolResultPruner["ctx.toolResultPruner<br/>Model-free tool-result pruning"]
  svc_compactionHistory["ctx.compactionHistory<br/>Committed compaction summary DAG"]
  pkg_tool_compaction_history["tool-compaction-history"]
  pkg_session["session"]
  svc_sessions["ctx.sessions<br/>In-memory session store"]
  pkg_agent["agent"]
  pkg_session_persistence["session-persistence"]
  pkg_session_query["session-query"]
  pkg_session_query_sqlite["session-query-sqlite"]
  pkg_subagent_inprocess["subagent-inprocess"]
  pkg_invariants["invariants"]
  pkg_message_feedback["message-feedback"]
  svc_invariants["ctx.invariants<br/>Package-owned invariant registry"]
  pkg_scope["scope"]
  pkg_plugin_diagnostics["plugin-diagnostics"]
  svc_pluginDiagnostics["ctx.pluginDiagnostics<br/>Read-only plugin diagnostics"]
  pkg_plugin_diagnostics_cordis["plugin-diagnostics-cordis"]
  pkg_host_plugin_inventory["host-plugin-inventory"]
  pkg_context_inspector["context-inspector"]
  svc_contextInspector["ctx.contextInspector<br/>Read-only next-request audit manifest"]
  pkg_capabilities["capabilities"]
  svc_capabilities["ctx.capabilities<br/>Agent Profile capability composition"]
  pkg_host_capability_management["host-capability-management"]
  pkg_agent_presets["agent-presets"]
  pkg_mcp_client["mcp-client"]
  pkg_typert_registry["typert-registry"]
  svc_typert["ctx.typert<br/>Runtime type registry"]
  pkg_typert_loader["typert-loader"]
  pkg_api_gateway["api-gateway"]
  svc_typertGateway["ctx.typertGateway<br/>Typert Host invocation gateway"]
  svc_sessionPersistence["ctx.sessionPersistence<br/>Durable session persistence seam"]
  pkg_session_persistence_jsonl["session-persistence-jsonl"]
  pkg_session_persistence_sqlite["session-persistence-sqlite"]
  pkg_tool_bash["tool-bash"]
  pkg_hooks_claude_code["hooks-claude-code"]
  pkg_hooks_codex["hooks-codex"]
  pkg_settings["settings"]
  svc_settings["ctx.settings<br/>User-settings seam"]
  pkg_settings_file["settings-file"]
  pkg_apiproxy["apiproxy"]
  pkg_mcp_user_config["mcp-user-config"]
  pkg_deepseek_chat_import["deepseek-chat-import"]
  svc_deepseekChatImport["ctx.deepseekChatImport<br/>DeepSeek chat export import"]
  pkg_session_import["session-import"]
  svc_sessionImport["ctx.sessionImport<br/>Foreign-session archival import"]
  pkg_host_official_session_import["host-official-session-import"]
  pkg_host_deepseek_chat_import["host-deepseek-chat-import"]
  pkg_mcp_resources["mcp-resources"]
  svc_mcpResources["ctx.mcpResources<br/>Scoped MCP resource seam"]
  svc_mcpConnections["ctx.mcpConnections<br/>Host-shared MCP connection seam"]
  svc_mcpUserConfigSettings["ctx.mcpUserConfigSettings<br/>User MCP configuration seam"]
  svc_mcpUserConfigRegistrations["ctx.mcpUserConfigRegistrations<br/>Plugin MCP registration seam"]
  pkg_model_policy["model-policy"]
  svc_modelPolicy["ctx.modelPolicy<br/>Session model authorization and routing seam"]
  pkg_model_policy_fallback["model-policy-fallback"]
  pkg_session_title_llm["session-title-llm"]
  pkg_ui_model_selection["ui-model-selection"]
  pkg_credentials["credentials"]
  svc_credentials["ctx.credentials<br/>Credential seam"]
  pkg_credentials_local["credentials-local"]
  pkg_notification["notification"]
  svc_notification["ctx.notification<br/>Outbound notification seam"]
  pkg_notification_http["notification-http"]
  pkg_storage["storage"]
  svc_storage["ctx.storage<br/>Non-session storage hub"]
  pkg_storage_json["storage-json"]
  pkg_storage_sqlite["storage-sqlite"]
  pkg_storage_domain["storage-domain"]
  svc_storageDomain["ctx.storageDomain<br/>Domain data facility"]
  pkg_workspace["workspace"]
  svc_messageFeedback["ctx.messageFeedback<br/>Lifecycle-bound message feedback"]
  pkg_session_reading["session-reading"]
  svc_sessionReading["ctx.sessionReading<br/>Per-session reading ledger"]
  pkg_client_ui_workspace["client-ui-workspace"]
  svc_workspaceRegistry["ctx.workspaceRegistry<br/>Workspace entity registry"]
  pkg_workspace_file_write["workspace-file-write"]
  svc_workspaceFileWrite["ctx.workspaceFileWrite<br/>Workbench file-editing Remote"]
  pkg_client_ui_workspace_editor["client-ui-workspace-editor"]
  pkg_session_delivery["session-delivery"]
  svc_sessionDelivery["ctx.sessionDelivery<br/>Ordinary-session next-turn delivery"]
  pkg_session_delivery_local["session-delivery-local"]
  pkg_tool_session_delivery["tool-session-delivery"]
  pkg_context_reset["context-reset"]
  svc_contextReset["ctx.contextReset<br/>Whole-surface context reset"]
  pkg_command_reset["command-reset"]
  pkg_scheduler["scheduler"]
  svc_scheduler["ctx.scheduler<br/>Host-level durable scheduler"]
  svc_sessionQuery["ctx.sessionQuery<br/>Session reads, traces, filters, and search"]
  pkg_session_reference["session-reference"]
  pkg_tool_session_query["tool-session-query"]
  svc_sessionReferenceResolver["ctx.sessionReferenceResolver<br/>Cross-session snapshot preparation"]
  pkg_plugin_reference["plugin-reference"]
  svc_pluginReferenceResolver["ctx.pluginReferenceResolver<br/>Plugin citations"]
  pkg_session_title["session-title"]
  svc_sessionTitle["ctx.sessionTitle<br/>Log-backed session titles"]
  pkg_session_title_first_prompt_llm["session-title-first-prompt-llm"]
  pkg_session_title_all_prompts_llm["session-title-all-prompts-llm"]
  pkg_system_prompt["system-prompt"]
  svc_systemPrompt["ctx.systemPrompt<br/>System prompt assembly registry"]
  pkg_tools["tools"]
  pkg_tool_fs["tool-fs"]
  pkg_tool_terminal["tool-terminal"]
  pkg_tool_web["tool-web"]
  svc_tools["ctx.tools<br/>Tool registry and guarded execution pipeline"]
  pkg_tool_ask_user["tool-ask-user"]
  pkg_tool_cordis["tool-cordis"]
  pkg_tool_skill["tool-skill"]
  pkg_tool_subagent["tool-subagent"]
  pkg_tool_todo["tool-todo"]
  pkg_user_questions["user-questions"]
  svc_userQuestions["ctx.userQuestions<br/>Human question/answer seam"]
  pkg_plan_mode["plan-mode"]
  svc_planMode["ctx.planMode<br/>Plan collaboration state"]
  pkg_supervision["supervision"]
  svc_supervision["ctx.supervision<br/>Per-session human-supervision policy"]
  pkg_user_approval["user-approval"]
  pkg_subagent["subagent"]
  pkg_hook_protocol["hook-protocol"]
  svc_hookExecutor["ctx.hookExecutor<br/>Hook executor presence"]
  pkg_tool_hooks["tool-hooks"]
  svc_agentPresets["ctx.agentPresets<br/>Per-session agent composition"]
  pkg_commands["commands"]
  svc_commands["ctx.commands<br/>Human command registry"]
  pkg_session_projection["session-projection"]
  svc_sessionProjections["ctx.sessionProjections<br/>Session projection units"]
  pkg_working_directory["working-directory"]
  svc_workingDirectory["ctx.workingDirectory<br/>Session working directory"]
  pkg_tool_lsp["tool-lsp"]
  pkg_tool_bash_persistent["tool-bash-persistent"]
  pkg_agent_instructions["agent-instructions"]
  pkg_session_projection_cache["session-projection-cache"]
  svc_sessionProjectionCache["ctx.sessionProjectionCache<br/>Persisted projection cache"]
  pkg_skill["skill"]
  svc_skills["ctx.skills<br/>Skill provider registry"]
  pkg_skill_badge["skill-badge"]
  pkg_skill_filesystem["skill-filesystem"]
  svc_agents["ctx.agents<br/>Agent service"]
  pkg_acp["acp"]
  pkg_agent_default_model["agent-default-model"]
  svc_agentDefaultModel["ctx.agentDefaultModel<br/>Default Agent model selection"]
  pkg_headless["headless"]
  svc_agentLoop["ctx.agentLoop<br/>Concrete loop driver"]
  pkg_agent_spine_demo["agent-spine-demo"]
  pkg_goal["goal"]
  svc_goals["ctx.goals<br/>Same-session goal domain"]
  pkg_vm["vm"]
  svc_vm["ctx.vm<br/>Execution-world seam"]
  pkg_vm_qemu_local["vm-qemu-local"]
  pkg_subprocess_vm["subprocess-vm"]
  pkg_fs_vm["fs-vm"]
  pkg_sandbox_vm["sandbox-vm"]
  pkg_ssh["ssh"]
  svc_ssh["ctx.ssh<br/>POSIX SSH connection seam"]
  pkg_fs_ssh["fs-ssh"]
  pkg_subprocess_ssh["subprocess-ssh"]
  pkg_sandbox_ssh["sandbox-ssh"]
  pkg_remote_hosts_ssh["remote-hosts-ssh"]
  svc_remoteHostSsh["ctx.remoteHostSsh<br/>Pinned remote-host SSH transport"]
  pkg_remote_hosts["remote-hosts"]
  svc_remoteHosts["ctx.remoteHosts<br/>Local remote-host coordinator"]
  pkg_client_ui_remote_hosts["client-ui-remote-hosts"]
  pkg_remote_peers["remote-peers"]
  pkg_peer_client["peer-client"]
  pkg_remote_runtime["remote-runtime"]
  svc_remoteRuntime["ctx.remoteRuntime<br/>Locked remote runtime control"]
  pkg_peer_host["peer-host"]
  svc_peerHost["ctx.peerHost<br/>Instance pairing host"]
  pkg_peer_app["peer-app"]
  pkg_network_gate["network-gate"]
  pkg_peer_outbox["peer-outbox"]
  svc_peerOutbox["ctx.peerOutbox<br/>Peer settlement ledger"]
  pkg_tool_peer["tool-peer"]
  pkg_network_authority["network-authority"]
  svc_networkAuthority["ctx.networkAuthority<br/>Instance network authority"]
  pkg_web_app["web-app"]
  pkg_api_remotes["api-remotes"]
  pkg_client_ui_network_admin["client-ui-network-admin"]
  pkg_network_app["network-app"]
  pkg_network_queue["network-queue"]
  pkg_network_transfer["network-transfer"]
  pkg_tool_network["tool-network"]
  svc_networkLinks["ctx.networkLinks<br/>Business link port"]
  svc_networkQueue["ctx.networkQueue<br/>Instance network queue"]
  pkg_tool_network_queue["tool-network-queue"]
  svc_networkTransfer["ctx.networkTransfer<br/>Instance network transfer"]
  pkg_tool_network_transfer["tool-network-transfer"]
  pkg_network_host_admission["network-host-admission"]
  svc_networkHost["ctx.networkHost<br/>Host admission binding"]
  svc_networkHostClient["ctx.networkHostClient<br/>Host admission client"]
  svc_networkWatermark["ctx.networkWatermark<br/>Host revision memory"]
  svc_remotePeers["ctx.remotePeers<br/>Remote-peer pairing"]
  pkg_subprocess["subprocess"]
  svc_subprocess["ctx.subprocess<br/>Subprocess seam"]
  pkg_subprocess_local["subprocess-local"]
  pkg_bash_local["bash-local"]
  pkg_bash_sandbox["bash-sandbox"]
  pkg_terminal_bash["terminal-bash"]
  pkg_lsp_stdio["lsp-stdio"]
  pkg_subagent_acp["subagent-acp"]
  pkg_subagent_codex["subagent-codex"]
  pkg_subagent_claude_code["subagent-claude-code"]
  pkg_governor["governor"]
  pkg_queue["queue"]
  svc_queue["ctx.queue<br/>Session message queue"]
  pkg_client_ui_queue["client-ui-queue"]
  pkg_api_terminal_controller["api-terminal-controller"]
  svc_terminalController["ctx.terminalController<br/>Browser terminal controller"]
  pkg_api_browser_controller["api-browser-controller"]
  svc_browserController["ctx.browserController<br/>Host browser controller"]
  svc_governor["ctx.governor<br/>Resource governor"]
  pkg_client_ui_governor["client-ui-governor"]
  pkg_shell["shell"]
  svc_shell["ctx.shell<br/>Bash executor seam"]
  pkg_pwsh_local["pwsh-local"]
  pkg_shell_router["shell-router"]
  pkg_tool_pwsh["tool-pwsh"]
  pkg_session_shell["session-shell"]
  svc_sessionShell["ctx.sessionShell<br/>Session shell entry pointer"]
  pkg_shell_registry_settings["shell-registry-settings"]
  svc_shellRegistry["ctx.shellRegistry<br/>Shell registry settings owner"]
  pkg_app_boot["app-boot"]
  pkg_shell_env["shell-env"]
  svc_shellEnv["ctx.shellEnv<br/>Managed bash environment registry"]
  pkg_terminal["terminal"]
  svc_terminals["ctx.terminals<br/>Persistent PTY session registry"]
  pkg_sandbox["sandbox"]
  svc_sandbox["ctx.sandbox<br/>Process-sandbox seam"]
  pkg_sandbox_local["sandbox-local"]
  pkg_sandbox_policy["sandbox-policy"]
  svc_sandboxPolicy["ctx.sandboxPolicy<br/>Sandbox policy home"]
  pkg_fs_sandbox["fs-sandbox"]
  pkg_approval["approval"]
  svc_approval["ctx.approval<br/>Approval seam"]
  pkg_permission_presets["permission-presets"]
  svc_permissionPresets["ctx.permissionPresets<br/>Permission presets"]
  pkg_ptc_runtime["ptc-runtime"]
  svc_ptcRuntime["ctx.ptcRuntime<br/>PTC runtime seam"]
  pkg_ptc_runtime_node["ptc-runtime-node"]
  pkg_ptc_runtime_python["ptc-runtime-python"]
  pkg_fs["fs"]
  svc_fs["ctx.fs<br/>Filesystem provider seam"]
  pkg_fs_local["fs-local"]
  pkg_fs_observation_policy["fs-observation-policy"]
  pkg_compaction["compaction"]
  svc_compaction["ctx.compaction<br/>Compaction seam"]
  pkg_command_compact["command-compact"]
  pkg_tool_compaction["tool-compaction"]
  svc_subagents["ctx.subagents<br/>Subagent provider and continuation service"]
  pkg_subagent_spawn_in_process["subagent-spawn-in-process"]
  pkg_subagent_fork_in_process["subagent-fork-in-process"]
  pkg_subagent_dsh_sdk["subagent-dsh-sdk"]
  pkg_tool_subagent_control["tool-subagent-control"]
  pkg_tool_ralph["tool-ralph"]
  pkg_jobs["jobs"]
  svc_jobs["ctx.jobs<br/>Background job registry"]
  pkg_jobs_local["jobs-local"]
  pkg_tool_jobs["tool-jobs"]
  pkg_web["web"]
  svc_web["ctx.web<br/>Web access provider registry"]
  pkg_web_search_exa["web-search-exa"]
  pkg_web_search_perplexity["web-search-perplexity"]
  pkg_web_deepseek_api["web-deepseek-api"]
  pkg_web_fetch_http["web-fetch-http"]
  pkg_spill["spill"]
  svc_spillStore["ctx.spillStore<br/>Spill storage seam"]
  pkg_spill_local["spill-local"]
  pkg_tool_result_artifacts["tool-result-artifacts"]
  pkg_spill_policy["spill-policy"]
  pkg_directory_picker["directory-picker"]
  svc_directoryPicker["ctx.directoryPicker<br/>Workspace-directory picking seam"]
  pkg_directory_picker_native["directory-picker-native"]
  pkg_directory_picker_browse["directory-picker-browse"]
  pkg_webserver["webserver"]
  svc_webServer["ctx.webServer<br/>HTTP route registration"]
  pkg_connection["connection"]
  pkg_modules["modules"]
  pkg_hmr["hmr"]
  svc_clientModules["ctx.clientModules<br/>Client plugin graph host"]
  pkg_hmr_coordination["hmr-coordination"]
  svc_hmrCoordination["ctx.hmrCoordination<br/>Coordinated boot-layer config reloads"]
  pkg_workflow["workflow"]
  svc_workflowEngine["ctx.workflowEngine<br/>Workflow script engine"]
  pkg_workflow_worker_thread["workflow-worker-thread"]
  pkg_tool_workflow["tool-workflow"]
  pkg_lsp["lsp"]
  svc_lsp["ctx.lsp<br/>Language-server navigation seam"]
  pkg_lsp_local["lsp-local"]
  svc_apiProxy["ctx.apiProxy<br/>Host API dispatch"]
  pkg_cordis_host_runner["cordis-host-runner"]
  svc_dynamicCordisRunner["ctx.dynamicCordisRunner<br/>Dynamic Cordis package host runner"]
  svc_cordisInspect["ctx.cordisInspect<br/>Dynamic Cordis inspect registry"]
  pkg_acp --> svc_approval
  pkg_agent --> svc_agents
  pkg_agent_default_model --> svc_agentDefaultModel
  pkg_agent_loop --> svc_agentLoop
  pkg_agent_presets --> svc_agentPresets
  pkg_api_browser_controller --> svc_browserController
  pkg_api_gateway --> svc_typertGateway
  pkg_api_terminal_controller --> svc_terminalController
  pkg_apiproxy --> svc_apiProxy
  pkg_approval --> svc_approval
  pkg_attachment --> svc_attachments
  pkg_attachment_local --> svc_attachments
  pkg_authentication --> svc_authentication
  pkg_authentication_local --> svc_authentication
  pkg_bash_local --> svc_shell
  pkg_bash_sandbox --> svc_shell
  pkg_capabilities --> svc_capabilities
  pkg_chat_adapter --> svc_chatAdapters
  pkg_chat_adapter_fake --> svc_chatAdapters
  pkg_chat_adapter_feishu --> svc_chatAdapters
  pkg_chat_adapter_qq --> svc_chatAdapters
  pkg_chat_adapter_telegram --> svc_chatAdapters
  pkg_chat_bridge --> svc_chatBridge
  pkg_chat_harniverse_client --> svc_harniverseClient
  pkg_chat_manager --> svc_chatManager
  pkg_commands --> svc_commands
  pkg_compaction --> svc_compaction
  pkg_compaction_basic --> svc_compaction
  pkg_compaction_lossless --> svc_compaction
  pkg_compaction_lossless --> svc_compactionHistory
  pkg_compaction_tool_result_pruner --> svc_toolResultPruner
  pkg_context_inspector --> svc_contextInspector
  pkg_context_reset --> svc_contextReset
  pkg_cordis_host_runner --> svc_cordisInspect
  pkg_cordis_host_runner --> svc_dynamicCordisRunner
  pkg_credentials --> svc_credentials
  pkg_credentials_local --> svc_credentials
  pkg_deepseek_chat_import --> svc_deepseekChatImport
  pkg_directory_picker --> svc_directoryPicker
  pkg_directory_picker_browse --> svc_directoryPicker
  pkg_directory_picker_native --> svc_directoryPicker
  pkg_file_reference --> svc_fileReferences
  pkg_file_reference_local --> svc_fileReferences
  pkg_fs --> svc_fs
  pkg_fs_local --> svc_fs
  pkg_fs_sandbox --> svc_fs
  pkg_fs_ssh --> svc_fs
  pkg_global_rules --> svc_globalRules
  pkg_goal --> svc_goals
  pkg_governor --> svc_governor
  pkg_hmr_coordination --> svc_hmrCoordination
  pkg_hook_protocol --> svc_hookExecutor
  pkg_hooks_claude_code --> svc_hookExecutor
  pkg_host_capability_management --> svc_capabilities
  pkg_invariants --> svc_invariants
  pkg_jobs --> svc_jobs
  pkg_jobs_local --> svc_jobs
  pkg_llm --> svc_llm
  pkg_llm_deepseek --> svc_llm
  pkg_llm_pi_ai --> svc_llm
  pkg_llm_replay --> svc_llm
  pkg_lsp --> svc_lsp
  pkg_lsp_local --> svc_lsp
  pkg_mcp_client --> svc_mcpConnections
  pkg_mcp_resources --> svc_mcpResources
  pkg_mcp_user_config --> svc_mcpUserConfigRegistrations
  pkg_mcp_user_config --> svc_mcpUserConfigSettings
  pkg_message_feedback --> svc_messageFeedback
  pkg_model_policy --> svc_modelPolicy
  pkg_modules --> svc_clientModules
  pkg_network_authority --> svc_networkAuthority
  pkg_network_authority --> svc_networkLinks
  pkg_network_host_admission --> svc_networkHost
  pkg_network_host_admission --> svc_networkHostClient
  pkg_network_host_admission --> svc_networkWatermark
  pkg_network_queue --> svc_networkQueue
  pkg_network_transfer --> svc_networkTransfer
  pkg_notification --> svc_notification
  pkg_notification_http --> svc_notification
  pkg_peer_host --> svc_peerHost
  pkg_peer_outbox --> svc_peerOutbox
  pkg_permission_presets --> svc_permissionPresets
  pkg_plan_mode --> svc_planMode
  pkg_plugin_diagnostics --> svc_pluginDiagnostics
  pkg_plugin_diagnostics_cordis --> svc_pluginDiagnostics
  pkg_plugin_reference --> svc_pluginReferenceResolver
  pkg_ptc_runtime --> svc_ptcRuntime
  pkg_ptc_runtime_node --> svc_ptcRuntime
  pkg_ptc_runtime_python --> svc_ptcRuntime
  pkg_pwsh_local --> svc_shell
  pkg_queue --> svc_queue
  pkg_read_aloud --> svc_readAloud
  pkg_remote_hosts --> svc_remoteHosts
  pkg_remote_hosts_ssh --> svc_remoteHostSsh
  pkg_remote_peers --> svc_remotePeers
  pkg_remote_runtime --> svc_remoteRuntime
  pkg_sandbox --> svc_sandbox
  pkg_sandbox_local --> svc_sandbox
  pkg_sandbox_policy --> svc_sandboxPolicy
  pkg_sandbox_ssh --> svc_sandbox
  pkg_scheduler --> svc_scheduler
  pkg_session --> svc_sessions
  pkg_session_delivery --> svc_sessionDelivery
  pkg_session_delivery_local --> svc_sessionDelivery
  pkg_session_import --> svc_sessionImport
  pkg_session_persistence --> svc_sessionPersistence
  pkg_session_persistence_jsonl --> svc_sessionPersistence
  pkg_session_persistence_sqlite --> svc_sessionPersistence
  pkg_session_projection --> svc_sessionProjections
  pkg_session_projection_cache --> svc_sessionProjectionCache
  pkg_session_query --> svc_sessionQuery
  pkg_session_query_sqlite --> svc_sessionQuery
  pkg_session_reading --> svc_sessionReading
  pkg_session_reference --> svc_sessionReferenceResolver
  pkg_session_shell --> svc_sessionShell
  pkg_session_title --> svc_sessionTitle
  pkg_session_title_all_prompts_llm --> svc_sessionTitle
  pkg_session_title_first_prompt_llm --> svc_sessionTitle
  pkg_settings --> svc_settings
  pkg_settings_file --> svc_settings
  pkg_shell --> svc_shell
  pkg_shell_env --> svc_shellEnv
  pkg_shell_registry_settings --> svc_shellRegistry
  pkg_shell_router --> svc_shell
  pkg_skill --> svc_skills
  pkg_skill_badge --> svc_skills
  pkg_skill_filesystem --> svc_skills
  pkg_speech --> svc_speech
  pkg_speech_deepseek --> svc_speech
  pkg_speech_openai --> svc_speech
  pkg_speech_sensevoice --> svc_speech
  pkg_spill --> svc_spillStore
  pkg_spill_local --> svc_spillStore
  pkg_ssh --> svc_ssh
  pkg_storage --> svc_storage
  pkg_storage_domain --> svc_storageDomain
  pkg_storage_json --> svc_storage
  pkg_storage_sqlite --> svc_storage
  pkg_subagent --> svc_subagents
  pkg_subagent_acp --> svc_subagents
  pkg_subagent_claude_code --> svc_subagents
  pkg_subagent_codex --> svc_subagents
  pkg_subagent_dsh_sdk --> svc_subagents
  pkg_subagent_fork_in_process --> svc_subagents
  pkg_subagent_spawn_in_process --> svc_subagents
  pkg_subprocess --> svc_subprocess
  pkg_subprocess_local --> svc_subprocess
  pkg_subprocess_ssh --> svc_subprocess
  pkg_supervision --> svc_supervision
  pkg_system_prompt --> svc_systemPrompt
  pkg_terminal --> svc_terminals
  pkg_terminal_bash --> svc_terminals
  pkg_text_to_speech --> svc_textToSpeech
  pkg_text_to_speech_deepseek --> svc_textToSpeech
  pkg_token_meter --> svc_tokenMeter
  pkg_tools --> svc_tools
  pkg_typert_registry --> svc_typert
  pkg_user_questions --> svc_userQuestions
  pkg_vm --> svc_vm
  pkg_vm_qemu_local --> svc_vm
  pkg_web --> svc_web
  pkg_web_deepseek_api --> svc_web
  pkg_web_fetch_http --> svc_web
  pkg_web_search_exa --> svc_web
  pkg_web_search_perplexity --> svc_web
  pkg_webserver --> svc_webServer
  pkg_workflow --> svc_workflowEngine
  pkg_workflow_worker_thread --> svc_workflowEngine
  pkg_working_directory --> svc_workingDirectory
  pkg_workspace --> svc_workspaceRegistry
  pkg_workspace_file_write --> svc_workspaceFileWrite
  svc_agentDefaultModel --> pkg_headless
  svc_agentDefaultModel --> pkg_host_apiproxy
  svc_agentLoop --> pkg_agent_spine_demo
  svc_agents --> pkg_acp
  svc_agents --> pkg_agent_loop
  svc_agents --> pkg_subagent_inprocess
  svc_apiProxy --> pkg_connection
  svc_approval --> pkg_tool_bash
  svc_approval --> pkg_tools
  svc_attachments --> pkg_host_runtime
  svc_attachments --> pkg_llm_pi_ai
  svc_authentication --> pkg_client_connection
  svc_capabilities --> pkg_agent_presets
  svc_capabilities --> pkg_mcp_client
  svc_chatAdapters --> pkg_chat_bridge
  svc_chatBridge --> pkg_chat_manager
  svc_chatManager --> pkg_ui_settings_im
  svc_clientModules --> pkg_hmr
  svc_compaction --> pkg_command_compact
  svc_compaction --> pkg_tool_compaction
  svc_compactionHistory --> pkg_tool_compaction_history
  svc_contextInspector --> pkg_agent
  svc_contextReset --> pkg_command_reset
  svc_contextReset --> pkg_scheduler
  svc_cordisInspect --> pkg_tool_cordis
  svc_credentials --> pkg_apiproxy
  svc_credentials --> pkg_llm_deepseek
  svc_credentials --> pkg_llm_pi_ai
  svc_deepseekChatImport --> pkg_apiproxy
  svc_directoryPicker --> pkg_apiproxy
  svc_dynamicCordisRunner --> pkg_tool_cordis
  svc_fileReferences --> pkg_client_ui_reference
  svc_fs --> pkg_tool_fs
  svc_globalRules --> pkg_host_apiproxy
  svc_governor --> pkg_client_ui_governor
  svc_governor --> pkg_tool_bash
  svc_harniverseClient --> pkg_chat_bridge
  svc_hmrCoordination --> pkg_app_boot
  svc_hookExecutor --> pkg_tool_hooks
  svc_invariants --> pkg_agent
  svc_invariants --> pkg_agent_loop
  svc_invariants --> pkg_scope
  svc_invariants --> pkg_session
  svc_jobs --> pkg_tool_bash
  svc_jobs --> pkg_tool_jobs
  svc_jobs --> pkg_tool_terminal
  svc_llm --> pkg_agent_loop
  svc_llm --> pkg_compaction_basic
  svc_llm --> pkg_compaction_lossless
  svc_lsp --> pkg_tool_lsp
  svc_mcpConnections --> pkg_mcp_client
  svc_mcpConnections --> pkg_mcp_user_config
  svc_mcpResources --> pkg_mcp_client
  svc_mcpUserConfigRegistrations --> pkg_mcp_user_config
  svc_mcpUserConfigSettings --> pkg_mcp_user_config
  svc_modelPolicy --> pkg_apiproxy
  svc_modelPolicy --> pkg_compaction_basic
  svc_modelPolicy --> pkg_model_policy_fallback
  svc_modelPolicy --> pkg_session_title_llm
  svc_modelPolicy --> pkg_ui_model_selection
  svc_networkAuthority --> pkg_api_remotes
  svc_networkAuthority --> pkg_client_ui_network_admin
  svc_networkAuthority --> pkg_network_app
  svc_networkAuthority --> pkg_network_gate
  svc_networkAuthority --> pkg_network_queue
  svc_networkAuthority --> pkg_network_transfer
  svc_networkAuthority --> pkg_tool_network
  svc_networkAuthority --> pkg_web_app
  svc_networkHost --> pkg_network_authority
  svc_networkLinks --> pkg_network_queue
  svc_networkLinks --> pkg_network_transfer
  svc_networkQueue --> pkg_tool_network_queue
  svc_networkTransfer --> pkg_tool_network_transfer
  svc_networkWatermark --> pkg_network_authority
  svc_notification --> pkg_notification
  svc_peerHost --> pkg_network_gate
  svc_peerHost --> pkg_peer_app
  svc_peerOutbox --> pkg_peer_app
  svc_peerOutbox --> pkg_tool_peer
  svc_pluginDiagnostics --> pkg_host_plugin_inventory
  svc_pluginReferenceResolver --> pkg_client_ui_reference
  svc_ptcRuntime --> pkg_tools
  svc_queue --> pkg_client_ui_queue
  svc_readAloud --> pkg_client_ui_read_aloud
  svc_remoteHostSsh --> pkg_remote_hosts
  svc_remoteHosts --> pkg_client_connection
  svc_remoteHosts --> pkg_client_ui_remote_hosts
  svc_remoteHosts --> pkg_peer_client
  svc_remoteHosts --> pkg_remote_peers
  svc_remotePeers --> pkg_tool_peer
  svc_remoteRuntime --> pkg_remote_hosts
  svc_sandbox --> pkg_bash_sandbox
  svc_sandbox --> pkg_terminal_bash
  svc_sandboxPolicy --> pkg_bash_sandbox
  svc_sandboxPolicy --> pkg_fs_sandbox
  svc_sandboxPolicy --> pkg_terminal_bash
  svc_sessionDelivery --> pkg_tool_session_delivery
  svc_sessionImport --> pkg_agent_loop
  svc_sessionImport --> pkg_client_connection
  svc_sessionImport --> pkg_host_apiproxy
  svc_sessionImport --> pkg_host_deepseek_chat_import
  svc_sessionImport --> pkg_host_official_session_import
  svc_sessionPersistence --> pkg_agent_loop
  svc_sessionPersistence --> pkg_hooks_claude_code
  svc_sessionPersistence --> pkg_hooks_codex
  svc_sessionPersistence --> pkg_message_feedback
  svc_sessionPersistence --> pkg_session_query
  svc_sessionPersistence --> pkg_session_query_sqlite
  svc_sessionPersistence --> pkg_tool_bash
  svc_sessionProjectionCache --> pkg_host_apiproxy
  svc_sessionProjections --> pkg_host_apiproxy
  svc_sessionProjections --> pkg_session_title
  svc_sessionProjections --> pkg_tool_todo
  svc_sessionQuery --> pkg_session_reference
  svc_sessionQuery --> pkg_tool_session_query
  svc_sessionReading --> pkg_client_ui_workspace
  svc_sessionShell --> pkg_tool_bash
  svc_sessionShell --> pkg_tool_pwsh
  svc_sessions --> pkg_agent
  svc_sessions --> pkg_agent_loop
  svc_sessions --> pkg_invariants
  svc_sessions --> pkg_message_feedback
  svc_sessions --> pkg_session_persistence
  svc_sessions --> pkg_session_query
  svc_sessions --> pkg_session_query_sqlite
  svc_sessions --> pkg_subagent_inprocess
  svc_settings --> pkg_apiproxy
  svc_settings --> pkg_llm_deepseek
  svc_settings --> pkg_llm_pi_ai
  svc_settings --> pkg_mcp_user_config
  svc_shell --> pkg_hooks_claude_code
  svc_shell --> pkg_hooks_codex
  svc_shell --> pkg_tool_bash
  svc_shell --> pkg_tool_pwsh
  svc_shellEnv --> pkg_tool_bash
  svc_shellEnv --> pkg_tool_pwsh
  svc_shellRegistry --> pkg_app_boot
  svc_shellRegistry --> pkg_shell_router
  svc_skills --> pkg_tool_skill
  svc_speech --> pkg_host_apiproxy
  svc_speech --> pkg_speech_settings
  svc_spillStore --> pkg_spill_policy
  svc_spillStore --> pkg_tool_result_artifacts
  svc_ssh --> pkg_fs_ssh
  svc_ssh --> pkg_sandbox_ssh
  svc_ssh --> pkg_subprocess_ssh
  svc_storage --> pkg_storage_domain
  svc_storageDomain --> pkg_message_feedback
  svc_storageDomain --> pkg_notification_http
  svc_storageDomain --> pkg_workspace
  svc_subagents --> pkg_tool_ralph
  svc_subagents --> pkg_tool_subagent
  svc_subagents --> pkg_tool_subagent_control
  svc_subprocess --> pkg_bash_local
  svc_subprocess --> pkg_bash_sandbox
  svc_subprocess --> pkg_governor
  svc_subprocess --> pkg_lsp_stdio
  svc_subprocess --> pkg_subagent_acp
  svc_subprocess --> pkg_subagent_claude_code
  svc_subprocess --> pkg_subagent_codex
  svc_subprocess --> pkg_terminal_bash
  svc_supervision --> pkg_apiproxy
  svc_supervision --> pkg_hooks_claude_code
  svc_supervision --> pkg_plan_mode
  svc_supervision --> pkg_subagent
  svc_supervision --> pkg_user_approval
  svc_supervision --> pkg_user_questions
  svc_systemPrompt --> pkg_agent_loop
  svc_systemPrompt --> pkg_hooks_claude_code
  svc_systemPrompt --> pkg_tool_fs
  svc_systemPrompt --> pkg_tool_terminal
  svc_systemPrompt --> pkg_tool_web
  svc_systemPrompt --> pkg_tools
  svc_terminals --> pkg_tool_terminal
  svc_textToSpeech --> pkg_read_aloud
  svc_tokenMeter --> pkg_compaction_basic
  svc_tokenMeter --> pkg_compaction_lossless
  svc_toolResultPruner --> pkg_compaction_basic
  svc_toolResultPruner --> pkg_compaction_lossless
  svc_tools --> pkg_agent_loop
  svc_tools --> pkg_tool_ask_user
  svc_tools --> pkg_tool_bash
  svc_tools --> pkg_tool_cordis
  svc_tools --> pkg_tool_fs
  svc_tools --> pkg_tool_skill
  svc_tools --> pkg_tool_subagent
  svc_tools --> pkg_tool_terminal
  svc_tools --> pkg_tool_todo
  svc_tools --> pkg_tool_web
  svc_typert --> pkg_api_gateway
  svc_typert --> pkg_typert_loader
  svc_userQuestions --> pkg_tool_ask_user
  svc_vm --> pkg_fs_vm
  svc_vm --> pkg_sandbox_vm
  svc_vm --> pkg_subprocess_vm
  svc_web --> pkg_tool_web
  svc_webServer --> pkg_connection
  svc_webServer --> pkg_hmr
  svc_webServer --> pkg_modules
  svc_workflowEngine --> pkg_tool_ralph
  svc_workflowEngine --> pkg_tool_workflow
  svc_workingDirectory --> pkg_agent_instructions
  svc_workingDirectory --> pkg_tool_bash
  svc_workingDirectory --> pkg_tool_bash_persistent
  svc_workingDirectory --> pkg_tool_fs
  svc_workingDirectory --> pkg_tool_lsp
  svc_workspaceFileWrite --> pkg_client_ui_workspace_editor
  svc_workspaceRegistry --> pkg_apiproxy
  svc_fs -. event gate .-> pkg_fs_observation_policy
```

| ctx key | Role | Owner | Implementations | Direct consumers | Companion plugins | Note |
| --- | --- | --- | --- | --- | --- | --- |
| `ctx.authentication` | `seam` | [`authentication`](../packages/auth/authentication) | [`authentication-local`](../packages/auth/authentication-local) | [`client-connection`](../packages/client/connection) | - | The provider owns admission state, token revisions, browser sessions, lease, and records; Connection owns HTTP and WebSocket protocol enforcement. |
| `ctx.chatAdapters` | `seam` | [`chat-adapter`](../packages/chat/chat-adapter) | [`chat-adapter-telegram`](../packages/chat/chat-adapter-telegram), [`chat-adapter-feishu`](../packages/chat/chat-adapter-feishu), [`chat-adapter-qq`](../packages/chat/chat-adapter-qq), [`chat-adapter-fake`](../packages/test-support/chat-adapter-fake) | [`chat-bridge`](../packages/chat/chat-bridge) | - | The registry owns the platform-neutral adapter contract and live adapter identity; each adapter owns one platform transport; the bridge owns admission, commands, and rendering. |
| `ctx.harniverseClient` | `core` | [`chat-harniverse-client`](../packages/chat/chat-harniverse-client) | - | [`chat-bridge`](../packages/chat/chat-bridge) | - | The client is the only package that calls /api for the chat bridge: it signs in with the operator Grant, keeps the event stream, and refuses requests outside its closed endpoint table. |
| `ctx.chatBridge` | `core` | [`chat-bridge`](../packages/chat/chat-bridge) | - | [`chat-manager`](../packages/chat/chat-manager) | - | The bridge owns pairing codes, owner bindings, and the per-bot defaults applied to owner sessions; the manager reads and drives them while it embeds the bridge in the host. |
| `ctx.chatManager` | `core` | [`chat-manager`](../packages/chat/chat-manager) | - | `ui-settings-im` | - | The manager owns the bot registry, write-only secrets, the bridge Grant, and the lifecycle of the embedded bridge and its per-bot platform scopes; the settings page only calls its Remote methods. |
| `ctx.speech` | `seam` | [`speech`](../packages/speech/speech) | [`speech-sensevoice`](../packages/speech/speech-sensevoice), [`speech-openai`](../packages/speech/speech-openai), [`speech-deepseek`](../packages/speech/speech-deepseek) | [`speech-settings`](../packages/speech/speech-settings), [`host-apiproxy`](../packages/host/apiproxy) | - | The seam owns WAV validation and provider resolution; recognizers own preparation and inference; the apiproxy exposes transcribe/prepare to clients. |
| `ctx.textToSpeech` | `seam` | [`text-to-speech`](../packages/speech/text-to-speech) | [`text-to-speech-deepseek`](../packages/speech/text-to-speech-deepseek) | [`read-aloud`](../packages/speech/read-aloud) | - | The seam owns the provider registry and request resolution; the provider owns the cloud request, its idle deadline, and failure classification; read-aloud resolves one segment per call. |
| `ctx.readAloud` | `core` | [`read-aloud`](../packages/speech/read-aloud) | - | [`client-ui-read-aloud`](../packages/client/ui-read-aloud) | - | Owns the readAloud Remote: it locates a stored assistant reply, reduces its Markdown to speech text, cuts it into segments, and synthesizes one segment per call through ctx.textToSpeech under harniverse.operate. |
| `ctx.globalRules` | `core` | [`global-rules`](../packages/context/global-rules) | - | [`host-apiproxy`](../packages/host/apiproxy) | - | The service owns the harness-home AGENTS.md read/write pair with optimistic version tokens; the apiproxy exposes it to the settings editor while the instruction loader reads the same file on its own. |
| `ctx.attachments` | `seam` | [`attachment`](../packages/attachment/attachment) | [`attachment-local`](../packages/attachment/attachment-local) | `host-runtime`, [`llm-pi-ai`](../packages/llm/llm-pi-ai) | - | The host commits accepted images before session events; provider adapters resolve authorized durable references into provider-native content. |
| `ctx.fileReferences` | `seam` | [`file-reference`](../packages/context/file-reference) | [`file-reference-local`](../packages/context/file-reference-local) | [`client-ui-reference`](../packages/client/ui-reference) | - | The abstract service returns path-only candidates in the addressed Agent workspace; the local provider owns bounded indexing and the browser consumer renders capability-gated completion without reading file contents. |
| `ctx.llm` | `seam` | [`llm`](../packages/llm/llm) | [`llm-deepseek`](../packages/llm/llm-deepseek), [`llm-pi-ai`](../packages/llm/llm-pi-ai), [`llm-replay`](../packages/test-support/llm-replay) | [`agent-loop`](../packages/core/agent-loop), [`compaction-basic`](../packages/compaction/compaction-basic), [`compaction-lossless`](../packages/compaction/compaction-lossless) | - | Adapters register provider implementations; the loop and compaction call the provider-neutral stream service. |
| `ctx.tokenMeter` | `core` | [`token-meter`](../packages/llm/token-meter) | - | [`compaction-basic`](../packages/compaction/compaction-basic), [`compaction-lossless`](../packages/compaction/compaction-lossless) | - | Owns isolated per-session replay folds; pressure consumers share immutable revisioned measurements. |
| `ctx.toolResultPruner` | `core` | [`compaction-tool-result-pruner`](../packages/compaction/compaction-tool-result-pruner) | - | [`compaction-basic`](../packages/compaction/compaction-basic), [`compaction-lossless`](../packages/compaction/compaction-lossless) | - | Rewrites oversized current tool results through replayable single-node surface replacements before summary compaction. |
| `ctx.compactionHistory` | `core` | [`compaction-lossless`](../packages/compaction/compaction-lossless) | - | [`tool-compaction-history`](../packages/compaction/tool-compaction-history) | - | Rebuilds committed summary ancestry and raw message references from each live Session log for bounded current-session recall. |
| `ctx.sessions` | `core` | [`session`](../packages/core/session) | - | [`agent-loop`](../packages/core/agent-loop), [`agent`](../packages/core/agent), [`session-persistence`](../packages/session/session-persistence), [`session-query`](../packages/session-query/session-query), [`session-query-sqlite`](../packages/session-query/session-query-sqlite), `subagent-inprocess`, [`invariants`](../packages/runtime-diagnostics/invariants), [`message-feedback`](../packages/feedback/message-feedback) | - | Owns append-only Session instances and emits the durable session event feed. |
| `ctx.invariants` | `core` | [`invariants`](../packages/runtime-diagnostics/invariants) | - | [`session`](../packages/core/session), [`agent`](../packages/core/agent), [`scope`](../packages/core/scope), [`agent-loop`](../packages/core/agent-loop) | - | Companion subpaths register owner-local checks; the service owns selection, uniqueness, child fibers, and package-attributed failures. |
| `ctx.pluginDiagnostics` | `seam` | [`plugin-diagnostics`](../packages/runtime-diagnostics/plugin-diagnostics) | [`plugin-diagnostics-cordis`](../packages/runtime-diagnostics/plugin-diagnostics-cordis) | [`host-plugin-inventory`](../packages/host/plugin-inventory) | - | Effect-scoped checks observe Host lifecycle owners; the existing authorized inventory Remote and Web Settings tab render structured findings without a repair operation. |
| `ctx.contextInspector` | `seam` | [`context-inspector`](../packages/context/context-inspector) | - | [`agent`](../packages/core/agent) | - | Projects the same assembly primitives the agent loop uses; per-segment log-seq provenance and shadowed checkpoints make compaction impact auditable without a repair operation. |
| `ctx.capabilities` | `seam` | [`capabilities`](../packages/capability/capabilities) | [`host-capability-management`](../packages/host/capability-management) | [`agent-presets`](../packages/preset/agent-presets), [`mcp-client`](../packages/mcp/mcp-client) | - | Native adapters project scoped capabilities; revision-fenced composition plans alter future Profile generations without controlling Loader lifecycle. |
| `ctx.typert` | `core` | [`typert-registry`](../packages/typert/registry) | - | [`typert-loader`](../packages/typert/loader), [`api-gateway`](../packages/api/gateway) | - | Plugins register live zod contributions directly or through dsh-typert-loader; the API gateway consumes invocation descriptors and providers, while other runtime consumers query schemas and reflection metadata at their own edges. |
| `ctx.typertGateway` | `core` | [`api-gateway`](../packages/api/gateway) | - | - | - | Associates generated Remote descriptors with live Cordis services, resolves registered identities, and exposes unary calls through the shared Connection RPC carrier. |
| `ctx.sessionPersistence` | `seam` | [`session-persistence`](../packages/session/session-persistence) | [`session-persistence-jsonl`](../packages/session/session-persistence-jsonl), [`session-persistence-sqlite`](../packages/session/session-persistence-sqlite) | [`agent-loop`](../packages/core/agent-loop), [`tool-bash`](../packages/shell/tool-bash), [`hooks-claude-code`](../packages/hooks/hooks-claude-code), [`hooks-codex`](../packages/hooks/hooks-codex), [`session-query`](../packages/session-query/session-query), [`session-query-sqlite`](../packages/session-query/session-query-sqlite), [`message-feedback`](../packages/feedback/message-feedback) | - | Backends persist the same SessionEvent vocabulary; apps choose a backend at composition time. |
| `ctx.settings` | `seam` | [`settings`](../packages/settings/settings) | [`settings-file`](../packages/settings/settings-file) | [`llm-deepseek`](../packages/llm/llm-deepseek), [`llm-pi-ai`](../packages/llm/llm-pi-ai), `apiproxy`, [`mcp-user-config`](../packages/mcp/mcp-user-config) | - | Plugins register namespace schemas and resolve layered values; providers store the raw document. The LLM adapters register their entry config as the composition base under the user section; the web gateway serves redacted layered descriptors and writes the user layer. |
| `ctx.deepseekChatImport` | `seam` | `deepseek-chat-import` | `deepseek-chat-import` | `apiproxy` | - | 该 Remote 持有单一导入槽位与上传预算；API proxy 服务其固定的 NDJSON 归档路由；每个会话经 session-import 的转换事件入口落账。 |
| `ctx.sessionImport` | `seam` | [`session-import`](../packages/session/session-import) | [`session-import`](../packages/session/session-import) | [`agent-loop`](../packages/core/agent-loop), [`client-connection`](../packages/client/connection), [`host-official-session-import`](../packages/host/official-session-import), [`host-deepseek-chat-import`](../packages/host/deepseek-chat-import), [`host-apiproxy`](../packages/host/apiproxy) | - | The runtime maps official v1-v4 logs (plain or Zstandard-framed) lossily into content-addressed archival native sessions with the source artifact retained beside them; the agent loop honors the contract resume guard so imported history never executes, the HTTP route and the official-session Remote import through it, and the API proxy continues an archive into a new session from its continuation seed. |
| `ctx.mcpResources` | `seam` | [`mcp-resources`](../packages/mcp/mcp-resources) | [`mcp-resources`](../packages/mcp/mcp-resources) | [`mcp-client`](../packages/mcp/mcp-client) | - | Scoped providers publish server resources; the runtime owns the shared list/template/read tools and a verbatim prompt section naming reachable servers, while mcp-client enforces Profile member visibility on read and list. |
| `ctx.mcpConnections` | `seam` | [`mcp-client`](../packages/mcp/mcp-client) | [`mcp-client`](../packages/mcp/mcp-client) | [`mcp-client`](../packages/mcp/mcp-client), [`mcp-user-config`](../packages/mcp/mcp-user-config) | - | One host-global owner plugin per configured server holds the live connection and reconnect policy; preset consumers mount registrar children that expose scoped tools while the registry tracks generations so no consumer ever sees a half-applied fleet. |
| `ctx.mcpUserConfigSettings` | `seam` | [`mcp-user-config`](../packages/mcp/mcp-user-config) | [`mcp-user-config`](../packages/mcp/mcp-user-config) | [`mcp-user-config`](../packages/mcp/mcp-user-config) | - | The host-owned provider validates and persists the user server list; profile consumers reconcile isolated mcp-client children without globalizing their tools. |
| `ctx.mcpUserConfigRegistrations` | `seam` | [`mcp-user-config`](../packages/mcp/mcp-user-config) | [`mcp-user-config`](../packages/mcp/mcp-user-config) | [`mcp-user-config`](../packages/mcp/mcp-user-config) | - | Plugins contribute MCP servers for their own lifetime; the provider validates against the configured namespace in both directions, mounts host-shared owners, and profile consumers follow the live registration set on the global plane. |
| `ctx.modelPolicy` | `seam` | [`model-policy`](../packages/core/model-policy) | [`model-policy`](../packages/core/model-policy) | [`model-policy-fallback`](../packages/core/model-policy-fallback), `apiproxy`, [`compaction-basic`](../packages/compaction/compaction-basic), [`session-title-llm`](../packages/session/session-title-llm), `ui-model-selection` | - | The service snapshots Profile grants and the logical target into each Session; Host and auxiliary consumers enforce the snapshot, while the fallback consumer records ordered cross-model transitions. |
| `ctx.credentials` | `seam` | [`credentials`](../packages/credentials/credentials) | [`credentials-local`](../packages/credentials/credentials-local) | [`llm-deepseek`](../packages/llm/llm-deepseek), [`llm-pi-ai`](../packages/llm/llm-pi-ai), `apiproxy` | - | Configuration carries references to secrets; providers own the values. Consumers resolve per operation, so a rotated credential reaches the very next request; the web gateway exposes value-free views and write-only storage. |
| `ctx.notification` | `seam` | [`notification`](../packages/notification/notification) | [`notification-http`](../packages/notification/notification-http) | [`notification`](../packages/notification/notification) | - | The Definition package also bundles the coordinator Consumer that projects selected lifecycle metadata into a stable external protocol; the opt-in HTTP provider persists endpoint deliveries and sends them outside the process. |
| `ctx.storage` | `seam` | [`storage`](../packages/storage/storage) | [`storage-json`](../packages/storage/storage-json), [`storage-sqlite`](../packages/storage/storage-sqlite) | [`storage-domain`](../packages/storage/storage-domain) | - | Backends register side by side under names; data forms (domain first) mount on the hub and translate typed operations into opaque KV-unit primitives. |
| `ctx.storageDomain` | `core` | [`storage-domain`](../packages/storage/storage-domain) | - | [`workspace`](../packages/workspace/workspace), [`message-feedback`](../packages/feedback/message-feedback), [`notification-http`](../packages/notification/notification-http) | - | Waits for every configured backend, then publishes the domain form as one lifecycle-bound service for typed durable state. |
| `ctx.messageFeedback` | `core` | [`message-feedback`](../packages/feedback/message-feedback) | - | - | - | Owns local per-assistant-message feedback, lifecycle and target validation, per-item compare-and-set, and the Host unary Remote contract without entering Session history or telemetry. |
| `ctx.sessionReading` | `core` | `session-reading` | - | [`client-ui-workspace`](../packages/client/ui-workspace) | - | Host-memory reading state per session, advanced by durable turn settlement; the unary Remote serves it under harniverse.observe and applies reader marks under harniverse.operate, and the browser consumer publishes it as the optional useSessionReading root hook. |
| `ctx.workspaceRegistry` | `core` | [`workspace`](../packages/workspace/workspace) | - | `apiproxy` | - | Owns WorkspaceId-branded records over the domain facility; stable sessionIds accounts drive Host RPC and GUI projections. |
| `ctx.workspaceFileWrite` | `core` | [`workspace-file-write`](../packages/host/workspace-file-write) | - | [`client-ui-workspace-editor`](../packages/client/ui-workspace-editor) | - | Owns Workspace-scoped editable open, version probe, and version-checked save over ctx.fs behind harniverse.operate, then notifies live sessions of each saved path; the workbench editor occupant reaches it through the gateway. |
| `ctx.sessionDelivery` | `seam` | [`session-delivery`](../packages/session-query/session-delivery) | [`session-delivery-local`](../packages/session-query/session-delivery-local) | [`tool-session-delivery`](../packages/session-query/tool-session-delivery) | - | The interface acknowledges inbox acceptance only; the local Provider resolves live or persisted ordinary Agents, while the model Consumer never waits for completion or a reply. |
| `ctx.contextReset` | `core` | [`context-reset`](../packages/context/context-reset) | - | [`command-reset`](../packages/context/command-reset), [`scheduler`](../packages/schedule/scheduler) | - | Shadows every current surface node with one durable anchor-and-marker pair under surface-fold validation; idle-maintenance only, and display history cuts initial pages at the reset anchor. |
| `ctx.scheduler` | `core` | [`scheduler`](../packages/schedule/scheduler) | - | - | - | Central storage-domain records with at/after/every rules; delivery reaches live roots through the idle maintenance phase and cold sessions through the resume sequence, with optional pre-delivery resets and lazily created job sessions. |
| `ctx.sessionQuery` | `seam` | [`session-query`](../packages/session-query/session-query) | [`session-query-sqlite`](../packages/session-query/session-query-sqlite) | [`session-reference`](../packages/context/session-reference), [`tool-session-query`](../packages/session-query/tool-session-query) | - | The interface supplies exact reads, status, finalized message tails, filters, and traces; its concrete backend adds full-text reconciliation, while the model consumer binds exact observations by id and owns optional cwd filtering plus cursor-free rendering. |
| `ctx.sessionReferenceResolver` | `core` | [`session-reference`](../packages/context/session-reference) | - | - | - | Projects bounded current-surface conversation snapshots into durable untrusted message context; host adapters own mention syntax. |
| `ctx.pluginReferenceResolver` | `core` | [`plugin-reference`](../packages/context/plugin-reference) | - | [`client-ui-reference`](../packages/client/ui-reference) | - | Owns the `@` menu roster of loaded packages and the pre-step expansion of `dsh-plugin:` citations into untrusted read-only context; the client reference source owns the menu. |
| `ctx.sessionTitle` | `seam` | [`session-title`](../packages/session/session-title) | [`session-title-first-prompt-llm`](../packages/session/session-title-first-prompt-llm), [`session-title-all-prompts-llm`](../packages/session/session-title-all-prompts-llm) | - | - | Owns the deterministic fallback, latest-title fold, and sole optional asynchronous provider registration. |
| `ctx.systemPrompt` | `core` | [`system-prompt`](../packages/core/system-prompt) | - | [`agent-loop`](../packages/core/agent-loop), [`tools`](../packages/core/tools), [`tool-fs`](../packages/fs/tool-fs), [`tool-terminal`](../packages/terminal/tool-terminal), [`tool-web`](../packages/web/tool-web), [`hooks-claude-code`](../packages/hooks/hooks-claude-code) | - | Collects prompt sections and model-facing tool schemas for each step. |
| `ctx.tools` | `core` | [`tools`](../packages/core/tools) | - | [`agent-loop`](../packages/core/agent-loop), [`tool-ask-user`](../packages/interaction/tool-ask-user), [`tool-bash`](../packages/shell/tool-bash), [`tool-cordis`](../packages/extensions/tool-cordis), [`tool-fs`](../packages/fs/tool-fs), [`tool-terminal`](../packages/terminal/tool-terminal), [`tool-skill`](../packages/skill/tool-skill), [`tool-subagent`](../packages/subagent/tool-subagent), [`tool-todo`](../packages/todo/tool-todo), [`tool-web`](../packages/web/tool-web) | - | Registers capabilities, owns PTC transport, and routes calls through pre-policy, monotonic guards, around dispatch, post-policy, and final-result observation. |
| `ctx.userQuestions` | `seam` | [`user-questions`](../packages/interaction/user-questions) | - | [`tool-ask-user`](../packages/interaction/tool-ask-user) | - | UI front ends provide the active human-answer provider; tool-ask-user pauses a tool call on the provider-neutral ask() promise. |
| `ctx.planMode` | `core` | [`plan-mode`](../packages/plan/plan-mode) | - | - | - | Folds logged plan/mode state, flushes user selections at turn boundaries, renders deployment-owned guidance, registers /plan, and keeps the plan-exit schema stable across transitions. |
| `ctx.supervision` | `core` | [`supervision`](../packages/interaction/supervision) | - | [`user-questions`](../packages/interaction/user-questions), [`user-approval`](../packages/interaction/user-approval), [`plan-mode`](../packages/plan/plan-mode), [`subagent`](../packages/subagent/subagent), `apiproxy`, [`hooks-claude-code`](../packages/hooks/hooks-claude-code) | - | Owns the durable supervised/unsupervised mode and model-facing policy context; human-dependent consumers reject new waits in unsupervised sessions, while delegation captures the effective mode for each child. |
| `ctx.hookExecutor` | `seam` | [`hook-protocol`](../packages/hooks/hook-protocol) | [`hooks-claude-code`](../packages/hooks/hooks-claude-code) | [`tool-hooks`](../packages/hooks/tool-hooks) | - | The Claude-Code bridge publishes ctx.hookExecutor and the hook tools wait for it, so hooks the model can install always have a runner; the bridge runs a workspace hook file only while the user approved its bytes and blocks an unsupervised session whose hooks are not in that state. |
| `ctx.agentPresets` | `core` | [`agent-presets`](../packages/preset/agent-presets) | - | - | - | Discovers preset directories over trusted and user-authored roots and mounts one preset cordis.yml under an agent scope during creation, rejecting a row that never activates or that publishes into the root service realm. |
| `ctx.commands` | `core` | [`commands`](../packages/interaction/commands) | - | - | - | Plugins register direct human commands without sending invocations to the model. |
| `ctx.sessionProjections` | `core` | [`session-projection`](../packages/session/session-projection) | - | [`tool-todo`](../packages/todo/tool-todo), [`session-title`](../packages/session/session-title), [`host-apiproxy`](../packages/host/apiproxy) | - | Domains register state-driven fold units; the eager drive keeps per-session watermark states and api-proxy serves baselines and pushes changed values. |
| `ctx.workingDirectory` | `core` | [`working-directory`](../packages/session/working-directory) | - | [`tool-bash`](../packages/shell/tool-bash), [`tool-fs`](../packages/fs/tool-fs), [`tool-lsp`](../packages/lsp/tool-lsp), [`tool-bash-persistent`](../packages/shell/tool-bash-persistent), [`agent-instructions`](../packages/context/agent-instructions) | - | Owns one logged effective directory per session: an additive whole-value change event, a folded projection, filesystem-validated set/ensure with recovery to the original project, and one injected notice per committed change; the header cwd stays the identity and sandbox root. |
| `ctx.sessionProjectionCache` | `core` | [`session-projection-cache`](../packages/session/session-projection-cache) | - | [`host-apiproxy`](../packages/host/apiproxy) | - | Durably checkpoints projection unit states per session (throttled + turn/end/detach mandatory points) and serves the cold-read ladder: cache row + persistence tail replay, so listings never load full logs. |
| `ctx.skills` | `seam` | [`skill`](../packages/skill/skill) | [`skill-badge`](../packages/skill/skill-badge), [`skill-filesystem`](../packages/skill/skill-filesystem) | [`tool-skill`](../packages/skill/tool-skill) | - | Merges provider skill catalogs; tool-skill renders the session-prefix catalog and loads complete skill bodies. |
| `ctx.agents` | `core` | [`agent`](../packages/core/agent) | - | [`agent-loop`](../packages/core/agent-loop), [`acp`](../packages/acp/acp), `subagent-inprocess` | - | Owns live Agent handles, the create/resume factory seam, and process-local initiator propagation. |
| `ctx.agentDefaultModel` | `core` | [`agent-default-model`](../packages/core/agent-default-model) | - | [`headless`](../packages/bundle/headless), [`host-apiproxy`](../packages/host/apiproxy) | - | Layers the default ModelSelection through settings so direct and Host-backed Agent entry points share one state owner. |
| `ctx.agentLoop` | `bundle` | [`agent-loop`](../packages/core/agent-loop) | - | [`agent-spine-demo`](../packages/examples/agent-spine-demo) | - | The one concrete loop plugin; extension packages depend on dsh-agent events and services, not on this package. |
| `ctx.goals` | `core` | [`goal`](../packages/goal/goal) | - | - | - | Folds revisioned objective state from the session log and keeps live continuation activation process-local. |
| `ctx.vm` | `seam` | [`vm`](../packages/vm/vm) | [`vm-qemu-local`](../packages/vm/vm-qemu-local) | [`subprocess-vm`](../packages/vm/subprocess-vm), [`fs-vm`](../packages/vm/fs-vm), [`sandbox-vm`](../packages/vm/sandbox-vm) | - | The world owns its guest kernel, root filesystem, and process space; the QEMU provider boots it with no network device and settles before the service is visible, and the subprocess, filesystem, and sandbox providers run the harness contracts inside on the world-neutral vocabulary. |
| `ctx.ssh` | `seam` | [`ssh`](../packages/ssh/ssh) | [`ssh`](../packages/ssh/ssh) | [`fs-ssh`](../packages/ssh/fs-ssh), [`subprocess-ssh`](../packages/ssh/subprocess-ssh), [`sandbox-ssh`](../packages/ssh/sandbox-ssh) | - | The connection owns the OpenSSH process, helper digest verification, the bounded control-channel transport, and helper lease cleanup; the remote filesystem, subprocess, and sandbox providers ride that transport and implement their seams on the SSH host under a captured machine-owned inventory. |
| `ctx.remoteHostSsh` | `seam` | [`remote-hosts-ssh`](../packages/ssh/remote-hosts-ssh) | [`remote-hosts-ssh`](../packages/ssh/remote-hosts-ssh) | [`remote-hosts`](../packages/ssh/remote-hosts) | - | The replaceable transport verifies the independently approved host pin before authentication and owns SSH channels, uploads, forwards, reverse mappings, and teardown for one remote Harniverse connection. |
| `ctx.remoteHosts` | `seam` | [`remote-hosts`](../packages/ssh/remote-hosts) | [`remote-hosts`](../packages/ssh/remote-hosts) | [`client-ui-remote-hosts`](../packages/client/ui-remote-hosts), [`client-connection`](../packages/client/connection), [`remote-peers`](../packages/peer/remote-peers), [`peer-client`](../packages/peer/peer-client) | - | The local coordinator owns secret-free host records, credential references, artifact verification, remote deployment, settings synchronization, browser proxy boundaries, and connection state; the UI, the trusted Host proxy, the remote-peer pairing service, and the peer transport consume its capabilities. |
| `ctx.remoteRuntime` | `seam` | [`remote-runtime`](../packages/ssh/remote-runtime) | [`remote-runtime`](../packages/ssh/remote-runtime) | [`remote-hosts`](../packages/ssh/remote-hosts) | - | The remote process owns loopback endpoint discovery, encrypted credential unlock, complete credential replacement, and model/search settings synchronization behind authenticated capability-gated Remote methods. |
| `ctx.peerHost` | `seam` | [`peer-host`](../packages/peer/peer-host) | [`peer-host`](../packages/peer/peer-host) | [`peer-app`](../packages/bundle/peer-app), [`network-gate`](../packages/network/network-gate) | - | 家庭间配对的接受方：拥有能力门控的 peer/hello Remote、以 home 为锚的身份回读，以及权威的已配对 peer 存储；管理应用与未来的委派消费者经 peer 命名空间访问它。 |
| `ctx.peerOutbox` | `seam` | [`peer-outbox`](../packages/peer/peer-outbox) | [`peer-outbox`](../packages/peer/peer-outbox) | [`tool-peer`](../packages/peer/tool-peer), [`peer-app`](../packages/bundle/peer-app) | - | The initiator side of home-to-home pairing owns the durable ledger of accepted-but-running delegated turns, polls their settlement read-only with one immediate re-probe, and delivers settled replies into the initiating session; unreachable targets fail entries instead of retrying. |
| `ctx.networkAuthority` | `seam` | [`network-authority`](../packages/network/network-authority) | [`network-authority`](../packages/network/network-authority) | [`web-app`](../packages/bundle/web-app), [`api-remotes`](../packages/api/remotes), [`client-ui-network-admin`](../packages/client/ui-network-admin), [`network-gate`](../packages/network/network-gate), [`network-app`](../packages/bundle/network-app), [`network-queue`](../packages/network/network-queue), [`network-transfer`](../packages/network/network-transfer), [`tool-network`](../packages/network/tool-network) | - | 实例网络的持久根提交器：把带签名的命令折叠成决定，经能力门控的 network Remote 提供它们，保存每个节点的投影，并结算其执行器消费的一次性许可。 |
| `ctx.networkLinks` | `seam` | [`network-authority`](../packages/network/network-authority) | [`network-authority`](../packages/network/network-authority) | [`network-queue`](../packages/network/network-queue), [`network-transfer`](../packages/network/network-transfer) | - | 插件经此端口到达同一网络的其他实例：一条链路首次使用时以本 home 的密钥登记并携带所得的 Grant，随后调用能力门控的 Remote 并请求业务路由；队列与传输经它拨号各自的对端。 |
| `ctx.networkQueue` | `seam` | [`network-queue`](../packages/network/network-queue) | [`network-queue`](../packages/network/network-queue) | [`tool-network-queue`](../packages/network/tool-network-queue) | - | 一个实例所保有的各队列的 broker 日志、实例收件箱、在权威处的队列登记、审计读取，以及 broker 与接收方之间的投递循环；发送方、订阅方、读取方或审计方即根已验证许可所命名者，许可在操作运行处消费。 |
| `ctx.networkTransfer` | `seam` | [`network-transfer`](../packages/network/network-transfer) | [`network-transfer`](../packages/network/network-transfer) | [`tool-network-transfer`](../packages/network/tool-network-transfer) | - | 同一治理树内两个实例之间的大文件传输：最近共同祖先钉住导出并把能力票交给两端，目的端经源端路由逐块拉取对象，可续传地暂存、校验并原子发布。 |
| `ctx.networkHost` | `seam` | [`network-host-admission`](../packages/network/network-host-admission) | [`network-host-admission`](../packages/network/network-host-admission) | [`network-authority`](../packages/network/network-authority) | - | 启动被接纳时所在的内核账号与启动种类，由入口在任何插件挂载前发布；网络权威把自身的根钉在该账号上，并按它命名的占位绑定受管启动。 |
| `ctx.networkHostClient` | `seam` | [`network-host-admission`](../packages/network/network-host-admission) | [`network-host-admission`](../packages/network/network-host-admission) | - | - | 受管实例经它询问自身账号的宿主准入服务的受限客户端；它触达不到任何其他账号。 |
| `ctx.networkWatermark` | `seam` | [`network-host-admission`](../packages/network/network-host-admission) | [`network-host-admission`](../packages/network/network-host-admission) | [`network-authority`](../packages/network/network-authority) | - | 宿主准入服务已见的最高网络版本，保存在所有 home 之外；介质持有更少版本的根只提供读取。 |
| `ctx.remotePeers` | `seam` | [`remote-peers`](../packages/peer/remote-peers) | [`remote-peers`](../packages/peer/remote-peers) | [`tool-peer`](../packages/peer/tool-peer) | - | The pairing service connects a configured remote host on demand, bootstraps the home's peer Grant on the runtime the coordinator session reaches, and records the runtime as a peer target; the peer tool addresses such a host by name and the remote_host tool agent presets mount from the same package manages the connection. |
| `ctx.subprocess` | `seam` | [`subprocess`](../packages/subprocess/subprocess) | [`subprocess-local`](../packages/subprocess/subprocess-local), [`subprocess-ssh`](../packages/ssh/subprocess-ssh) | [`bash-local`](../packages/shell/bash-local), [`bash-sandbox`](../packages/shell/bash-sandbox), [`terminal-bash`](../packages/terminal/terminal-bash), [`lsp-stdio`](../packages/lsp/lsp-stdio), [`subagent-acp`](../packages/subagent/subagent-acp), [`subagent-codex`](../packages/subagent/subagent-codex), [`subagent-claude-code`](../packages/subagent/subagent-claude-code), [`governor`](../packages/monitor/governor) | - | The bash executors, the PTY shell backend, the LSP host, and the out-of-process ACP, Codex, and Claude Code subagent backends spawn through ctx.subprocess; the service owns process coordinates, tree/session lifetime, stdio dispositions, terminal mechanics, and kill escalation. Correlated spawns additionally feed the governor through the subprocess/spawned metering events. |
| `ctx.queue` | `seam` | [`queue`](../packages/queue/queue) | [`queue`](../packages/queue/queue) | [`client-ui-queue`](../packages/client/ui-queue) | - | The queue owns Kafka-style durable topics with forced archival and wake-on-deliver fan-out; the four model tools (queue_topic/history/subscription/publish) mount through the separately loadable queue/tool Consumer, and the panel tab polls the queue Remote. |
| `ctx.terminalController` | `seam` | [`api-terminal-controller`](../packages/api/terminal-controller) | [`api-terminal-controller`](../packages/api/terminal-controller) | - | - | The terminal controller owns per-Session interactive USER shells over the subprocess PTY seam (full harness environment, login startup, never sandbox-confined, never model-visible) and serves snapshot-then-output screen frames to browser panels through the gateway terminal/* Remote endpoints and the apiproxy events.terminal / events.hold SSE streams. |
| `ctx.browserController` | `seam` | [`api-browser-controller`](../packages/api/browser-controller) | [`api-browser-controller`](../packages/api/browser-controller) | - | - | The browser controller runs a real Chromium process per Session over the subprocess spawn seam and drives it through the Chrome DevTools Protocol, so panel page traffic leaves the HOST network position (scrubbed environment, throwaway profile, operator-owned navigation policy, never model-visible); pages reach browser panels as screencast image frames through the gateway browser/* Remote endpoints and the apiproxy events.browser SSE stream. |
| `ctx.governor` | `seam` | [`governor`](../packages/monitor/governor) | [`governor`](../packages/monitor/governor) | [`tool-bash`](../packages/shell/tool-bash), [`client-ui-governor`](../packages/client/ui-governor) | - | The governor meters correlated shell/terminal spawns from /proc (plus ss TCP attribution), enforces the global memory budget in tiers (cgroup-v2, prlimit plus watchdog, observe), and arbitrates shared-pool session quotas; the bash tool stamps correlations and merges breach facts into result meta, and the board consumes the governor Remote. |
| `ctx.shell` | `seam` | [`shell`](../packages/shell/shell) | [`bash-local`](../packages/shell/bash-local), [`bash-sandbox`](../packages/shell/bash-sandbox), [`pwsh-local`](../packages/shell/pwsh-local), [`shell-router`](../packages/shell/shell-router) | [`tool-bash`](../packages/shell/tool-bash), [`tool-pwsh`](../packages/shell/tool-pwsh), [`hooks-claude-code`](../packages/hooks/hooks-claude-code), [`hooks-codex`](../packages/hooks/hooks-codex) | - | The model-facing shell tools and hook bridges consume this seam; sandboxed, remote, or PowerShell executors replace bash-local without touching them. |
| `ctx.sessionShell` | `core` | [`session-shell`](../packages/shell/session-shell) | [`session-shell`](../packages/shell/session-shell) | [`tool-bash`](../packages/shell/tool-bash), [`tool-pwsh`](../packages/shell/tool-pwsh) | - | The per-session pointer over the routed shell seam: durable entry switching effective at the next model request, per-agent tool retirement of the other stack, and the runtime-context fact that names the exact shell. |
| `ctx.shellRegistry` | `core` | [`shell-registry-settings`](../packages/shell/shell-registry-settings) | [`shell-registry-settings`](../packages/shell/shell-registry-settings) | [`app-boot`](../packages/boot/app-boot), [`shell-router`](../packages/shell/shell-router) | - | Owns the shell-registry settings namespace: the default entry and every custom registered shell, validated loudly (slug ids, dialect class, probe-able targets) and resolved by exactly one resolver in dsh-shell. |
| `ctx.shellEnv` | `core` | [`shell-env`](../packages/shell/shell-env) | - | [`tool-bash`](../packages/shell/tool-bash), [`tool-pwsh`](../packages/shell/tool-pwsh) | - | Plugins declare effect-scoped DSH_* facts; each shell tool collects one trusted snapshot per execution and its executor rebuilds the namespace. |
| `ctx.terminals` | `seam` | [`terminal`](../packages/terminal/terminal) | [`terminal-bash`](../packages/terminal/terminal-bash) | [`tool-terminal`](../packages/terminal/tool-terminal) | - | The registry owns exact-Agent session identity and cleanup; backends own terminal mechanics, while tool-terminal exposes the owner-scoped model tools. |
| `ctx.sandbox` | `seam` | [`sandbox`](../packages/sandbox/sandbox) | [`sandbox-local`](../packages/sandbox/sandbox-local), [`sandbox-ssh`](../packages/ssh/sandbox-ssh) | [`bash-sandbox`](../packages/shell/bash-sandbox), [`terminal-bash`](../packages/terminal/terminal-bash) | - | Consumers hand over the exact argv they are about to spawn; same-world backends wrap it under a per-call policy and report enforcement. |
| `ctx.sandboxPolicy` | `core` | [`sandbox-policy`](../packages/sandbox/sandbox-policy) | - | [`bash-sandbox`](../packages/shell/bash-sandbox), [`fs-sandbox`](../packages/fs/fs-sandbox), [`terminal-bash`](../packages/terminal/terminal-bash) | - | The one home for the deployment default mode + workspace root; only the sandboxed executor and provider read the service (the tool layers use the pure `sandbox/mode` fold it also exports). Both enforcing families read it so bash and fs cannot confine to different roots. |
| `ctx.approval` | `seam` | `approval` | [`acp`](../packages/acp/acp) | [`tools`](../packages/core/tools), [`tool-bash`](../packages/shell/tool-bash) | - | One-shot permission decisions dispatched over the `approval/request` waterfall; answerers are listeners (the ACP bridge for its own agents), absence fails closed to `unavailable`. |
| `ctx.permissionPresets` | `core` | [`permission-presets`](../packages/interaction/permission-presets) | - | - | - | User-facing preset table (`workspace-write`/`danger-full-access`) bundling the sandbox-mode and approval-policy knobs; a switch writes one `permission/preset` event through to both knob events. |
| `ctx.ptcRuntime` | `seam` | [`ptc-runtime`](../packages/ptc-runtime/ptc-runtime) | [`ptc-runtime-node`](../packages/ptc-runtime/ptc-runtime-node), [`ptc-runtime-python`](../packages/ptc-runtime/ptc-runtime-python) | [`tools`](../packages/core/tools) | - | Runs one model-written program against host-provided async bindings; backends differ by substrate and language (the tool registry consumes it for PTC). |
| `ctx.fs` | `seam` | [`fs`](../packages/fs/fs) | [`fs-local`](../packages/fs/fs-local), [`fs-sandbox`](../packages/fs/fs-sandbox), [`fs-ssh`](../packages/ssh/fs-ssh) | [`tool-fs`](../packages/fs/tool-fs) | [`fs-observation-policy`](../packages/fs/fs-observation-policy) | tool-fs executes read/write/edit through ctx.fs; fs-sandbox fences mutations by the shared sandbox mode; fs-observation-policy contributes observed-state checks through the fs/* event gate. |
| `ctx.compaction` | `seam` | [`compaction`](../packages/compaction/compaction) | [`compaction-basic`](../packages/compaction/compaction-basic), [`compaction-lossless`](../packages/compaction/compaction-lossless) | [`command-compact`](../packages/compaction/command-compact), [`tool-compaction`](../packages/compaction/tool-compaction) | - | The shipped lossless backend inherits the basic transaction policy, projects committed summary history, and serves backend-neutral human and direct model compaction consumers plus bounded recall tools. |
| `ctx.subagents` | `seam` | [`subagent`](../packages/subagent/subagent) | [`subagent-spawn-in-process`](../packages/subagent/subagent-spawn-in-process), [`subagent-fork-in-process`](../packages/subagent/subagent-fork-in-process), [`subagent-acp`](../packages/subagent/subagent-acp), [`subagent-codex`](../packages/subagent/subagent-codex), [`subagent-claude-code`](../packages/subagent/subagent-claude-code), [`subagent-dsh-sdk`](../packages/subagent/subagent-dsh-sdk) | [`tool-subagent`](../packages/subagent/tool-subagent), [`tool-subagent-control`](../packages/subagent/tool-subagent-control), [`tool-ralph`](../packages/workflow/tool-ralph) | - | Providers implement transports; the service owns Activation-based continuation orchestration, tool-subagent selects only the caller's sync/async waiting policy, tool-subagent-control delivers follow-ups, and tool-ralph requires one fresh structured-output route. |
| `ctx.jobs` | `seam` | [`jobs`](../packages/jobs/jobs) | [`jobs-local`](../packages/jobs/jobs-local) | [`tool-bash`](../packages/shell/tool-bash), [`tool-terminal`](../packages/terminal/tool-terminal), [`tool-jobs`](../packages/jobs/tool-jobs) | - | Shell and terminal producers register running work; tool-jobs is the model-facing controller that reads, lists, and kills it. Subagent Sessions use the separate Session/Invocation controls; jobs-local is the process-local registry. |
| `ctx.web` | `seam` | [`web`](../packages/web/web) | [`web-search-exa`](../packages/web/web-search-exa), [`web-search-perplexity`](../packages/web/web-search-perplexity), [`web-deepseek-api`](../packages/web/web-deepseek-api), [`web-fetch-http`](../packages/web/web-fetch-http) | [`tool-web`](../packages/web/tool-web) | - | Search and fetch providers register into one ctx.web seam; tool-web owns the stable model-facing names. |
| `ctx.spillStore` | `seam` | [`spill`](../packages/spill/spill) | [`spill-local`](../packages/spill/spill-local) | [`tool-result-artifacts`](../packages/spill/tool-result-artifacts), [`spill-policy`](../packages/spill/spill-policy) | - | The backend durably saves and pages text behind opaque locators; tool-result-artifacts owns finalized-result retention and retrieval, while spill-policy remains an optional early transformer. |
| `ctx.directoryPicker` | `seam` | `directory-picker` | `directory-picker-native`, `directory-picker-browse` | `apiproxy` | - | Discriminated interaction capability: the native backend opens one OS chooser on the host display, the browse backend serves listing/creation primitives for the in-app browser; dual-face backends fill ui-workspace directory-flow slots from their browser halves (no wire advertisement). |
| `ctx.webServer` | `core` | `webserver` | - | `connection`, `modules`, `hmr` | - | Plain node:http carrier: named-route registry, index transform taps, and the static dist fallback; web-transport plugins register their own routes. |
| `ctx.clientModules` | `core` | `modules` | - | `hmr` | - | Composes the __DSH_BOOT__ entry graph from an incremental dsh.client scan, serves plugin bundles, and notifies rebuilt/graph-changed subscribers. |
| `ctx.hmrCoordination` | `core` | [`hmr-coordination`](../packages/boot/hmr-coordination) | - | [`app-boot`](../packages/boot/app-boot) | - | Owns the exclusive reload queue and exact-path config watchers for boot layers; app-boot joins user patch-layer refreshes through watchConfig, and reload failures fan out over the hmr-coordination/config-update-failed event. |
| `ctx.workflowEngine` | `seam` | [`workflow`](../packages/workflow/workflow) | [`workflow-worker-thread`](../packages/workflow/workflow-worker-thread) | [`tool-workflow`](../packages/workflow/tool-workflow), [`tool-ralph`](../packages/workflow/tool-ralph) | - | One engine per context, as in bash, with no named-provider registry; the general workflow and fixed Ralph consumers start runs whose agent() calls fan out through ctx.subagents. |
| `ctx.lsp` | `seam` | [`lsp`](../packages/lsp/lsp) | `lsp-local` | [`tool-lsp`](../packages/lsp/tool-lsp) | - | Provider registration and selection plus normalized query execution over exactly four operations; the seam offers no protocol escape hatch, so a backend translates into the normalized request and result. |
| `ctx.apiProxy` | `core` | `apiproxy` | - | `connection` | - | The transport-agnostic host gateway face: it dispatches browser API calls, and each open host stream subscribes to the events it forwards rather than being pushed to through a broadcast verb. |
| `ctx.dynamicCordisRunner` | `core` | [`cordis-host-runner`](../packages/extensions/cordis-host-runner) | - | [`tool-cordis`](../packages/extensions/tool-cordis) | - | Owns the in-memory definition registry, the vm sandbox for host halves, and the request-run round trip; browser pages reach the same service over the wire through its remote namespace. |
| `ctx.cordisInspect` | `core` | [`cordis-host-runner`](../packages/extensions/cordis-host-runner) | - | [`tool-cordis`](../packages/extensions/tool-cordis) | - | Registers host inspect providers, mirrors the client provider manifest, and routes client queries through the dynamic Cordis transport. |

维护模式：混合模式。服务从 Cordis 声明中发现；接口、实现和消费方角色在 `scripts/gen-doc-graphs.ts` 中分类，并设有完整性守卫。
