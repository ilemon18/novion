use tauri::{
    menu::{Menu, MenuEvent, MenuItem, MenuItemKind, Submenu},
    AppHandle, Emitter, Wry,
};

pub const CLOSE_TAB_MENU_ID: &str = "tabs.close";
pub const CLOSE_TAB_EVENT: &str = "novion:close-tab";

/// The macOS default menu binds Cmd+W to two predefined CloseWindow items.
/// Replace them with a Close Tab command so the shortcut reaches the webview
/// instead of closing the whole window.
pub fn build(app: &AppHandle<Wry>) -> tauri::Result<Menu<Wry>> {
    let menu = Menu::default(app)?;
    let close_tab = MenuItem::with_id(
        app,
        CLOSE_TAB_MENU_ID,
        "Close Tab",
        true,
        Some("CmdOrCtrl+W"),
    )?;

    for item in menu.items()? {
        let MenuItemKind::Submenu(submenu) = item else {
            continue;
        };
        match submenu.text()?.as_str() {
            "File" => {
                remove_close_window_items(&submenu)?;
                submenu.append(&close_tab)?;
            }
            "Window" => remove_close_window_items(&submenu)?,
            _ => {}
        }
    }

    Ok(menu)
}

pub fn handle(app: &AppHandle<Wry>, event: MenuEvent) {
    if event.id() == CLOSE_TAB_MENU_ID {
        let _ = app.emit(CLOSE_TAB_EVENT, ());
    }
}

fn remove_close_window_items(submenu: &Submenu<Wry>) -> tauri::Result<()> {
    let items = submenu.items()?;
    for (index, item) in items.iter().enumerate() {
        if !is_close_window_item(item) {
            continue;
        }

        submenu.remove(item)?;

        // The Window menu places a separator immediately before Close. Remove
        // it too so dropping the item does not leave a trailing divider.
        if index > 0 {
            if let Some(MenuItemKind::Predefined(separator)) = items.get(index - 1) {
                if separator.text()?.is_empty() {
                    submenu.remove(separator)?;
                }
            }
        }
    }
    Ok(())
}

fn is_close_window_item(item: &MenuItemKind<Wry>) -> bool {
    item.as_predefined_menuitem()
        .and_then(|item| item.text().ok())
        .as_deref()
        .is_some_and(is_close_window_label)
}

fn is_close_window_label(label: &str) -> bool {
    let normalized = label.replace('&', "").trim().to_ascii_lowercase();
    normalized == "close" || normalized == "close window"
}

#[cfg(test)]
mod tests {
    use super::is_close_window_label;

    #[test]
    fn recognizes_only_close_window_labels() {
        assert!(is_close_window_label("Close"));
        assert!(is_close_window_label("C&lose Window"));
        assert!(!is_close_window_label("Close Tab"));
        assert!(!is_close_window_label("Close All"));
    }
}
