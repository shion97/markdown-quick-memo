#[cfg(test)]
mod tests {
    use super::{create_tree_entry, scan_tree};
    use std::collections::HashSet;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn tree_keeps_created_empty_directories_and_their_ancestors() {
        let root = tempdir().unwrap();
        let parent = root.path().join("parent");
        let created = parent.join("new");
        fs::create_dir_all(&created).unwrap();
        fs::create_dir(root.path().join("ordinary-empty")).unwrap();

        let retained = HashSet::from([super::directory_key(&created)]);
        let entries = scan_tree(root.path(), &retained).unwrap();

        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "parent");
        assert_eq!(entries[0].children.len(), 1);
        assert_eq!(entries[0].children[0].name, "new");
        assert!(entries[0].children[0].children.is_empty());
    }

    #[test]
    fn tree_lists_folders_and_md_files_and_creates_without_overwriting() {
        let root = tempdir().unwrap();
        let retained = HashSet::new();
        let path = root.path().to_str().unwrap().to_owned();
        fs::write(root.path().join("image.png"), "").unwrap();
        fs::write(root.path().join("previous.MD"), "original").unwrap();

        let folder = create_tree_entry(path.clone(), "下書き".into(), true).unwrap();
        let memo = create_tree_entry(path.clone(), "計画".into(), false).unwrap();
        assert!(std::path::Path::new(&folder).is_dir());
        assert_eq!(fs::read_to_string(&memo).unwrap(), "");
        assert!(memo.ends_with("計画.md"));
        let entries = scan_tree(root.path(), &retained).unwrap();
        assert_eq!(
            entries
                .iter()
                .map(|entry| entry.name.as_str())
                .collect::<Vec<_>>(),
            ["previous.MD", "計画.md"]
        );
        let nested = root.path().join("下書き").join("深い階層");
        fs::create_dir(&nested).unwrap();
        fs::write(nested.join("image.png"), "").unwrap();
        assert!(
            !scan_tree(root.path(), &retained)
                .unwrap()
                .iter()
                .any(|entry| entry.directory)
        );
        fs::write(nested.join("notes.md"), "").unwrap();
        let entries = scan_tree(root.path(), &retained).unwrap();
        assert!(entries[0].directory);
        assert_eq!(entries[0].name, "下書き");
        assert!(create_tree_entry(path.clone(), "previous.MD".into(), false).is_err());
        assert!(create_tree_entry(path.clone(), "../outside".into(), true).is_err());
        assert!(create_tree_entry(path.clone(), "memo:stream".into(), false).is_err());
        assert!(create_tree_entry(path, "下書き".into(), true).is_err());
        assert_eq!(
            fs::read_to_string(root.path().join("previous.MD")).unwrap(),
            "original"
        );
    }
}
use serde::Serialize;
use std::collections::HashSet;
use std::fs::{self, DirEntry, OpenOptions};
use std::io;
use std::path::Path;

#[derive(Serialize)]
pub struct TreeEntry {
    name: String,
    path: String,
    directory: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    children: Vec<TreeEntry>,
}

fn is_markdown(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("md"))
}

#[tauri::command]
pub async fn list_tree_directory(
    path: String,
    created_directories: Option<Vec<String>>,
) -> Result<Vec<TreeEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = Path::new(&path);
        if !path.is_absolute() {
            return Err("フォルダの絶対パスが必要です。".into());
        }
        let retained = created_directories
            .unwrap_or_default()
            .iter()
            .map(|directory| directory_key(Path::new(directory)))
            .collect();
        scan_tree(path, &retained).map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

fn directory_key(path: &Path) -> String {
    path.to_string_lossy()
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_lowercase()
}

fn scan_tree(path: &Path, retained: &HashSet<String>) -> io::Result<Vec<TreeEntry>> {
    let mut entries = Vec::new();
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let path = entry.path();
        let children = if kind.is_dir() && can_descend(&entry) {
            match scan_tree(&path, retained) {
                Ok(children)
                    if !children.is_empty() || retained.contains(&directory_key(&path)) =>
                {
                    children
                }
                Ok(_) => continue,
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::PermissionDenied | io::ErrorKind::NotFound
                    ) =>
                {
                    continue;
                }
                Err(error) => return Err(error),
            }
        } else if kind.is_file() && is_markdown(&path) {
            Vec::new()
        } else {
            continue;
        };
        entries.push(TreeEntry {
            name: entry.file_name().to_string_lossy().into_owned(),
            path: path.to_string_lossy().into_owned(),
            directory: kind.is_dir(),
            children,
        });
    }
    entries.sort_by_cached_key(|entry| (!entry.directory, entry.name.to_lowercase()));
    Ok(entries)
}

#[cfg(windows)]
fn can_descend(entry: &DirEntry) -> bool {
    use std::os::windows::fs::MetadataExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
    entry
        .metadata()
        .is_ok_and(|metadata| metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0)
}

#[cfg(not(windows))]
fn can_descend(_: &DirEntry) -> bool {
    true
}

#[tauri::command]
pub fn create_tree_entry(parent: String, name: String, directory: bool) -> Result<String, String> {
    let parent = Path::new(&parent);
    let name = name.trim();
    if !parent.is_absolute()
        || name.is_empty()
        || name.ends_with('.')
        || name
            .chars()
            .any(|character| character.is_control() || "\\/:*?\"<>|".contains(character))
    {
        return Err("フォルダまたはファイルの名前を確認してください。".into());
    }
    let mut path = parent.join(name);
    if directory {
        fs::create_dir(&path).map_err(|error| error.to_string())?;
    } else {
        if !is_markdown(&path) {
            path.as_mut_os_string().push(".md");
        }
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|error| error.to_string())?;
    }
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn delete_tree_entry(path: String, window: tauri::WebviewWindow) -> Result<bool, String> {
    #[cfg(windows)]
    {
        use tauri::Manager;
        let owner = window.hwnd().map_err(|error| error.to_string())?.0 as isize;
        let app = window.app_handle().clone();
        tauri::async_runtime::spawn_blocking(move || {
            let path = Path::new(&path);
            if !path.is_absolute()
                || path.file_name().is_none()
                || path
                    .as_os_str()
                    .to_string_lossy()
                    .contains(['*', '?', '\0'])
            {
                return Err("削除する項目のパスを確認してください。".into());
            }
            let state = app.state::<crate::state::AppState>();
            let _io = state
                .document_io
                .lock()
                .map_err(|error| error.to_string())?;
            crate::workspace::ensure_tree_entry_closed(&state, path)?;
            send_to_recycle_bin(path, owner)
        })
        .await
        .map_err(|error| error.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = (path, window);
        Err("ごみ箱への移動は Windows で利用できます。".into())
    }
}

#[cfg(windows)]
fn send_to_recycle_bin(path: &Path, owner: isize) -> Result<bool, String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::{
        FO_DELETE, FOF_ALLOWUNDO, FOF_WANTNUKEWARNING, SHFILEOPSTRUCTW, SHFileOperationW,
    };
    let source: Vec<u16> = path.as_os_str().encode_wide().chain([0, 0]).collect();
    let mut operation = SHFILEOPSTRUCTW {
        hwnd: owner as _,
        wFunc: FO_DELETE,
        pFrom: source.as_ptr(),
        fFlags: (FOF_ALLOWUNDO | FOF_WANTNUKEWARNING) as u16,
        ..Default::default()
    };
    let result = unsafe { SHFileOperationW(&mut operation) };
    let aborted = operation.fAnyOperationsAborted != 0;
    if aborted {
        Ok(false)
    } else if result != 0 {
        Err(format!("ごみ箱への移動に失敗しました (0x{result:x})。"))
    } else {
        Ok(true)
    }
}
