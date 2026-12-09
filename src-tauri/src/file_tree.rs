#[cfg(test)]
mod tests {
    use super::{create_tree_entry, list_tree_directory};
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn tree_lists_folders_and_md_files_and_creates_without_overwriting() {
        let root = tempdir().unwrap();
        let path = root.path().to_str().unwrap().to_owned();
        fs::write(root.path().join("image.png"), "").unwrap();
        fs::write(root.path().join("previous.MD"), "original").unwrap();

        let folder = create_tree_entry(path.clone(), "下書き".into(), true).unwrap();
        let memo = create_tree_entry(path.clone(), "計画".into(), false).unwrap();
        assert!(std::path::Path::new(&folder).is_dir());
        assert_eq!(fs::read_to_string(&memo).unwrap(), "");
        assert!(memo.ends_with("計画.md"));
        let entries = list_tree_directory(path.clone()).unwrap();
        assert_eq!(
            entries
                .iter()
                .map(|entry| entry.name.as_str())
                .collect::<Vec<_>>(),
            ["下書き", "previous.MD", "計画.md"]
        );
        assert!(entries[0].directory);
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
use std::fs::{self, OpenOptions};
use std::path::Path;

#[derive(Serialize)]
pub struct TreeEntry {
    name: String,
    path: String,
    directory: bool,
}

fn is_markdown(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("md"))
}

#[tauri::command]
pub fn list_tree_directory(path: String) -> Result<Vec<TreeEntry>, String> {
    let path = Path::new(&path);
    if !path.is_absolute() {
        return Err("フォルダの絶対パスが必要です。".into());
    }
    let mut entries = Vec::new();
    for entry in fs::read_dir(path).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let kind = entry.file_type().map_err(|error| error.to_string())?;
        let path = entry.path();
        if !(kind.is_dir() || kind.is_file() && is_markdown(&path)) {
            continue;
        }
        entries.push(TreeEntry {
            name: entry.file_name().to_string_lossy().into_owned(),
            path: path.to_string_lossy().into_owned(),
            directory: kind.is_dir(),
        });
    }
    entries.sort_by_cached_key(|entry| (!entry.directory, entry.name.to_lowercase()));
    Ok(entries)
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
