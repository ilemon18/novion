mod agent;
mod assets;
mod atomic;
mod comments;
mod config;
mod diagnostics;
mod docs;
mod error;
mod export;
mod history;
mod import;
mod links;
mod markdown;
mod mcp;
#[cfg(target_os = "macos")]
mod menu;
mod models;
mod notion;
mod notion_blocks;
mod notion_sync;
mod paths;
mod remote;
mod search;
mod storage;
mod system;
mod update;
mod workspace;

use std::sync::Mutex;
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        // `opener` replaces the old `open` shell calls (macOS-only) and
        // `dialog` replaces the AppleScript folder picker, so links, reveal and
        // import all work on Windows too.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            workspace::get_workspace_root,
            workspace::ensure_workspace,
            workspace::create_folder,
            workspace::rename_folder,
            workspace::delete_folder,
            workspace::create_doc,
            workspace::rename_doc,
            workspace::delete_doc,
            workspace::restore_node,
            workspace::purge_node,
            workspace::empty_trash,
            workspace::set_completed,
            workspace::set_pinned,
            workspace::move_node,
            workspace::restore_workspace,
            workspace::purge_expired_trash,
            comments::list_comments,
            comments::add_comment,
            comments::update_comment,
            comments::delete_comment,
            docs::read_doc,
            docs::read_doc_snapshot,
            docs::save_doc,
            docs::restore_doc_backup,
            docs::duplicate_doc,
            docs::doc_stamp,
            docs::workspace_stamp,
            search::search_docs,
            search::doc_summaries,
            search::unlinked_mentions,
            links::backlinks_doc,
            storage::get_storage_state,
            storage::set_storage,
            storage::use_local_storage,
            storage::reveal_storage_folder,
            assets::save_asset,
            assets::save_attachment,
            assets::open_attachment,
            assets::delete_asset,
            assets::list_dir,
            assets::list_unused_assets,
            assets::clean_unused_assets,
            system::open_url,
            diagnostics::report_client_error,
            notion::notion_get_state,
            notion::notion_connect,
            notion::notion_disconnect,
            notion::notion_set_parent,
            notion::notion_set_auto_sync,
            notion_sync::notion_sync_docs,
            export::export_doc,
            export::export_workspace,
            export::reveal_path,
            import::pick_import_folder,
            import::import_markdown,
            import::import_markdown_text,
            import::import_json_text,
            import::parse_markdown_body,
            history::list_doc_versions,
            history::restore_doc_version,
            history::read_doc_version,
            history::create_doc_version,
            config::get_history_limit,
            config::set_history_limit,
            config::get_history_enabled,
            config::set_history_enabled,
            config::get_trash_retention,
            config::set_trash_retention,
            mcp::mcp_get_status,
            mcp::mcp_set_port,
            mcp::mcp_set_require_token,
            mcp::mcp_rotate_token,
            mcp::mcp_start,
            mcp::mcp_stop,
            agent::agent_get_state,
            agent::agent_scan_providers,
            agent::agent_import_candidate,
            agent::agent_save_provider,
            agent::agent_delete_provider,
            agent::agent_set_default_model,
            agent::agent_fetch_models,
            agent::agent_get_chat,
            agent::agent_clear_chat,
            agent::agent_send,
            agent::agent_stop,
            agent::agent_resolve_tool,
            remote::share_get_status,
            remote::share_set_port,
            remote::share_set_device_name,
            remote::share_start,
            remote::share_stop,
            remote::share_new_pairing_code,
            remote::share_revoke_device,
            remote::remote_scan,
            remote::remote_get_state,
            remote::remote_connect,
            remote::remote_connect_saved,
            remote::remote_call,
            remote::remote_ping,
            remote::remote_disconnect,
            remote::remote_forget,
            update::update_check,
            update::update_download,
            update::update_install,
            update::update_startup_report,
            update::is_debug_build,
        ]);

    // The native macOS menu owns Cmd+W: File > Close Tab emits an event that
    // the frontend routes through the same closeActiveTab action as the palette.
    #[cfg(target_os = "macos")]
    let builder = builder.menu(menu::build).on_menu_event(menu::handle);

    builder
        .setup(|app| {
            // the storage choice must be readable before the first command runs
            let cfg = config::load(app.handle());
            app.manage(config::ConfigState(Mutex::new(cfg)));
            let notion = notion::load(app.handle());
            app.manage(notion::NotionState(Mutex::new(notion)));
            app.manage(update::UpdateState::default());
            app.manage(mcp::McpState::default());
            app.manage(agent::AgentState::new(app.handle()));
            app.manage(remote::RemoteState::new(app.handle()));

            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
            // Delayed-deletion assets are cheap to keep for a week but should
            // not accumulate forever. The trash sweep reuses the same startup
            // moment, then repeats every six hours so a long-running window
            // still honours the retention the user picked.
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                if let Ok(root) = crate::paths::workspace_root(&handle) {
                    let paths = crate::paths::Paths::new(root);
                    crate::assets::purge_asset_trash(&paths, 7).await;
                    let days = crate::config::trash_retention(&handle);
                    let _ = crate::workspace::purge_expired_trash_at(
                        &paths,
                        days,
                        crate::models::now_ms(),
                    )
                    .await;
                }
                loop {
                    tokio::time::sleep(std::time::Duration::from_secs(6 * 60 * 60)).await;
                    let days = crate::config::trash_retention(&handle);
                    if days == 0 {
                        continue;
                    }
                    if let Ok(root) = crate::paths::workspace_root(&handle) {
                        let paths = crate::paths::Paths::new(root);
                        let _ = crate::workspace::purge_expired_trash_at(
                            &paths,
                            days,
                            crate::models::now_ms(),
                        )
                        .await;
                    }
                }
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Novion");
}
